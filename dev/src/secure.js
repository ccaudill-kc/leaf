// Encryption via qpdf compiled to WebAssembly (loaded only when needed).
let qpdfPromise = null;

function loadScript(src) {
  return new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = src; s.onload = res; s.onerror = () => rej(new Error(`Failed to load ${src}`));
    document.head.append(s);
  });
}

async function qpdf() {
  qpdfPromise ||= (async () => {
    await loadScript('qpdf/qpdf.js');
    const factory = window.Module; // qpdf.js declares a global `Module` factory
    const log = [];
    const mod = await factory({ locateFile: () => 'qpdf/qpdf.wasm', noInitialRun: true, print: (t) => log.push(t), printErr: (t) => log.push(t) });
    mod.__log = log;
    return mod;
  })();
  return qpdfPromise;
}

const latin1 = new TextDecoder('latin1');
/** Cheap check for an /Encrypt entry (trailer dictionaries are never compressed). */
export function isEncrypted(bytes) {
  const tail = bytes.length > 4_000_000 ? bytes.subarray(bytes.length - 4_000_000) : bytes;
  return /\/Encrypt\s*\d+\s+\d+\s+R/.test(latin1.decode(tail));
}

async function run(bytes, args) {
  const q = await qpdf();
  q.__log.length = 0;
  q.FS.writeFile('/in.pdf', bytes);
  let rc;
  try { rc = q.callMain([...args.pre, '/in.pdf', ...args.mid, '/out.pdf']); }
  catch (e) { rc = e?.status ?? 2; }
  // qpdf exit code 3 = success with warnings
  if (rc !== 0 && rc !== 3) {
    const msg = q.__log.join(' ').slice(0, 300);
    try { q.FS.unlink('/in.pdf'); } catch {}
    throw new Error(msg || `qpdf failed (${rc})`);
  }
  const out = q.FS.readFile('/out.pdf');
  q.FS.unlink('/in.pdf'); q.FS.unlink('/out.pdf');
  return out;
}

/** Remove encryption so pdf-lib can edit. */
export function decrypt(bytes, password = '') {
  return run(bytes, { pre: [`--password=${password}`, '--decrypt'], mid: [] });
}

/**
 * Apply (or remove) encryption for saving.
 * security: null to save unencrypted, or { user, owner, perms: { print, copy, edit, annotate } }
 */
export async function finalize(bytes, security, currentPassword = '') {
  const enc = isEncrypted(bytes);
  if (!security) return enc ? decrypt(bytes, currentPassword) : bytes;
  const user = security.user || '';
  const owner = security.owner || security.user || randomPassword();
  const p = security.perms || {};
  const yn = (v) => (v === false ? 'n' : 'y');
  const mid = ['--encrypt', user, owner, '256',
    `--print=${p.print === false ? 'none' : 'full'}`,
    `--extract=${yn(p.copy)}`,
    `--assemble=${yn(p.edit)}`, `--modify-other=${yn(p.edit)}`,
    `--annotate=${yn(p.annotate)}`, `--form=${yn(p.annotate)}`,
    '--'];
  return run(bytes, { pre: enc ? [`--password=${currentPassword}`] : [], mid });
}

function randomPassword() {
  const a = new Uint8Array(18); crypto.getRandomValues(a);
  return btoa(String.fromCharCode(...a));
}
