// Admin SQL playground. Classic script (loaded without type="module").
'use strict';

const API = '/api/admin';
const app = document.getElementById('app');

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'html') node.innerHTML = value;
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else node.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

function slugify(text) {
  return String(text || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

async function api(path, options = {}) {
  const res = await fetch(API + path, {
    method: options.method || 'GET',
    headers: options.body ? { 'Content-Type': 'application/json' } : undefined,
    body: options.body ? JSON.stringify(options.body) : undefined,
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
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

// ---------------------------------------------------------------------------
// views
// ---------------------------------------------------------------------------

function renderLogin() {
  const errorEl = h('span', { class: 'error' });
  const form = h('form', { class: 'card', style: 'max-width:420px' },
    h('div', { class: 'card-head' }, h('h2', {}, 'Admin sign-in')),
    h('div', { class: 'card-body' },
      h('div', { class: 'field' }, h('label', {}, 'Username'), h('input', { id: 'u', autocomplete: 'username', required: true })),
      h('div', { class: 'field' }, h('label', {}, 'Password'), h('input', { id: 'p', type: 'password', autocomplete: 'current-password', required: true })),
      h('div', { class: 'admin-actions' }, h('button', { class: 'btn primary', type: 'submit' }, 'Sign in'), errorEl)
    )
  );
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    errorEl.textContent = '';
    try {
      await api('/login', {
        method: 'POST',
        body: { username: form.querySelector('#u').value, password: form.querySelector('#p').value },
      });
      await render();
    } catch (err) {
      errorEl.textContent = err.message;
    }
  });
  app.replaceChildren(
    h('div', { class: 'page-head' }, h('h1', {}, 'Admin'), h('p', {}, 'Sign in to run SQL and manage saved leaderboards.')),
    form
  );
}

function renderResults(container, data) {
  if (!data) {
    container.replaceChildren(h('div', { class: 'card-body muted' }, 'Run a query to see results here.'));
    return;
  }
  if (data.error) {
    container.replaceChildren(h('div', { class: 'card-body error' }, `⚠️ ${data.error}`));
    return;
  }
  if (data.type === 'result') {
    container.replaceChildren(
      h('div', { class: 'card-body' },
        `Statement OK — ${data.affectedRows} row(s) affected` +
        (data.insertId ? `, insertId ${data.insertId}` : '') +
        (data.info ? ` (${data.info})` : '') +
        ` · ${data.elapsedMs} ms`)
    );
    return;
  }
  const thead = h('thead', {}, h('tr', {}, h('th', { class: 'rank' }, '#'),
    data.columns.map((c) => h('th', {}, c.label))));
  const tbody = h('tbody', {}, data.rows.map((row, i) =>
    h('tr', {}, h('td', { class: 'rank' }, String(i + 1)),
      data.columns.map((c) => {
        const v = row[c.key];
        return h('td', { class: 'mono' }, v === null || v === undefined ? '—' : String(v));
      }))
  ));
  container.replaceChildren(
    h('div', { class: 'table-wrap' }, h('table', { class: 'data' }, thead, tbody)),
    h('div', { class: 'card-body muted' },
      `${data.rowCount} row(s)${data.truncated ? ` (showing first ${data.rows.length})` : ''} · ${data.elapsedMs} ms`)
  );
}

async function loadCustom(container) {
  const rows = await api('/leaderboards');
  if (!rows.length) {
    container.replaceChildren(h('p', { class: 'muted' }, 'No saved leaderboards yet.'));
    return;
  }
  container.replaceChildren(
    h('div', { class: 'leaderboard-list' }, rows.map((r) =>
      h('div', { class: 'leaderboard-card' },
        h('h3', {}, h('a', { href: `/#/leaderboards/${encodeURIComponent(r.slug)}` }, r.title)),
        h('p', {}, r.description || ''),
        h('div', { class: 'admin-actions' },
          h('button', {
            class: 'btn danger', type: 'button',
            onclick: async () => {
              if (!window.confirm(`Delete “${r.title}”?`)) return;
              await api(`/leaderboards/${encodeURIComponent(r.slug)}`, { method: 'DELETE' });
              loadCustom(container);
            },
          }, 'Delete'))
      )
    ))
  );
}

function renderConsole() {
  const editor = h('textarea', {
    class: 'sql-editor', id: 'sql', spellcheck: 'false', rows: '9',
    placeholder: 'SELECT ...',
  });
  editor.value =
    'SELECT p.name AS player, COUNT(*) AS deaths\n' +
    'FROM players p\n' +
    'JOIN player_stats_killed_by k ON k.uuid = p.uuid\n' +
    'GROUP BY p.uuid, p.name\n' +
    'ORDER BY deaths DESC';

  const allowWrite = h('input', { type: 'checkbox', id: 'allow-write' });
  const runBtn = h('button', { class: 'btn primary', type: 'button' }, 'Run query');
  const runMsg = h('span', { class: 'muted' });
  const results = h('div', { class: 'card admin-results' });

  const run = async () => {
    runBtn.disabled = true;
    runMsg.textContent = 'Running…';
    try {
      const data = await api('/query', {
        method: 'POST',
        body: { sql: editor.value, allowWrite: allowWrite.checked },
      });
      renderResults(results, data);
      runMsg.textContent = '';
    } catch (err) {
      renderResults(results, { error: err.message });
      runMsg.textContent = '';
    } finally {
      runBtn.disabled = false;
    }
  };
  runBtn.addEventListener('click', run);
  editor.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); run(); }
  });

  // save-as-leaderboard panel
  const titleI = h('input', { id: 'lb-title', placeholder: 'e.g. Top miners' });
  const slugI = h('input', { id: 'lb-slug', placeholder: 'auto from title' });
  const descI = h('input', { id: 'lb-desc', placeholder: 'optional' });
  const saveMsg = h('span', { class: 'muted' });
  const customList = h('div', {});
  titleI.addEventListener('input', () => { slugI.placeholder = slugify(titleI.value) || 'auto from title'; });

  const saveBtn = h('button', { class: 'btn', type: 'button' }, 'Save current query');
  saveBtn.addEventListener('click', async () => {
    saveMsg.textContent = '';
    try {
      const created = await api('/leaderboards', {
        method: 'POST',
        body: { title: titleI.value, slug: slugI.value, description: descI.value, sql: editor.value },
      });
      saveMsg.textContent = `Saved as “${created.title}”.`;
      titleI.value = ''; slugI.value = ''; descI.value = '';
      loadCustom(customList);
    } catch (err) {
      saveMsg.textContent = err.message;
      saveMsg.className = 'error';
      return;
    }
    saveMsg.className = 'muted';
  });

  app.replaceChildren(
    h('div', { class: 'page-head' },
      h('h1', {}, 'SQL playground'),
      h('p', {}, 'Run read-only queries (writing needs an explicit opt-in), then optionally promote one into a public leaderboard.')),

    h('div', { class: 'card' },
      h('div', { class: 'card-head' }, h('h2', {}, 'Query')),
      h('div', { class: 'card-body' },
        editor,
        h('div', { class: 'admin-actions' },
          runBtn,
          h('label', { class: 'inline' }, allowWrite, ' allow write'),
          runMsg))),

    results,

    h('div', { class: 'card' },
      h('div', { class: 'card-head' }, h('h2', {}, 'Save as leaderboard')),
      h('div', { class: 'card-body' },
        h('div', { class: 'admin-grid' },
          h('div', { class: 'field' }, h('label', {}, 'Title'), titleI),
          h('div', { class: 'field' }, h('label', {}, 'Slug'), slugI),
          h('div', { class: 'field' }, h('label', {}, 'Description'), descI)),
        h('div', { class: 'admin-actions' }, saveBtn, saveMsg))),

    h('div', { class: 'card' },
      h('div', { class: 'card-head' }, h('h2', {}, 'Saved leaderboards')),
      h('div', { class: 'card-body' }, customList))
  );

  renderResults(results, null);
  loadCustom(customList);
}

// ---------------------------------------------------------------------------
// boot
// ---------------------------------------------------------------------------

async function render() {
  let session = { authenticated: false };
  try {
    session = await api('/session');
  } catch { /* treat as logged out */ }

  document.getElementById('admin-user').textContent =
    session.authenticated ? `Signed in as ${session.user}` : '';
  document.getElementById('logout-btn').hidden = !session.authenticated;

  if (session.authenticated) renderConsole();
  else renderLogin();
}

initTheme();
document.getElementById('logout-btn').addEventListener('click', async () => {
  await api('/logout', { method: 'POST' });
  await render();
});
render();
