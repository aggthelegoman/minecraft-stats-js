// Shared helpers for the public site and the admin console.
//
// Loaded as a classic script before app.js (a module) and admin.js, so both
// pages use one copy of these DOM/formatting helpers. Kept on `window` because
// admin.js is intentionally a classic script.
(function () {
  'use strict';

  function h(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      if (value === null || value === undefined || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key === 'html') node.innerHTML = value;
      else if (key.startsWith('on') && typeof value === 'function') {
        node.addEventListener(key.slice(2), value);
      } else if (key === 'dataset') Object.assign(node.dataset, value);
      else node.setAttribute(key, value === true ? '' : value);
    }
    for (const child of children.flat()) {
      if (child === null || child === undefined || child === false) continue;
      node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return node;
  }

  function prettifyId(id) {
    if (!id) return '—';
    const idx = id.indexOf(':');
    const ns = idx === -1 ? 'minecraft' : id.slice(0, idx);
    const p = idx === -1 ? id : id.slice(idx + 1);
    const human = (s) => s.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
    const segs = p.split('/').filter(Boolean);
    let label;
    if (segs.length > 1) label = `${human(segs[0])}: ${human(segs[segs.length - 1])}`;
    else label = human(segs[0] || id);
    return ns === 'minecraft' ? label : `${label} · ${ns}`;
  }

  function initTheme() {
    const saved = localStorage.getItem('theme');
    if (saved === 'light' || saved === 'dark') document.documentElement.dataset.theme = saved;
    document.getElementById('theme-toggle').addEventListener('click', () => {
      const current = document.documentElement.dataset.theme
        || (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
      const next = current === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = next;
      localStorage.setItem('theme', next);
    });
  }

  window.h = h;
  window.prettifyId = prettifyId;
  window.initTheme = initTheme;
})();
