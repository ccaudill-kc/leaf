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
writeFileSync(join(out, '_headers'), `/*\n  X-Content-Type-Options: nosniff\n  Referrer-Policy: no-referrer\n/*.mjs\n  Content-Type: text/javascript\n/sw.js\n  Cache-Control: no-cache\n`);

const walk = (d) => readdirSync(d).flatMap((f) => statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)]);
const shell = ['./', ...walk(out)
  .map((f) => './' + relative(out, f).replaceAll('\\', '/'))
  .filter((f) => !/^\.\/(cmaps|standard_fonts|iccs)\//.test(f) && !f.endsWith('_headers') && !f.endsWith('.map'))];
const version = 'leaf-' + Date.now().toString(36);
writeFileSync(join(out, 'sw.js'), readFileSync('src/sw.js', 'utf8').replace('__VERSION__', version).replace('__SHELL__', JSON.stringify(shell)));
console.log('built', version, shell.length, 'shell files');
