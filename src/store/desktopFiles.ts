// Native file access for the installed desktop app: open PDFs by path and
// save them back to that same path (a network share, the Desktop,
// Documents...). The browser version has none of this and keeps using
// file inputs and downloads.

export function isDesktop(): boolean {
  return typeof window !== 'undefined' && !!(window as unknown as { isTauri?: boolean }).isTauri;
}

export interface FileInfo {
  exists: boolean;
  modifiedMs: number;
  readOnly: boolean;
}

export type SaveErrorKind = 'readonly' | 'locked' | 'denied' | 'offline' | 'full' | 'other';

export class SaveFailure extends Error {
  kind: SaveErrorKind;
  constructor(kind: SaveErrorKind, detail: string) {
    super(detail);
    this.kind = kind;
  }
}

function toFailure(e: unknown): SaveFailure {
  if (e && typeof e === 'object' && 'kind' in e) {
    const err = e as { kind: SaveErrorKind; detail?: string };
    return new SaveFailure(err.kind, err.detail ?? '');
  }
  return new SaveFailure('other', e instanceof Error ? e.message : String(e));
}

export function fileNameOf(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || 'document.pdf';
}

export function folderOf(path: string): string {
  const i = Math.max(path.lastIndexOf('\\'), path.lastIndexOf('/'));
  return i > 0 ? path.slice(0, i) : path;
}

// What went wrong, in words the user can act on.
export function saveFailureMessage(f: SaveFailure, name: string): string {
  switch (f.kind) {
    case 'readonly':
      return `“${name}” is read-only, so it can’t be saved over.`;
    case 'locked':
      return `“${name}” is open in another program (or by someone else on the network). Close it there and save again.`;
    case 'denied':
      return `You don’t have permission to save in that folder, or “${name}” is open in another program.`;
    case 'offline':
      return `The folder for “${name}” can’t be reached — the network drive may be disconnected.`;
    case 'full':
      return `There isn’t enough space on that drive to save “${name}”.`;
    default:
      return `Couldn’t save “${name}”: ${f.message}`;
  }
}

async function invoke<T>(cmd: string, args?: unknown, options?: { headers: Record<string, string> }): Promise<T> {
  const core = await import('@tauri-apps/api/core');
  return core.invoke<T>(cmd, args as Record<string, unknown>, options);
}

export async function fileInfo(path: string): Promise<FileInfo> {
  return invoke<FileInfo>('file_info', { path });
}

export async function readPdfAtPath(path: string): Promise<{ file: File; modifiedMs: number }> {
  let buf: ArrayBuffer;
  try {
    buf = await invoke<ArrayBuffer>('read_pdf', { path });
  } catch (e) {
    throw toFailure(e);
  }
  const info = await fileInfo(path).catch(() => null);
  return {
    file: new File([buf], fileNameOf(path), { type: 'application/pdf' }),
    modifiedMs: info?.modifiedMs ?? 0,
  };
}

// Saves the bytes to `path`; resolves to the file's new modified time.
export async function writePdf(path: string, bytes: Uint8Array): Promise<number> {
  try {
    return await invoke<number>('save_pdf', bytes, { headers: { path: encodeURIComponent(path) } });
  } catch (e) {
    throw toFailure(e);
  }
}

const PDF_FILTER = [{ name: 'PDF Document', extensions: ['pdf'] }];

export async function pickPdfsToOpen(): Promise<string[]> {
  const { open } = await import('@tauri-apps/plugin-dialog');
  const picked = await open({ multiple: true, directory: false, filters: PDF_FILTER, title: 'Open PDF' });
  if (!picked) return [];
  return Array.isArray(picked) ? picked : [picked];
}

export async function pickSavePath(defaultPath: string): Promise<string | null> {
  const { save } = await import('@tauri-apps/plugin-dialog');
  const path = await save({ defaultPath, filters: PDF_FILTER, title: 'Save As' });
  if (!path) return null;
  return /\.pdf$/i.test(path) ? path : `${path}.pdf`;
}

export async function askYesNo(message: string, title: string, okLabel: string, cancelLabel = 'Cancel'): Promise<boolean> {
  const { ask } = await import('@tauri-apps/plugin-dialog');
  return ask(message, { title, kind: 'warning', okLabel, cancelLabel });
}
