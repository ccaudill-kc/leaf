import pdfjsLib from './pdfjs-setup.js';
import {
  EventBus, PDFViewer, PDFLinkService, PDFFindController, ScrollMode, SpreadMode,
} from 'pdfjs-dist/web/pdf_viewer.mjs';
import * as ops from './pdfops.js';
import { hydrateIcons } from './icons.js';
import { idbGet, idbSet, idbDel } from './store.js';
import { createRegionTools } from './regiontools.js';
import * as secure from './secure.js';
import * as speech from './speech.js';
import * as versions from './versions.js';
import { recognizeCanvas } from './ocr.js';

const { AnnotationEditorType: ET, AnnotationEditorParamsType: PT, AnnotationMode } = pdfjsLib;
const $ = (s) => document.querySelector(s);
/** Page count honoring in-place moves/deletes (pdf.js PagesMapper). */
const pageCount = () => state.pdfDoc?.pagesMapper?.pagesNumber || state.pdfDoc?.numPages || 0;
// Running inside a sandboxed preview frame (e.g. a claude.ai artifact): no native pickers,
// no new windows, no printing; saves go through the host's download prompt.
const IN_FRAME = (() => { try { return window.top !== window; } catch { return true; } })();
const CAN_PICK = 'showOpenFilePicker' in window && !IN_FRAME;
const $$ = (s) => [...document.querySelectorAll(s)];

hydrateIcons();

// ---------------------------------------------------------------- state
const state = {
  bytes: null,          // bytes the viewer was loaded from
  pdfDoc: null,
  handle: null,         // FileSystemFileHandle (save in place)
  name: 'Untitled.pdf',
  docKey: null,         // stable key for bookmarks
  dirty: false,
  history: [], redo: [],
  editing: { hasSomethingToUndo: false, hasSomethingToRedo: false },
  uiManager: null,
  tool: 'select',
  colors: Object.assign({ highlight: '#FFD60A', underline: '#0A84FF', strike: '#E5484D', draw: '#1D1F1E', text: '#1D1F1E', shape: '#E5484D' }, JSON.parse(localStorage.getItem('leaf:colors') || '{}')),
  selected: new Set(),  // selected page indices (sidebar)
  anchor: null,
  sidebarMode: localStorage.getItem('leaf:sidebar') || 'thumbs',
  layout: localStorage.getItem('leaf:layout') || 'continuous',
  password: null,
  security: null,       // { user, owner, perms } applied on save; null = unprotected
  shapeKind: localStorage.getItem('leaf:shape') || 'rect',
  stroke: Number(localStorage.getItem('leaf:stroke') || 2),
  session: Math.random().toString(36).slice(2),
};

const COLORS = [
  ['Yellow', '#FFD60A'], ['Green', '#34C759'], ['Blue', '#0A84FF'],
  ['Pink', '#FF375F'], ['Purple', '#BF5AF2'], ['Orange', '#FF9F0A'],
  ['Red', '#E5484D'], ['Black', '#1D1F1E'], ['Gray', '#8E8E93'],
  ['White', '#FFFFFF'], ['Teal', '#30B0C7'], ['Brown', '#A2845E'],
];
const HIGHLIGHT_COLORS = 'yellow=#FFD60A,green=#34C759,blue=#0A84FF,pink=#FF375F,purple=#BF5AF2,orange=#FF9F0A';

// ---------------------------------------------------------------- viewer
const container = $('#viewerContainer');
const eventBus = new EventBus();
const linkService = new PDFLinkService({ eventBus, externalLinkTarget: 2 /* BLANK */ });
const findController = new PDFFindController({ eventBus, linkService });
const pdfViewer = new PDFViewer({
  container,
  eventBus,
  linkService,
  findController,
  annotationMode: AnnotationMode.ENABLE_FORMS,
  annotationEditorMode: ET.NONE,
  annotationEditorHighlightColors: HIGHLIGHT_COLORS,
  removePageBorders: true,
  supportsPinchToZoom: true,
});
linkService.setViewer(pdfViewer);

let editorUndoLock = false;
eventBus.on('annotationeditoruimanager', ({ uiManager }) => {
  state.uiManager = uiManager;
  // One undo timeline: mirror each pdf.js editor command into Leaf's history.
  const add = uiManager.addCommands.bind(uiManager);
  uiManager.addCommands = (params) => {
    add(params);
    if (editorUndoLock) return;
    const top = state.history.at(-1);
    const merges = params.overwriteIfSameType && !Number.isNaN(params.type ?? NaN) && top?.kind === 'editor' && top.type === params.type;
    if (!merges) state.history.push({ kind: 'editor', type: params.type ?? NaN });
    state.redo = [];
    updateUndoButtons();
  };
  applyToolParams();
});
// pdf.js asks the host app to switch modes (e.g. highlighting a selection from select mode)
eventBus.on('switchannotationeditormode', (evt) => {
  const { source, ...rest } = evt;
  pdfViewer.annotationEditorMode = rest;
});
eventBus.on('showannotationeditorui', ({ mode }) => {
  pdfViewer.annotationEditorMode = { mode };
});
eventBus.on('annotationeditormodechanged', ({ mode }) => {
  const tool = Object.entries(TOOL_MODE).find(([t, m]) => m === mode && (t === state.tool || mode !== ET.NONE))?.[0];
  if (tool && tool !== state.tool && !(state.tool === 'sign' && mode === ET.STAMP)) syncToolButtons(tool);
});
eventBus.on('editingstateschanged', ({ details }) => {
  state.editing = details;
  updateUndoButtons();
  scheduleNotesRefresh();
});
eventBus.on('pagechanging', ({ pageNumber }) => {
  updateSub();
  markCurrentThumb(pageNumber - 1);
});
eventBus.on('scalechanging', updateSub);
eventBus.on('updatefindmatchescount', ({ matchesCount }) => showFindCount(matchesCount));
eventBus.on('updatefindcontrolstate', ({ state: st, matchesCount }) => {
  if (st === 1 /* NOT_FOUND */) $('#searchCount').textContent = 'Not found';
  else showFindCount(matchesCount);
});

function showFindCount(m) {
  if (!m || !$('#search').value) { $('#searchCount').textContent = ''; return; }
  $('#searchCount').textContent = m.total ? `${m.current} of ${m.total}` : '';
}

// ---------------------------------------------------------------- loading
async function loadBytes(bytes, { name, handle, keepView = false, fresh = true } = {}) {
  const view = keepView && state.pdfDoc ? {
    scale: pdfViewer.currentScaleValue,
    top: container.scrollTop, left: container.scrollLeft,
  } : null;

  const task = pdfjsLib.getDocument({
    data: bytes.slice(),
    cMapUrl: 'cmaps/', cMapPacked: true,
    standardFontDataUrl: 'standard_fonts/',
    wasmUrl: 'wasm/', iccUrl: 'iccs/',
    password: state.password || undefined,
  });
  task.onPassword = async (update, reason) => {
    const pw = await askPassword(reason === 2);
    if (pw == null) { task.destroy(); return; }
    state.password = pw;
    update(pw);
  };
  let doc;
  try {
    doc = await task.promise;
  } catch (e) {
    if (e?.name === 'PasswordException' || String(e).includes('destroyed')) return false;
    console.error(e);
    toast('Couldn’t open this file. It may be damaged or not a PDF.');
    return false;
  }

  const old = state.pdfDoc;
  state.pdfDoc = doc;
  state.bytes = bytes;
  if (fresh) {
    state.handle = handle || null;
    state.name = name || 'Untitled.pdf';
    state.docKey = doc.fingerprints?.[0] || state.name;
    state.history = []; state.redo = [];
    state.selected.clear();
    state.security = null;
    if (secure.isEncrypted(bytes)) {
      const rawPerms = await doc.getPermissions().catch(() => null);
      const perms = rawPerms ? Array.from(rawPerms) : null;
      const F = pdfjsLib.PermissionFlag;
      const has = (f) => !perms || perms.includes(f);
      const restricted = perms && !(has(F.PRINT) && has(F.COPY) && has(F.MODIFY_ANNOTATIONS) && (has(F.ASSEMBLE) || has(F.MODIFY_CONTENTS)));
      state.security = {
        user: state.password || '', owner: null, inherited: true,
        perms: restricted ? { print: has(F.PRINT), copy: has(F.COPY), edit: has(F.ASSEMBLE) || has(F.MODIFY_CONTENTS), annotate: has(F.MODIFY_ANNOTATIONS) } : null,
      };
    }
  }
  doc.annotationStorage.onSetModified = () => setDirty(true);
  state.history = state.history.filter((e) => e.kind !== 'editor');
  state.redo = state.redo.filter((e) => e.kind !== 'editor');
  state.editing = { hasSomethingToUndo: false, hasSomethingToRedo: false };

  pdfViewer.setDocument(doc);
  linkService.setDocument(doc, null);
  document.body.classList.remove('no-doc');

  await new Promise((r) => eventBus.on('pagesinit', r, { once: true }));
  applyLayout(state.layout, false);
  if (view) {
    pdfViewer.currentScaleValue = view.scale;
    container.scrollTop = view.top; container.scrollLeft = view.left;
  } else {
    pdfViewer.currentScaleValue = 'auto';
  }
  if (old) (old.loadingTask?.destroy ? old.loadingTask.destroy() : old.destroy?.());

  setTitle();
  updateSub();
  if (fresh) recordVersion(bytes, 'opened').then(() => checkRecovery());
  setTool(state.tool === 'sign' || state.tool === 'image' ? 'select' : state.tool, true);
  if (!$('#sidebar').hidden) renderSidebar();
  updateUndoButtons();
  return true;
}

