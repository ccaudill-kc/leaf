import * as pdfjsLib from 'pdfjs-dist/build/pdf.mjs';
globalThis.pdfjsLib = pdfjsLib;
pdfjsLib.GlobalWorkerOptions.workerSrc = './pdf.worker.min.mjs';
export default pdfjsLib;
