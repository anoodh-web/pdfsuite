use std::sync::Mutex;
use tauri::{Emitter, Manager};

// Holds a PDF path passed on the command line at the moment the app first
// launches (i.e. someone double-clicked a .pdf, or chose PDF Suite Pro from
// "Open with"). The frontend calls take_pending_file() once, right after it
// mounts, to pick this up — deliberately not just emitting an event at
// startup, since the frontend's event listener might not be registered yet
// by the time Rust would emit it, and a missed event here would silently
// mean "double-click a PDF" does nothing on a fresh launch.
struct PendingFile(Mutex<Option<String>>);

fn extract_pdf_path(args: &[String]) -> Option<String> {
  args
    .iter()
    .skip(1) // args[0] is the executable path itself
    .find(|a| a.to_lowercase().ends_with(".pdf"))
    .cloned()
}

#[tauri::command]
fn take_pending_file(state: tauri::State<PendingFile>) -> Option<String> {
  state.0.lock().unwrap().take()
}

#[tauri::command]
fn read_file_bytes(path: String) -> Result<Vec<u8>, String> {
  std::fs::read(&path).map_err(|e| format!("Could not read \"{path}\": {e}"))
}

// ---------- Opening and saving files where they live ----------
// Files are opened by path (file association, Open dialog, drag-and-drop)
// so that Save can write back to the same place: a network share, the
// Desktop, Documents... rather than the browser-style download to Downloads.

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct FileInfo {
  exists: bool,
  modified_ms: u64,
  read_only: bool,
}

fn modified_ms(meta: &std::fs::Metadata) -> u64 {
  meta
    .modified()
    .ok()
    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
    .map(|d| d.as_millis() as u64)
    .unwrap_or(0)
}

#[tauri::command]
fn file_info(path: String) -> FileInfo {
  match std::fs::metadata(&path) {
    Ok(m) => FileInfo { exists: true, modified_ms: modified_ms(&m), read_only: m.permissions().readonly() },
    Err(_) => FileInfo { exists: false, modified_ms: 0, read_only: false },
  }
}

// Returns the raw bytes (not a JSON number array, which was slow for big files).
#[tauri::command]
fn read_pdf(path: String) -> Result<tauri::ipc::Response, SaveError> {
  std::fs::read(&path)
    .map(tauri::ipc::Response::new)
    .map_err(|e| classify(&e, &path))
}

// Why a save failed, in terms the user can act on. `kind` drives the message
// the app shows; `detail` is the system's own wording, for support.
#[derive(serde::Serialize, Debug)]
struct SaveError {
  kind: &'static str, // readonly | locked | denied | offline | full | changed | other
  detail: String,
}

fn classify(e: &std::io::Error, path: &str) -> SaveError {
  let kind = match e.raw_os_error() {
    Some(32) | Some(33) => "locked",               // sharing / lock violation: open in another program
    Some(5) => "denied",                           // access denied (or held open without share-delete)
    Some(19) => "readonly",                        // write-protected media
    Some(2) | Some(3) | Some(53) | Some(51) | Some(59) | Some(64) | Some(67) | Some(1231) | Some(1222) => "offline",
    Some(39) | Some(112) => "full",
    _ => match e.kind() {
      std::io::ErrorKind::PermissionDenied => "denied",
      std::io::ErrorKind::NotFound => "offline",
      _ => "other",
    },
  };
  SaveError { kind, detail: format!("{path}: {e}") }
}

fn percent_decode(s: &str) -> Option<String> {
  let b = s.as_bytes();
  let mut out = Vec::with_capacity(b.len());
  let mut i = 0;
  while i < b.len() {
    if b[i] == b'%' {
      let hex = std::str::from_utf8(b.get(i + 1..i + 3)?).ok()?;
      out.push(u8::from_str_radix(hex, 16).ok()?);
      i += 3;
    } else {
      out.push(b[i]);
      i += 1;
    }
  }
  String::from_utf8(out).ok()
}

// Writes the PDF to `path` (sent URL-encoded in the "path" header; the body is
// the raw file bytes). The new file is written in full to a temporary file in
// the same folder first and only then swapped in, so a dropped network
// connection or full disk mid-save can't leave a half-written PDF behind.
// Returns the file's new modified time.
#[tauri::command]
fn save_pdf(request: tauri::ipc::Request<'_>) -> Result<u64, SaveError> {
  let other = |d: &str| SaveError { kind: "other", detail: d.to_string() };
  let path = request
    .headers()
    .get("path")
    .and_then(|v| v.to_str().ok())
    .and_then(percent_decode)
    .ok_or_else(|| other("missing path"))?;
  let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
    return Err(other("expected raw bytes"));
  };
  write_atomically(&path, bytes)
}