async function openFile(file, handle) {
  if (state.pdfDoc) {
    // Preview-style: one document per window.
    return openInNewWindow(handle, file);
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  state.password = null;
  await loadBytes(bytes, { name: file.name, handle });
  if (localStorage.getItem('leaf:sidebarOpen') === '1') toggleSidebar(true);
}

async function openInNewWindow(handle, file) {
  if (IN_FRAME) {
    // No extra windows in a preview frame: replace the current document instead.
    if (state.dirty && !(await confirmDlg('Replace this document?', 'Your unsaved changes will be lost.', 'Replace'))) return;
    const f = file || await handle.getFile();
    state.pdfDoc = null; state.password = null; setDirty(false);
    return openFile(f, handle);
  }
  const key = 'h' + Math.random().toString(36).slice(2);
  if (handle) await idbSet(key, { handle });
  else await idbSet(key, { file });
  window.open(`./?open=${key}`, '_blank');
}

async function pickAndOpen() {
  if (CAN_PICK) {
    try {
      const [h] = await window.showOpenFilePicker({
        types: [{ description: 'PDF documents', accept: { 'application/pdf': ['.pdf'] } }],
        excludeAcceptAllOption: false, multiple: false,
      });
      await openFile(await h.getFile(), h);
    } catch (e) { if (e.name !== 'AbortError') console.error(e); }
  } else {
    $('#filePick').click();
  }
}
$('#filePick').addEventListener('change', (e) => {
  const f = e.target.files[0]; e.target.value = '';
  if (f) openFile(f, null);
});

// Files opened from Explorer ("Open with Leaf") via the File Handling API
if ('launchQueue' in window) {
  window.launchQueue.setConsumer(async (params) => {
    const [first, ...rest] = params.files || [];
    if (first) await openFile(await first.getFile(), first);
    for (const h of rest) await openInNewWindow(h);
  });
}

// Files handed over from another window
(async () => {
  const key = new URLSearchParams(location.search).get('open');
  if (!key) return;
  history.replaceState(null, '', './');
  const rec = await idbGet(key);
  await idbDel(key);
  if (!rec) return;
  if (rec.file) return openFile(rec.file, null);
  const h = rec.handle;
  let perm = await h.queryPermission?.({ mode: 'read' });
  if (perm !== 'granted') {
    // Needs a click before the browser lets us read it again.
    const b = $('#btnOpenEmpty');
    b.textContent = `Open “${h.name}”`;
    b.onclick = async () => {
      if ((await h.requestPermission({ mode: 'read' })) === 'granted') {
        b.textContent = 'Choose File…'; b.onclick = pickAndOpen;
        openFile(await h.getFile(), h);
      }
    };
    return;
  }
  openFile(await h.getFile(), h);
})();

// ---------------------------------------------------------------- saving
async function currentBytes() {
  if (region?.pending && region.pending.kind !== 'crop') await region.commit();
  state.uiManager?.endCurrentEditing?.();
  return docBytes();
}

/** The document as it stands now: annotations, form values, and in-place page moves/deletes. */
async function docBytes() {
  const doc = state.pdfDoc;
  const m = doc.pagesMapper;
  if (m?.hasBeenAltered()) {
    // pdf.js writes the new page order (and remaps annotations + outline) but not form values.
    // Start the extraction synchronously so it captures the order at this exact moment.
    const { pageInfos, copyLevels } = m.getPageMappingForSaving();
    const pending = doc.extractPages(pageInfos, copyLevels);
    const formVals = await collectFormValues(doc);
    const out = await pending;
    return formVals.length ? ops.applyFormValues(out, formVals) : out;
  }
  if (doc.annotationStorage.size > 0) return doc.saveDocument();
  return doc.getData();
}

async function collectFormValues(doc) {
  const st = doc.annotationStorage;
  const map = st.serializable?.map;
  const keys = map ? [...map.keys()].filter((k) => /^\d+R\d*$/.test(k)) : [];
  const out = [];
  if (!keys.length) return out;
  const want = new Set(keys);
  for (let p = 1; p <= pageCount() && want.size; p++) {
    for (const a of await (await doc.getPage(p)).getAnnotations()) {
      if (!a.fieldName || !want.has(a.id)) continue;
      want.delete(a.id);
      const v = st.getRawValue(a.id)?.value;
      if (v === undefined) continue;
      const type = a.fieldType === 'Tx' ? 'text'
        : a.fieldType === 'Btn' ? (a.checkBox ? 'checkbox' : a.radioButton ? 'radiobutton' : 'button')
        : a.fieldType === 'Ch' ? 'combobox' : 'other';
      out.push({ name: a.fieldName, type, value: v, exportValue: a.buttonValue ?? a.exportValue });
    }
  }
  return out;
}

async function writeTo(handle, bytes) {
  const w = await handle.createWritable();
  await w.write(bytes);
  await w.close();
}

async function save({ as = false } = {}) {
  if (!state.pdfDoc) return;
  let bytes;
  try {
    bytes = await currentBytes();
    if (state.security || secure.isEncrypted(bytes)) bytes = await secure.finalize(bytes, state.security, state.password || '');
  } catch (e) {
    console.error(e); toast('Couldn’t prepare the file for saving.'); return;
  }
  try {
    if (!as && state.handle) {
      const perm = await state.handle.requestPermission({ mode: 'readwrite' });
      if (perm !== 'granted') throw new Error('denied');
      await writeTo(state.handle, bytes);
    } else if (CAN_PICK) {
      const h = await window.showSaveFilePicker({
        suggestedName: state.name,
        types: [{ description: 'PDF document', accept: { 'application/pdf': ['.pdf'] } }],
      });
      await writeTo(h, bytes);
      state.handle = h; state.name = h.name;
    } else {
      if (!(await download(bytes, state.name))) return;
    }
  } catch (e) {
    if (e.name === 'AbortError') return;
    console.error(e);
    toast('Save failed. Try Save As…');
    return;
  }
  state.pdfDoc.annotationStorage.resetModified();
  setDirty(false);
  recordVersion(bytes, 'saved');
  toast(state.security?.user ? 'Saved with password' : 'Saved');
}

async function download(bytes, name, type = 'application/pdf') {
  try {
    const dl = await window.claude?.use?.('downloads');
    if (dl) {
      try { await dl.save({ filename: name, data: new Blob([bytes], { type }) }); return true; }
      catch (e) { if (e?.code !== 'declined') toast('Couldn’t save the file here.'); return false; }
    }
  } catch { /* not in a Claude frame */ }
  const url = URL.createObjectURL(new Blob([bytes], { type }));
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
  return true;
}

async function saveBytesAs(bytes, suggestedName) {
  if (CAN_PICK) {
    try {
      const h = await window.showSaveFilePicker({
        suggestedName, types: [{ description: 'PDF document', accept: { 'application/pdf': ['.pdf'] } }],
      });
      await writeTo(h, bytes);
      toast(`Exported “${h.name}”`);
    } catch (e) { if (e.name !== 'AbortError') toast('Export failed.'); }
  } else if (await download(bytes, suggestedName)) toast('Exported');
}

window.addEventListener('beforeunload', (e) => {
  if (state.dirty) { e.preventDefault(); e.returnValue = ''; }
});

function setDirty(v) { state.dirty = v; setTitle(); $('#btnSave').classList.toggle('dirty', !!v); }
function setTitle() {
  const base = state.name.replace(/\.pdf$/i, '');
  $('#docTitle').innerHTML = '';
  $('#docTitle').append(state.pdfDoc ? base : 'Leaf');
  if (state.dirty) $('#docTitle').insertAdjacentHTML('beforeend', ' <span class="dirty">— Edited</span>');
  document.title = state.pdfDoc ? `${base}${state.dirty ? ' — Edited' : ''}` : 'Leaf';
}
function updateSub() {
  if (!state.pdfDoc) { $('#docSub').textContent = ''; return; }
  const n = pageCount();
  const cur = pdfViewer.currentPageNumber;
  const z = Math.round((pdfViewer.currentScale || 1) * 100);
  $('#docSub').textContent = `Page ${cur} of ${n} · ${z}%`;
}

// ---------------------------------------------------------------- structural edits (pdf-lib)
/** pdf-lib can't edit encrypted files; decrypt in memory (protection is re-applied on save). */
async function editableBytes(bytes) {
  if (!secure.isEncrypted(bytes)) return bytes;
  return secure.decrypt(bytes, state.password || '');
}

async function mutate(fn, msg) {
  if (!state.pdfDoc) return;
  let before, doc;
  try {
    before = await currentBytes();
    doc = await ops.loadForEdit(await editableBytes(before));
  } catch (e) {
    console.error(e);
    toast(secure.isEncrypted(before || new Uint8Array())
      ? 'Couldn’t unlock this PDF for editing.'
      : 'Couldn’t edit this PDF.');
    return;
  }
  let result;
  try { result = await fn(doc); } catch (e) { console.error(e); toast('That edit failed.'); return; }
  if (result === false) return;
  const after = await doc.save();
  // In-place move/delete steps are now baked into `before`; keep only snapshot steps.
  state.history = state.history.filter((e) => e instanceof Uint8Array);
  state.history.push(before); if (state.history.length > 30) state.history.shift();
  state.redo = [];
  await loadBytes(after, { keepView: true, fresh: false });
  setDirty(true);
  if (msg) toast(msg);
}

function editorStep(fn) {
  editorUndoLock = true;
  try { fn(); } finally { editorUndoLock = false; }
}
async function undoDoc() {
  const e = state.history.pop();
  if (!e) { if (state.editing.hasSomethingToUndo) editorStep(() => state.uiManager?.undo()); return; }
  if (e.kind === 'editor') {
    editorStep(() => state.uiManager?.undo());
    state.redo.push(e);
  } else if (e.kind === 'order') {
    finalizeDeletes();
    applyOrder(e.before);
    state.redo.push(e);
  } else if (e.kind === 'delete') {
    if (e.cancellable) {
      e.cancellable = false;
      state.pdfDoc.pagesMapper.cancelDelete();
      pagesEdited('cancelDelete', e.pages);
      state.redo.push(e);
    } else {
      const snap = await e.snapshot;
      state.redo.push(await currentBytes());
      await loadBytes(snap, { keepView: true, fresh: false });
    }
  } else {
    state.redo.push(await currentBytes());
    await loadBytes(e, { keepView: true, fresh: false });
  }
  setDirty(true);
  updateUndoButtons();
}
async function redoDoc() {
  const e = state.redo.pop();
  if (!e) { if (state.editing.hasSomethingToRedo) editorStep(() => state.uiManager?.redo()); return; }
  if (e.kind === 'editor') { editorStep(() => state.uiManager?.redo()); state.history.push(e); }
  else if (e.kind === 'order') { finalizeDeletes(); applyOrder(e.after); state.history.push(e); }
  else if (e.kind === 'delete') { const r = state.redo; deletePagesInPlace(e.pages.map((n) => n - 1)); state.redo = r; }
  else {
    state.history.push(await currentBytes());
    await loadBytes(e, { keepView: true, fresh: false });
  }
  setDirty(true);
  updateUndoButtons();
}

// ---------------------------------------------------------------- in-place page moves/deletes (no reload)
const currentIds = () => {
  const m = state.pdfDoc.pagesMapper.getMapping();
  return m ? Array.from(m) : Array.from({ length: pageCount() }, (_, i) => i + 1);
};
function pagesEdited(type, pageNumbers) {
  const evt = { source: pdfViewer, pagesMapper: state.pdfDoc.pagesMapper, type, pageNumbers, hasBeenCut: false };
  pdfViewer.onPagesEdited(evt);
  eventBus.dispatch('pagesedited', evt);
  // pdf.js caches pages by position; re-point every loaded page at its new position.
  pdfViewer._pages?.forEach((pv, i) => { if (pv.pdfPage) pv.pdfPage.pageNumber = i + 1; });
  if (type === 'cleanSavedData') return;
  remapAfterEdit(type);
  updateSub();
  setDirty(true);
}
/** Keep thumbnails (no re-render), selection and bookmarks in step with the new order. */
function remapAfterEdit(type) {
  const m = state.pdfDoc.pagesMapper;
  const n = pageCount();
  const prev = (i) => m.getPrevPageNumber(i + 1) - 1; // old index for new index i
  if (type === 'cancelDelete') {
    if (!$('#sidebar').hidden && state.sidebarMode === 'thumbs') renderThumbs();
    return;
  }
  const oldBm = new Set(bookmarks());
  const newBm = [], newSel = new Set();
  for (let i = 0; i < n; i++) {
    const o = prev(i);
    if (oldBm.has(o + 1)) newBm.push(i + 1);
    if (state.selected.has(o)) newSel.add(i);
  }
  localStorage.setItem(bmKey(), JSON.stringify(newBm));
  state.selected = newSel;
  const panel = $('#sbThumbs');
  const old = [...panel.querySelectorAll('.thumb')];
  if (!old.length) return;
  const frag = document.createDocumentFragment();
  for (let i = 0; i < n; i++) {
    const t = old[prev(i)];
    if (!t) continue;
    t.dataset.index = i;
    t.querySelector('.num').textContent = i + 1;
    t.querySelector('.bm')?.remove();
    if (newBm.includes(i + 1)) t.insertAdjacentHTML('beforeend', '<span class="bm" title="Bookmarked"></span>');
    t.classList.toggle('selected', newSel.has(i));
    frag.append(t);
  }
  panel.replaceChildren(frag);
  markCurrentThumb(pdfViewer.currentPageNumber - 1, false);
}
function finalizeDeletes() {
  let any = false;
  for (const e of state.history) if (e.kind === 'delete' && e.cancellable) { e.cancellable = false; any = true; }
  if (any) {
    state.pdfDoc.pagesMapper.cleanSavedData();
    pagesEdited('cleanSavedData', []);
  }
}
/** Move pages (0-based indices) so they sit before page `index` (0-based, current numbering). */
function movePagesInPlace(indices, index) {
  finalizeDeletes();
  const before = currentIds();
  const pageNumbers = [...indices].sort((a, b) => a - b).map((i) => i + 1);
  state.pdfDoc.pagesMapper.movePages(new Set(pageNumbers), pageNumbers, index);
  pagesEdited('move', pageNumbers);
  const after = currentIds();
  if (after.every((v, k) => v === before[k])) return false;
  state.history.push({ kind: 'order', before, after });
  state.redo = [];
  updateUndoButtons();
  return true;
}
/** Re-order to an exact id list using single-page moves (each is instant). */
function applyOrder(target) {
  const m = state.pdfDoc.pagesMapper;
  for (let i = 0; i < target.length; i++) {
    const cur = currentIds();
    if (cur[i] === target[i]) continue;
    const j = cur.indexOf(target[i], i);
    if (j < 0) continue;
    m.movePages(new Set([j + 1]), [j + 1], i);
    pagesEdited('move', [j + 1]);
  }
}
function deletePagesInPlace(indices) {
  finalizeDeletes();
  const pageNumbers = [...indices].sort((a, b) => a - b).map((i) => i + 1);
  // Snapshot for undo after later edits (taken now, without waiting, so it reflects this moment).
  const snapshot = docBytes();
  snapshot.catch(() => {});
  state.pdfDoc.pagesMapper.deletePages(pageNumbers);
  pagesEdited('delete', pageNumbers);
  state.history.push({ kind: 'delete', pages: pageNumbers, cancellable: true, snapshot });
  state.redo = [];
  updateUndoButtons();
}
function updateUndoButtons() {
  $('#btnUndo').disabled = !(state.editing.hasSomethingToUndo || state.history.length);
  $('#btnRedo').disabled = !(state.editing.hasSomethingToRedo || state.redo.length);
}

function targetPages() {
  if (state.selected.size && !$('#sidebar').hidden) return [...state.selected];
  return [pdfViewer.currentPageNumber - 1];
}

async function rotate(delta) {
  const pages = targetPages();
  await mutate((d) => ops.rotatePages(d, pages, delta));
}

async function deleteSelected() {
  const pages = [...state.selected];
  if (!pages.length) return;
  if (pages.length >= pageCount()) { toast('A PDF needs at least one page.'); return; }
  state.selected.clear();
  deletePagesInPlace(pages);
  toast(pages.length > 1 ? `Deleted ${pages.length} pages · Ctrl+Z to undo` : 'Page deleted · Ctrl+Z to undo');
}

/** Insert one or more PDFs at a page index as a single undoable step. */
async function insertFileAt(index, fileOrFiles) {
  const files = [].concat(fileOrFiles).filter(isPdfFile);
  if (!files.length) return;
  const sources = await Promise.all(files.map(async (f) => new Uint8Array(await f.arrayBuffer())));
  let n = 0;
  await mutate(async (d) => {
    for (const src of sources) n += await ops.insertFrom(d, src, index + n);
  }, null);
  if (n) {
    toast(`Inserted ${n} page${n > 1 ? 's' : ''} at page ${index + 1}`);
    pdfViewer.currentPageNumber = index + 1;
    state.selected = new Set([...Array(n).keys()].map((k) => index + k));
    updateSelectionClasses();
  }
}
const isPdfFile = (f) => f && (f.type === 'application/pdf' || /\.pdf$/i.test(f.name));

let insertIndex = 0;
function pickInsertFile(index) { insertIndex = index; $('#fileInsert').click(); }
$('#fileInsert').addEventListener('change', (e) => {
  const f = e.target.files[0]; e.target.value = '';
  if (f) insertFileAt(insertIndex, f);
});

async function extractSelected() {
  const pages = state.selected.size ? [...state.selected] : [pdfViewer.currentPageNumber - 1];
  const bytes = await ops.extractPages(await editableBytes(await currentBytes()), pages);
  const base = state.name.replace(/\.pdf$/i, '');
  const sorted = pages.sort((a, b) => a - b).map((i) => i + 1);
  const label = sorted.length === 1 ? `page ${sorted[0]}` : `pages ${sorted[0]}-${sorted.at(-1)}`;
  await saveBytesAs(bytes, `${base} (${label}).pdf`);
}

// ---------------------------------------------------------------- markup tools
const TOOL_MODE = {
  select: ET.NONE, highlight: ET.HIGHLIGHT, underline: ET.NONE, strike: ET.NONE,
  draw: ET.INK, text: ET.FREETEXT, image: ET.STAMP, sign: ET.STAMP,
  shape: ET.NONE, crop: ET.NONE,
};

function syncToolButtons(tool) {
  state.tool = tool;
  $$('#markupbar .mk[data-tool]').forEach((b) => b.classList.toggle('on', b.dataset.tool === tool));
  $('#btnSign').classList.toggle('on', tool === 'sign');
  document.body.className = document.body.className.replace(/\btool-\S+/g, '').trim();
  document.body.classList.add(`tool-${tool}`);
  $('#curSwatch').style.background = toolColor(tool);
  $$('#menuColor button').forEach((b) => b.classList.toggle('on', b.dataset.color === toolColor(tool)));
}

async function setTool(tool, silent = false) {
  if (!state.pdfDoc) return;
  if (region?.pending) { if (region.pending.kind === 'crop') region.cancel(); else await region.commit(); }
  syncToolButtons(tool);
  if (!silent && tool === 'crop') toast('Drag a rectangle, then click Crop');
  const mode = TOOL_MODE[tool];
  if (pdfViewer.annotationEditorMode !== mode) {
    // The switch is async (pages re-render their editor layers); wait for it to land.
    const switched = new Promise((r) => {
      const t = setTimeout(r, 1500);
      const on = (e) => { if (e.mode === mode) { clearTimeout(t); eventBus.off('annotationeditormodechanged', on); r(); } };
      eventBus.on('annotationeditormodechanged', on);
    });
    pdfViewer.annotationEditorMode = { mode };
    await switched;
  }
  applyToolParams();
  if (!silent && (tool === 'underline' || tool === 'strike')) {
    toast(`Select text to ${tool === 'strike' ? 'strike through' : 'underline'} it`);
  }
}

// Each tool remembers its own color, like Preview (yellow highlights, black pen).
const COLOR_TOOL = { select: 'highlight', highlight: 'highlight', underline: 'underline', strike: 'strike', draw: 'draw', text: 'text', image: 'draw', sign: 'draw', shape: 'shape', crop: 'shape' };
function toolColor(tool = state.tool) { return state.colors[COLOR_TOOL[tool] || 'highlight']; }

function applyToolParams() {
  const ui = state.uiManager;
  if (!ui || ui.hasSelection) return; // never recolor a selected annotation by accident
  ui.updateParams(PT.HIGHLIGHT_COLOR, state.colors.highlight);
  ui.updateParams(PT.INK_COLOR, state.colors.draw);
  ui.updateParams(PT.FREETEXT_COLOR, state.colors.text);
}

function setColor(c) {
  const key = COLOR_TOOL[state.tool] || 'highlight';
  state.colors[key] = c;
  localStorage.setItem('leaf:colors', JSON.stringify(state.colors));
  const ui = state.uiManager;
  if (ui?.hasSelection) {
    // Recolor whatever is selected, like Preview's color popover.
    ui.updateParams(PT.HIGHLIGHT_COLOR, c);
    ui.updateParams(PT.INK_COLOR, c);
    ui.updateParams(PT.FREETEXT_COLOR, c);
  } else applyToolParams();
  $('#curSwatch').style.background = c;
  $$('#menuColor button').forEach((b) => b.classList.toggle('on', b.dataset.color === c));
  if (region?.pending && key === 'shape') region.restyle(c);
}

function hexToRgb01(h) {
  const n = parseInt(h.slice(1), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255].map((v) => +v.toFixed(3));
}

/** Underline / strike the current text selection by writing a real PDF annotation. */
async function markSelection(kind) {
  const sel = document.getSelection();
  if (!sel || sel.isCollapsed || !state.uiManager) return false;
  const node = sel.anchorNode?.nodeType === 1 ? sel.anchorNode : sel.anchorNode?.parentElement;
  const textLayer = node?.closest?.('.textLayer');
  const pageDiv = node?.closest?.('.page');
  if (!textLayer || !pageDiv) return false;
  const boxes = state.uiManager.getSelectionBoxes(textLayer);
  if (!boxes?.length) return false;
  const pageIndex = Number(pageDiv.dataset.pageNumber) - 1;
  const text = sel.toString();
  sel.removeAllRanges();
  hideSelbar();
  const color = kind === 'StrikeOut' ? state.colors.strike : state.colors.underline;
  await mutate((d) => ops.addTextMarkup(d, pageIndex, kind, boxes, hexToRgb01(color), text));
  return true;
}

function highlightSelection() {
  const sel = document.getSelection();
  if (!sel || sel.isCollapsed || !state.uiManager) return;
  hideSelbar();
  const back = state.tool;
  state.uiManager.highlightSelection('floating_button');
  // Preview keeps you in text-selection after a quick highlight.
  if (back !== 'highlight') setTimeout(() => setTool(back, true), 350);
}

// Signatures --------------------------------------------------
const sigs = () => JSON.parse(localStorage.getItem('leaf:sigs') || '[]');
const setSigs = (a) => localStorage.setItem('leaf:sigs', JSON.stringify(a));

function renderSignMenu() {
  const m = $('#menuSign');
  m.innerHTML = '';
  const list = sigs();
  list.forEach((url, i) => {
    const b = document.createElement('button');
    b.className = 'sig-item';
    b.innerHTML = `<img alt="Signature ${i + 1}" src="${url}"><span class="x" title="Delete signature">✕</span>`;
    b.onclick = (e) => {
      if (e.target.classList.contains('x')) {
        e.stopPropagation(); const a = sigs(); a.splice(i, 1); setSigs(a); renderSignMenu(); return;
      }
      closeMenus(); placeSignature(url);
    };
    m.append(b);
  });
  if (list.length) m.insertAdjacentHTML('beforeend', '<hr>');
  const c = document.createElement('button');
  c.textContent = 'Create Signature…';
  c.onclick = () => { closeMenus(); openSignDialog(); };
  m.append(c);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function placeSignature(url) {
  await setTool('sign', true);
  const ui = state.uiManager;
  if (!ui) return;
  const pageIndex = pdfViewer.currentPageNumber - 1;
  const before = new Set(ui.getEditors(pageIndex));
  ui.updateParams(PT.CREATE, { bitmapUrl: url });
  // pdf.js sizes images by pixel count; shrink to a natural signature width (~28% of the page).
  for (let k = 0; k < 60; k++) {
    await sleep(50);
    const ed = [...ui.getEditors(pageIndex)].find((e) => !before.has(e) && e.editorType === 'stamp');
    if (!ed?.width) continue;
    const target = 0.28;
    if (ed.width > target) {
      const cx = ed.x + ed.width / 2, cy = ed.y + ed.height / 2;
      const f = target / ed.width;
      ed.width *= f; ed.height *= f;
      ed.x = cx - ed.width / 2; ed.y = cy - ed.height / 2;
      ed.setDims();
      ed.fixAndSetPosition?.();
    }
    break;
  }
  toast('Drag to move · drag a corner to resize');
}

let sigMode = 'draw';
function openSignDialog() {
  const dlg = $('#dlgSign');
  clearSigCanvas();
  $('#sigTyped').value = '';
  setSigMode('draw');
  dlg.showModal();
}
function setSigMode(m) {
  sigMode = m;
  $$('#dlgSign .seg button').forEach((b) => b.classList.toggle('on', b.dataset.sigmode === m));
  $('#sigDrawWrap').hidden = m !== 'draw';
  $('#sigTypeWrap').hidden = m !== 'type';
  if (m === 'type') $('#sigTyped').focus();
}
$$('#dlgSign .seg button').forEach((b) => (b.onclick = () => setSigMode(b.dataset.sigmode)));

const sigCanvas = $('#sigCanvas');
const sctx = sigCanvas.getContext('2d');
let sigInk = false;
function clearSigCanvas() { sctx.clearRect(0, 0, sigCanvas.width, sigCanvas.height); sigInk = false; }
(function wireSigPad() {
  let drawing = false, last = null;
  const pt = (e) => {
    const r = sigCanvas.getBoundingClientRect();
    return { x: (e.clientX - r.left) * (sigCanvas.width / r.width), y: (e.clientY - r.top) * (sigCanvas.height / r.height), p: e.pressure || 0.5 };
  };
  sigCanvas.addEventListener('pointerdown', (e) => { drawing = true; last = pt(e); sigCanvas.setPointerCapture(e.pointerId); });
  sigCanvas.addEventListener('pointermove', (e) => {
    if (!drawing) return;
    const p = pt(e);
    sctx.strokeStyle = '#111'; sctx.lineCap = 'round'; sctx.lineJoin = 'round';
    sctx.lineWidth = 3 + (e.pointerType === 'pen' ? p.p * 4 : 2.5);
    sctx.beginPath();
    sctx.moveTo(last.x, last.y);
    const mx = (last.x + p.x) / 2, my = (last.y + p.y) / 2;
    sctx.quadraticCurveTo(last.x, last.y, mx, my);
    sctx.lineTo(p.x, p.y);
    sctx.stroke();
    last = p; sigInk = true;
  });
  const end = () => { drawing = false; };
  sigCanvas.addEventListener('pointerup', end);
  sigCanvas.addEventListener('pointercancel', end);
})();
$('#sigClear').onclick = () => { clearSigCanvas(); $('#sigTyped').value = ''; };
$('#sigCancel').onclick = () => $('#dlgSign').close();
$('#sigDone').onclick = () => {
  let url = null;
  if (sigMode === 'draw') { if (sigInk) url = trimCanvas(sigCanvas); }
  else {
    const name = $('#sigTyped').value.trim();
    if (name) {
      const c = document.createElement('canvas'); c.width = 1200; c.height = 300;
      const x = c.getContext('2d');
      x.font = '120px "Segoe Script", "Lucida Handwriting", cursive';
      x.fillStyle = '#111'; x.textBaseline = 'middle';
      x.fillText(name, 30, 150);
      url = trimCanvas(c);
    }
  }
  if (!url) { toast('Sign first, or type your name'); return; }
  const a = sigs(); a.unshift(url); setSigs(a.slice(0, 6));
  $('#dlgSign').close();
  renderSignMenu();
  if (state.pdfDoc) placeSignature(url);
};

function trimCanvas(c) {
  const { width: w, height: h } = c;
  const d = c.getContext('2d').getImageData(0, 0, w, h).data;
  let x0 = w, y0 = h, x1 = 0, y1 = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (d[(y * w + x) * 4 + 3] > 8) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  }
  if (x1 <= x0) return null;
  const pad = 8;
  x0 = Math.max(0, x0 - pad); y0 = Math.max(0, y0 - pad); x1 = Math.min(w, x1 + pad); y1 = Math.min(h, y1 + pad);
  const o = document.createElement('canvas'); o.width = x1 - x0; o.height = y1 - y0;
  o.getContext('2d').drawImage(c, x0, y0, o.width, o.height, 0, 0, o.width, o.height);
  return o.toDataURL('image/png');
}

// ---------------------------------------------------------------- selection floating bar
const selbar = $('#selbar');
function hideSelbar() { selbar.hidden = true; }
document.addEventListener('selectionchange', () => {
  clearTimeout(selbar._t);
  selbar._t = setTimeout(() => {
    const sel = document.getSelection();
    if (!sel || sel.isCollapsed || !state.pdfDoc || state.tool === 'highlight') { hideSelbar(); return; }
    const node = sel.anchorNode?.nodeType === 1 ? sel.anchorNode : sel.anchorNode?.parentElement;
    if (!node?.closest?.('.textLayer')) { hideSelbar(); return; }
    if (state.tool === 'underline' || state.tool === 'strike') return; // handled on mouseup
    const r = sel.getRangeAt(0).getBoundingClientRect();
    selbar.hidden = false;
    const w = selbar.offsetWidth;
    selbar.style.left = `${Math.max(8, Math.min(innerWidth - w - 8, r.left + r.width / 2 - w / 2))}px`;
    selbar.style.top = `${Math.max(56, r.top - 40)}px`;
  }, 120);
});
container.addEventListener('pointerup', () => {
  if (state.tool !== 'underline' && state.tool !== 'strike') return;
  setTimeout(() => markSelection(state.tool === 'strike' ? 'StrikeOut' : 'Underline'), 30);
});
selbar.addEventListener('pointerdown', (e) => e.preventDefault()); // keep selection alive
selbar.addEventListener('click', async (e) => {
  const b = e.target.closest('button'); if (!b) return;
  const a = b.dataset.sel;
  if (a === 'highlight') highlightSelection();
  else if (a === 'underline') markSelection('Underline');
  else if (a === 'strike') markSelection('StrikeOut');
  else if (a === 'copy') { await navigator.clipboard.writeText(document.getSelection().toString()); hideSelbar(); toast('Copied'); }
});

// ---------------------------------------------------------------- layout & zoom
function applyLayout(l, persist = true) {
  state.layout = l;
  if (persist) localStorage.setItem('leaf:layout', l);
  if (state.pdfDoc) {
    pdfViewer.scrollMode = l === 'single' ? ScrollMode.PAGE : ScrollMode.VERTICAL;
    pdfViewer.spreadMode = l === 'two' ? SpreadMode.ODD : SpreadMode.NONE;
  }
  $$('[data-layout]').forEach((b) => b.classList.toggle('on', b.dataset.layout === l));
}
function zoom(steps, origin) {
  if (!state.pdfDoc) return;
  pdfViewer.updateScale({ steps, origin, drawingDelay: 200 });
}
container.addEventListener('wheel', (e) => {
  if (!e.ctrlKey) return;
  e.preventDefault();
  zoom(e.deltaY < 0 ? 1 : -1, [e.clientX, e.clientY]);
}, { passive: false });

// ---------------------------------------------------------------- sidebar
function toggleSidebar(force) {
  const sb = $('#sidebar');
  const show = force ?? sb.hidden;
  sb.hidden = !show;
  $('#btnSidebar').classList.toggle('on', show);
  localStorage.setItem('leaf:sidebarOpen', show ? '1' : '0');
  if (show) renderSidebar();
  // keep the document centered
  requestAnimationFrame(() => { if (state.pdfDoc) pdfViewer.update(); });
}
function setSidebarMode(m) {
  state.sidebarMode = m;
  localStorage.setItem('leaf:sidebar', m);
  $$('[data-sidebar]').forEach((b) => b.classList.toggle('on', b.dataset.sidebar === m));
  toggleSidebar(true);
}
function renderSidebar() {
  const m = state.sidebarMode;
  $('#sbThumbs').hidden = m !== 'thumbs';
  $('#sbToc').hidden = m !== 'toc';
  $('#sbNotes').hidden = m !== 'notes';
  $('#sbBookmarks').hidden = m !== 'bookmarks';
  $$('[data-sidebar]').forEach((b) => b.classList.toggle('on', b.dataset.sidebar === m));
  if (!state.pdfDoc) return;
  if (m === 'thumbs') renderThumbs();
  if (m === 'toc') renderToc();
  if (m === 'notes') renderNotes();
  if (m === 'bookmarks') renderBookmarks();
}

// Sidebar resize
(() => {
  const r = $('#sbResizer');
  const saved = localStorage.getItem('leaf:sbw');
  if (saved) document.documentElement.style.setProperty('--sidebar-w', saved);
  r.addEventListener('pointerdown', (e) => {
    r.setPointerCapture(e.pointerId);
    const move = (ev) => {
      const w = Math.max(140, Math.min(420, ev.clientX)) + 'px';
      document.documentElement.style.setProperty('--sidebar-w', w);
    };
    const up = () => {
      r.removeEventListener('pointermove', move);
      localStorage.setItem('leaf:sbw', getComputedStyle(document.documentElement).getPropertyValue('--sidebar-w'));
      if (state.sidebarMode === 'thumbs') renderThumbs();
      pdfViewer.update();
    };
    r.addEventListener('pointermove', move);
    r.addEventListener('pointerup', up, { once: true });
  });
})();

// Thumbnails -----------------------------------------------------
let thumbObserver = null;
let thumbGen = 0;
function renderThumbs() {
  const panel = $('#sbThumbs');
  const doc = state.pdfDoc;
  thumbObserver?.disconnect();
  const gen = ++thumbGen;
  panel.innerHTML = '';
  const maxW = Math.max(80, panel.clientWidth - 44);
  const marks = new Set(bookmarks());
  thumbObserver = new IntersectionObserver((entries) => {
    for (const en of entries) {
      if (!en.isIntersecting) continue;
      thumbObserver.unobserve(en.target);
      drawThumb(en.target, gen);
    }
  }, { root: panel, rootMargin: '300px 0px' });

  const frag = document.createDocumentFragment();
  for (let i = 0; i < pageCount(); i++) {
    const t = document.createElement('div');
    t.className = 'thumb';
    t.draggable = true;
    t.dataset.index = i;
    const c = document.createElement('canvas');
    c.className = 'tcanvas placeholder';
    c.style.width = `${maxW}px`; c.style.height = `${Math.round(maxW * 1.294)}px`;
    t.append(c);
    t.insertAdjacentHTML('beforeend', `<span class="num">${i + 1}</span>`);
    if (marks.has(i + 1)) t.insertAdjacentHTML('beforeend', '<span class="bm" title="Bookmarked"></span>');
    if (state.selected.has(i)) t.classList.add('selected');
    frag.append(t);
    thumbObserver.observe(t);
  }
  panel.append(frag);
  markCurrentThumb(pdfViewer.currentPageNumber - 1, false);
}

async function drawThumb(el, gen) {
  const i = Number(el.dataset.index);
  const doc = state.pdfDoc;
  if (!doc || gen !== thumbGen) return;
  const page = await doc.getPage(i + 1);
  if (gen !== thumbGen) return;
  const panel = $('#sbThumbs');
  const maxW = Math.max(80, panel.clientWidth - 44);
  const vp1 = page.getViewport({ scale: 1 });
  const scale = maxW / vp1.width;
  const dpr = Math.min(2, devicePixelRatio || 1);
  const vp = page.getViewport({ scale: scale * dpr });
  const c = el.querySelector('canvas');
  c.width = Math.round(vp.width); c.height = Math.round(vp.height);
  c.style.width = `${Math.round(vp.width / dpr)}px`; c.style.height = `${Math.round(vp.height / dpr)}px`;
  try {
    await page.render({
      canvasContext: c.getContext('2d'), canvas: c, viewport: vp,
      annotationMode: AnnotationMode.ENABLE_STORAGE,
    }).promise;
    c.classList.remove('placeholder');
  } catch { /* cancelled */ }
}

function refreshThumb(i) {
  const el = $(`#sbThumbs .thumb[data-index="${i}"]`);
  if (el && !$('#sidebar').hidden && state.sidebarMode === 'thumbs') drawThumb(el, thumbGen);
}

function markCurrentThumb(i, scroll = true) {
  $$('#sbThumbs .thumb.current').forEach((t) => t.classList.remove('current'));
  const el = $(`#sbThumbs .thumb[data-index="${i}"]`);
  if (!el) return;
  el.classList.add('current');
  if (scroll) el.scrollIntoView({ block: 'nearest' });
}

function updateSelectionClasses() {
  $$('#sbThumbs .thumb').forEach((t) => t.classList.toggle('selected', state.selected.has(Number(t.dataset.index))));
}

const thumbsPanel = $('#sbThumbs');
thumbsPanel.addEventListener('click', (e) => {
  const t = e.target.closest('.thumb'); if (!t) return;
  const i = Number(t.dataset.index);
  if (e.shiftKey && state.anchor != null) {
    const [a, b] = [Math.min(state.anchor, i), Math.max(state.anchor, i)];
    if (!e.ctrlKey) state.selected.clear();
    for (let k = a; k <= b; k++) state.selected.add(k);
  } else if (e.ctrlKey || e.metaKey) {
    state.selected.has(i) ? state.selected.delete(i) : state.selected.add(i);
    state.anchor = i;
  } else {
    state.selected = new Set([i]);
    state.anchor = i;
    pdfViewer.currentPageNumber = i + 1;
  }
  updateSelectionClasses();
  thumbsPanel.focus();
});
thumbsPanel.addEventListener('keydown', (e) => {
  if ((e.key === 'Delete' || e.key === 'Backspace') && state.selected.size) { e.preventDefault(); deleteSelected(); }
  if (e.key === 'a' && e.ctrlKey) {
    e.preventDefault();
    state.selected = new Set([...Array(pageCount()).keys()]);
    updateSelectionClasses();
  }
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    const n = Math.max(1, Math.min(pageCount(), pdfViewer.currentPageNumber + (e.key === 'ArrowDown' ? 1 : -1)));
    pdfViewer.currentPageNumber = n;
    state.selected = new Set([n - 1]); state.anchor = n - 1;
    updateSelectionClasses();
  }
});

