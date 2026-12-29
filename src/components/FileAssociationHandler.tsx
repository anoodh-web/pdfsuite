import { useEffect } from 'react';
import { useDocumentStore } from '../store/useDocumentStore';
import { isDesktop } from '../store/desktopFiles';

// Desktop app only: opens PDFs handed to the app by Windows — double-click /
// "Open with", or dragged onto the window — by their path, so Save can write
// back to the same place (a network share, the Desktop...) instead of
// Downloads. The browser version does nothing here.
export default function FileAssociationHandler() {
  const openFromPath = useDocumentStore((s) => s.openFromPath);

  useEffect(() => {
    if (!isDesktop()) return;
    const unlisteners: (() => void)[] = [];
    let disposed = false;

    (async () => {
      // Case 1: the app was just launched by double-clicking a PDF — the
      // path was captured on the Rust side before this frontend mounted, so
      // ask for it now rather than relying on an event that may have fired
      // too early.
      const { invoke } = await import('@tauri-apps/api/core');
      const pending = await invoke<string | null>('take_pending_file');
      if (pending) await openFromPath(pending);

      // Case 2: already running and another PDF was double-clicked — the
      // single-instance plugin forwards it here.
      const { listen } = await import('@tauri-apps/api/event');
      const u1 = await listen<string>('open-file', (event) => void openFromPath(event.payload));

      // Case 3: PDFs dragged from Explorer onto the window. The desktop web
      // view hands over real paths here (the page's own drop event never
      // sees these files).
      const { getCurrentWebview } = await import('@tauri-apps/api/webview');
      const u2 = await getCurrentWebview().onDragDropEvent(async (event) => {
        if (event.payload.type !== 'drop') return;
        for (const p of event.payload.paths) {
          if (p.toLowerCase().endsWith('.pdf')) await openFromPath(p);
        }
      });

      if (disposed) {
        u1();
        u2();
      } else {
        unlisteners.push(u1, u2);
      }
    })().catch((e) => console.warn('File association setup failed:', e));

    return () => {
      disposed = true;
      unlisteners.forEach((u) => u());
    };
  }, [openFromPath]);

  return null;
}
