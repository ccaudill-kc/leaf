// OCR with Tesseract.js, loaded on first use. Everything runs locally.
let workerPromise = null;

function loadScript(src) {
  return new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = src; s.onload = res; s.onerror = () => rej(new Error(`Failed to load ${src}`));
    document.head.append(s);
  });
}

async function getWorker(onStatus) {
  workerPromise ||= (async () => {
    if (!window.Tesseract) await loadScript('ocr/tesseract.min.js');
    const base = new URL('ocr/', location.href).href;
    return window.Tesseract.createWorker('eng', 1 /* LSTM only */, {
      workerPath: base + 'worker.min.js',
      corePath: base,
      langPath: base,
      gzip: true,
      workerBlobURL: false,
      logger: (m) => getWorker.onStatus?.(m),
    });
  })();
  getWorker.onStatus = onStatus;
  try { return await workerPromise; } catch (e) { workerPromise = null; throw e; }
}

/**
 * Recognize words on a canvas. Returns [{ text, conf, x0, y0, x1, y1 }] in canvas pixels.
 */
export async function recognizeCanvas(canvas, onStatus) {
  const worker = await getWorker(onStatus);
  const { data } = await worker.recognize(canvas, {}, { blocks: true, text: false, hocr: false, tsv: false });
  const words = [];
  const visit = (w) => { if (w.text?.trim() && w.confidence > 30) words.push({ text: w.text, conf: w.confidence, ...w.bbox }); };
  if (data.words?.length) data.words.forEach(visit);
  else for (const b of data.blocks || []) for (const p of b.paragraphs || []) for (const l of p.lines || []) for (const w of l.words || []) visit(w);
  return words;
}

export async function terminateOcr() {
  if (!workerPromise) return;
  try { (await workerPromise).terminate(); } catch {}
  workerPromise = null;
}