// Drag to reorder, or drop a PDF from Explorer to insert
let dragFrom = null;
thumbsPanel.addEventListener('dragstart', (e) => {
  const t = e.target.closest('.thumb'); if (!t) return;
  const i = Number(t.dataset.index);
  if (!state.selected.has(i)) { state.selected = new Set([i]); updateSelectionClasses(); }
  dragFrom = [...state.selected].sort((a, b) => a - b);
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('application/x-leaf-pages', dragFrom.join(','));
  const dragging = dragFrom;
  requestAnimationFrame(() => dragging.forEach((k) => $(`#sbThumbs .thumb[data-index="${k}"]`)?.classList.add('dragging')));
});
thumbsPanel.addEventListener('dragend', () => {
  dragFrom = null;
  $$('#sbThumbs .thumb').forEach((t) => t.classList.remove('dragging', 'drop-before', 'drop-after'));
});
function dropTarget(e) {
  const thumbs = $$('#sbThumbs .thumb');
  for (const t of thumbs) {
    const r = t.getBoundingClientRect();
    if (e.clientY < r.top + r.height / 2) return { el: t, index: Number(t.dataset.index), before: true };
  }
  const last = thumbs.at(-1);
  return last ? { el: last, index: Number(last.dataset.index) + 1, before: false } : null;
}
thumbsPanel.addEventListener('dragover', (e) => {
  const isPages = e.dataTransfer.types.includes('application/x-leaf-pages');
  const isFile = e.dataTransfer.types.includes('Files');
  if (!isPages && !isFile) return;
  e.preventDefault(); e.stopPropagation();
  e.dataTransfer.dropEffect = isPages ? 'move' : 'copy';
  showDropLine(null);
  $$('#sbThumbs .thumb').forEach((t) => t.classList.remove('drop-before', 'drop-after'));
  const d = dropTarget(e);
  if (d) d.el.classList.add(d.before ? 'drop-before' : 'drop-after');
});
thumbsPanel.addEventListener('drop', async (e) => {
  e.preventDefault(); e.stopPropagation();
  const d = dropTarget(e);
  $$('#sbThumbs .thumb').forEach((t) => t.classList.remove('drop-before', 'drop-after'));
  if (!d) return;
  const pages = e.dataTransfer.getData('application/x-leaf-pages');
  if (pages) {
    const moving = pages.split(',').map(Number);
    state.selected = new Set(moving);
    movePagesInPlace(moving, d.index);
    return;
  }
  endDrag();
  const files = [...e.dataTransfer.files].filter(isPdfFile);
  if (files.length) insertFileAt(d.index, files);
});

