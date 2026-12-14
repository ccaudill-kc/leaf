// Version history kept in this browser (IndexedDB). Keyed by file name.
import { idbGet, idbSet } from './store.js';

const MAX_SAVED = 15;
const key = (name) => `ver:${name}`;

async function hash(bytes) {
  const d = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(d).slice(0, 12)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function listVersions(name) {
  return (await idbGet(key(name))) || [];
}

/**
 * kind: 'opened' | 'saved' | 'autosave'. Autosaves replace the previous autosave of the same session.
 */
export async function addVersion(name, bytes, kind, session) {
  const h = await hash(bytes);
  let list = await listVersions(name);
  if (list[0]?.hash === h) return false; // identical to newest
  if (kind === 'autosave') list = list.filter((v) => !(v.kind === 'autosave' && v.session === session));
  list.unshift({ t: Date.now(), kind, session, hash: h, size: bytes.length, blob: new Blob([bytes], { type: 'application/pdf' }) });
  // keep the newest MAX_SAVED, plus never more than ~150 MB per file
  let total = 0;
  list = list.filter((v, i) => { total += v.size; return i < MAX_SAVED && total < 150e6; });
  await idbSet(key(name), list);
  return true;
}

export async function clearVersions(name) { await idbSet(key(name), []); }
