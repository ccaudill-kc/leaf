import { build } from 'esbuild';
import { cpSync, mkdirSync, rmSync, readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const out = 'dist';
rmSync(out, { recursive: true, force: true });
mkdirSync(out);
await build({
  entryPoints: ['src/app.js'], bundle: true, format: 'esm', minify: true,
  target: ['chrome120', 'edge120'], outfile: join(out, 'app.js'), legalComments: 'none',
});
const pj = 'node_modules/pdfjs-dist';
cpSync(`${pj}/build/pdf.worker.min.mjs`, join(out, 'pdf.worker.min.mjs'));
cpSync(`${pj}/web/pdf_viewer.css`, join(out, 'pdf_viewer.css'));
cpSync(`${pj}/web/images`, join(out, 'images'), { recursive: true });
for (const d of ['cmaps', 'standard_fonts', 'wasm', 'iccs']) cpSync(`${pj}/${d}`, join(out, d), { recursive: true });
for (const f of ['index.html', 'styles.css', 'manifest.webmanifest']) cpSync(`src/${f}`, join(out, f));
cpSync('src/icons', join(out, 'icons'), { recursive: true });
// Phase 2 engines (loaded on demand)
mkdirSync(join(out, 'qpdf')); mkdirSync(join(out, 'ocr'));
cpSync('node_modules/@neslinesli93/qpdf-wasm/dist/qpdf.js', join(out, 'qpdf/qpdf.js'));
cpSync('node_modules/@neslinesli93/qpdf-wasm/dist/qpdf.wasm', join(out, 'qpdf/qpdf.wasm'));
cpSync('node_modules/tesseract.js/dist/tesseract.min.js', join(out, 'ocr/tesseract.min.js'));
cpSync('node_modules/tesseract.js/dist/worker.min.js', join(out, 'ocr/worker.min.js'));
for (const v of ['tesseract-core-lstm', 'tesseract-core-simd-lstm', 'tesseract-core-relaxedsimd-lstm']) cpSync(`node_modules/tesseract.js-core/${v}.wasm.js`, join(out, `ocr/${v}.wasm.js`));
cpSync('node_modules/@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz', join(out, 'ocr/eng.traineddata.gz'));
writeFileSync(join(out, '_headers'), `/*\n  X-Content-Type-Options: nosniff\n  Referrer-Policy: no-referrer\n/*.mjs\n  Content-Type: text/javascript\n/sw.js\n  Cache-Control: no-cache\n`);

const walk = (d) => readdirSync(d).flatMap((f) => statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)]);
const shell = ['./', ...walk(out)
  .map((f) => './' + relative(out, f).replaceAll('\\', '/'))
  .filter((f) => !/^\.\/(cmaps|standard_fonts|iccs|ocr|qpdf)\//.test(f) && !f.endsWith('_headers') && !f.endsWith('.map'))];
const version = 'leaf-' + Date.now().toString(36);
writeFileSync(join(out, 'sw.js'), readFileSync('src/sw.js', 'utf8').replace('__VERSION__', version).replace('__SHELL__', JSON.stringify(shell)));
console.log('built', version, shell.length, 'shell files');
