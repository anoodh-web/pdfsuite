import {
  PDFArray,
  PDFDict,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFStream,
  decodePDFRawStream,
  type PDFDocument,
  type PDFPage,
} from '@cantoo/pdf-lib';
import { Encodings } from '@pdf-lib/standard-fonts';
import * as fontkit from 'fontkit';

// Re-uses a PDF's own embedded font to draw edited text, so a changed line
// keeps its exact typeface, weight and spacing instead of switching to the
// closest font we ship. Embedded fonts are usually subsets: they only hold
// the characters the document used. A character is only drawn with the
// original font when it's certain to be in there:
//  - the font program itself (TrueType) has a real outline for it, or
//  - it already appears in the line being edited (deleting part of a name,
//    retyping letters that were there).
// Anything else returns null and the caller uses its look-alike font.

export interface EncodedRun {
  tj: string; // operand for TJ: an array of hex strings and gaps
  width: number; // advance in text-space units (1000 = 1 em)
  chars: number; // glyph count (for Tc)
  spaces: number; // single-byte code 32 count (for Tw)
}

export interface OriginalFont {
  encode(text: string, alreadyOnLine: string): EncodedRun | null;
}

interface CodeInfo {
  code: number;
  bytes: 1 | 2;
}

function streamBytes(obj: unknown): Uint8Array | null {
  try {
    if (obj instanceof PDFRawStream) return decodePDFRawStream(obj).decode();
    if (obj instanceof PDFStream) return (obj as unknown as { getUnencodedContents(): Uint8Array }).getUnencodedContents();
  } catch {
    /* unsupported filter */
  }
  return null;
}

const latin1 = (b: Uint8Array) => {
  let s = '';
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return s;
};

// Single code point from a UTF-16BE hex string, or null for ligatures etc.
function hexToCodePoint(hex: string): number | null {
  const units: number[] = [];
  for (let i = 0; i + 4 <= hex.length; i += 4) units.push(parseInt(hex.slice(i, i + 4), 16));
  if (hex.length === 2) units.push(parseInt(hex, 16));
  const str = String.fromCharCode(...units);
  const cp = str.codePointAt(0);
  if (cp === undefined || [...str].length !== 1) return null;
  return cp;
}

// Reverse ToUnicode map: code point -> the code the font uses for it.
function parseToUnicode(data: Uint8Array): Map<number, CodeInfo> {
  const text = latin1(data);
  const map = new Map<number, CodeInfo>();
  const add = (cp: number | null, code: number, bytes: number) => {
    if (cp === null || map.has(cp) || (bytes !== 1 && bytes !== 2)) return;
    map.set(cp, { code, bytes: bytes as 1 | 2 });
  };
  for (const block of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const m of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g)) {
      add(hexToCodePoint(m[2]), parseInt(m[1], 16), m[1].length / 2);
    }
  }
  for (const block of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const m of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(<[0-9a-fA-F]+>|\[[^\]]*\])/g)) {
      const lo = parseInt(m[1], 16);
      const hi = parseInt(m[2], 16);
      const bytes = m[1].length / 2;
      if (hi - lo > 0xffff) continue;
      if (m[3].startsWith('[')) {
        const dsts = [...m[3].matchAll(/<([0-9a-fA-F]+)>/g)].map((d) => d[1]);
        dsts.forEach((d, k) => add(hexToCodePoint(d), lo + k, bytes));
      } else {
        const start = m[3].slice(1, -1);
        const base = hexToCodePoint(start);
        if (base === null) continue;
        for (let code = lo; code <= hi; code++) add(base + (code - lo), code, bytes);
      }
    }
  }
  return map;
}

type FkFont = {
  numGlyphs: number;
  getGlyph(id: number): { path: { commands: unknown[] } };
  glyphForCodePoint(cp: number): { id: number };
};

