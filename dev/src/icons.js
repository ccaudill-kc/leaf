// Stroke icons, 24x24 grid, drawn to sit next to Segoe UI.
const P = {
  sidebar: '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="M9 4.5v15"/><path d="M5.6 8h1.4M5.6 11h1.4M5.6 14h1.4"/>',
  view: '<rect x="4" y="4" width="7" height="7" rx="1.5"/><rect x="13" y="4" width="7" height="7" rx="1.5"/><rect x="4" y="13" width="7" height="7" rx="1.5"/><rect x="13" y="13" width="7" height="7" rx="1.5"/>',
  zoomIn: '<circle cx="10.5" cy="10.5" r="6"/><path d="M15 15l5 5M8 10.5h5M10.5 8v5"/>',
  zoomOut: '<circle cx="10.5" cy="10.5" r="6"/><path d="M15 15l5 5M8 10.5h5"/>',
  fit: '<path d="M4 9V5.5A1.5 1.5 0 0 1 5.5 4H9M15 4h3.5A1.5 1.5 0 0 1 20 5.5V9M20 15v3.5a1.5 1.5 0 0 1-1.5 1.5H15M9 20H5.5A1.5 1.5 0 0 1 4 18.5V15"/>',
  rotate: '<path d="M4.5 9.5A7.5 7.5 0 1 1 6 16"/><path d="M4 4.5v5h5"/>',
  markup: '<circle cx="12" cy="12" r="8.5"/><path d="M8.5 15.5l1-3.2 5.3-5.3a1.4 1.4 0 0 1 2 2l-5.3 5.3z"/>',
  more: '<circle cx="6" cy="12" r="1.3" fill="currentColor"/><circle cx="12" cy="12" r="1.3" fill="currentColor"/><circle cx="18" cy="12" r="1.3" fill="currentColor"/>',
  search: '<circle cx="10.5" cy="10.5" r="6"/><path d="M15 15l5 5"/>',
  cursor: '<path d="M9 4h6M9 20h6M12 4v16"/>',
  highlight: '<path d="M4 20h16" stroke-width="3" stroke="#f5c518"/><path d="M7 16l1.5-4.5L15 5l4 4-6.5 6.5z"/><path d="M8.5 11.5l4 4"/>',
  underline: '<path d="M7 4.5v6a5 5 0 0 0 10 0v-6"/><path d="M5 20h14"/>',
  strike: '<path d="M16.5 7.5C16 5.8 14.3 5 12 5c-2.8 0-4.5 1.3-4.5 3.2 0 1.4 1 2.3 2.7 2.8"/><path d="M4 12h16"/><path d="M15.6 13.8c.6.5.9 1.2.9 2 0 2-1.9 3.2-4.6 3.2-2.4 0-4.1-.9-4.7-2.7"/>',
  pen: '<path d="M4 20l1-4L16 5l3 3L8 19z"/><path d="M14 7l3 3"/>',
  text: '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M8 9h8M12 9v7"/>',
  image: '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><circle cx="9" cy="10" r="1.6"/><path d="M20.5 15l-4.5-4.5L7 19.5"/>',
  sign: '<path d="M3.5 16c2.5 0 3.5-9 5.5-9s-1 10 1.5 10 2.5-5 4-5 1 3 2.5 3 2-1 3.5-1"/><path d="M3.5 20.5h17"/>',
  stroke: '<path d="M4 7h16" stroke-width="1"/><path d="M4 12h16" stroke-width="2.2"/><path d="M4 17.5h16" stroke-width="3.6"/>',
  undo: '<path d="M9 14L4.5 9.5 9 5"/><path d="M4.5 9.5H14a5.5 5.5 0 0 1 0 11h-3"/>',
  redo: '<path d="M15 14l4.5-4.5L15 5"/><path d="M19.5 9.5H10a5.5 5.5 0 0 0 0 11h3"/>',
  rect: '<rect x="4" y="6" width="11" height="9" rx="1"/><circle cx="16" cy="15.5" r="4.5"/>',
  crop: '<path d="M7 3v14h14"/><path d="M3 7h14v14"/>',
  copy: '<rect x="8.5" y="8.5" width="11" height="11" rx="2"/><path d="M15.5 8.5V6a1.5 1.5 0 0 0-1.5-1.5H6A1.5 1.5 0 0 0 4.5 6v8A1.5 1.5 0 0 0 6 15.5h2.5"/>',
};

export function icon(name) {
  return `<svg class="ic" viewBox="0 0 24 24" aria-hidden="true">${P[name] || ''}</svg>`;
}

export function hydrateIcons(root = document) {
  for (const el of root.querySelectorAll('[data-icon]')) {
    const name = el.dataset.icon;
    el.insertAdjacentHTML('afterbegin', icon(name));
    el.removeAttribute('data-icon');
  }
}
