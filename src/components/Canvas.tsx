import { useEffect, useRef, useState, useCallback } from 'react';
import {
  AlignCenter,
  AlignLeft,
  AlignRight,
  Bold as BoldIcon,
  Copy,
  Download,
  FilePlus2,
  FileWarning,
  Italic as ItalicIcon,
  TriangleAlert,
  Underline as UnderlineIcon,
  WrapText,
  X,
} from 'lucide-react';
import { RenderingCancelledException, TextLayer, type RenderTask } from 'pdfjs-dist';
import {
  useDocumentStore,
  LINE_BASELINE_RATIO,
  sampleBoxBackgroundColor,
  lineOverflows,
  fitFontSize,
  planLineWrap,
  effectiveLineWeight,
  type Annotation,
  type CachedLine,
  type LineAlign,
  downloadBlob,
} from '../store/useDocumentStore';
import { renderSnip, copySnip, pastedImageWidth, type SnipRect } from '../store/snip';
import type { WrapContext } from '../store/lineLayout';
import SignaturePad from './SignaturePad';
import { FONT_FAMILY_CSS } from './FontFamilyDropdown';

// Tools used by dragging out a rectangle on the page
const RECT_TOOLS = new Set(['highlight', 'fill', 'redact', 'erase', 'crop', 'snip']);

function uid() {
  return Math.random().toString(36).slice(2, 10);
}

// Shared offscreen canvas for measuring rendered text width — used to let
// the direct-line-editing box grow to fit whatever you've actually typed,
// instead of staying clamped to the original line's detected width (which
// was clipping/hiding any text appended past that original length).
const measureCanvas = document.createElement('canvas');
// `weight` is true/false for bold/regular, or an exact CSS weight (500, 600...)
function measureTextWidthPx(
  text: string,
  fontPx: number,
  fontFamily: string,
  weight: boolean | number = false,
  italic = false
): number {
  const ctx = measureCanvas.getContext('2d');
  if (!ctx) return 0;
  const w = weight === true ? 700 : weight === false ? 400 : weight;
  ctx.font = `${italic ? 'italic ' : ''}${w} ${fontPx}px ${fontFamily}`;
  return ctx.measureText(text || ' ').width;
}

const ALIGN_OPTIONS: { value: LineAlign; icon: typeof AlignLeft; label: string }[] = [
  { value: 'left', icon: AlignLeft, label: 'Keep left edge' },
  { value: 'center', icon: AlignCenter, label: 'Keep centered' },
  { value: 'right', icon: AlignRight, label: 'Keep right edge' },
];

// For the buttons beside a line being edited: preventDefault stops the press
// from moving focus off the text input. Without it the input blurred first,
// which commits and closes the editor — unmounting the button before its
// click ever fired, so B/I/U and Shrink to fit silently did nothing.
function keepLineEditorFocus(e: React.MouseEvent) {
  e.preventDefault();
  e.stopPropagation();
}

