import {
  StandardFonts, pushGraphicsState, popGraphicsState, beginText, endText, setFontAndSize,
  setTextRenderingMode, TextRenderingMode, setTextMatrix, setCharacterSqueeze, showText,
} from 'pdf-lib';
// Structural edits done with pdf-lib. Each function mutates a loaded PDFDocument.
import { PDFDocument, PDFName, PDFString, PDFHexString, PDFNumber, degrees } from 'pdf-lib';

export async function loadForEdit(bytes) {
  return PDFDocument.load(bytes, { updateMetadata: false });
}

/** newOrder: array of old 0-based indices, in the desired order. */
export function reorderPages(doc, newOrder) {
  const pages = doc.getPages();
  for (let i = pages.length - 1; i >= 0; i--) doc.removePage(i);
  for (const idx of newOrder) doc.addPage(pages[idx]);
}

export function deletePages(doc, indices) {
  [...indices].sort((a, b) => b - a).forEach((i) => doc.removePage(i));
}

export function rotatePages(doc, indices, delta) {
  const pages = doc.getPages();
  for (const i of indices) {
    const p = pages[i];
    const a = (((p.getRotation().angle + delta) % 360) + 360) % 360;
    p.setRotation(degrees(a));
  }
}

export function insertBlankAfter(doc, index) {
  const ref = doc.getPage(Math.max(0, index));
  const { width, height } = ref.getSize();
  doc.insertPage(index + 1, [width, height]);
}

export async function insertFrom(doc, srcBytes, atIndex) {
  const src = await PDFDocument.load(srcBytes, { updateMetadata: false });
  const copied = await doc.copyPages(src, src.getPageIndices());
  copied.forEach((p, k) => doc.insertPage(atIndex + k, p));
  return copied.length;
}

export async function extractPages(bytes, indices) {
  const src = await PDFDocument.load(bytes, { updateMetadata: false });
  const out = await PDFDocument.create();
  const copied = await out.copyPages(src, [...indices].sort((a, b) => a - b));
  copied.forEach((p) => out.addPage(p));
  return out.save();
}

/**
 * Add an Underline or StrikeOut text-markup annotation with an appearance stream.
 * boxes: [{x,y,width,height}] normalized 0..1, top-left origin, unrotated page space
 * (the format pdf.js getSelectionBoxes() returns).
 */
export function addTextMarkup(doc, pageIndex, kind, boxes, rgb, text) {
  const page = doc.getPage(pageIndex);
  const { x: bx, y: by, width: W, height: H } = page.getMediaBox();
  const ctx = doc.context;
  const quads = [];
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const lines = [];
  for (const b of boxes) {
    const x1 = bx + b.x * W, x2 = bx + (b.x + b.width) * W;
    const yTop = by + (1 - b.y) * H, yBot = by + (1 - b.y - b.height) * H;
    quads.push(x1, yTop, x2, yTop, x1, yBot, x2, yBot);
    minX = Math.min(minX, x1); maxX = Math.max(maxX, x2);
    minY = Math.min(minY, yBot); maxY = Math.max(maxY, yTop);
    const h = yTop - yBot;
    const lw = Math.max(0.6, h * 0.07);
    const y = kind === 'Underline' ? yBot + h * 0.08 : yBot + h * 0.46;
    lines.push({ x1, x2, y, lw });
  }
  const [r, g, bl] = rgb;
  const pad = 2;
  const rect = [minX - pad, minY - pad, maxX + pad, maxY + pad];
  const ops = [`${r} ${g} ${bl} RG`];
  for (const l of lines) ops.push(`${l.lw.toFixed(2)} w ${l.x1.toFixed(2)} ${l.y.toFixed(2)} m ${l.x2.toFixed(2)} ${l.y.toFixed(2)} l S`);
  const ap = ctx.stream(ops.join('\n'), {
    Type: 'XObject', Subtype: 'Form', BBox: rect, Resources: {},
  });
  const apRef = ctx.register(ap);
  const annot = ctx.obj({
    Type: 'Annot',
    Subtype: kind,
    Rect: rect,
    QuadPoints: quads,
    C: [r, g, bl],
    F: 4,
    T: PDFString.of('Leaf'),
    M: PDFString.fromDate(new Date()),
    AP: { N: apRef },
  });
  if (text) annot.set(PDFName.of('Contents'), PDFHexString.fromText(text.slice(0, 2000)));
  annot.set(PDFName.of('CA'), PDFNumber.of(1));
  const ref = ctx.register(annot);
  page.node.addAnnot(ref);
}

