import type { PDFDocumentProxy } from 'pdfjs-dist';

// Printing renders every page to an image and prints those from a hidden
// frame inside the app. The old way — opening the PDF in a new window and
// calling print() on it — needs a pop-up with a built-in PDF viewer, which
// the desktop app's web view doesn't give reliably, so Print did nothing
// there. Pages are drawn at 200 dpi: sharp on paper, small enough to stay
// quick on long documents.
const PRINT_DPI = 200;
const MAX_SIDE_PX = 5000;

export async function printPdfProxy(
  proxy: PDFDocumentProxy,
  title: string,
  onProgress?: (done: number, total: number) => void
): Promise<void> {
  const pages: { url: string; wPt: number; hPt: number }[] = [];
  try {
    for (let n = 1; n <= proxy.numPages; n++) {
      onProgress?.(n - 1, proxy.numPages);
      const page = await proxy.getPage(n);
      const base = page.getViewport({ scale: 1 });
      const scale = Math.min(PRINT_DPI / 72, MAX_SIDE_PX / Math.max(base.width, base.height));
      const viewport = page.getViewport({ scale });
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(viewport.width);
      canvas.height = Math.round(viewport.height);
      await page.render({ canvas, viewport, intent: 'print' }).promise;
      const blob = await new Promise<Blob>((resolve, reject) =>
        canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not prepare a page'))), 'image/jpeg', 0.92)
      );
      pages.push({ url: URL.createObjectURL(blob), wPt: base.width, hPt: base.height });
      canvas.width = canvas.height = 0; // free the pixels now, not at GC
    }
    onProgress?.(proxy.numPages, proxy.numPages);

    const frame = document.createElement('iframe');
    frame.setAttribute('aria-hidden', 'true');
    // kept rendered (not display:none, which prints blank) but out of sight
    frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;opacity:0;pointer-events:none';
    document.body.appendChild(frame);
    try {
      const fdoc = frame.contentDocument!;
      // one named @page per distinct page size, so mixed portrait/landscape
      // documents print each page the right way round, edge to edge
      const sizes = new Map<string, string>();
      const sizeName = (w: number, h: number) => {
        const key = `${Math.round(w)}x${Math.round(h)}`;
        if (!sizes.has(key)) sizes.set(key, `s${sizes.size}`);
        return sizes.get(key)!;
      };
      const body = pages
        .map((p) => {
          const name = sizeName(p.wPt, p.hPt);
          return `<div class="pg" style="page:${name};width:${p.wPt}pt;height:${p.hPt}pt"><img src="${p.url}"></div>`;
        })
        .join('');
      const pageRules = [...sizes].map(([key, name]) => {
        const [w, h] = key.split('x');
        return `@page ${name} { size: ${w}pt ${h}pt; margin: 0; }`;
      });
      fdoc.open();
      fdoc.write(`<!doctype html><html><head><title>${escapeHtml(title)}</title><style>
        @page { margin: 0; }
        ${pageRules.join('\n')}
        html, body { margin: 0; padding: 0; background: #fff; }
        .pg { overflow: hidden; break-after: page; }
        .pg:last-child { break-after: auto; }
        .pg img { display: block; width: 100%; height: 100%; }
      </style></head><body>${body}</body></html>`);
      fdoc.close();

      await Promise.all(
        Array.from(fdoc.images).map((img) => (img.complete ? Promise.resolve() : img.decode().catch(() => {})))
      );
      const win = frame.contentWindow!;
      win.focus();
      // print() blocks until the print dialog is closed (printed or cancelled)
      win.print();
    } finally {
      // give the spooler a moment to take the images before releasing them
      setTimeout(() => frame.remove(), 1000);
    }
  } finally {
    setTimeout(() => pages.forEach((p) => URL.revokeObjectURL(p.url)), 1500);
  }
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}