fn write_atomically(path: &str, bytes: &[u8]) -> Result<u64, SaveError> {
  let other = |d: &str| SaveError { kind: "other", detail: d.to_string() };
  let target = std::path::Path::new(path);

  if let Ok(meta) = std::fs::metadata(target) {
    if meta.permissions().readonly() {
      return Err(SaveError { kind: "readonly", detail: format!("{path} is marked read-only") });
    }
  }

  let dir = target.parent().ok_or_else(|| other("no folder"))?;
  let name = target.file_name().and_then(|n| n.to_str()).unwrap_or("document.pdf");
  let nonce = std::time::SystemTime::now()
    .duration_since(std::time::UNIX_EPOCH)
    .map(|d| d.subsec_nanos())
    .unwrap_or(0);
  let temp = dir.join(format!("~{name}.{nonce:08x}.pdfsuite-tmp"));

  let write_temp = || -> std::io::Result<()> {
    use std::io::Write;
    let mut f = std::fs::File::create(&temp)?;
    f.write_all(bytes)?;
    f.sync_all()
  };
  if let Err(e) = write_temp() {
    let _ = std::fs::remove_file(&temp);
    return Err(classify(&e, path));
  }

  // Swap it in. A rename replaces the old file in one step; if another
  // program holds the file open in a way that blocks that, fall back to
  // copying over it in place (which only works if that program allows
  // writing), and report the first real reason if both fail.
  if let Err(rename_err) = std::fs::rename(&temp, target) {
    match std::fs::copy(&temp, target) {
      Ok(_) => {
        let _ = std::fs::remove_file(&temp);
      }
      Err(copy_err) => {
        let _ = std::fs::remove_file(&temp);
        let mut err = classify(&copy_err, path);
        if err.kind == "other" {
          err = classify(&rename_err, path);
        }
        return Err(err);
      }
    }
  }

  Ok(std::fs::metadata(target).map(|m| modified_ms(&m)).unwrap_or(0))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  tauri::Builder::default()
    .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
      // Fired in the *already-running* instance when the OS tries to launch
      // a second one — e.g. the user double-clicks another PDF while the
      // app is already open. Forward that file straight to the frontend
      // and bring the window to the front, rather than opening a second
      // window or silently doing nothing.
      if let Some(path) = extract_pdf_path(&argv) {
        let _ = app.emit("open-file", path);
      }
      if let Some(window) = app.get_webview_window("main") {
        let _ = window.set_focus();
      }
    }))
    .plugin(tauri_plugin_updater::Builder::new().build())
    .plugin(tauri_plugin_process::init())
    .plugin(tauri_plugin_dialog::init())
    .manage(PendingFile(Mutex::new(
      extract_pdf_path(&std::env::args().collect::<Vec<_>>()),
    )))
    .invoke_handler(tauri::generate_handler![take_pending_file, read_file_bytes, read_pdf, file_info, save_pdf])
    .setup(|app| {
      if cfg!(debug_assertions) {
        app.handle().plugin(
          tauri_plugin_log::Builder::default()
            .level(log::LevelFilter::Info)
            .build(),
        )?;
      }
      Ok(())
    })
    .run(tauri::generate_context!())
    .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
  use super::*;

  fn temp_dir(name: &str) -> std::path::PathBuf {
    let d = std::env::temp_dir().join(format!("pdfsuite-save-test-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
  }

  fn leftovers(dir: &std::path::Path) -> usize {
    std::fs::read_dir(dir).unwrap().filter(|e| e.as_ref().unwrap().file_name().to_string_lossy().ends_with(".pdfsuite-tmp")).count()
  }

  #[test]
  fn saves_over_existing_file() {
    let d = temp_dir("ok");
    let f = d.join("a b.pdf");
    std::fs::write(&f, b"old").unwrap();
    write_atomically(f.to_str().unwrap(), b"new contents").unwrap();
    assert_eq!(std::fs::read(&f).unwrap(), b"new contents");
    assert_eq!(leftovers(&d), 0);
  }

  #[test]
  fn read_only_file_is_reported_and_untouched() {
    let d = temp_dir("ro");
    let f = d.join("ro.pdf");
    std::fs::write(&f, b"old").unwrap();
    let mut p = std::fs::metadata(&f).unwrap().permissions();
    p.set_readonly(true);
    std::fs::set_permissions(&f, p.clone()).unwrap();
    let err = write_atomically(f.to_str().unwrap(), b"new").unwrap_err();
    assert_eq!(err.kind, "readonly");
    assert_eq!(std::fs::read(&f).unwrap(), b"old");
    #[allow(clippy::permissions_set_readonly_false)]
    p.set_readonly(false);
    std::fs::set_permissions(&f, p).unwrap();
  }

  #[cfg(windows)]
  #[test]
  fn file_locked_by_another_program_is_reported_and_untouched() {
    use std::os::windows::fs::OpenOptionsExt;
    let d = temp_dir("locked");
    let f = d.join("locked.pdf");
    std::fs::write(&f, b"old").unwrap();
    // like a viewer that opened it without letting anyone else write
    let _holder = std::fs::OpenOptions::new().read(true).share_mode(1 /* FILE_SHARE_READ */).open(&f).unwrap();
    let err = write_atomically(f.to_str().unwrap(), b"new").unwrap_err();
    assert!(err.kind == "locked" || err.kind == "denied", "{err:?}");
    drop(_holder);
    assert_eq!(std::fs::read(&f).unwrap(), b"old");
    assert_eq!(leftovers(&d), 0);
  }

  #[test]
  fn missing_folder_is_reported() {
    let d = temp_dir("gone");
    let f = d.join("no-such-folder").join("x.pdf");
    let err = write_atomically(f.to_str().unwrap(), b"new").unwrap_err();
    assert_eq!(err.kind, "offline");
  }

  #[test]
  fn decodes_url_encoded_paths() {
    assert_eq!(percent_decode("%5C%5Cserver%5Cshare%5CR%C3%A9sum%C3%A9%20v2.pdf").unwrap(), "\\\\server\\share\\Résumé v2.pdf");
  }
}