// ------------------------------------------------------------------ phase 2


const f2 = (n) => Number(n.toFixed(2));

function annotBase(ctx, subtype, rect, rgb, width) {
  return {
    Type: 'Annot', Subtype: subtype, Rect: rect.map(f2), C: rgb, F: 4,
    BS: { W: width, S: 'S' }, T: PDFString.of('Leaf'), M: PDFString.fromDate(new Date()),
  };
}

/**
 * shape: { kind: 'rect'|'oval'|'line'|'arrow', a: [x,y], b: [x,y] } in PDF user space.
 */
export function addShape(doc, pageIndex, shape, rgb, width) {
  const page = doc.getPage(pageIndex);
  const ctx = doc.context;
  const [r, g, b] = rgb;
  const w = width;
  const head = [`${r} ${g} ${b} RG`, `${w} w`, '1 J 1 j'];
  let dict, ops, rect;
  if (shape.kind === 'rect' || shape.kind === 'oval') {
    const x0 = Math.min(shape.a[0], shape.b[0]), x1 = Math.max(shape.a[0], shape.b[0]);
    const y0 = Math.min(shape.a[1], shape.b[1]), y1 = Math.max(shape.a[1], shape.b[1]);
    rect = [x0 - w, y0 - w, x1 + w, y1 + w];
    if (shape.kind === 'rect') {
      ops = [...head, `${f2(x0)} ${f2(y0)} ${f2(x1 - x0)} ${f2(y1 - y0)} re S`];
      dict = annotBase(ctx, 'Square', rect, rgb, w);
    } else {
      const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, rx = (x1 - x0) / 2, ry = (y1 - y0) / 2, k = 0.5523;
      const p = (x, y) => `${f2(x)} ${f2(y)}`;
      ops = [...head,
        `${p(cx + rx, cy)} m`,
        `${p(cx + rx, cy + k * ry)} ${p(cx + k * rx, cy + ry)} ${p(cx, cy + ry)} c`,
        `${p(cx - k * rx, cy + ry)} ${p(cx - rx, cy + k * ry)} ${p(cx - rx, cy)} c`,
        `${p(cx - rx, cy - k * ry)} ${p(cx - k * rx, cy - ry)} ${p(cx, cy - ry)} c`,
        `${p(cx + k * rx, cy - ry)} ${p(cx + rx, cy - k * ry)} ${p(cx + rx, cy)} c S`];
      dict = annotBase(ctx, 'Circle', rect, rgb, w);
    }
  } else {
    const [xa, ya] = shape.a, [xb, yb] = shape.b;
    const len = Math.max(8, w * 4.5);
    const pad = len + w;
    rect = [Math.min(xa, xb) - pad, Math.min(ya, yb) - pad, Math.max(xa, xb) + pad, Math.max(ya, yb) + pad];
    ops = [...head, `${f2(xa)} ${f2(ya)} m ${f2(xb)} ${f2(yb)} l S`];
    if (shape.kind === 'arrow') {
      const ang = Math.atan2(yb - ya, xb - xa), spread = 0.48;
      const p1 = [xb - len * Math.cos(ang - spread), yb - len * Math.sin(ang - spread)];
      const p2 = [xb - len * Math.cos(ang + spread), yb - len * Math.sin(ang + spread)];
      ops.push(`${f2(p1[0])} ${f2(p1[1])} m ${f2(xb)} ${f2(yb)} l ${f2(p2[0])} ${f2(p2[1])} l S`);
    }
    dict = annotBase(ctx, 'Line', rect, rgb, w);
    dict.L = [xa, ya, xb, yb].map(f2);
    dict.LE = [PDFName.of('None'), PDFName.of(shape.kind === 'arrow' ? 'OpenArrow' : 'None')];
  }
  const ap = ctx.register(ctx.stream(ops.join('\n'), { Type: 'XObject', Subtype: 'Form', BBox: rect.map(f2), Resources: {} }));
  const annot = ctx.obj(dict);
  annot.set(PDFName.of('AP'), ctx.obj({ N: ap }));
  page.node.addAnnot(ctx.register(annot));
}

