import { useEffect } from 'react';
import { useDocumentStore } from '../store/useDocumentStore';
import { isDesktop } from '../store/desktopFiles';

// App-wide shortcuts: Ctrl+S save (back to the file's own location),
// Ctrl+Shift+S save as, Ctrl+P print, Ctrl+O open (desktop app).
export default function KeyboardShortcuts() {
  useEffect(() => {
    const onKey = async (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const key = e.key.toLowerCase();
      if (key !== 's' && key !== 'p' && key !== 'o') return;
      const s = useDocumentStore.getState();
      const doc = s.documents.find((d) => d.id === s.activeId);

      if (key === 'o') {
        if (!isDesktop()) return; // the browser's own Ctrl+O is fine there
        e.preventDefault();
        await s.openWithDialog();
        return;
      }
      // always swallow these, even with no document, so the web view's own
      // "save page" / "print page" never kicks in
      e.preventDefault();
      if (!doc) return;

      // a line or text box still being typed in commits its text on blur
      const active = document.activeElement as HTMLElement | null;
      if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')) {
        active.blur();
        await new Promise((r) => setTimeout(r, 0));
      }

      if (key === 'p') {
        await s.printDocument(doc.id);
      } else if (e.shiftKey) {
        const result = await s.saveAsToLocation(doc.id);
        if (result === 'unsupported') await s.exportDocument(doc.id);
      } else {
        await s.exportDocument(doc.id);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return null;
}