// Thumbnail context menu
const thumbMenu = $('#thumbMenu');
thumbsPanel.addEventListener('contextmenu', (e) => {
  const t = e.target.closest('.thumb'); if (!t) return;
  e.preventDefault();
  const i = Number(t.dataset.index);
  if (!state.selected.has(i)) { state.selected = new Set([i]); state.anchor = i; updateSelectionClasses(); }
  closeMenus();
  thumbMenu.classList.add('open');
  const { innerWidth: W, innerHeight: H } = window;
  thumbMenu.style.left = `${Math.min(e.clientX, W - thumbMenu.offsetWidth - 8)}px`;
  thumbMenu.style.top = `${Math.min(e.clientY, H - thumbMenu.offsetHeight - 8)}px`;
});
thumbMenu.addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  closeMenus();
  const sel = [...state.selected];
  const last = Math.max(...sel);
  switch (b.dataset.pg) {
    case 'rotL': mutate((d) => ops.rotatePages(d, sel, -90)); break;
    case 'rotR': mutate((d) => ops.rotatePages(d, sel, 90)); break;
    case 'insertBlank': mutate((d) => ops.insertBlankAfter(d, last), 'Blank page added'); break;
    case 'insertFile': pickInsertFile(last + 1); break;
    case 'extract': extractSelected(); break;
    case 'delete': deleteSelected(); break;
    case 'resetCrop': mutate((d) => ops.cropPages(d, sel, null), 'Crop removed'); break;
  }
});

