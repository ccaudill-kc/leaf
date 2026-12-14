// Drag-to-draw tools on top of pages: shapes (rect, oval, line, arrow) and the crop rectangle.
// A drawn shape stays "pending" (movable, resizable) until it is committed into the PDF.

const SVGNS = 'http://www.w3.org/2000/svg';

export function createRegionTools(opts) {
  const { container, eventBus, getTool, getShapeKind, getColor, getStrokePx, onCommitShape, onCrop, onChange } = opts;
  let pending = null; // { kind, page, a:[nx,ny], b:[nx,ny], el }
  let drag = null;

  const pageDiv = (i) => container.querySelector(`.page[data-page-number="${i + 1}"]`);
  const norm = (div, e) => {
    const r = div.getBoundingClientRect();
    return [Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), Math.min(1, Math.max(0, (e.clientY - r.top) / r.height))];
  };
  const pct = (v) => `${(v * 100).toFixed(3)}%`;

  function build(p) {
    const el = document.createElement('div');
    el.className = `leaf-region ${p.kind === 'crop' ? 'crop' : 'shape'}`;
    const svg = document.createElementNS(SVGNS, 'svg');
    svg.setAttribute('class', 'leaf-region-svg');
    el.append(svg);
    for (const h of ['a', 'b', 'c', 'd']) {
      const d = document.createElement('div');
      d.className = `leaf-handle h-${h}`;
      d.dataset.h = h;
      el.append(d);
    }
    if (p.kind === 'crop') {
      const bar = document.createElement('div');
      bar.className = 'leaf-cropbar';
      bar.innerHTML = '<button data-c="cancel">Cancel</button><button data-c="crop" class="primary">Crop</button>';
      bar.addEventListener('pointerdown', (e) => e.stopPropagation());
      bar.addEventListener('click', (e) => {
        const b = e.target.closest('button'); if (!b) return;
        const cur = pending; clear();
        if (b.dataset.c === 'crop' && cur) onCrop(cur.page, rectOf(cur));
      });
      el.append(bar);
    }
    el.addEventListener('pointerdown', (e) => startMove(e));
    return el;
  }

  function rectOf(p) {
    return [Math.min(p.a[0], p.b[0]), Math.min(p.a[1], p.b[1]), Math.max(p.a[0], p.b[0]), Math.max(p.a[1], p.b[1])];
  }

  function render(p) {
    const div = pageDiv(p.page);
    if (!div) return;
    if (!p.el) p.el = build(p);
    if (p.el.parentElement !== div) div.append(p.el);
    const svg = p.el.firstChild;
    svg.innerHTML = '';
    const color = p.kind === 'crop' ? 'var(--accent)' : p.color;
    const sw = p.kind === 'crop' ? 1.5 : p.strokePx;
    const [x0, y0, x1, y1] = rectOf(p);
    let shape;
    if (p.kind === 'rect' || p.kind === 'crop') {
      shape = document.createElementNS(SVGNS, 'rect');
      shape.setAttribute('x', pct(x0)); shape.setAttribute('y', pct(y0));
      shape.setAttribute('width', pct(x1 - x0)); shape.setAttribute('height', pct(y1 - y0));
    } else if (p.kind === 'oval') {
      shape = document.createElementNS(SVGNS, 'ellipse');
      shape.setAttribute('cx', pct((x0 + x1) / 2)); shape.setAttribute('cy', pct((y0 + y1) / 2));
      shape.setAttribute('rx', pct((x1 - x0) / 2)); shape.setAttribute('ry', pct((y1 - y0) / 2));
    } else {
      shape = document.createElementNS(SVGNS, 'line');
      shape.setAttribute('x1', pct(p.a[0])); shape.setAttribute('y1', pct(p.a[1]));
      shape.setAttribute('x2', pct(p.b[0])); shape.setAttribute('y2', pct(p.b[1]));
      if (p.kind === 'arrow') {
        const W = div.clientWidth, H = div.clientHeight;
        const ax = p.a[0] * W, ay = p.a[1] * H, bx = p.b[0] * W, by = p.b[1] * H;
        const ang = Math.atan2(by - ay, bx - ax), len = Math.max(8, sw * 4.5), s = 0.48;
        const head = document.createElementNS(SVGNS, 'polyline');
        head.setAttribute('points', `${bx - len * Math.cos(ang - s)},${by - len * Math.sin(ang - s)} ${bx},${by} ${bx - len * Math.cos(ang + s)},${by - len * Math.sin(ang + s)}`);
        style(head, color, sw);
        svg.append(head);
      }
    }
    style(shape, color, sw, p.kind === 'crop');
    svg.prepend(shape);
    if (p.kind !== 'crop' && p.kind !== 'rect' && p.kind !== 'oval') {
      // fat invisible hit line so a thin line is easy to grab
      const hit = shape.cloneNode();
      hit.setAttribute('class', 'hit'); hit.setAttribute('stroke', 'transparent'); hit.setAttribute('stroke-width', 14);
      svg.append(hit);
    }
    // handles
    const isLine = p.kind === 'line' || p.kind === 'arrow';
    const pts = isLine
      ? { a: p.a, b: p.b }
      : { a: [x0, y0], b: [x1, y1], c: [x1, y0], d: [x0, y1] };
    for (const h of p.el.querySelectorAll('.leaf-handle')) {
      const pt = pts[h.dataset.h];
      h.hidden = !pt;
      if (pt) { h.style.left = pct(pt[0]); h.style.top = pct(pt[1]); }
    }
    p.el.style.setProperty('--x0', pct(x0)); p.el.style.setProperty('--y0', pct(y0));
    p.el.style.setProperty('--x1', pct(1 - x1)); p.el.style.setProperty('--y1', pct(1 - y1));
  }
  function style(el, color, sw, dashed) {
    el.setAttribute('fill', dashed ? 'none' : 'none');
    el.setAttribute('stroke', color);
    el.setAttribute('stroke-width', sw);
    el.setAttribute('stroke-linecap', 'round');
    el.setAttribute('stroke-linejoin', 'round');
    if (dashed) el.setAttribute('stroke-dasharray', '6 4');
  }

  function clear() {
    pending?.el?.remove();
    pending = null;
    onChange?.(null);
  }

  async function commit() {
    const p = pending;
    if (!p || p.kind === 'crop') { if (p) clear(); return; }
    pending = null;
    p.el?.remove();
    onChange?.(null);
    const big = Math.abs(p.a[0] - p.b[0]) + Math.abs(p.a[1] - p.b[1]) > 0.004;
    if (big) await onCommitShape(p.page, { kind: p.kind, a: p.a, b: p.b }, p.color);
  }

  // ---- drawing a new region
  container.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const tool = getTool();
    if (pending?.el?.contains(e.target)) return; // the overlay handles its own drags
    if (pending) { if (pending.kind === 'crop') clear(); else commit(); }
    if (tool !== 'shape' && tool !== 'crop') return;
    const div = e.target.closest('.page');
    if (!div) return;
    e.preventDefault(); e.stopPropagation();
    const page = Number(div.dataset.pageNumber) - 1;
    const start = norm(div, e);
    const kind = tool === 'crop' ? 'crop' : getShapeKind();
    const p = { kind, page, a: start, b: start, color: getColor(), strokePx: getStrokePx() };
    pending = p;
    render(p);
    drag = { mode: 'new', div, shift: e.shiftKey };
    container.setPointerCapture(e.pointerId);
  }, true);

  function startMove(e) {
    if (e.button !== 0 || !pending) return;
    e.preventDefault(); e.stopPropagation();
    const div = pageDiv(pending.page);
    const h = e.target.closest('.leaf-handle')?.dataset.h;
    drag = { mode: h ? 'handle' : 'move', h, div, origin: norm(div, e), a0: [...pending.a], b0: [...pending.b] };
    if (h && !(pending.kind === 'line' || pending.kind === 'arrow')) {
      // normalize so a/b are opposite corners and the grabbed corner is b
      const [x0, y0, x1, y1] = rectOf(pending);
      const corners = { a: [x0, y0], b: [x1, y1], c: [x1, y0], d: [x0, y1] };
      const opp = { a: 'b', b: 'a', c: 'd', d: 'c' };
      pending.a = corners[opp[h]]; pending.b = corners[h];
      drag.h = 'b';
    }
    container.setPointerCapture(e.pointerId);
  }

  container.addEventListener('pointermove', (e) => {
    if (!drag || !pending) return;
    const pt = norm(drag.div, e);
    if (drag.mode === 'new' || drag.mode === 'handle') {
      const key = drag.mode === 'new' ? 'b' : drag.h;
      let q = pt;
      if (e.shiftKey) q = constrain(pending, key, q, drag.div);
      pending[key] = q;
    } else {
      let dx = pt[0] - drag.origin[0], dy = pt[1] - drag.origin[1];
      const xs = [drag.a0[0], drag.b0[0]], ys = [drag.a0[1], drag.b0[1]];
      dx = Math.max(-Math.min(...xs), Math.min(1 - Math.max(...xs), dx));
      dy = Math.max(-Math.min(...ys), Math.min(1 - Math.max(...ys), dy));
      pending.a = [drag.a0[0] + dx, drag.a0[1] + dy];
      pending.b = [drag.b0[0] + dx, drag.b0[1] + dy];
    }
    render(pending);
  });

  function constrain(p, key, q, div) {
    const other = key === 'a' ? p.b : p.a;
    const W = div.clientWidth, H = div.clientHeight;
    let dx = (q[0] - other[0]) * W, dy = (q[1] - other[1]) * H;
    if (p.kind === 'line' || p.kind === 'arrow') {
      const ang = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
      const len = Math.hypot(dx, dy);
      dx = Math.cos(ang) * len; dy = Math.sin(ang) * len;
    } else {
      const s = Math.max(Math.abs(dx), Math.abs(dy));
      dx = Math.sign(dx || 1) * s; dy = Math.sign(dy || 1) * s;
    }
    return [other[0] + dx / W, other[1] + dy / H];
  }

  const endDrag = () => {
    if (!drag) return;
    const wasNew = drag.mode === 'new';
    drag = null;
    if (!pending) return;
    const tiny = Math.abs(pending.a[0] - pending.b[0]) + Math.abs(pending.a[1] - pending.b[1]) < 0.01;
    if (wasNew && tiny) { clear(); return; }
    onChange?.(pending);
  };
  container.addEventListener('pointerup', endDrag);
  container.addEventListener('pointercancel', endDrag);

  // pdf.js rebuilds page contents on zoom; put the overlay back.
  eventBus.on('pagerendered', ({ pageNumber }) => { if (pending && pending.page === pageNumber - 1) render(pending); });
  eventBus.on('scalechanging', () => { if (pending) setTimeout(() => render(pending), 0); });

  return {
    get pending() { return pending; },
    commit,
    cancel: clear,
    remove() { if (pending && pending.kind !== 'crop') clear(); },
    restyle(color, strokePx) {
      if (!pending || pending.kind === 'crop') return;
      if (color) pending.color = color;
      if (strokePx) pending.strokePx = strokePx;
      render(pending);
    },
  };
}
