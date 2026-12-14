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