// Table of contents -----------------------------------------------
async function renderToc() {
  const panel = $('#sbToc');
  const outline = await state.pdfDoc.getOutline();
  panel.innerHTML = '';
  if (!outline?.length) { panel.innerHTML = '<div class="sb-empty">This document has no table of contents.</div>'; return; }
  const build = (items, parent, depth) => {
    for (const it of items) {
      const node = document.createElement('div');
      node.className = 'toc-node' + (depth === 0 && items.length < 12 ? ' open' : '');
      const row = document.createElement('div'); row.className = 'toc-row';
      const tw = document.createElement('button'); tw.className = 'twisty' + (it.items?.length ? '' : ' leaf');
      tw.onclick = () => node.classList.toggle('open');
      const b = document.createElement('button'); b.className = 'toc-item';
      b.textContent = it.title;
      if (it.bold) b.style.fontWeight = 600;
      if (it.italic) b.style.fontStyle = 'italic';
      b.onclick = () => {
        $$('#sbToc .toc-item.active').forEach((x) => x.classList.remove('active'));
        b.classList.add('active');
        if (it.dest) linkService.goToDestination(it.dest);
        else if (it.url) window.open(it.url, '_blank', 'noopener');
      };
      row.append(tw, b); node.append(row);
      if (it.items?.length) {
        const ch = document.createElement('div'); ch.className = 'toc-children';
        build(it.items, ch, depth + 1); node.append(ch);
      }
      parent.append(node);
    }
  };
  build(outline, panel, 0);
}