export default function Canvas() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const textLayerRef = useRef<HTMLDivElement>(null);
  const renderTaskRef = useRef<RenderTask | null>(null);

  // Custom smooth drag — replaces HTML5's native draggable/onDragEnd,
  // which only updates position once, on drop: the browser shows its own
  // semi-transparent "ghost" following the cursor in the meantime, and the
  // real element just jumps to its final spot at the end. That gap between
  // what you see while dragging and what actually moves is exactly what
  // "clumsy" describes. This tracks the pointer directly with real mouse
  // events and calls onMove continuously, so the actual element follows
  // the cursor in real time — smooth and precise, matching how a
  // purpose-built editor like Sejda behaves, not a fallback browser drag.
  const dragMovedRef = useRef(false);
  const startSmoothDrag = useCallback(
    (
      e: React.MouseEvent,
      currentXNorm: number,
      currentYNorm: number,
      onMove: (xNorm: number, yNorm: number) => void
    ) => {
      e.stopPropagation();
      e.preventDefault();
      const overlay = overlayRef.current;
      if (!overlay) return;
      dragMovedRef.current = false;
      const startRect = overlay.getBoundingClientRect();
      // preserve exactly where within the element the user grabbed it, so
      // it doesn't jump to align its corner with the cursor
      const grabOffsetX = e.clientX - startRect.left - currentXNorm * startRect.width;
      const grabOffsetY = e.clientY - startRect.top - currentYNorm * startRect.height;

      const handleMove = (ev: MouseEvent) => {
        dragMovedRef.current = true;
        const rect = overlay.getBoundingClientRect();
        const x = (ev.clientX - rect.left - grabOffsetX) / rect.width;
        const y = (ev.clientY - rect.top - grabOffsetY) / rect.height;
        onMove(x, y);
      };
      const handleUp = () => {
        window.removeEventListener('mousemove', handleMove);
        window.removeEventListener('mouseup', handleUp);
      };
      window.addEventListener('mousemove', handleMove);
      window.addEventListener('mouseup', handleUp);
    },
    []
  );

  const {
    documents,
    activeId,
    currentPage,
    zoom,
    openFile,
    activeTool,
    annotationColor,
    textFontSize,
    textFontFamily,
    textBold,
    textItalic,
    textUnderline,
    toggleTextBoxStyle,
    setActiveTextBox,
    lineStyleOverrides,
    setLineStyleOverride,
    setActiveEditLine,
    setTextBoxBackground,
    annotations,
    addAnnotation,
    updateNoteText,
    updateTextBoxText,
    updateTextBoxPosition,
    updateImagePosition,
    updateImageSize,
    setActiveTool,
    addImageAnnotation,
    showToast,
    updateNotePosition,
    finalizeSignature,
    deleteAnnotation,
    ocrProgress,
    ocrText,
    applyRedactions,
    formFields,
    loadFormFields,
    setFormFieldValue,
    createFormField,
    deleteFormField,
    pageLines,
    pageObstacles,
    loadPageLines,
    lineEdits,
    setLineEdit,
    setLineEdits,
    pendingCrop,
    setPendingCrop,
    undo,
    redo,
    setCurrentPage,
  } = useDocumentStore();

  const [error, setError] = useState<string | null>(null);
  const [pageSize, setPageSize] = useState({ w: 0, h: 0 });
  const [drag, setDrag] = useState<{ x: number; y: number } | null>(null);
  const [dragNow, setDragNow] = useState<{ x: number; y: number } | null>(null);
  const [inkPoints, setInkPoints] = useState<{ x: number; y: number }[]>([]);
  const [openNoteId, setOpenNoteId] = useState<string | null>(null);
  const [openTextId, setOpenTextId] = useState<string | null>(null);
  const [openSignatureId, setOpenSignatureId] = useState<string | null>(null);
  const [selectedAnnotationId, setSelectedAnnotationId] = useState<string | null>(null);
  // The area last cut with the Snip tool, kept on screen with its actions
  // until another snip, Esc, or leaving the page.
  const [snip, setSnip] = useState<(SnipRect & { docId: string; page: number }) | null>(null);
  const snipBlobRef = useRef<Promise<Blob> | null>(null);

  const doc = documents.find((d) => d.id === activeId);
  const pageAnnotations: Annotation[] = doc
    ? annotations[doc.id]?.[currentPage] ?? []
    : [];

  useEffect(() => {
    let cancelled = false;
    setError(null);
    (async () => {
      if (!doc || !canvasRef.current) return;
      try {
        // pdf.js refuses to start a second render on a canvas that's still
        // drawing — which is what happened whenever the page re-rendered
        // mid-draw (Apply swapping in the new document, flipping pages
        // quickly, zooming), showing "Could not render this page". Wait
        // for the previous draw to actually stop first.
        const previous = renderTaskRef.current;
        if (previous) {
          previous.cancel();
          await previous.promise.catch(() => {});
        }
        if (cancelled) return;

        const page = await doc.proxy.getPage(currentPage);
        const viewport = page.getViewport({ scale: zoom * 1.4 });
        const canvas = canvasRef.current;
        const ctx = canvas?.getContext('2d');
        if (!canvas || !ctx || cancelled) return;
        canvas.width = viewport.width;
        canvas.height = viewport.height;
        setPageSize({ w: viewport.width, h: viewport.height });
        const task = page.render({ canvasContext: ctx, viewport, canvas });
        renderTaskRef.current = task;
        try {
          await task.promise;
        } finally {
          if (renderTaskRef.current === task) renderTaskRef.current = null;
        }
        if (cancelled) return;

        // build a real, selectable text layer on top of the canvas
        if (textLayerRef.current) {
          textLayerRef.current.innerHTML = '';
          const textContent = await page.getTextContent();
          const layer = new TextLayer({
            textContentSource: textContent,
            container: textLayerRef.current,
            viewport,
          });
          await layer.render();
        }
      } catch (e) {
        if (cancelled || e instanceof RenderingCancelledException) return; // superseded by a newer render
        setError('Could not render this page.');
        console.error(e);
      }
    })();
    return () => {
      cancelled = true;
      renderTaskRef.current?.cancel();
    };
  }, [doc, currentPage, zoom]);

  // Cache of sampled real background colors, keyed by line index — cleared
  // whenever the page or zoom changes (a fresh canvas render invalidates
  // any previous samples). Sampling is cheap (six 1x1-pixel reads) but
  // there's no reason to redo it on every keystroke elsewhere on the page.
  const bgSampleCache = useRef<Map<number, string>>(new Map());
  useEffect(() => {
    bgSampleCache.current = new Map();
  }, [doc?.id, currentPage, pageSize.w, pageSize.h]);

  const getSampledBackground = (line: CachedLine): string => {
    const cached = bgSampleCache.current.get(line.index);
    if (cached) return cached;
    const ctx = canvasRef.current?.getContext('2d');
    if (!ctx) return '#FFFFFF';
    const color = sampleBoxBackgroundColor(
      ctx,
      line.x * pageSize.w,
      line.yTop * pageSize.h,
      Math.max(line.w * pageSize.w, 4),
      line.h * pageSize.h
    );
    bgSampleCache.current.set(line.index, color);
    return color;
  };

  // What the wrap planner needs to know about the current page's lines: their
  // text and style as currently edited, and how wide text measures in them.
  const lineWrapContext = (docId: string): WrapContext => {
    const scale = zoom * 1.4; // same scale the page is rendered at
    const edits = lineEdits[docId]?.[currentPage] ?? {};
    const overrides = lineStyleOverrides[docId]?.[currentPage] ?? {};
    const styleOf = (l: CachedLine) => {
      const o = overrides[l.index];
      return {
        family: o?.fontFamily ?? l.fontFamily,
        css: !o?.fontFamily && l.cssFamily ? `${l.cssFamily}, ${FONT_FAMILY_CSS[l.fontFamily]}` : undefined,
        bold: o?.bold ?? l.bold,
        weight: effectiveLineWeight(l, o),
        italic: o?.italic ?? l.italic,
        sizePt: o?.fontSize ?? l.fontSizePt,
        align: o?.align ?? l.align,
      };
    };
    return {
      lines: pageLines[docId]?.[currentPage] ?? [],
      obstacles: pageObstacles[docId]?.[currentPage] ?? [],
      pageWidthPts: pageSize.w / scale,
      pageHeightPts: pageSize.h / scale,
      textOf: (l) => edits[l.index] ?? l.text,
      styleOf,
      measure: (l, text) => {
        const st = styleOf(l);
        return pageSize.w
          ? measureTextWidthPx(text, st.sizePt * scale, st.css ?? FONT_FAMILY_CSS[st.family], st.weight, st.italic) / pageSize.w
          : 0;
      },
    };
  };

  // Global keyboard shortcuts: Ctrl/Cmd+Z undo, Ctrl/Cmd+Y or Ctrl/Cmd+Shift+Z
  // redo, Delete/Backspace removes the selected annotation, Up/Down arrows
  // change page. All of these back off when focus is inside a real text
  // input/textarea/select/contentEditable — otherwise this would hijack
  // normal typing (e.g. Backspace while filling in a form field, or Ctrl+Z
  // while editing a text box) instead of letting the browser handle it.
  useEffect(() => {
    const isTypingTarget = (el: Element | null) => {
      if (!el) return false;
      const tag = el.tagName;
      return (
        tag === 'INPUT' ||
        tag === 'TEXTAREA' ||
        tag === 'SELECT' ||
        (el as HTMLElement).isContentEditable
      );
    };

    const handler = (e: KeyboardEvent) => {
      const typing = isTypingTarget(document.activeElement);
      const mod = e.ctrlKey || e.metaKey;

      if (mod && !typing && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
        return;
      }
      if (mod && !typing && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        redo();
        return;
      }

      if ((e.key === 'Delete' || e.key === 'Backspace') && !typing) {
        // "Select Text & Delete" (erase-text) owns Delete/Backspace itself
        // while it's active — it has its own effect below that turns the
        // current text selection into a real removal. Letting this generic
        // handler also fire on the same keypress was a real bug: both
        // handlers would run, occasionally deleting whatever unrelated
        // annotation was last clicked at the same time as the intended
        // text deletion.
        if (activeTool === 'erase-text') return;
        if (selectedAnnotationId && doc) {
          e.preventDefault();
          deleteAnnotation(doc.id, currentPage, selectedAnnotationId);
          setSelectedAnnotationId(null);
        }
        return;
      }

      if (!typing && doc) {
        const isArrow =
          e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'ArrowLeft' || e.key === 'ArrowRight';

        // If something's actually selected, arrow keys nudge it instead of
        // changing pages — the requested keyboard-move behavior. Only
        // text, note, and image annotations support repositioning at all
        // (highlights/ink are drawn shapes, not simple x/y boxes), so this
        // only takes over for those types; anything else falls through to
        // the normal page-navigation behavior below.
        const selected = selectedAnnotationId
          ? pageAnnotations.find((a) => a.id === selectedAnnotationId)
          : undefined;
        const nudgeable =
          selected && (selected.type === 'text' || selected.type === 'note' || selected.type === 'image');

        if (isArrow && nudgeable && selected) {
          e.preventDefault();
          // a small step normally, a much bigger one with Shift held —
          // same convention as Figma and most design tools
          const step = (e.shiftKey ? 0.01 : 0.0015) * (zoom ? 1 / zoom : 1);
          let dx = 0;
          let dy = 0;
          if (e.key === 'ArrowUp') dy = -step;
          else if (e.key === 'ArrowDown') dy = step;
          else if (e.key === 'ArrowLeft') dx = -step;
          else if (e.key === 'ArrowRight') dx = step;

          const nextX = selected.x + dx;
          const nextY = selected.y + dy;

          if (selected.type === 'text') {
            updateTextBoxPosition(
              doc.id,
              currentPage,
              selected.id,
              Math.max(0, Math.min(0.95, nextX)),
              Math.max(0, Math.min(0.95, nextY))
            );
          } else if (selected.type === 'note') {
            updateNotePosition(
              doc.id,
              currentPage,
              selected.id,
              Math.max(0, Math.min(1, nextX)),
              Math.max(0, Math.min(1, nextY))
            );
          } else if (selected.type === 'image') {
            updateImagePosition(
              doc.id,
              currentPage,
              selected.id,
              Math.max(0, Math.min(1 - selected.w, nextX)),
              Math.max(0, Math.min(1 - selected.h, nextY))
            );
          }
          return;
        }

        if (e.key === 'ArrowDown' || e.key === 'PageDown') {
          e.preventDefault();
          setCurrentPage(Math.min(doc.pageCount, currentPage + 1));
        } else if (e.key === 'ArrowUp' || e.key === 'PageUp') {
          e.preventDefault();
          setCurrentPage(Math.max(1, currentPage - 1));
        }
      }
    };

    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [
    doc,
    currentPage,
    selectedAnnotationId,
    activeTool,
    undo,
    redo,
    deleteAnnotation,
    setCurrentPage,
    pageAnnotations,
    zoom,
    updateTextBoxPosition,
    updateNotePosition,
    updateImagePosition,
  ]);

  // Mouse-wheel page navigation: scrolling down/up steps to the next/previous
  // page (this viewer shows one page at a time rather than a continuously
  // scrolling multi-page canvas, so "scroll to the next page" is implemented
  // as threshold-based page stepping rather than true continuous scroll).
  // Mouse-wheel page navigation: this viewer shows one page at a time
  // rather than a continuously-scrolling multi-page canvas, so "scroll
  // past the end of this page and land on the next one" is implemented as
  // boundary-aware page stepping — native scroll handles everything else.
  // Critically, this only intercepts the wheel event once the container is
  // already scrolled to its top/bottom edge; otherwise the browser's own
  // scroll runs completely untouched. Getting this distinction right fixes
  // two real problems from a naive "accumulate delta and always
  // preventDefault" version: a single page (or any page shorter than the
  // viewport) couldn't scroll at all once a page-change had ever fired,
  // and multi-page docs snapped to the next page instantly instead of
  // letting you see the rest of the current page first.
  const pageChangeCooldown = useRef(false);
  const pendingScrollEdge = useRef<'top' | 'bottom' | null>(null);
  useEffect(() => {
    const container = overlayRef.current?.closest('.pdfsuite-canvas-scroll') as HTMLElement | null;
    if (!container || !doc) return;

    const handleWheel = (e: WheelEvent) => {
      if (pageChangeCooldown.current) return;

      const atBottom = container.scrollHeight - container.scrollTop - container.clientHeight <= 2;
      const atTop = container.scrollTop <= 2;
      // if the page content fits entirely within the viewport (no scrollbar
      // needed at all), treat it as both "at top" and "at bottom" so wheel
      // navigation still works immediately, without requiring a scroll first
      const noScrollNeeded = container.scrollHeight <= container.clientHeight + 2;

      if (e.deltaY > 0 && (atBottom || noScrollNeeded) && currentPage < doc.pageCount) {
        e.preventDefault();
        pendingScrollEdge.current = 'top';
        setCurrentPage(currentPage + 1);
        pageChangeCooldown.current = true;
        setTimeout(() => (pageChangeCooldown.current = false), 400);
      } else if (e.deltaY < 0 && (atTop || noScrollNeeded) && currentPage > 1) {
        e.preventDefault();
        pendingScrollEdge.current = 'bottom';
        setCurrentPage(currentPage - 1);
        pageChangeCooldown.current = true;
        setTimeout(() => (pageChangeCooldown.current = false), 400);
      }
      // otherwise: don't preventDefault — let the browser scroll normally
      // within the current page
    };

    container.addEventListener('wheel', handleWheel, { passive: false });
    return () => container.removeEventListener('wheel', handleWheel);
  }, [doc, currentPage, setCurrentPage]);

  // After a wheel-triggered page change, land at the matching edge of the
  // new page (top when moving forward, bottom when moving backward) —
  // mirrors how continuous-scroll PDF viewers behave at page boundaries.
  useEffect(() => {
    const container = overlayRef.current?.closest('.pdfsuite-canvas-scroll') as HTMLElement | null;
    if (!container || !pendingScrollEdge.current) return;
    const edge = pendingScrollEdge.current;
    pendingScrollEdge.current = null;
    // run after the new page has rendered and the container's scrollHeight
    // reflects it
    requestAnimationFrame(() => {
      container.scrollTop = edge === 'top' ? 0 : container.scrollHeight;
    });
  }, [currentPage]);

  useEffect(() => {
    if (doc && !formFields[doc.id]) {
      loadFormFields(doc.id);
    }
  }, [doc, formFields, loadFormFields]);

  useEffect(() => {
    if (doc) {
      loadPageLines(doc.id, currentPage);
    }
  }, [doc, currentPage, loadPageLines]);

  const [editingLineIndex, setEditingLineIndex] = useState<number | null>(null);
  // live text of the line being edited, so the overflow warning tracks
  // what's being typed rather than only the last committed value
  const [lineDraft, setLineDraft] = useState('');
  // set when the editor closes itself after wrapping, so the input's blur
  // doesn't then write the whole unwrapped text back onto the first line
  const skipLineBlurCommitRef = useRef(false);

  useEffect(() => {
    setEditingLineIndex(null);
  }, [doc, currentPage, activeTool]);

  // "Select text, press Delete" — real content removal for text runs.
  // We reuse the same physical flatten mechanism as manual redaction
  // (applyRedactions), just triggered by a text selection instead of a
  // dragged rectangle, and applied immediately for an "instant" feel.
  useEffect(() => {
    if (activeTool !== 'erase-text' || !doc) return;

    const handler = async (e: KeyboardEvent) => {
      if (e.key !== 'Delete' && e.key !== 'Backspace') return;
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed || !textLayerRef.current) return;
      const anchorNode = selection.anchorNode;
      if (!anchorNode || !textLayerRef.current.contains(anchorNode)) return;

      e.preventDefault();
      const overlayRect = textLayerRef.current.getBoundingClientRect();
      const range = selection.getRangeAt(0);
      const rects = Array.from(range.getClientRects());
      if (rects.length === 0) return;

      for (const r of rects) {
        if (r.width <= 0 || r.height <= 0) continue;
        addAnnotation(doc.id, {
          id: uid(),
          type: 'redact',
          page: currentPage,
          color: '#FFFFFF',
          x: (r.left - overlayRect.left) / overlayRect.width,
          y: (r.top - overlayRect.top) / overlayRect.height,
          w: r.width / overlayRect.width,
          h: r.height / overlayRect.height,
          applied: false,
        });
      }
      selection.removeAllRanges();
      await applyRedactions(doc.id);
    };

    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [activeTool, doc, currentPage, addAnnotation, applyRedactions]);

  // A snip belongs to one page: drop it when leaving that page or document.
  useEffect(() => {
    setSnip((cur) => (cur && (cur.docId !== doc?.id || cur.page !== currentPage) ? null : cur));
  }, [doc?.id, currentPage]);

  useEffect(() => {
    if (!snip) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSnip(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [snip]);

  // Ctrl+V with a picture on the clipboard (a snip from here, a Win+Shift+S
  // screenshot, an image copied from a browser...) places it on the page.
  useEffect(() => {
    if (!doc) return;
    const onPaste = async (e: ClipboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      const file = Array.from(e.clipboardData?.files ?? []).find((f) => /^image\/(png|jpe?g)$/.test(f.type));
      if (!file) return;
      e.preventDefault();
      const pageWidthPt = pageSize.w / (zoom * 1.4);
      const id = await addImageAnnotation(doc.id, file, (pxW, pxH) =>
        pageWidthPt ? pastedImageWidth(pxW, pxH, pageWidthPt) : 0.28
      );
      if (!id) return;
      // centre it in the part of the page that's on screen, not the page's
      // middle, which may be scrolled out of view
      const overlay = overlayRef.current;
      const scroller = overlay?.closest('.pdfsuite-canvas-scroll');
      const added = useDocumentStore
        .getState()
        .annotations[doc.id]?.[currentPage]?.find((a) => a.id === id);
      if (overlay && scroller && added?.type === 'image') {
        const o = overlay.getBoundingClientRect();
        const v = scroller.getBoundingClientRect();
        const top = Math.max(o.top, v.top);
        const bottom = Math.min(o.bottom, v.bottom);
        if (bottom > top) {
          const cy = ((top + bottom) / 2 - o.top) / o.height;
          const y = Math.max(0, Math.min(1 - added.h, cy - added.h / 2));
          updateImagePosition(doc.id, currentPage, id, added.x, y);
        }
      }
      setActiveTool('select');
      setSelectedAnnotationId(id);
      showToast('Picture added — drag it to move, or drag its corner to resize.');
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [doc, currentPage, pageSize.w, zoom, addImageAnnotation, updateImagePosition, setActiveTool, showToast]);

  const relPos = useCallback((e: React.MouseEvent) => {
    const rect = overlayRef.current!.getBoundingClientRect();
    return {
      x: (e.clientX - rect.left) / rect.width,
      y: (e.clientY - rect.top) / rect.height,
    };
  }, []);

  const handleMouseDown = (e: React.MouseEvent) => {
    if (!doc) return;
    const pos = relPos(e);
    // Tools that create something to type into: the new box mounts with
    // autoFocus during this mousedown, and the browser's default mousedown
    // action then moved focus to the page, blurring it at once — so a new
    // text box closed immediately as "(empty text)" and its Bold/Italic/
    // Underline toolbar never appeared.
    if (
      activeTool === 'type-text' ||
      activeTool === 'note' ||
      activeTool === 'signature' ||
      activeTool?.startsWith('form-')
    ) {
      e.preventDefault();
    }
    if (RECT_TOOLS.has(activeTool ?? '')) {
      if (activeTool === 'snip') setSnip(null);
      setDrag(pos);
      setDragNow(pos);
    } else if (activeTool === 'ink') {
      setInkPoints([pos]);
    } else if (activeTool === 'note') {
      const note: Annotation = {
        id: uid(),
        type: 'note',
        page: currentPage,
        color: annotationColor,
        x: pos.x,
        y: pos.y,
        text: '',
      };
      addAnnotation(doc.id, note);
      setOpenNoteId(note.id);
    } else if (activeTool === 'stamp-tick' || activeTool === 'stamp-dot') {
      // Quick-stamp tools for filling non-interactive/flat forms — the
      // printed boxes and circles on a scanned form aren't real fields,
      // just ink on the page, so there's nothing to click "into" in the
      // way a real checkbox works. This places a checkmark or dot exactly
      // where clicked, immediately (no typing step), sized to be legible
      // sitting inside a typical printed box. It's a text annotation under
      // the hood, so it's draggable and nudgeable with arrow keys exactly
      // like any other text box, in case the placement needs adjusting.
      const glyph = activeTool === 'stamp-tick' ? '\u2713' : '\u25CF';
      const stamp: Annotation = {
        id: uid(),
        type: 'text',
        page: currentPage,
        color: annotationColor,
        x: pos.x,
        y: pos.y,
        text: glyph,
        fontSize: activeTool === 'stamp-dot' ? Math.max(10, textFontSize * 0.6) : textFontSize,
        fontFamily: 'Helvetica',
        bold: true,
        italic: false,
        underline: false,
      };
      addAnnotation(doc.id, stamp);
      setSelectedAnnotationId(stamp.id);
    } else if (activeTool === 'type-text') {
      const box: Annotation = {
        id: uid(),
        type: 'text',
        page: currentPage,
        color: annotationColor,
        x: pos.x,
        y: pos.y,
        text: '',
        fontSize: textFontSize,
        fontFamily: textFontFamily,
        bold: textBold,
        italic: textItalic,
        underline: textUnderline,
      };
      addAnnotation(doc.id, box);
      setOpenTextId(box.id);
      setActiveTextBox({ docId: doc.id, page: currentPage, id: box.id });
    } else if (activeTool === 'signature') {
      // placeholder image annotation; filled in once the user types a name
      const sig: Annotation = {
        id: uid(),
        type: 'image',
        page: currentPage,
        color: '#000000',
        x: pos.x,
        y: pos.y,
        w: 0.001,
        h: 0.001,
        dataUrl: '',
      };
      addAnnotation(doc.id, sig);
      setOpenSignatureId(sig.id);
    } else if (
      activeTool === 'form-text' ||
      activeTool === 'form-checkbox' ||
      activeTool === 'form-radio' ||
      activeTool === 'form-dropdown'
    ) {
      const kind = activeTool.replace('form-', '') as
        | 'text'
        | 'checkbox'
        | 'radio'
        | 'dropdown';
      const defaultW = kind === 'checkbox' || kind === 'radio' ? 0.03 : 0.2;
      const defaultH = kind === 'checkbox' || kind === 'radio' ? 0.025 : 0.03;
      createFormField(doc.id, kind, currentPage, pos.x, pos.y, defaultW, defaultH);
    } else {
      setSelectedAnnotationId(null);
    }
  };

  const handleMouseMove = (e: React.MouseEvent) => {
    if (RECT_TOOLS.has(activeTool ?? '') && drag) {
      setDragNow(relPos(e));
    } else if (activeTool === 'ink' && inkPoints.length > 0) {
      setInkPoints((pts) => [...pts, relPos(e)]);
    }
  };

  const handleMouseUp = () => {
    if (!doc) return;
    if (RECT_TOOLS.has(activeTool ?? '') && drag && dragNow) {
      const x = Math.min(drag.x, dragNow.x);
      const y = Math.min(drag.y, dragNow.y);
      const w = Math.abs(dragNow.x - drag.x);
      const h = Math.abs(dragNow.y - drag.y);
      if (w > 0.005 && h > 0.005) {
        if (activeTool === 'snip') {
          const rect = { docId: doc.id, page: currentPage, x, y, w, h };
          setSnip(rect);
          const blob = renderSnip(doc.proxy, currentPage, rect);
          snipBlobRef.current = blob;
          blob.catch(() => {});
          copySnipToClipboard(blob);
        } else if (activeTool === 'crop') {
          setPendingCrop({ docId: doc.id, page: currentPage, x, y, w, h });
        } else if (activeTool === 'redact' || activeTool === 'erase') {
          addAnnotation(doc.id, {
            id: uid(),
            type: 'redact',
            page: currentPage,
            color: activeTool === 'redact' ? '#000000' : '#FFFFFF',
            x,
            y,
            w,
            h,
            applied: false,
          });
          if (activeTool === 'erase') {
            // Erase Area is meant to feel instant — no separate Apply
            // step, unlike Mark Redaction (Protect tab), which stays a
            // deliberate mark-then-review-then-commit workflow since
            // that's typically used more carefully/for compliance.
            applyRedactions(doc.id);
          }
        } else {
          addAnnotation(doc.id, {
            id: uid(),
            type: 'highlight',
            page: currentPage,
            color: annotationColor,
            x,
            y,
            w,
            h,
            opacity: activeTool === 'fill' ? 1 : 0.35,
          });
        }
      }
      setDrag(null);
      setDragNow(null);
    } else if (activeTool === 'ink' && inkPoints.length > 1) {
      addAnnotation(doc.id, {
        id: uid(),
        type: 'ink',
        page: currentPage,
        color: annotationColor,
        points: inkPoints,
      });
      setInkPoints([]);
    } else {
      setInkPoints([]);
    }
  };

  const copySnipToClipboard = (blob: Promise<Blob>) => {
    copySnip(blob)
      .then(() =>
        showToast('Snip copied — paste it into any app, or press Ctrl+V on a page to add it to a PDF.')
      )
      .catch(() => showToast('Couldn’t copy the snip — use Save PNG to keep it as a picture instead.', 'error'));
  };

  const saveSnip = async () => {
    if (!snip || !snipBlobRef.current || !doc) return;
    try {
      const blob = await snipBlobRef.current;
      const base = doc.name.replace(/\.pdf$/i, '');
      downloadBlob(blob, `${base} - page ${snip.page} snip.png`, 'Snip saved');
    } catch {
      showToast('Couldn’t create the snip picture.', 'error');
    }
  };

  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    const file = e.dataTransfer.files?.[0];
    if (file && file.type === 'application/pdf') await openFile(file);
  };

  const userProfile = useDocumentStore((s) => s.userProfile);

  if (!doc) {
    return (
      <div
        onDragOver={(e) => e.preventDefault()}
        onDrop={handleDrop}
        className="flex h-full flex-1 flex-col items-center justify-center gap-3 bg-ink-900/40 text-center"
      >
        {userProfile ? (
          <>
            <h1
              className="text-3xl font-bold text-accent"
              style={{ fontFamily: '"Times New Roman", Times, serif' }}
            >
              Welcome back, {userProfile.name.split(' ')[0]}!
            </h1>
            <p className="text-sm text-muted">
              Start editing your documents by opening a file below or dragging one here.
            </p>
          </>
        ) : (
          <>
            <FilePlus2 size={40} strokeWidth={1.25} className="text-muted" />
            <p className="text-sm text-muted">Drop a PDF here, or use Open in the Home tab.</p>
          </>
        )}
      </div>
    );
  }

  const cursorClass =
    RECT_TOOLS.has(activeTool ?? '') || activeTool === 'ink'
      ? 'cursor-crosshair'
      : activeTool === 'edit-text'
      ? 'cursor-text'
      : activeTool === 'note' ||
        activeTool === 'type-text' ||
        activeTool === 'signature' ||
        activeTool === 'stamp-tick' ||
        activeTool === 'stamp-dot' ||
        activeTool === 'form-text' ||
        activeTool === 'form-checkbox' ||
        activeTool === 'form-radio' ||
        activeTool === 'form-dropdown'
      ? 'cursor-copy'
      : 'cursor-default';

  return (
    <div className="pdfsuite-canvas-scroll h-full flex-1 overflow-auto bg-ink-900/60 p-8">
      {error ? (
        <div className="flex h-full flex-col items-center justify-center gap-2 text-signal-danger">
          <FileWarning size={28} />
          <span className="text-sm">{error}</span>
        </div>
      ) : (
        <div className="relative mx-auto h-fit w-fit shadow-2xl">
          <canvas ref={canvasRef} className="block" />
          <div
            ref={textLayerRef}
            className="textLayer"
            style={{
              pointerEvents: activeTool === 'erase-text' || activeTool === 'select' ? 'auto' : 'none',
              width: pageSize.w,
              height: pageSize.h,
            }}
            onMouseUp={() => {
              // With the Select tool, a plain click (no drag-selected text)
              // on empty page space should clear whatever annotation was
              // previously selected — mirroring what a click on empty
              // overlay space already did for every other tool.
              if (activeTool === 'select' && !window.getSelection()?.toString()) {
                setSelectedAnnotationId(null);
              }
            }}
          />
          <div
            ref={overlayRef}
            onMouseDown={handleMouseDown}
            onMouseMove={handleMouseMove}
            onMouseUp={handleMouseUp}
            className={`absolute inset-0 ${cursorClass}`}
            style={{
              width: pageSize.w,
              height: pageSize.h,
              // For Select and Select-Text-and-Delete, the real PDF text
              // layer underneath needs to receive clicks/drags directly —
              // this container itself steps out of the way so empty page
              // space passes through to it, while every one of our own
              // annotations below sets its own explicit pointer-events so
              // it keeps working regardless of what this container is set to.
              pointerEvents: activeTool === 'erase-text' || activeTool === 'select' ? 'none' : 'auto',
            }}
          >
            <svg className="pointer-events-none absolute inset-0 h-full w-full">
              {pageAnnotations
                .filter((a) => a.type === 'highlight')
                .map((a) => (
                  <rect
                    key={a.id}
                    x={`${a.x * 100}%`}
                    y={`${a.y * 100}%`}
                    width={`${a.w * 100}%`}
                    height={`${a.h * 100}%`}
                    fill={a.color}
                    opacity={a.opacity ?? 0.35}
                    style={{
                      pointerEvents: activeTool === 'select' ? 'auto' : 'none',
                      cursor: activeTool === 'select' ? 'pointer' : undefined,
                    }}
                    stroke={selectedAnnotationId === a.id ? '#0A4D68' : 'none'}
                    strokeWidth={selectedAnnotationId === a.id ? 2 : 0}
                    strokeDasharray={selectedAnnotationId === a.id ? '4 3' : undefined}
                    onClick={() => activeTool === 'select' && setSelectedAnnotationId(a.id)}
                  />
                ))}
              {pageAnnotations
                .filter((a) => a.type === 'redact')
                .map((a) => (
                  <rect
                    key={a.id}
                    x={`${a.x * 100}%`}
                    y={`${a.y * 100}%`}
                    width={`${a.w * 100}%`}
                    height={`${a.h * 100}%`}
                    fill={a.color}
                    opacity={1}
                    stroke={
                      selectedAnnotationId === a.id
                        ? '#0A4D68'
                        : a.color === '#FFFFFF'
                        ? '#E3524F'
                        : 'none'
                    }
                    strokeDasharray={
                      selectedAnnotationId === a.id || a.color === '#FFFFFF' ? '4 3' : undefined
                    }
                    strokeWidth={selectedAnnotationId === a.id ? 2 : a.color === '#FFFFFF' ? 1.5 : 0}
                    style={{
                      pointerEvents: activeTool === 'select' ? 'auto' : 'none',
                      cursor: activeTool === 'select' ? 'pointer' : undefined,
                    }}
                    onClick={() => activeTool === 'select' && setSelectedAnnotationId(a.id)}
                  />
                ))}
              {pageAnnotations
                .filter((a) => a.type === 'ink')
                .map((a) => (
                  <g key={a.id}>
                    {activeTool === 'select' && (
                      <polyline
                        points={a.points
                          .map((p) => `${p.x * pageSize.w},${p.y * pageSize.h}`)
                          .join(' ')}
                        fill="none"
                        stroke="transparent"
                        strokeWidth={14}
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        style={{ pointerEvents: 'auto', cursor: 'pointer' }}
                        onClick={() => setSelectedAnnotationId(a.id)}
                      />
                    )}
                    <polyline
                      points={a.points
                        .map((p) => `${p.x * pageSize.w},${p.y * pageSize.h}`)
                        .join(' ')}
                      fill="none"
                      stroke={selectedAnnotationId === a.id ? '#0A4D68' : a.color}
                      strokeWidth={selectedAnnotationId === a.id ? 3.5 : 2.5}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeDasharray={selectedAnnotationId === a.id ? '5 3' : undefined}
                    />
                  </g>
                ))}
              {drag && dragNow && activeTool !== 'crop' && activeTool !== 'snip' && (
                <rect
                  x={`${Math.min(drag.x, dragNow.x) * 100}%`}
                  y={`${Math.min(drag.y, dragNow.y) * 100}%`}
                  width={`${Math.abs(dragNow.x - drag.x) * 100}%`}
                  height={`${Math.abs(dragNow.y - drag.y) * 100}%`}
                  fill={
                    activeTool === 'redact' ? '#000000' : activeTool === 'erase' ? '#FFFFFF' : annotationColor
                  }
                  opacity={
                    activeTool === 'redact' || activeTool === 'erase' || activeTool === 'fill' ? 1 : 0.35
                  }
                  stroke={activeTool === 'erase' ? '#E3524F' : 'none'}
                  strokeDasharray={activeTool === 'erase' ? '4 3' : undefined}
                />
              )}
              {inkPoints.length > 1 && (
                <polyline
                  points={inkPoints
                    .map((p) => `${p.x * pageSize.w},${p.y * pageSize.h}`)
                    .join(' ')}
                  fill="none"
                  stroke={annotationColor}
                  strokeWidth={2.5}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              )}
            </svg>

            {/* Crop marquee: dims everything outside the selected rect so
                it's clear what will be kept, with a dashed accent border
                around the kept area — shown both while dragging and after
                release (until Apply/Cancel in the Page Layout tab). */}
            {activeTool === 'snip' && drag && dragNow && (
              <CropMarquee
                x={Math.min(drag.x, dragNow.x)}
                y={Math.min(drag.y, dragNow.y)}
                w={Math.abs(dragNow.x - drag.x)}
                h={Math.abs(dragNow.y - drag.y)}
              />
            )}
            {!drag && snip && snip.docId === doc.id && snip.page === currentPage && (
              <>
                <CropMarquee x={snip.x} y={snip.y} w={snip.w} h={snip.h} />
                <div
                  onMouseDown={(e) => e.stopPropagation()}
                  className="pointer-events-auto absolute z-30 flex items-center gap-1 rounded-md border border-ink-500 bg-ink-800 p-1 shadow-xl"
                  style={{
                    left: `${snip.x * 100}%`,
                    // below the snip, or above it when it reaches the page bottom
                    ...(snip.y + snip.h > 0.9
                      ? { bottom: `${(1 - snip.y) * 100}%`, marginBottom: 6 }
                      : { top: `${(snip.y + snip.h) * 100}%`, marginTop: 6 }),
                  }}
                >
                  <button
                    onClick={() => snipBlobRef.current && copySnipToClipboard(snipBlobRef.current)}
                    className="flex items-center gap-1.5 rounded px-2 py-1 text-xs text-paper hover:bg-ink-600"
                    title="Copy the snip again"
                  >
                    <Copy size={14} /> Copy
                  </button>
                  <button
                    onClick={saveSnip}
                    className="flex items-center gap-1.5 rounded px-2 py-1 text-xs text-paper hover:bg-ink-600"
                    title="Save the snip as a PNG picture in Downloads"
                  >
                    <Download size={14} /> Save PNG
                  </button>
                  <button
                    onClick={() => setSnip(null)}
                    className="flex h-6 w-6 items-center justify-center rounded text-muted hover:bg-ink-600 hover:text-paper"
                    title="Close (Esc)"
                  >
                    <X size={14} />
                  </button>
                </div>
              </>
            )}
            {activeTool === 'crop' && drag && dragNow && (
              <CropMarquee
                x={Math.min(drag.x, dragNow.x)}
                y={Math.min(drag.y, dragNow.y)}
                w={Math.abs(dragNow.x - drag.x)}
                h={Math.abs(dragNow.y - drag.y)}
              />
            )}
            {!drag && pendingCrop && pendingCrop.docId === doc.id && pendingCrop.page === currentPage && (
              <CropMarquee x={pendingCrop.x} y={pendingCrop.y} w={pendingCrop.w} h={pendingCrop.h} />
            )}

            {/* Unapplied erase marks stay visible with a dashed border so a
                pure-white mark doesn't just disappear into the white page.
                Erase Area now auto-applies immediately, so this only
                shows for the brief moment while that's actually running —
                still worth a clear label rather than an unexplained flash. */}
            {pageAnnotations
              .filter(
                (a): a is Extract<Annotation, { type: 'redact' }> =>
                  a.type === 'redact' && a.color === '#FFFFFF'
              )
              .map((a) => (
                <div
                  key={`pending-label-${a.id}`}
                  className="pointer-events-none absolute whitespace-nowrap rounded bg-signal-danger px-1.5 py-0.5 text-[10px] font-medium text-white shadow"
                  style={{
                    left: `${a.x * 100}%`,
                    top: `${a.y * 100}%`,
                    transform: 'translateY(-100%)',
                  }}
                >
                  Erasing…
                </div>
              ))}
            {pageAnnotations
              .filter((a) => a.type === 'note')
              .map((a) => (
                <div
                  key={a.id}
                  className="pointer-events-auto absolute"
                  style={{ left: `${a.x * 100}%`, top: `${a.y * 100}%` }}
                >
                  <button
                    onMouseDown={(e) => {
                      e.stopPropagation();
                      setSelectedAnnotationId(a.id);
                      startSmoothDrag(e, a.x, a.y, (x, y) => {
                        updateNotePosition(
                          doc.id,
                          currentPage,
                          a.id,
                          Math.max(0, Math.min(1, x)),
                          Math.max(0, Math.min(1, y))
                        );
                      });
                    }}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (dragMovedRef.current) return; // just finished dragging, not a genuine click
                      if (activeTool === 'select') {
                        setSelectedAnnotationId(a.id);
                      } else {
                        setOpenNoteId(openNoteId === a.id ? null : a.id);
                      }
                    }}
                    className="flex h-6 w-6 -translate-x-1/2 -translate-y-1/2 cursor-move items-center justify-center rounded-full border border-white/30 text-[11px] font-bold text-black shadow"
                    style={{ background: a.color }}
                  >
                    !
                  </button>
                  {openNoteId === a.id && (
                    <div
                      onMouseDown={(e) => e.stopPropagation()}
                      className="absolute left-3 top-3 z-10 w-52 rounded-md border border-ink-500 bg-ink-700 p-2 shadow-xl"
                    >
                      <div className="mb-1 flex items-center justify-between">
                        <span className="text-[10px] uppercase text-muted">Note</span>
                        <div className="flex items-center gap-2">
                          <X
                            size={12}
                            className="cursor-pointer text-muted hover:text-signal-danger"
                            onClick={() => deleteAnnotation(doc.id, currentPage, a.id)}
                          />
                        </div>
                      </div>
                      <textarea
                        autoFocus
                        defaultValue={a.text}
                        onChange={(e) =>
                          updateNoteText(doc.id, currentPage, a.id, e.target.value)
                        }
                        className="h-20 w-full resize-none rounded bg-ink-800 p-1.5 text-xs text-paper focus:outline-none"
                        placeholder="Type a note…"
                      />
                    </div>
                  )}
                </div>
              ))}

            {pageAnnotations
              .filter((a) => a.type === 'text')
              .map((a) => (
                <div
                  key={a.id}
                  onMouseDown={(e) => {
                    setSelectedAnnotationId(a.id);
                    if (openTextId === a.id) {
                      e.stopPropagation();
                      return; // actively typing — don't start a drag
                    }
                    startSmoothDrag(e, a.x, a.y, (x, y) => {
                      updateTextBoxPosition(
                        doc.id,
                        currentPage,
                        a.id,
                        Math.max(0, Math.min(0.95, x)),
                        Math.max(0, Math.min(0.95, y))
                      );
                    });
                  }}
                  className="pointer-events-auto group absolute cursor-move"
                  style={{
                    left: `${a.x * 100}%`,
                    top: `${a.y * 100}%`,
                    minWidth: 90,
                  }}
                  title="Drag to move"
                >
                  {openTextId === a.id ? (
                    <div className="flex items-start gap-1">
                      <textarea
                        autoFocus
                        defaultValue={a.text}
                        onMouseDown={(e) => e.stopPropagation()}
                        onBlur={() => setOpenTextId(null)}
                        onChange={(e) =>
                          updateTextBoxText(doc.id, currentPage, a.id, e.target.value)
                        }
                        onKeyDown={(e) => {
                          if (!(e.ctrlKey || e.metaKey)) return;
                          const k = e.key.toLowerCase();
                          const style = k === 'b' ? 'bold' : k === 'i' ? 'italic' : k === 'u' ? 'underline' : null;
                          if (!style) return;
                          e.preventDefault();
                          toggleTextBoxStyle(doc.id, currentPage, a.id, style);
                        }}
                        style={{
                          color: a.color,
                          fontSize: `${a.fontSize * zoom * 1.4}px`,
                          fontFamily: FONT_FAMILY_CSS[a.fontFamily ?? 'Helvetica'],
                          fontWeight: a.bold ? 'bold' : 'normal',
                          fontStyle: a.italic ? 'italic' : 'normal',
                          textDecoration: a.underline ? 'underline' : 'none',
                          background: a.bgColor ?? 'rgba(255,255,255,0.9)',
                        }}
                        className="min-h-[1.6em] w-40 cursor-text resize rounded border border-dashed border-accent p-1 leading-tight focus:outline-none"
                        placeholder="Type…"
                      />
                      <div className="mt-1 flex flex-col gap-1">
                        {/* keepLineEditorFocus prevents the mousedown from
                            blurring the textarea — the blur closed the box,
                            unmounting these buttons before the click landed,
                            so Bold/Italic/Underline never actually applied */}
                        <div className="flex gap-0.5 rounded-md bg-ink-700 p-1 shadow">
                          {(
                            [
                              ['bold', BoldIcon, 'Bold (Ctrl+B)', a.bold],
                              ['italic', ItalicIcon, 'Italic (Ctrl+I)', a.italic],
                              ['underline', UnderlineIcon, 'Underline (Ctrl+U)', a.underline],
                            ] as const
                          ).map(([style, Icon, label, on]) => (
                            <button
                              key={style}
                              onMouseDown={keepLineEditorFocus}
                              onClick={() => toggleTextBoxStyle(doc.id, currentPage, a.id, style)}
                              className={`flex h-6 w-6 items-center justify-center rounded ${on ? 'bg-accent text-white' : 'text-paper/80 hover:bg-ink-600'}`}
                              title={label}
                              aria-pressed={!!on}
                            >
                              <Icon size={14} strokeWidth={2.25} />
                            </button>
                          ))}
                        </div>
                        <X
                          size={12}
                          className="mx-auto cursor-pointer text-signal-danger"
                          onMouseDown={(e) => {
                            e.stopPropagation();
                            deleteAnnotation(doc.id, currentPage, a.id);
                            setActiveTextBox(null);
                          }}
                        />
                      </div>
                    </div>
                  ) : (
                    <span
                      onClick={() => {
                        if (activeTool === 'fill') {
                          setTextBoxBackground(doc.id, currentPage, a.id, annotationColor);
                        } else if (activeTool === 'select') {
                          setSelectedAnnotationId(a.id);
                        } else {
                          setOpenTextId(a.id);
                          setActiveTextBox({ docId: doc.id, page: currentPage, id: a.id });
                        }
                      }}
                      style={{
                        color: a.color,
                        fontSize: `${a.fontSize * zoom * 1.4}px`,
                        fontFamily: FONT_FAMILY_CSS[a.fontFamily ?? 'Helvetica'],
                        fontWeight: a.bold ? 'bold' : 'normal',
                        fontStyle: a.italic ? 'italic' : 'normal',
                        textDecoration: a.underline ? 'underline' : 'none',
                        background: a.bgColor,
                      }}
                      className={`whitespace-pre-wrap rounded px-0.5 leading-tight ring-0 group-hover:outline group-hover:outline-1 group-hover:outline-dashed group-hover:outline-accent ${
                        activeTool === 'fill' ? 'cursor-copy' : 'cursor-text hover:bg-accent-soft'
                      }`}
                      title={activeTool === 'fill' ? 'Click to fill this text box\u2019s background' : undefined}
                    >
                      {a.text || '(empty text)'}
                    </span>
                  )}
                </div>
              ))}

            {pageAnnotations
              .filter(
                (a): a is Extract<Annotation, { type: 'image' }> =>
                  a.type === 'image' && !!a.dataUrl
              )
              .map((a) => (
                <div
                  key={a.id}
                  onMouseDown={(e) => {
                    setSelectedAnnotationId(a.id);
                    startSmoothDrag(e, a.x, a.y, (x, y) => {
                      updateImagePosition(
                        doc.id,
                        currentPage,
                        a.id,
                        Math.max(0, Math.min(1 - a.w, x)),
                        Math.max(0, Math.min(1 - a.h, y))
                      );
                    });
                  }}
                  className={`pointer-events-auto group absolute cursor-move border ${
                    selectedAnnotationId === a.id ? 'border-dashed border-accent' : 'border-transparent hover:border-accent'
                  }`}
                  style={{
                    left: `${a.x * 100}%`,
                    top: `${a.y * 100}%`,
                    width: `${a.w * 100}%`,
                    height: `${a.h * 100}%`,
                  }}
                  onDoubleClick={(e) => {
                    e.stopPropagation();
                    deleteAnnotation(doc.id, currentPage, a.id);
                  }}
                  title="Drag to move, drag the corner to resize, double-click to remove"
                >
                  <img src={a.dataUrl} alt="" draggable={false} className="pointer-events-none block h-full w-full select-none" />
                  {/* corner handle: resizes keeping the picture's shape */}
                  <span
                    onMouseDown={(e) => {
                      e.stopPropagation();
                      e.preventDefault();
                      setSelectedAnnotationId(a.id);
                      const overlay = overlayRef.current;
                      if (!overlay) return;
                      const startX = e.clientX;
                      const ratio = a.h / a.w;
                      const onMove = (ev: MouseEvent) => {
                        const rect = overlay.getBoundingClientRect();
                        let w = Math.max(0.02, Math.min(1 - a.x, a.w + (ev.clientX - startX) / rect.width));
                        if (a.y + w * ratio > 1) w = (1 - a.y) / ratio;
                        updateImageSize(doc.id, currentPage, a.id, w, w * ratio);
                      };
                      const onUp = () => {
                        window.removeEventListener('mousemove', onMove);
                        window.removeEventListener('mouseup', onUp);
                      };
                      window.addEventListener('mousemove', onMove);
                      window.addEventListener('mouseup', onUp);
                    }}
                    className={`absolute -bottom-1.5 -right-1.5 h-3 w-3 cursor-nwse-resize rounded-sm border border-white bg-accent shadow ${
                      selectedAnnotationId === a.id ? '' : 'opacity-0 group-hover:opacity-100'
                    }`}
                    title="Drag to resize"
                  />
                </div>
              ))}

            {(formFields[doc.id] ?? [])
              .filter((f) => f.page === currentPage)
              .map((f) => (
                <div
                  key={f.id}
                  onMouseDown={(e) => e.stopPropagation()}
                  className="pointer-events-auto group absolute"
                  style={{
                    left: `${f.x * 100}%`,
                    top: `${f.y * 100}%`,
                    width: `${f.w * 100}%`,
                    height: `${f.h * 100}%`,
                  }}
                >
                  <button
                    onClick={() => deleteFormField(doc.id, f.fieldName)}
                    title="Delete field"
                    className="absolute -right-2 -top-2 z-10 flex h-4 w-4 items-center justify-center rounded-full bg-signal-danger text-white opacity-0 shadow group-hover:opacity-100"
                  >
                    <X size={10} />
                  </button>
                  {f.kind === 'text' && (
                    <input
                      value={f.value}
                      onChange={(e) => setFormFieldValue(doc.id, f.id, e.target.value)}
                      className="h-full w-full border border-accent/60 bg-accent-soft px-1 text-[11px] text-black focus:border-accent focus:outline-none"
                    />
                  )}
                  {f.kind === 'checkbox' && (
                    <input
                      type="checkbox"
                      checked={f.value === 'on'}
                      onChange={(e) =>
                        setFormFieldValue(doc.id, f.id, e.target.checked ? 'on' : '')
                      }
                      className="h-full w-full cursor-pointer accent-accent"
                    />
                  )}
                  {f.kind === 'radio' && (
                    <input
                      type="radio"
                      name={f.fieldName}
                      checked={!!f.optionValue && f.value === f.optionValue}
                      onChange={() =>
                        f.optionValue && setFormFieldValue(doc.id, f.id, f.optionValue)
                      }
                      className="h-full w-full cursor-pointer accent-accent"
                    />
                  )}
                  {f.kind === 'dropdown' && (
                    <select
                      value={f.value}
                      onChange={(e) => setFormFieldValue(doc.id, f.id, e.target.value)}
                      className="h-full w-full border border-accent/60 bg-accent-soft px-1 text-[11px] text-black focus:border-accent focus:outline-none"
                    >
                      <option value="">—</option>
                      {(f.options ?? []).map((opt) => (
                        <option key={opt} value={opt}>
                          {opt}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
              ))}

            {(pageLines[doc.id]?.[currentPage] ?? []).map((line, _i, linesOnPage) => {
              const textOverride = lineEdits[doc.id]?.[currentPage]?.[line.index];
              const hasTextOverride = textOverride !== undefined && textOverride !== line.text;
              const isEditing = editingLineIndex === line.index;
              const displayText = textOverride ?? line.text;
              const styleOverride = lineStyleOverrides[doc.id]?.[currentPage]?.[line.index];
              const hasStyleOverride =
                !!styleOverride &&
                (styleOverride.fontFamily !== undefined ||
                  styleOverride.fontSize !== undefined ||
                  styleOverride.bold !== undefined ||
                  styleOverride.italic !== undefined ||
                  !!styleOverride.underline ||
                  styleOverride.align !== undefined);
              // A line needs to keep rendering its live overlay if
              // *either* its text or its formatting has been changed —
              // this was the actual bug behind "formatting doesn't show
              // until Apply": a pure style change (bold toggled, no text
              // edited) was only ever checked against the text override,
              // so the overlay disappeared the instant you weren't
              // actively editing that exact line, and Apply — which
              // bakes the change permanently into the page pixels — was
              // the only thing that made it visible again.
              const hasOverride = hasTextOverride || hasStyleOverride;
              // effective style = whatever's been manually overridden,
              // falling back to what was actually detected in the
              // original PDF — this is what makes bold/italic/family
              // survive an edit instead of silently reverting to defaults
              const effFamily = styleOverride?.fontFamily ?? line.fontFamily;
              const effSize = styleOverride?.fontSize;
              const effBold = styleOverride?.bold ?? line.bold;
              const effWeight = effectiveLineWeight(line, styleOverride);
              const effItalic = styleOverride?.italic ?? line.italic;
              const effUnderline = styleOverride?.underline ?? false;
              const fontPx = effSize
                ? effSize * zoom * 1.4
                : Math.max(8, (line.h * pageSize.h) / 1.3);
              // the line's real typeface when it's installed here, unless the
              // user picked a different one
              const fontFamilyCss =
                !styleOverride?.fontFamily && line.cssFamily
                  ? `${line.cssFamily}, ${FONT_FAMILY_CSS[effFamily]}`
                  : FONT_FAMILY_CSS[effFamily];
              const effAlign = styleOverride?.align ?? line.align;

              // outside Edit mode: only show something if this line has a
              // saved override (so edits stay visible while browsing normally)
              if (activeTool !== 'edit-text' && !hasOverride && !isEditing) return null;
              // a line a wrap added only exists while it has text
              if (line.synthetic && !hasOverride && !isEditing) return null;

              // Would the new text run into neighbouring text, an image or a
              // shape (or off the page)? PDFs can't reflow by themselves, so
              // this is flagged rather than silently overlapping — with
              // one-click wrap onto the next lines, or shrink-to-fit.
              const obstaclesOnPage = pageObstacles[doc.id]?.[currentPage] ?? [];
              const shownText = isEditing ? lineDraft : displayText;
              const shownWidth = pageSize.w
                ? measureTextWidthPx(shownText, fontPx, fontFamilyCss, effWeight, effItalic) / pageSize.w
                : 0;
              const overflows =
                (isEditing || hasOverride) &&
                shownText.trim() !== '' &&
                lineOverflows(linesOnPage, line, effAlign, shownWidth, obstaclesOnPage);
              const shrinkToFit = () => {
                const currentSize = effSize ?? line.fontSizePt;
                const fitted = fitFontSize(linesOnPage, line, effAlign, shownWidth, currentSize, obstaclesOnPage);
                setLineEdit(doc.id, currentPage, line.index, shownText);
                setLineStyleOverride(doc.id, currentPage, line.index, { fontSize: fitted });
              };
              const wrapPlan = overflows && isEditing ? planLineWrap(lineWrapContext(doc.id), line, shownText) : null;
              const wrapOntoNextLines = () => {
                if (!wrapPlan) return;
                setLineEdits(doc.id, currentPage, wrapPlan.edits, wrapPlan.newLines);
                skipLineBlurCommitRef.current = true;
                setEditingLineIndex(null);
              };

              // anchor the box on the edge the line is aligned to, so a
              // right-aligned title grows leftwards in the preview too
              const anchorStyle: React.CSSProperties =
                effAlign === 'right'
                  ? { right: `${(1 - line.x - line.w) * 100}%`, maxWidth: `${(line.x + line.w) * 100}%` }
                  : effAlign === 'center'
                  ? { left: `${(line.x + line.w / 2) * 100}%`, transform: 'translateX(-50%)' }
                  : { left: `${line.x * 100}%`, maxWidth: `calc(100% - ${line.x * 100}%)` };

              return (
                <div
                  key={line.index}
                  onMouseDown={(e) => e.stopPropagation()}
                  className="pointer-events-auto absolute"
                  style={{
                    ...anchorStyle,
                    top: `${line.yTop * 100}%`,
                    minWidth: `${Math.max(line.w, 0.02) * 100}%`,
                    width: 'max-content',
                    height: `${line.h * 100}%`,
                  }}
                >
                  {hasOverride && !isEditing && (
                    <div
                      className="absolute -inset-0.5"
                      style={{ backgroundColor: getSampledBackground(line) }}
                    />
                  )}
                  {isEditing ? (
                    <div className={`flex items-start gap-1 ${effAlign === 'right' ? 'flex-row-reverse' : ''}`}>
                      <input
                        autoFocus
                        defaultValue={displayText}
                        style={{
                          fontSize: `${fontPx}px`,
                          lineHeight: 1,
                          color: line.color,
                          fontFamily: fontFamilyCss,
                          fontWeight: effWeight,
                          fontStyle: effItalic ? 'italic' : 'normal',
                          textDecoration: effUnderline ? 'underline' : 'none',
                          // Same sampled real background used for the
                          // committed display state, not hardcoded white —
                          // otherwise editing text on a colored banner
                          // showed a jarring white box the entire time you
                          // were actively typing, which was especially bad
                          // when the original text itself was white (a
                          // common banner-title color): white text on a
                          // white input was effectively invisible while
                          // editing. The accent-colored border below still
                          // clearly marks this as the active edit box
                          // regardless of what the fill color is.
                          backgroundColor: getSampledBackground(line),
                          textAlign: effAlign,
                          // grows live as you type, instead of only
                          // resizing after the edit is committed
                          width: `${Math.max(
                            measureTextWidthPx(lineDraft, fontPx, fontFamilyCss, effWeight, effItalic) + 16,
                            line.w * pageSize.w
                          )}px`,
                        }}
                        className={`border px-0.5 focus:outline-none ${overflows ? 'border-signal-danger' : 'border-accent'}`}
                        onFocus={(e) => e.target.select()}
                        onChange={(e) => setLineDraft(e.target.value)}
                        onBlur={(e) => {
                          if (skipLineBlurCommitRef.current) {
                            skipLineBlurCommitRef.current = false;
                            return;
                          }
                          setLineEdit(doc.id, currentPage, line.index, e.target.value);
                          setEditingLineIndex(null);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            (e.target as HTMLInputElement).blur();
                          } else if (e.key === 'Escape') {
                            setEditingLineIndex(null);
                          }
                        }}
                      />
                      <div className="flex gap-0.5 rounded bg-ink-700 p-0.5">
                        <button
                          onMouseDown={keepLineEditorFocus}
                          onClick={() =>
                            setLineStyleOverride(doc.id, currentPage, line.index, { bold: !effBold })
                          }
                          className={`rounded px-1 text-[10px] font-bold ${effBold ? 'bg-accent text-white' : 'text-muted hover:text-paper'}`}
                          title="Bold"
                        >
                          B
                        </button>
                        <button
                          onMouseDown={keepLineEditorFocus}
                          onClick={() =>
                            setLineStyleOverride(doc.id, currentPage, line.index, { italic: !effItalic })
                          }
                          className={`rounded px-1 text-[10px] italic ${effItalic ? 'bg-accent text-white' : 'text-muted hover:text-paper'}`}
                          title="Italic"
                        >
                          I
                        </button>
                        <button
                          onMouseDown={keepLineEditorFocus}
                          onClick={() =>
                            setLineStyleOverride(doc.id, currentPage, line.index, {
                              underline: !effUnderline,
                            })
                          }
                          className={`rounded px-1 text-[10px] underline ${effUnderline ? 'bg-accent text-white' : 'text-muted hover:text-paper'}`}
                          title="Underline"
                        >
                          U
                        </button>
                        <span className="mx-0.5 w-px self-stretch bg-ink-500" />
                        {ALIGN_OPTIONS.map(({ value, icon: Icon, label }) => (
                          <button
                            key={value}
                            onMouseDown={keepLineEditorFocus}
                            onClick={() => {
                              setLineEdit(doc.id, currentPage, line.index, shownText);
                              setLineStyleOverride(doc.id, currentPage, line.index, { align: value });
                            }}
                            className={`rounded px-0.5 ${effAlign === value ? 'bg-accent text-white' : 'text-muted hover:text-paper'}`}
                            title={label}
                          >
                            <Icon size={11} />
                          </button>
                        ))}
                      </div>
                      {overflows && (
                        // under the line rather than beside the toolbar: off
                        // to the side it ended up past the page edge and
                        // clipped, exactly when the text is too long
                        <div
                          className={`absolute top-full z-10 mt-0.5 flex items-center gap-1 whitespace-nowrap rounded bg-signal-danger/90 px-1.5 py-0.5 text-[10px] text-white shadow ${
                            effAlign === 'right' ? 'right-0' : 'left-0'
                          }`}
                        >
                          <TriangleAlert size={11} />
                          <span>Runs into nearby text or images</span>
                          {wrapPlan && (
                            <button
                              onMouseDown={keepLineEditorFocus}
                              onClick={wrapOntoNextLines}
                              className="flex items-center gap-0.5 rounded bg-white/20 px-1 font-medium hover:bg-white/30"
                              title="Move the words that don't fit onto the lines below, like a word processor would"
                            >
                              <WrapText size={11} />
                              Wrap to next line
                            </button>
                          )}
                          <button
                            onMouseDown={keepLineEditorFocus}
                            onClick={shrinkToFit}
                            className="rounded bg-white/20 px-1 font-medium hover:bg-white/30"
                            title="Reduce the font size just enough for the text to fit"
                          >
                            Shrink to fit
                          </button>
                        </div>
                      )}
                    </div>
                  ) : (
                    <div
                      onClick={() => {
                        if (activeTool !== 'edit-text') return;
                        skipLineBlurCommitRef.current = false;
                        setLineDraft(displayText);
                        setEditingLineIndex(line.index);
                        setActiveEditLine({ docId: doc.id, page: currentPage, lineIndex: line.index });
                      }}
                      title={overflows ? 'This text runs into nearby text — click to edit or shrink it' : undefined}
                      className={`absolute inset-0 flex items-end whitespace-nowrap px-0.5 ${
                        effAlign === 'right' ? 'justify-end' : effAlign === 'center' ? 'justify-center' : ''
                      } ${overflows ? 'outline outline-1 outline-dashed outline-signal-danger' : ''} ${
                        activeTool === 'edit-text'
                          ? 'cursor-text hover:outline hover:outline-1 hover:outline-dashed hover:outline-accent'
                          : ''
                      }`}
                      style={{
                        fontSize: `${fontPx}px`,
                        lineHeight: 1,
                        // Bottom-aligned to approximate where the real text
                        // baseline sits within the box (~81% down, near the
                        // bottom, not centered) — matching the same ratio
                        // export baking uses to place text, rather than the
                        // previous flex-centering, which put the baseline at
                        // 50% of the box height: a ~31-percentage-point gap
                        // between what was shown live and what actually got
                        // saved. This won't be pixel-perfect in every case —
                        // CSS and canvas text rendering use slightly
                        // different font-metric assumptions — but it closes
                        // the vast majority of that gap.
                        paddingBottom: `${Math.max(0, (1 - LINE_BASELINE_RATIO) * line.h * pageSize.h * zoom - fontPx * 0.08)}px`,
                        color: line.color,
                        fontFamily: fontFamilyCss,
                        fontWeight: effWeight,
                        fontStyle: effItalic ? 'italic' : 'normal',
                        textDecoration: effUnderline ? 'underline' : 'none',
                      }}
                    >
                      {hasOverride ? displayText : activeTool === 'edit-text' ? '\u00A0' : ''}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {ocrText[doc.id]?.[currentPage] && (
            <div className="absolute -top-6 left-0 flex items-center gap-1 rounded bg-signal-success/20 px-2 py-0.5 text-[10px] text-signal-success">
              Searchable (OCR applied)
            </div>
          )}

          {activeTool === 'erase-text' && (
            <div className="absolute -top-6 right-0 rounded bg-accent-soft px-2 py-0.5 text-[10px] text-accent">
              Select text, then press Delete or Backspace to remove it
            </div>
          )}
        </div>
      )}

      {ocrProgress?.active && (
        <div className="fixed bottom-14 left-1/2 z-50 flex -translate-x-1/2 items-center gap-3 rounded-md border border-ink-500 bg-ink-700 px-4 py-2 shadow-xl">
          <div className="h-3 w-3 animate-spin rounded-full border-2 border-accent border-t-transparent" />
          <span className="text-xs text-paper">
            {ocrProgress.label} — {ocrProgress.pct}%
          </span>
        </div>
      )}

      {openSignatureId && doc && (
        <SignaturePad
          onCancel={() => {
            deleteAnnotation(doc.id, currentPage, openSignatureId);
            setOpenSignatureId(null);
          }}
          onConfirm={(dataUrl, w, h) => {
            const normW = Math.min(0.35, w / (pageSize.w || w));
            const normH = normW * (h / w);
            finalizeSignature(doc.id, currentPage, openSignatureId, dataUrl, normW, normH);
            setOpenSignatureId(null);
          }}
        />
      )}
    </div>
  );
}

function CropMarquee({ x, y, w, h }: { x: number; y: number; w: number; h: number }) {
  const pct = (n: number) => `${n * 100}%`;
  return (
    <div className="pointer-events-none absolute inset-0">
      {/* dim everything outside the crop rect, in four bands */}
      <div className="absolute bg-black/55" style={{ left: 0, top: 0, right: 0, height: pct(y) }} />
      <div className="absolute bg-black/55" style={{ left: 0, bottom: 0, right: 0, top: pct(y + h) }} />
      <div className="absolute bg-black/55" style={{ left: 0, top: pct(y), width: pct(x), height: pct(h) }} />
      <div className="absolute bg-black/55" style={{ right: 0, top: pct(y), left: pct(x + w), height: pct(h) }} />
      <div
        className="absolute border-2 border-dashed border-accent"
        style={{ left: pct(x), top: pct(y), width: pct(w), height: pct(h) }}
      />
    </div>
  );
}