/** rect: [x0,y0,x1,y1] in PDF user space. null resets to the full page. */
export function cropPages(doc, indices, rect) {
  for (const i of indices) {
    const page = doc.getPage(i);
    const mb = page.getMediaBox();
    if (!rect) { page.setCropBox(mb.x, mb.y, mb.width, mb.height); continue; }
    const x0 = Math.max(mb.x, Math.min(rect[0], rect[2])), x1 = Math.min(mb.x + mb.width, Math.max(rect[0], rect[2]));
    const y0 = Math.max(mb.y, Math.min(rect[1], rect[3])), y1 = Math.min(mb.y + mb.height, Math.max(rect[1], rect[3]));
    if (x1 - x0 < 10 || y1 - y0 < 10) continue;
    page.setCropBox(x0, y0, x1 - x0, y1 - y0);
  }
}

/**
 * Add an invisible, selectable/searchable text layer to a page from OCR words.
 * words: [{ text, x0, y0, x1, y1 }] in PDF user space (y0 = bottom).
 */
export async function addOcrText(doc, pageIndex, words) {
  if (!words.length) return 0;
  const page = doc.getPage(pageIndex);
  doc.__ocrFont ||= await doc.embedFont(StandardFonts.Helvetica);
  const font = doc.__ocrFont;
  const key = page.node.newFontDictionary('LeafOCR', font.ref);
  const ops = [pushGraphicsState(), beginText(), setTextRenderingMode(TextRenderingMode.Invisible)];
  let n = 0;
  for (const wd of words) {
    // Helvetica can only encode WinAnsi characters; drop anything else.
    let text = '';
    for (const ch of wd.text) { try { font.encodeText(ch); text += ch; } catch { /* skip */ } }
    text = text.trim();
    if (!text) continue;
    const h = Math.max(2, wd.y1 - wd.y0);
    const size = h * 0.92;
    const natural = font.widthOfTextAtSize(text, size);
    if (!natural) continue;
    const squeeze = Math.max(10, Math.min(400, ((wd.x1 - wd.x0) / natural) * 100));
    ops.push(setFontAndSize(key, size), setCharacterSqueeze(squeeze), setTextMatrix(1, 0, 0, 1, wd.x0, wd.y0 + h * 0.2), showText(font.encodeText(text)));
    n++;
  }
  ops.push(endText(), popGraphicsState());
  // Isolate the page's existing graphics state so our text lands in page space.
  page.node.normalize();
  const ctx = doc.context;
  const start = ctx.register(page.createContentStream(pushGraphicsState()));
  const end = ctx.register(page.createContentStream(popGraphicsState()));
  page.node.wrapContentStreams(start, end);
  const cs = ctx.register(page.createContentStream(...ops));
  page.node.addContentStream(cs);
  return n;
}

/** Re-apply form values (pdf.js page extraction keeps fields but not typed-in values). */
export async function applyFormValues(bytes, values) {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const form = doc.getForm();
  for (const { name, type, value, exportValue } of values) {
    try {
      const f = form.getFieldMaybe(name);
      if (!f) continue;
      if (type === 'text') f.setText(String(value ?? ''));
      else if (type === 'checkbox') (value === true || (typeof value === 'string' && value !== 'Off')) ? f.check() : f.uncheck();
      else if (type === 'radiobutton') { if (value === true && exportValue) f.select(String(exportValue)); }
      else if (type === 'combobox' || type === 'listbox') f.select([].concat(value).map(String));
    } catch { /* leave that field as-is */ }
  }
  try { return await doc.save(); } catch { return doc.save({ updateFieldAppearances: false }); }
}