// Highlights & notes ------------------------------------------------
const NOTE_TYPES = { Highlight: 'Highlight', Underline: 'Underline', StrikeOut: 'Strikethrough', FreeText: 'Text', Text: 'Note', Ink: 'Drawing', Stamp: 'Image / Signature', Square: 'Shape', Circle: 'Shape', Line: 'Line' };
let notesTimer = null;
function scheduleNotesRefresh() {
  clearTimeout(notesTimer);
  notesTimer = setTimeout(() => {
    if (!$('#sidebar').hidden && state.sidebarMode === 'notes') renderNotes();
    if (!$('#sidebar').hidden && state.sidebarMode === 'thumbs') refreshThumb(pdfViewer.currentPageNumber - 1);
  }, 600);
}
function colorCss(c) {
  if (!c || c.length < 3) return '#FFD60A';
  return `rgb(${c[0]},${c[1]},${c[2]})`;
}
async function renderNotes() {
  const panel = $('#sbNotes');
  const doc = state.pdfDoc;
  const gen = ++thumbGen; // reuse as a cheap cancel token
  const out = [];
  for (let p = 1; p <= pageCount(); p++) {
    const page = await doc.getPage(p);
    const annots = (await page.getAnnotations()).filter((a) => NOTE_TYPES[a.subtype]);
    let text = null;
    for (const a of annots) {
      let label = a.contentsObj?.str || '';
      if (!label && (a.subtype === 'Highlight' || a.subtype === 'Underline' || a.subtype === 'StrikeOut')) {
        text ||= await page.getTextContent();
        label = textUnder(text, a);
      }
      out.push({ page: p, type: NOTE_TYPES[a.subtype], text: label, color: colorCss(a.color) });
    }
    // Unsaved annotations still being edited
    if (state.uiManager) {
      for (const ed of state.uiManager.getEditors(p - 1)) {
        if (ed.isEmpty?.()) continue;
        const t = { highlight: 'Highlight', ink: 'Drawing', freetext: 'Text', stamp: 'Image / Signature' }[ed.editorType];
        if (!t || ed.annotationElementId) continue;
        out.push({ page: p, type: t, text: ed.editorType === 'freetext' ? (ed.div?.innerText || '') : '', color: ed.color || '#FFD60A', unsaved: true });
      }
    }
    if (gen !== thumbGen) return;
  }
  panel.innerHTML = '';
  if (!out.length) { panel.innerHTML = '<div class="sb-empty">No highlights or notes yet.<br>Select text and choose Highlight.</div>'; return; }
  let lastPage = 0;
  for (const n of out) {
    if (n.page !== lastPage) { panel.insertAdjacentHTML('beforeend', `<div class="sb-group">Page ${n.page}</div>`); lastPage = n.page; }
    const b = document.createElement('button');
    b.className = 'sb-note';
    b.innerHTML = '<span class="dot"></span><span><div class="txt"></div><div class="meta"></div></span>';
    b.querySelector('.dot').style.background = n.color;
    b.querySelector('.txt').textContent = n.text || n.type;
    b.querySelector('.meta').textContent = n.text ? n.type + (n.unsaved ? ' · unsaved' : '') : (n.unsaved ? 'unsaved' : '');
    b.onclick = () => { pdfViewer.currentPageNumber = n.page; };
    panel.append(b);
  }
}
function textUnder(tc, a) {
  const qp = a.quadPoints;
  const boxes = [];
  if (qp?.length) {
    for (let i = 0; i + 7 < qp.length; i += 8) {
      const xs = [qp[i], qp[i + 2], qp[i + 4], qp[i + 6]], ys = [qp[i + 1], qp[i + 3], qp[i + 5], qp[i + 7]];
      boxes.push([Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]);
    }
  } else boxes.push(a.rect);
  const parts = [];
  for (const it of tc.items) {
    if (!it.str?.trim() || !it.width) continue;
    const ix = it.transform[4], iy = it.transform[5], h = it.height || 8;
    const cy = iy + h / 2;
    for (const [x0, y0, x1, y1] of boxes) {
      if (cy < y0 - 2 || cy > y1 + 2) continue;
      const ox0 = Math.max(x0, ix), ox1 = Math.min(x1, ix + it.width);
      if (ox1 <= ox0) continue;
      // Text items are often whole lines; take the characters under the box.
      const n = it.str.length;
      const a = Math.max(0, Math.round(((ox0 - ix) / it.width) * n));
      const b = Math.min(n, Math.round(((ox1 - ix) / it.width) * n));
      parts.push(it.str.slice(a, b));
    }
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

// Bookmarks ---------------------------------------------------------
const bmKey = () => `leaf:bm:${state.docKey}`;
const bookmarks = () => JSON.parse(localStorage.getItem(bmKey()) || '[]');
function toggleBookmark() {
  if (!state.pdfDoc) return;
  const p = pdfViewer.currentPageNumber;
  let b = bookmarks();
  const had = b.includes(p);
  b = had ? b.filter((x) => x !== p) : [...b, p].sort((x, y) => x - y);
  localStorage.setItem(bmKey(), JSON.stringify(b));
  toast(had ? `Removed bookmark on page ${p}` : `Bookmarked page ${p}`);
  if (!$('#sidebar').hidden) renderSidebar();
}
function renderBookmarks() {
  const panel = $('#sbBookmarks');
  const b = bookmarks();
  panel.innerHTML = '';
  if (!b.length) { panel.innerHTML = '<div class="sb-empty">No bookmarks.<br>Press Ctrl+D to bookmark the current page.</div>'; return; }
  for (const p of b) {
    const row = document.createElement('button');
    row.className = 'sb-bm';
    row.innerHTML = `<span>Page ${p}</span><span class="rm" title="Remove">✕</span>`;
    row.onclick = (e) => {
      if (e.target.classList.contains('rm')) {
        localStorage.setItem(bmKey(), JSON.stringify(bookmarks().filter((x) => x !== p)));
        renderBookmarks(); return;
      }
      pdfViewer.currentPageNumber = p;
    };
    panel.append(row);
  }
}

// ---------------------------------------------------------------- search
const search = $('#search');
let lastQuery = '';
function find(again, previous = false) {
  const q = search.value;
  if (!state.pdfDoc) return;
  if (!q) { eventBus.dispatch('findbarclose', { source: null }); $('#searchCount').textContent = ''; return; }
  eventBus.dispatch('find', {
    source: null, type: again && q === lastQuery ? 'again' : '', query: q,
    caseSensitive: false, entireWord: false, highlightAll: true, findPrevious: previous, matchDiacritics: false,
  });
  lastQuery = q;
}
search.addEventListener('input', () => find(false));
search.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); find(true, e.shiftKey); }
  if (e.key === 'Escape') { search.value = ''; find(false); container.focus(); }
});

// ---------------------------------------------------------------- printing
async function printDoc() {
  if (!state.pdfDoc) return;
  if (IN_FRAME) { toast('Printing works in the installed app, not in this preview.'); return; }
  const bytes = await currentBytes();
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
  const f = document.createElement('iframe');
  f.style.cssText = 'position:fixed;width:0;height:0;border:0;right:0;bottom:0';
  f.src = url;
  document.body.append(f);
  f.onload = () => {
    try { f.contentWindow.focus(); f.contentWindow.print(); }
    catch { window.open(url, '_blank'); }
    setTimeout(() => { f.remove(); URL.revokeObjectURL(url); }, 60000);
  };
}

// ---------------------------------------------------------------- menus & buttons
function closeMenus() { $$('.menu.open').forEach((m) => m.classList.remove('open')); }
function toggleMenu(btn, menu) {
  const open = menu.classList.contains('open');
  closeMenus();
  if (!open) menu.classList.add('open');
}
document.addEventListener('pointerdown', (e) => {
  if (!e.target.closest('.menu, .menu-wrap')) closeMenus();
});

$('#btnView').onclick = (e) => toggleMenu(e.currentTarget, $('#menuView'));
$('#btnFit').onclick = (e) => toggleMenu(e.currentTarget, $('#menuZoom'));
$('#btnMore').onclick = (e) => toggleMenu(e.currentTarget, $('#menuMore'));
$('#btnColor').onclick = (e) => toggleMenu(e.currentTarget, $('#menuColor'));
$('#btnStroke').onclick = (e) => toggleMenu(e.currentTarget, $('#menuStroke'));
$('#btnSign').onclick = (e) => { renderSignMenu(); toggleMenu(e.currentTarget, $('#menuSign')); };

$('#menuView').onclick = (e) => {
  const b = e.target.closest('button'); if (!b) return;
  closeMenus();
  if (b.dataset.sidebar) setSidebarMode(b.dataset.sidebar);
  if (b.dataset.layout) applyLayout(b.dataset.layout);
};
$('#menuZoom').onclick = (e) => {
  const b = e.target.closest('button'); if (!b) return;
  closeMenus();
  pdfViewer.currentScaleValue = b.dataset.zoom;
};
$('#menuMore').onclick = (e) => {
  const b = e.target.closest('button'); if (!b) return;
  closeMenus();
  ({
    undo: undoDoc,
    redo: redoDoc,
    open: pickAndOpen,
    save: () => save(),
    saveAs: () => save({ as: true }),
    insertFile: () => pickInsertFile(state.pdfDoc ? pdfViewer.currentPageNumber : 0),
    extract: extractSelected,
    bookmark: toggleBookmark,
    print: printDoc,
    shortcuts: () => $('#dlgShortcuts').showModal(),
    exportImage: openExportDialog,
    ocr: openOcrDialog,
    encrypt: openEncryptDialog,
    versions: openVersions,
    speak: toggleSpeaking,
  })[b.dataset.act]?.();
};
$('#menuStroke').onclick = (e) => {
  const b = e.target.closest('button'); if (!b) return;
  closeMenus();
  const ui = state.uiManager; if (!ui) return;
  if (b.dataset.stroke) {
    ui.updateParams(PT.INK_THICKNESS, Number(b.dataset.stroke));
    state.stroke = Number(b.dataset.stroke);
    localStorage.setItem('leaf:stroke', state.stroke);
    region?.restyle(null, strokePx());
  }
  if (b.dataset.fsize) ui.updateParams(PT.FREETEXT_SIZE, Number(b.dataset.fsize));
};
function syncSwatch() {
  $('#curSwatch').style.background = toolColor();
  $$('#menuColor button').forEach((b) => b.classList.toggle('on', b.dataset.color === toolColor()));
}
(function buildSwatches() {
  const m = $('#menuColor');
  for (const [name, hex] of COLORS) {
    const b = document.createElement('button');
    b.title = name; b.dataset.color = hex; b.style.background = hex;
    b.onclick = () => { setColor(hex); closeMenus(); };
    m.append(b);
  }
  syncSwatch();
})();

$('#btnSidebar').onclick = () => toggleSidebar();
$('#btnSave').onclick = (e) => save({ as: e.shiftKey });
$('#btnZoomIn').onclick = () => zoom(1);
$('#btnZoomOut').onclick = () => zoom(-1);
$('#btnRotate').onclick = () => rotate(-90);
$('#btnOpenEmpty').onclick = pickAndOpen;
$('#btnMarkup').onclick = () => toggleMarkup();
$('#btnUndo').onclick = undoDoc;
$('#btnRedo').onclick = redoDoc;
$$('#markupbar .mk[data-tool]').forEach((b) => (b.onclick = () => {
  const t = b.dataset.tool;
  if (t === 'image') { setTool('image', true).then(() => state.uiManager?.updateParams(PT.CREATE, null)); return; }
  setTool(state.tool === t ? 'select' : t);
}));

function toggleMarkup(force) {
  const bar = $('#markupbar');
  const show = force ?? bar.hidden;
  bar.hidden = !show;
  $('#btnMarkup').classList.toggle('on', show);
  if (!show) setTool('select', true);
  localStorage.setItem('leaf:markup', show ? '1' : '0');
}
if (localStorage.getItem('leaf:markup') === '1') toggleMarkup(true);

// ---------------------------------------------------------------- dialogs
function askPassword(retry) {
  return new Promise((resolve) => {
    const d = $('#dlgPassword');
    $('#pwMsg').textContent = retry ? 'That password didn’t work. Try again.' : 'This PDF is protected. Enter the password to open it.';
    $('#pwInput').value = '';
    d.showModal();
    const done = (v) => { d.close(); $('#pwOk').onclick = $('#pwCancel').onclick = null; resolve(v); };
    $('#pwOk').onclick = () => done($('#pwInput').value);
    $('#pwCancel').onclick = () => done(null);
    $('#pwInput').onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); done($('#pwInput').value); } };
  });
}

function confirmDlg(title, msg, ok = 'OK') {
  return new Promise((resolve) => {
    const d = $('#dlgConfirm');
    $('#cfTitle').textContent = title; $('#cfMsg').textContent = msg; $('#cfOk').textContent = ok;
    const done = (v) => { d.close(); resolve(v); };
    $('#cfOk').onclick = () => done(true);
    $('#cfCancel').onclick = () => done(false);
    d.showModal();
  });
}

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2200);
}

// ---------------------------------------------------------------- drag & drop
// No document open: dropping a PDF opens it.
// Document open: dropping a PDF onto a page inserts its pages there
// (top half of a page = before it, bottom half = after it).
let dragDepth = 0;
const isFileDrag = (e) => e.dataTransfer?.types?.includes('Files');
const dropLine = document.createElement('div');
dropLine.id = 'dropLine';
dropLine.innerHTML = '<span></span>';
document.body.append(dropLine);

/** Where in the document a drop at (x, y) would insert: { index, lineY, left, width } */
function docDropTarget(x, y) {
  const pages = $$('#viewer .page');
  if (!pages.length) return null;
  let best = null, bestDist = Infinity;
  for (const p of pages) {
    const r = p.getBoundingClientRect();
    if (r.bottom < 0 || r.top > innerHeight) continue;
    const dy = y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0;
    const dx = x < r.left ? r.left - x : x > r.right ? x - r.right : 0;
    const dist = dy * 4 + dx; // prefer the page you're vertically over
    if (dist < bestDist) { bestDist = dist; best = { p, r }; }
  }
  if (!best) return null;
  const { p, r } = best;
  const pageIndex = Number(p.dataset.pageNumber) - 1;
  const before = y < r.top + r.height / 2;
  return {
    index: before ? pageIndex : pageIndex + 1,
    lineY: before ? r.top - 9 : r.bottom + 9,
    left: r.left, width: r.width,
  };
}
function showDropLine(t) {
  if (!t) { dropLine.classList.remove('show'); return; }
  const area = $('#docArea').getBoundingClientRect();
  const y = Math.max(area.top + 16, Math.min(area.bottom - 18, t.lineY));
  dropLine.style.top = `${y}px`;
  dropLine.style.left = `${t.left}px`;
  dropLine.style.width = `${t.width}px`;
  const n = pageCount();
  dropLine.firstChild.textContent = t.index === 0 ? 'Insert at beginning'
    : t.index >= n ? 'Insert at end' : `Insert after page ${t.index}`;
  dropLine.classList.add('show');
}
const endDrag = () => { dragDepth = 0; document.body.classList.remove('dragging', 'dragging-insert'); showDropLine(null); };