function loadTrueType(descriptor: PDFDict | undefined): FkFont | null {
  if (!descriptor) return null;
  const bytes = streamBytes(descriptor.lookup(PDFName.of('FontFile2')));
  if (!bytes) return null;
  try {
    const f = (fontkit as unknown as { create(b: Uint8Array): FkFont }).create(bytes);
    return typeof f.getGlyph === 'function' ? f : null;
  } catch {
    return null;
  }
}

const isBlank = (ch: string) => /\s/.test(ch);

// Many subset fonts have no space glyph at all: the PDF simply leaves a gap.
// Such a space is reproduced as a gap of this many units (1000 = 1 em).
const SPACE_GAP = 250;

// Collects shown codes and gaps into a TJ array.
class TJBuilder {
  private parts: string[] = [];
  private hex = '';
  add(codeHex: string) {
    this.hex += codeHex;
  }
  gap(units: number) {
    if (this.hex) this.parts.push(`<${this.hex}>`);
    this.hex = '';
    this.parts.push(String(-units)); // negative moves right in TJ
  }
  toString() {
    if (this.hex) this.parts.push(`<${this.hex}>`);
    this.hex = '';
    return `[${this.parts.join(' ')}]`;
  }
}

function hasOutline(ttf: FkFont, gid: number, ch: string): boolean {
  if (gid <= 0 || gid >= ttf.numGlyphs) return false;
  if (isBlank(ch)) return true;
  try {
    return ttf.getGlyph(gid).path.commands.length > 0;
  } catch {
    return false;
  }
}

const num = (o: unknown): number | undefined => (o instanceof PDFNumber ? o.asNumber() : undefined);