window.addEventListener('dragenter', (e) => {
  if (!isFileDrag(e)) return;
  dragDepth++;
  document.body.classList.add(state.pdfDoc ? 'dragging-insert' : 'dragging');
});
window.addEventListener('dragleave', (e) => { if (isFileDrag(e) && --dragDepth <= 0) endDrag(); });
window.addEventListener('dragover', (e) => {
  if (!isFileDrag(e)) return;
  e.preventDefault();
  if (!state.pdfDoc) return;
  const overDoc = e.target.closest?.('#docArea');
  e.dataTransfer.dropEffect = overDoc ? 'copy' : 'none';
  showDropLine(overDoc ? docDropTarget(e.clientX, e.clientY) : null);
});
window.addEventListener('drop', async (e) => {
  if (!isFileDrag(e)) return;
  e.preventDefault();
  const files = [...e.dataTransfer.files].filter(isPdfFile);
  const items = [...e.dataTransfer.items].filter((i) => i.kind === 'file');
  const handlePromises = items.map((i) => i.getAsFileSystemHandle?.() ?? Promise.resolve(null));
  const target = state.pdfDoc && e.target.closest?.('#docArea') ? docDropTarget(e.clientX, e.clientY) : null;
  endDrag();
  if (!files.length) { toast('Only PDF files can be dropped here.'); return; }
  if (state.pdfDoc) {
    if (target) await insertFileAt(target.index, files);
    return;
  }
  // Nothing open yet: open the first file here, any others in their own windows.
  const handles = await Promise.all(handlePromises);
  const pdfHandles = handles.filter((h) => h?.kind === 'file' && /\.pdf$/i.test(h.name));
  const [first, ...rest] = files;
  await openFile(first, pdfHandles.find((h) => h.name === first.name) || null);
  for (const f of rest) await openInNewWindow(pdfHandles.find((h) => h.name === f.name) || null, f);
});
window.addEventListener('dragend', endDrag);

// ---------------------------------------------------------------- keyboard
document.addEventListener('keydown', (e) => {
  const inField = e.target.closest?.('input, textarea, [contenteditable="true"]');
  const ctrl = e.ctrlKey || e.metaKey;
  const k = e.key.toLowerCase();
  if (ctrl && k === 'o') { e.preventDefault(); pickAndOpen(); return; }
  if (!state.pdfDoc) return;
  if (ctrl && k === 's') { e.preventDefault(); save({ as: e.shiftKey }); return; }
  if (ctrl && k === 'p') { e.preventDefault(); printDoc(); return; }
  if (ctrl && k === 'f') { e.preventDefault(); search.focus(); search.select(); return; }
  if (ctrl && (k === '=' || k === '+')) { e.preventDefault(); zoom(1); return; }
  if (ctrl && k === '-') { e.preventDefault(); zoom(-1); return; }
  if (ctrl && k === '0') { e.preventDefault(); pdfViewer.currentScaleValue = '1'; return; }
  if (ctrl && e.altKey && k === 's') { e.preventDefault(); toggleSidebar(); return; }
  if (ctrl && e.shiftKey && k === 'a') { e.preventDefault(); toggleMarkup(); return; }
  if (ctrl && e.shiftKey && k === 'h') { e.preventDefault(); highlightSelection(); return; }
  if (ctrl && e.shiftKey && k === 'u') { e.preventDefault(); markSelection('Underline'); return; }
  if (ctrl && e.shiftKey && k === 'x') { e.preventDefault(); markSelection('StrikeOut'); return; }
  if (ctrl && k === 'd') { e.preventDefault(); toggleBookmark(); return; }
  if (ctrl && e.shiftKey && e.code === 'Space') { e.preventDefault(); toggleSpeaking(); return; }
  if (ctrl && k === 'l' && !inField) { e.preventDefault(); rotate(-90); return; }
  if (ctrl && k === 'r' && !inField) { e.preventDefault(); rotate(90); return; }
  if (inField) return;
  if (ctrl && k === 'z' && !e.shiftKey) { e.preventDefault(); e.stopPropagation(); undoDoc(); return; }
  if (ctrl && (k === 'y' || (k === 'z' && e.shiftKey))) { e.preventDefault(); e.stopPropagation(); redoDoc(); return; }
  if (region?.pending && (e.key === 'Enter' || e.key === 'Escape')) {
    e.preventDefault();
    if (region.pending.kind === 'crop' && e.key === 'Escape') region.cancel(); else if (region.pending.kind !== 'crop') region.commit();
    return;
  }
  if (region?.pending && (e.key === 'Delete' || e.key === 'Backspace') && region.pending.kind !== 'crop') { e.preventDefault(); region.remove(); return; }
  if (e.key === 'Escape' && state.tool !== 'select') { setTool('select', true); }
}, true);

// ================================================================ PHASE 2

// ---------------------------------------------------------------- shapes & crop
function strokePx() {
  return state.stroke * (pdfViewer.currentScale || 1) * (96 / 72);
}
/** normalized page-div point -> PDF user space */
function toPdf(pageIndex, [nx, ny]) {
  const vp = pdfViewer.getPageView(pageIndex).viewport;
  return vp.convertToPdfPoint(nx * vp.width, ny * vp.height);
}
var region = createRegionTools({
  container, eventBus,
  getTool: () => state.tool,
  getShapeKind: () => state.shapeKind,
  getColor: () => state.colors.shape,
  getStrokePx: strokePx,
  onCommitShape: async (page, shape, color) => {
    const pdfShape = { kind: shape.kind, a: toPdf(page, shape.a), b: toPdf(page, shape.b) };
    await mutate((d) => ops.addShape(d, page, pdfShape, hexToRgb01(color), state.stroke));
  },
  onCrop: async (page, [x0, y0, x1, y1]) => {
    const a = toPdf(page, [x0, y0]), b = toPdf(page, [x1, y1]);
    const rect = [a[0], a[1], b[0], b[1]];
    const pages = state.selected.has(page) && state.selected.size > 1 && !$('#sidebar').hidden ? [...state.selected] : [page];
    await mutate((d) => ops.cropPages(d, pages, rect), pages.length > 1 ? `Cropped ${pages.length} pages` : 'Page cropped');
    setTool('select', true);
  },
});

function syncShapeMenu() {
  $$('#menuShapes [data-shape]').forEach((b) => b.classList.toggle('on', b.dataset.shape === state.shapeKind));
}
$('#btnShapes').onclick = (e) => { syncShapeMenu(); toggleMenu(e.currentTarget, $('#menuShapes')); };
$('#menuShapes').onclick = (e) => {
  const b = e.target.closest('[data-shape]'); if (!b) return;
  closeMenus();
  state.shapeKind = b.dataset.shape;
  localStorage.setItem('leaf:shape', state.shapeKind);
  setTool('shape', true);
};
const _syncTool = syncToolButtons;
syncToolButtons = (tool) => { _syncTool(tool); $('#btnShapes').classList.toggle('on', tool === 'shape'); };

// ---------------------------------------------------------------- segmented controls
function segValue(id) { return $(`#${id} .on`)?.dataset.v; }
$$('dialog .seg[id]').forEach((seg) => seg.addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  seg.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
  seg.dispatchEvent(new Event('change'));
}));
function pageSet(which) {
  if (which === 'all') return [...Array(pageCount()).keys()];
  if (which === 'selected' && state.selected.size) return [...state.selected].sort((a, b) => a - b);
  return [pdfViewer.currentPageNumber - 1];
}

// ---------------------------------------------------------------- export as image
function openExportDialog() {
  if (!state.pdfDoc) return;
  const hasSel = state.selected.size > 0;
  $('#exPages [data-v="selected"]').disabled = !hasSel;
  updateExportNote();
  $('#dlgExport').showModal();
}
function updateExportNote() {
  const n = pageSet(segValue('exPages')).length;
  $('#exNote').textContent = n > 1
    ? (CAN_PICK ? `${n} pages — you'll choose a folder and each page is saved as its own file.` : `${n} pages — each page downloads as its own file.`)
    : '';
}
$('#exPages').addEventListener('change', updateExportNote);
$('#exCancel').onclick = () => $('#dlgExport').close();
$('#exOk').onclick = async () => {
  const fmt = segValue('exFormat'), dpi = Number(segValue('exDpi')), pages = pageSet(segValue('exPages'));
  $('#dlgExport').close();
  const ext = fmt === 'jpeg' ? 'jpg' : 'png', mime = `image/${fmt}`;
  const base = state.name.replace(/\.pdf$/i, '');
  let dir = null;
  if (pages.length > 1 && CAN_PICK && 'showDirectoryPicker' in window) {
    try { dir = await window.showDirectoryPicker({ mode: 'readwrite' }); } catch (e) { if (e.name === 'AbortError') return; }
  }
  let done = 0;
  for (const i of pages) {
    toast(`Exporting page ${i + 1}…`);
    const blob = await renderPageImage(i, dpi, mime);
    const name = pages.length > 1 || pageCount() > 1 ? `${base} - page ${i + 1}.${ext}` : `${base}.${ext}`;
    if (dir) {
      const fh = await dir.getFileHandle(name, { create: true });
      await writeTo(fh, blob);
    } else if (pages.length === 1 && CAN_PICK) {
      try {
        const h = await window.showSaveFilePicker({ suggestedName: name, types: [{ description: fmt.toUpperCase(), accept: { [mime]: [`.${ext}`] } }] });
        await writeTo(h, blob);
      } catch (e) { if (e.name === 'AbortError') return; throw e; }
    } else if (!(await download(blob, name, mime))) return;
    done++;
  }
  toast(done > 1 ? `Exported ${done} images` : 'Exported image');
};
async function renderPageImage(i, dpi, mime) {
  const page = await state.pdfDoc.getPage(i + 1);
  const vp = page.getViewport({ scale: dpi / 72 });
  const c = document.createElement('canvas');
  c.width = Math.round(vp.width); c.height = Math.round(vp.height);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  await page.render({ canvasContext: ctx, canvas: c, viewport: vp, intent: 'print', annotationMode: AnnotationMode.ENABLE_STORAGE, background: '#ffffff' }).promise;
  return new Promise((r) => c.toBlob(r, mime, 0.92));
}