export function loadOriginalFont(doc: PDFDocument, page: PDFPage, resourceName: string): OriginalFont | null {
  const fonts = page.node.Resources()?.lookup(PDFName.of('Font'));
  if (!(fonts instanceof PDFDict)) return null;
  // the name as written in the content stream, with #xx escapes decoded
  const key = resourceName.replace(/^\//, '').replace(/#([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  const font = doc.context.lookup(fonts.get(PDFName.of(key)));
  if (!(font instanceof PDFDict)) return null;

  const subtype = font.lookup(PDFName.of('Subtype'));
  const toUnicodeBytes = streamBytes(font.lookup(PDFName.of('ToUnicode')));
  const toUnicode = toUnicodeBytes ? parseToUnicode(toUnicodeBytes) : null;

  if (subtype === PDFName.of('Type0')) {
    if (font.lookup(PDFName.of('Encoding')) !== PDFName.of('Identity-H') || !toUnicode) return null;
    const descendants = font.lookup(PDFName.of('DescendantFonts'));
    const cid = descendants instanceof PDFArray ? doc.context.lookup(descendants.get(0)) : undefined;
    if (!(cid instanceof PDFDict)) return null;

    const dw = num(cid.lookup(PDFName.of('DW'))) ?? 1000;
    const widths = new Map<number, number>();
    const w = cid.lookup(PDFName.of('W'));
    if (w instanceof PDFArray) {
      const items = w.asArray().map((o) => doc.context.lookup(o));
      for (let i = 0; i < items.length; ) {
        const first = num(items[i]);
        const next = items[i + 1];
        if (first === undefined) break;
        if (next instanceof PDFArray) {
          next.asArray().forEach((o, k) => {
            const v = num(doc.context.lookup(o));
            if (v !== undefined) widths.set(first + k, v);
          });
          i += 2;
        } else {
          const last = num(next);
          const v = num(items[i + 2]);
          if (last === undefined || v === undefined) break;
          for (let c = first; c <= last && c - first < 0x10000; c++) widths.set(c, v);
          i += 3;
        }
      }
    }

    const ttf = loadTrueType(cid.lookup(PDFName.of('FontDescriptor')) as PDFDict | undefined);
    const map = cid.lookup(PDFName.of('CIDToGIDMap'));
    const gidMap = map instanceof PDFName ? null : streamBytes(map);
    const gidOf = (c: number) => (gidMap ? ((gidMap[c * 2] ?? 0) << 8) | (gidMap[c * 2 + 1] ?? 0) : c);

    return {
      encode(text, alreadyOnLine) {
        const tj = new TJBuilder();
        let width = 0;
        let chars = 0;
        for (const ch of text) {
          const info = toUnicode.get(ch.codePointAt(0)!);
          if (!info && ch === ' ') {
            tj.gap(SPACE_GAP);
            width += SPACE_GAP;
            continue;
          }
          if (!info || info.bytes !== 2) return null;
          const known = alreadyOnLine.includes(ch) || (ttf !== null && hasOutline(ttf, gidOf(info.code), ch));
          if (!known) return null;
          tj.add(info.code.toString(16).padStart(4, '0'));
          width += widths.get(info.code) ?? dw;
          chars++;
        }
        return { tj: tj.toString(), width, chars, spaces: 0 };
      },
    };
  }

  if (subtype !== PDFName.of('TrueType') && subtype !== PDFName.of('Type1') && subtype !== PDFName.of('MMType1')) {
    return null; // Type3 and anything unusual
  }

  const firstChar = num(font.lookup(PDFName.of('FirstChar')));
  const widthsArr = font.lookup(PDFName.of('Widths'));
  if (firstChar === undefined || !(widthsArr instanceof PDFArray)) return null;
  const widthOf = (code: number) => num(doc.context.lookup(widthsArr.get(code - firstChar)));

  // code for a character: from ToUnicode when present, otherwise from a
  // standard encoding with no custom /Differences (which could remap codes)
  let codeOf: (cp: number) => number | undefined;
  if (toUnicode) {
    codeOf = (cp) => {
      const info = toUnicode.get(cp);
      return info && info.bytes === 1 ? info.code : undefined;
    };
  } else {
    const enc = font.lookup(PDFName.of('Encoding'));
    const encName =
      enc instanceof PDFName
        ? enc
        : enc instanceof PDFDict && !enc.has(PDFName.of('Differences'))
        ? enc.lookup(PDFName.of('BaseEncoding'))
        : enc === undefined
        ? PDFName.of('StandardEncoding')
        : null;
    if (encName === PDFName.of('WinAnsiEncoding')) {
      codeOf = (cp) => (Encodings.WinAnsi.canEncodeUnicodeCodePoint(cp) ? Encodings.WinAnsi.encodeUnicodeCodePoint(cp).code : undefined);
    } else if (encName === PDFName.of('StandardEncoding') || encName === PDFName.of('MacRomanEncoding')) {
      // these agree with ASCII for letters, digits and common punctuation
      codeOf = (cp) => (/[A-Za-z0-9 .,:;!?()\-/&%+=@#*]/.test(String.fromCodePoint(cp)) ? cp : undefined);
    } else {
      return null;
    }
  }

  const ttf = subtype === PDFName.of('TrueType') ? loadTrueType(font.lookup(PDFName.of('FontDescriptor')) as PDFDict | undefined) : null;
  const glyphFor = (cp: number, code: number): number => {
    if (!ttf) return 0;
    try {
      // Unicode cmap first; symbolic fonts put their codes at 0xF000+code
      return ttf.glyphForCodePoint(cp).id || ttf.glyphForCodePoint(0xf000 + code).id;
    } catch {
      return 0;
    }
  };

  return {
    encode(text, alreadyOnLine) {
      const tj = new TJBuilder();
      let width = 0;
      let chars = 0;
      let spaces = 0;
      for (const ch of text) {
        const cp = ch.codePointAt(0)!;
        const code = codeOf(cp);
        if (code === undefined && ch === ' ') {
          tj.gap(SPACE_GAP);
          width += SPACE_GAP;
          continue;
        }
        if (code === undefined || code > 255) return null;
        const w = widthOf(code);
        if (w === undefined) return null;
        const known = alreadyOnLine.includes(ch) || (ttf !== null && hasOutline(ttf, glyphFor(cp, code), ch));
        if (!known) return null;
        tj.add(code.toString(16).padStart(2, '0'));
        width += w;
        chars++;
        if (code === 32) spaces++;
      }
      return { tj: tj.toString(), width, chars, spaces };
    },
  };
}