// ---------------------------------------------------------------- password & permissions
function openEncryptDialog() {
  if (!state.pdfDoc) return;
  const sec = state.security;
  $('#encOpen').checked = !!sec?.user;
  $('#encPerms').checked = !!sec?.perms;
  $('#encUser').value = $('#encUser2').value = sec?.user || '';
  $('#encOwner').value = $('#encOwner2').value = sec?.owner || '';
  const p = sec?.perms || {};
  $('#pPrint').checked = p.print !== false; $('#pCopy').checked = p.copy !== false;
  $('#pEdit').checked = p.edit !== false; $('#pAnnot').checked = p.annotate !== false;
  $('#encStatus').textContent = sec
    ? (sec.inherited ? 'This document is protected. Changes here apply when you save.' : 'Protection will be applied when you save.')
    : 'Protection is applied when you save. Anyone opening the file will need the password.';
  $('#encRemove').hidden = !sec;
  $('#encErr').textContent = '';
  syncEncFields();
  $('#dlgEncrypt').showModal();
}
function syncEncFields() {
  $('#encOpenFields').classList.toggle('off', !$('#encOpen').checked);
  $('#encPermFields').classList.toggle('off', !$('#encPerms').checked);
}
$('#encOpen').onchange = syncEncFields;
$('#encPerms').onchange = syncEncFields;
$('#encCancel').onclick = () => $('#dlgEncrypt').close();
$('#encRemove').onclick = () => {
  state.security = null;
  setDirty(true);
  $('#dlgEncrypt').close();
  toast('Protection will be removed when you save');
  updateSub();
};
$('#encOk').onclick = () => {
  const err = (m) => { $('#encErr').textContent = m; };
  const open = $('#encOpen').checked, perms = $('#encPerms').checked;
  if (!open && !perms) { $('#encRemove').click(); return; }
  const user = $('#encUser').value, owner = $('#encOwner').value;
  if (open) {
    if (!user) return err('Enter a password to open the document.');
    if (user !== $('#encUser2').value) return err('The open passwords don’t match.');
  }
  if (perms) {
    if (!owner) return err('Enter a permissions password.');
    if (owner !== $('#encOwner2').value) return err('The permissions passwords don’t match.');
    if (open && owner === user) return err('Use a different password for permissions than for opening.');
  }
  state.security = {
    user: open ? user : '',
    owner: perms ? owner : null,
    perms: perms ? { print: $('#pPrint').checked, copy: $('#pCopy').checked, edit: $('#pEdit').checked, annotate: $('#pAnnot').checked } : null,
  };
  setDirty(true);
  $('#dlgEncrypt').close();
  toast('Protection will be applied when you save');
  updateSub();
};
const _updateSub = updateSub;
updateSub = () => {
  _updateSub();
  if (state.pdfDoc && state.security) $('#docSub').textContent += state.security.user ? ' · Password protected' : ' · Restricted';
};

// ---------------------------------------------------------------- OCR
let ocrCancel = false, ocrRunning = false;
function openOcrDialog() {
  if (!state.pdfDoc) return;
  $('#ocrPages [data-v="selected"]').disabled = !state.selected.size;
  $('#ocrProgress').hidden = true;
  $('#ocrOk').disabled = false;
  $('#dlgOcr').showModal();
}
$('#ocrCancel').onclick = () => { if (ocrRunning) ocrCancel = true; else $('#dlgOcr').close(); };
$('#dlgOcr').addEventListener('cancel', (e) => { if (ocrRunning) { e.preventDefault(); ocrCancel = true; } });
$('#ocrOk').onclick = async () => {
  const pages = pageSet(segValue('ocrPages'));
  const skip = $('#ocrSkip').checked;
  ocrCancel = false; ocrRunning = true;
  $('#ocrOk').disabled = true;
  $('#ocrProgress').hidden = false;
  const bar = $('#ocrBar'), msg = $('#ocrMsg');
  const results = new Map();
  try {
    let k = 0;
    for (const i of pages) {
      if (ocrCancel) break;
      k++;
      const page = await state.pdfDoc.getPage(i + 1);
      if (skip) {
        const tc = await page.getTextContent();
        if (tc.items.map((t) => t.str).join('').replace(/\s/g, '').length > 20) { bar.style.width = `${(k / pages.length) * 100}%`; continue; }
      }
      msg.textContent = `Reading page ${i + 1} (${k} of ${pages.length})…`;
      const base = page.getViewport({ scale: 1, rotation: 0 });
      const scale = Math.min(300 / 72, 3400 / Math.max(base.width, base.height));
      const vp = page.getViewport({ scale, rotation: 0 });
      const c = document.createElement('canvas');
      c.width = Math.round(vp.width); c.height = Math.round(vp.height);
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
      await page.render({ canvasContext: ctx, canvas: c, viewport: vp, intent: 'print' }).promise;
      const words = await recognizeCanvas(c, (m) => {
        if (m.status === 'recognizing text') bar.style.width = `${((k - 1 + m.progress) / pages.length) * 100}%`;
        else if (/loading|initializ/i.test(m.status)) msg.textContent = 'Loading the text-recognition engine (first time only)…';
      });
      const pdfWords = words.map((w) => {
        const [ax, ay] = vp.convertToPdfPoint(w.x0, w.y1);
        const [bx, by] = vp.convertToPdfPoint(w.x1, w.y0);
        return { text: w.text, x0: Math.min(ax, bx), x1: Math.max(ax, bx), y0: Math.min(ay, by), y1: Math.max(ay, by) };
      });
      results.set(i, pdfWords);
      bar.style.width = `${(k / pages.length) * 100}%`;
    }
    const total = [...results.values()].reduce((n, w) => n + w.length, 0);
    if (total) {
      msg.textContent = 'Adding text to the document…';
      await mutate(async (d) => { for (const [i, w] of results) await ops.addOcrText(d, i, w); });
    }
    $('#dlgOcr').close();
    toast(ocrCancel ? 'Text recognition stopped'
      : total ? `Recognized ${total} words on ${results.size} page${results.size === 1 ? '' : 's'}`
      : 'No new text found (pages may already have text)');
  } catch (e) {
    console.error(e);
    msg.textContent = 'Text recognition failed. Check your connection the first time it loads, then try again.';
  } finally {
    ocrRunning = false;
    $('#ocrOk').disabled = false;
  }
};

// ---------------------------------------------------------------- read aloud
async function* pageTexts(start) {
  for (let p = start; p <= pageCount(); p++) {
    const tc = await (await state.pdfDoc.getPage(p)).getTextContent();
    let text = '';
    for (const it of tc.items) text += it.str + (it.hasEOL ? '\n' : '');
    yield { pageNumber: p, text };
  }
}
async function toggleSpeaking() {
  if (!state.pdfDoc) return;
  if (speech.isSpeaking()) { speech.stopSpeaking(); return; }
  const sel = document.getSelection()?.toString().trim();
  const source = sel
    ? (async function* () { yield { pageNumber: pdfViewer.currentPageNumber, text: sel }; })()
    : pageTexts(pdfViewer.currentPageNumber);
  $('#speakbar').hidden = false;
  $('#miSpeak').firstChild.textContent = 'Stop Speaking';
  try {
    await speech.speak(source, {
      onPage: (p) => {
        $('#speakMsg').textContent = sel ? 'Speaking selection' : `Speaking page ${p}`;
        if (!sel && pdfViewer.currentPageNumber !== p) pdfViewer.currentPageNumber = p;
      },
      onEnd: () => { $('#speakbar').hidden = true; $('#miSpeak').firstChild.textContent = 'Start Speaking'; },
    });
  } catch {
    $('#speakbar').hidden = true;
    toast('Speech isn’t available in this browser.');
  }
}
$('#speakStop').onclick = () => speech.stopSpeaking();

// ---------------------------------------------------------------- version history
async function recordVersion(bytes, kind) {
  try { await versions.addVersion(state.name, bytes, kind, state.session); } catch (e) { console.warn('version', e); }
}
// Autosave a recovery copy every minute while there are unsaved changes.
let lastAutosaveAt = 0;
setInterval(async () => {
  if (!state.pdfDoc || !state.dirty || document.hidden) return;
  if (Date.now() - lastAutosaveAt < 55000) return;
  if (region?.pending || state.uiManager?.isEditing) return;
  lastAutosaveAt = Date.now();
  try {
    await recordVersion(await docBytes(), 'autosave');
  } catch { /* best effort */ }
}, 15000);

async function checkRecovery() {
  const list = await versions.listVersions(state.name).catch(() => []);
  const latest = list[0];
  // An autosave from another (closed) session newer than the last save/open = unsaved work was lost.
  const lastFile = list.find((v) => v.kind !== 'autosave');
  const auto = list.find((v) => v.kind === 'autosave' && v.session !== state.session);
  if (!auto || (lastFile && auto.t < lastFile.t && lastFile.session !== state.session)) return;
  if (latest !== auto && list.indexOf(auto) > 1) return;
  showNotice(`Unsaved changes from ${fmtWhen(auto.t)} were found.`, 'Restore', () => restoreVersion(auto));
}

function fmtWhen(t) {
  const d = new Date(t), now = new Date();
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (d.toDateString() === now.toDateString()) return `Today ${time}`;
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return `Yesterday ${time}`;
  return `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${time}`;
}
const KIND_LABEL = { opened: 'Opened', saved: 'Saved', autosave: 'Unsaved changes (autosaved)' };
async function openVersions() {
  if (!state.pdfDoc) return;
  const list = await versions.listVersions(state.name);
  const box = $('#verList');
  box.innerHTML = '';
  if (!list.length) box.innerHTML = '<div class="sb-empty">No earlier versions yet. Versions are kept each time you open or save.</div>';
  for (const v of list) {
    const row = document.createElement('div');
    row.className = 'ver';
    row.innerHTML = '<div class="grow"><div class="when"></div><div class="meta"></div></div><button>Restore</button>';
    row.querySelector('.when').textContent = fmtWhen(v.t);
    row.querySelector('.meta').textContent = `${KIND_LABEL[v.kind] || v.kind} · ${(v.size / 1024 / 1024).toFixed(v.size > 1e6 ? 1 : 2)} MB`;
    row.querySelector('button').onclick = () => { $('#dlgVersions').close(); restoreVersion(v); };
    box.append(row);
  }
  $('#dlgVersions').showModal();
}
async function restoreVersion(v) {
  hideNotice();
  const bytes = new Uint8Array(await v.blob.arrayBuffer());
  state.history.push(await currentBytes());
  state.redo = [];
  const ok = await loadBytes(bytes, { keepView: false, fresh: false });
  if (ok) { setDirty(true); toast(`Restored version from ${fmtWhen(v.t)} — Save to keep it`); }
}
$('#verClose').onclick = () => $('#dlgVersions').close();
$('#verClear').onclick = async () => {
  if (!(await confirmDlg('Delete version history?', `All saved versions of “${state.name}” on this computer will be removed. The file itself isn’t affected.`, 'Delete'))) return;
  await versions.clearVersions(state.name);
  $('#dlgVersions').close();
  toast('Version history deleted');
};

function showNotice(msg, actLabel, act) {
  $('#noticeMsg').textContent = msg;
  $('#noticeAct').textContent = actLabel;
  $('#noticeAct').onclick = act;
  $('#notice').hidden = false;
}
function hideNotice() { $('#notice').hidden = true; }
$('#noticeClose').onclick = hideNotice;

// ---------------------------------------------------------------- boot
applyLayout(state.layout, false);
$$('[data-sidebar]').forEach((b) => b.classList.toggle('on', b.dataset.sidebar === state.sidebarMode));
setTitle();
updateUndoButtons();
if ('serviceWorker' in navigator && location.protocol === 'https:' && !IN_FRAME) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}
// Expose for automated tests
window.__leaf = { collectFormValues, docBytes, movePagesInPlace, region, secure, versions, renderPageImage, toPdf, state, pdfViewer, eventBus, mutate, ops, loadBytes, save, setTool, currentBytes, markSelection, toggleSidebar, setSidebarMode };
