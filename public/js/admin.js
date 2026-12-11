// Admin SQL playground. Classic script (loaded without type="module").
'use strict';

const API = '/api/admin';
const app = document.getElementById('app');

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function slugify(text) {
  return String(text || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

function formatNumber(n) {
  return Number(n || 0).toLocaleString();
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

// ---------------------------------------------------------------------------
// item classification view
// ---------------------------------------------------------------------------

const CLASS_LABELS = { block: 'Block', tool: 'Tool', other: 'Other' };

const ITEM_COLUMNS = [
  { key: 'item', label: 'Item', sort: 'item' },
  { key: 'cls', label: 'Class', sort: 'class' },
  { key: 'auto', label: 'Auto categorized', sort: 'auto' },
  { key: 'source', label: 'Classified by', sort: 'source' },
  { key: 'uses', label: 'Uses', sort: 'uses', numeric: true },
  { key: 'players', label: 'Players', sort: 'players', numeric: true },
];

// ---------------------------------------------------------------------------
// player merges view
// ---------------------------------------------------------------------------

function renderMergesView(container) {
  const settingsEl = h('div', {});
  const autoBtn = h('button', { class: 'btn primary', type: 'button' }, 'Apply auto-merges now');
  const candidatesEl = h('div', {});
  const manualEl = h('div', {});
  const mergesEl = h('div', {});
  const statusEl = h('div', { class: 'error', style: 'display:none' });
  const prefixInput = h('input', {
    type: 'text',
    maxlength: '16',
    placeholder: 'e.g. .',
    style: 'max-width: 18rem',
  });
  const prefixStatus = h('div', { class: 'hint' });
  const prefixBtn = h('button', { class: 'btn primary', type: 'button' }, 'Save prefix');

  container.replaceChildren(
    h('div', { class: 'card' },
      h('div', { class: 'card-head' }, h('h2', {}, 'Bedrock / Floodgate')),
      h('div', { class: 'card-body' },
        h('p', {}, 'Floodgate adds a prefix to Bedrock usernames. Set this to match the ',
          h('code', {}, 'username-prefix'), ' in Floodgate\'s ', h('code', {}, 'config.yml'),
          '. The default is ', h('code', {}, '.'), '.'),
        h('div', { class: 'field' },
          h('label', {}, 'Username prefix'),
          prefixInput,
          h('div', { class: 'admin-actions' }, prefixBtn)),
        prefixStatus,
        h('p', { class: 'hint' }, 'Bedrock heads are detected from the Floodgate UUID, so they work even with an empty prefix. Automatic merging is disabled when the prefix is empty because names alone would be ambiguous.'))),
    h('div', { class: 'card' },
      h('div', { class: 'card-head' }, h('h2', {}, 'Auto-merge settings')),
      h('div', { class: 'card-body' }, settingsEl, h('div', { class: 'admin-actions' }, autoBtn))),
    h('div', { class: 'card' },
      h('div', { class: 'card-head' }, h('h2', {}, 'Auto-detected matches (Java name ↔ Floodgate/Bedrock name)')),
      h('div', { class: 'card-body' }, candidatesEl)),
    h('div', { class: 'card' },
      h('div', { class: 'card-head' }, h('h2', {}, 'Manual merge')),
      h('div', { class: 'card-body' }, manualEl)),
    h('div', { class: 'card' },
      h('div', { class: 'card-head' }, h('h2', {}, 'Current merges')),
      h('div', { class: 'card-body' }, mergesEl)),
    statusEl
  );

  function showError(msg) {
    statusEl.textContent = msg;
    statusEl.style.display = msg ? 'block' : 'none';
  }

  let data = {
    settings: { auto_merge: false, floodgate_prefix: '.', auto_merge_allowed: true },
    merges: [],
    candidates: [],
    players: [],
  };
  const autoCheckbox = h('input', { type: 'checkbox' });
  const autoLabel = h('span');
  const autoToggle = h('label', { class: 'check' }, autoCheckbox, autoLabel);

  settingsEl.replaceChildren(autoToggle);

  async function load() {
    showError('');
    try {
      data = await api('/merges');
    } catch (err) {
      showError(err.message);
      return;
    }
    const prefix = data.settings.floodgate_prefix ?? '.';
    const allowed = Boolean(prefix);
    prefixInput.value = prefix;
    prefixStatus.textContent = allowed
      ? ''
      : 'No prefix is set. Automatic merging is unavailable; use manual merge or set a prefix.';
    prefixStatus.style.color = allowed ? '' : 'var(--danger)';

    autoCheckbox.checked = Boolean(data.settings.auto_merge);
    autoBtn.disabled = !allowed;
    autoLabel.textContent = allowed
      ? ` Enable automatic merging of Java and Bedrock players with the same name (ignoring the Floodgate prefix "${prefix}")`
      : ' Automatic merging needs a Floodgate username prefix.';
    autoCheckbox.onchange = async () => {
      const next = autoCheckbox.checked;
      try {
        await api('/merges/settings', { method: 'POST', body: { auto_merge: next } });
      } catch (err) {
        autoCheckbox.checked = !next; // keep the UI in sync with the server
        showError(err.message);
      }
    };

    // candidates
    if (!data.candidates.length) {
      candidatesEl.replaceChildren(h('p', { class: 'muted' }, 'No matching Java/Bedrock pairs found.'));
    } else {
      const rows = data.candidates.map((c) => h('tr', {},
        h('td', {}, c.java_name),
        h('td', {}, c.bedrock_name),
        h('td', {}, h('button', { class: 'btn', type: 'button', onclick: async () => {
          try {
            await api('/merges', { method: 'POST', body: { primary_uuid: c.java_uuid, member_uuid: c.bedrock_uuid } });
            load();
          } catch (err) { showError(err.message); }
        } }, 'Merge Bedrock into Java')))
      );
      candidatesEl.replaceChildren(h('div', { class: 'table-wrap' }, h('table', { class: 'data' },
        h('thead', {}, h('tr', {}, h('th', {}, 'Java player'), h('th', {}, 'Bedrock player'), h('th', {}, 'Action'))),
        h('tbody', {}, rows))));
    }

    // manual
    const primarySel = h('select');
    const memberSel = h('select');
    primarySel.append(h('option', { value: '' }, 'Select primary account'));
    memberSel.append(h('option', { value: '' }, 'Select account to merge'));
    for (const p of data.players) {
      primarySel.append(h('option', { value: p.uuid }, p.name));
      memberSel.append(h('option', { value: p.uuid }, p.name));
    }
    manualEl.replaceChildren(
      h('div', { class: 'admin-grid' },
        h('div', { class: 'field' }, h('label', {}, 'Primary account (keep stats under)')), 
        primarySel,
        h('div', { class: 'field' }, h('label', {}, 'Account to merge (will be combined)')), 
        memberSel),
      h('div', { class: 'admin-actions' }, h('button', { class: 'btn', type: 'button', onclick: async () => {
        if (!primarySel.value || !memberSel.value) return;
        try {
          await api('/merges', { method: 'POST', body: { primary_uuid: primarySel.value, member_uuid: memberSel.value } });
          load();
        } catch (err) { showError(err.message); }
      } }, 'Merge accounts'))
    );

    // current merges
    if (!data.merges.length) {
      mergesEl.replaceChildren(h('p', { class: 'muted' }, 'No merged accounts.'));
    } else {
      const mrows = data.merges.map((m) => h('tr', {},
        h('td', {}, m.primary_name || m.primary_uuid),
        h('td', {}, m.member_name || m.member_uuid),
        h('td', {}, m.source),
        h('td', {}, h('button', { class: 'btn danger', type: 'button', onclick: async () => {
          try {
            await api(`/merges/${encodeURIComponent(m.member_uuid)}`, { method: 'DELETE' });
            load();
          } catch (err) { showError(err.message); }
        } }, 'Unmerge'))
      ));
      mergesEl.replaceChildren(h('div', { class: 'table-wrap' }, h('table', { class: 'data' },
        h('thead', {}, h('tr', {}, h('th', {}, 'Primary'), h('th', {}, 'Merged member'), h('th', {}, 'Source'), h('th', {}, 'Action'))),
        h('tbody', {}, mrows))));
    }
  }

  prefixBtn.addEventListener('click', async () => {
    showError('');
    prefixBtn.disabled = true;
    try {
      await api('/merges/settings', {
        method: 'POST',
        body: { floodgate_prefix: prefixInput.value },
      });
      await load();
      prefixStatus.textContent = 'Saved.';
      prefixStatus.style.color = '';
    } catch (err) {
      showError(err.message);
    } finally {
      prefixBtn.disabled = false;
    }
  });

  autoBtn.addEventListener('click', async () => {
    showError('');
    if (!data.settings.auto_merge_allowed) {
      showError('Set a Floodgate username prefix before running automatic merges.');
      return;
    }
    try {
      const res = await api('/merges/auto', { method: 'POST' });
      alert(`Merged ${res.merged} account(s)`);
      load();
    } catch (err) { showError(err.message); }
  });

  load();
}

function renderItemsView(container) {
  const state = {
    filter: 'all',
    q: '',
    sort: 'uses',
    dir: 'desc',
    page: 1,
    pageSize: 50,
    selected: new Set(),
  };

  const filterSel = h('select', { id: 'item-filter' },
    h('option', { value: 'all' }, 'All items'),
    h('optgroup', { label: 'Needs attention' },
      h('option', { value: 'needs_review' }, 'Not auto-classified (needs review)'),
      h('option', { value: 'no_evidence' }, 'No mined/broken evidence'),
      h('option', { value: 'manual_unpinned' }, 'Manual (not pinned) — can revert on rebuild')),
    h('optgroup', { label: 'By evidence' },
      h('option', { value: 'has_evidence' }, 'Has mined/broken evidence')),
    h('optgroup', { label: 'By class' },
      h('option', { value: 'block' }, 'Classified as block'),
      h('option', { value: 'tool' }, 'Classified as tool'),
      h('option', { value: 'other' }, 'Classified as other'),
      h('option', { value: 'other_auto' }, 'Other (auto-classified)'),
      h('option', { value: 'other_manual' }, 'Other (manually classified)')),
    h('optgroup', { label: 'By source / lock' },
      h('option', { value: 'auto' }, 'Classified by auto rule'),
      h('option', { value: 'manual' }, 'Classified by an admin'),
      h('option', { value: 'pinned' }, 'Do not auto-classify (pinned)'),
      h('option', { value: 'unpinned' }, 'Not pinned')));
  const searchI = h('input', { type: 'search', id: 'item-search', placeholder: 'Search item id…' });
  const sizeSel = h('select', { id: 'item-size' },
    [25, 50, 100, 200].map((n) => h('option', { value: String(n) }, `${n} / page`)));
  sizeSel.value = '50';

  const summaryEl = h('div', { class: 'muted' });
  const statusEl = h('div', { class: 'error', style: 'display:none' });
  const tableEl = h('div', { class: 'table-wrap' });
  const pagerEl = h('div', { class: 'pagination' });

  const selCountEl = h('span', { class: 'muted' });
  const pinClassified = h('input', { type: 'checkbox', id: 'pin-classified' });
  const classBtns = ['block', 'tool', 'other'].map((cls) =>
    h('button', { class: 'btn', type: 'button', onclick: () => classifySelected(cls) },
      `Classify as ${CLASS_LABELS[cls]}`));
  const pinBtn = h('button', { class: 'btn', type: 'button', onclick: () => pinSelected(true) },
    'Do not auto-classify');
  const unpinBtn = h('button', { class: 'btn', type: 'button', onclick: () => pinSelected(false) },
    'Allow auto-classify');

  const bulkBar = h('div', { class: 'item-bulk' },
    h('span', { class: 'strong' }, 'Selected:'), selCountEl,
    h('span', { class: 'item-bulk-actions' }, ...classBtns),
    h('span', { class: 'item-bulk-actions' }, pinBtn, unpinBtn),
    h('label', { class: 'check' }, pinClassified, ' also do not auto-classify the items I classify'));

  const noteEl = h('p', { class: 'hint item-note' },
    'The automatic rule (item appears in “mined” → block, in “broken” → tool, ' +
    'otherwise other) runs again on every rebuild, about every 5 minutes. A manual ' +
    'classification therefore only sticks permanently for items that are pinned with ' +
    '“Do not auto-classify” — for everything else the automatic rule keeps operating, ' +
    'exactly as intended.');

  const toolbar = h('div', { class: 'toolbar' },
    h('div', { class: 'field' }, h('label', {}, 'View'), filterSel),
    h('div', { class: 'field' }, h('label', {}, 'Search'), searchI),
    h('div', { class: 'field' }, h('label', {}, 'Rows'), sizeSel));

  container.replaceChildren(
    toolbar,
    h('div', { class: 'card' },
      h('div', { class: 'card-head' },
        h('h2', {}, 'Items in the “used” table'),
        h('div', { class: 'card-sub' }, summaryEl)),
      h('div', { class: 'card-body' }, bulkBar, noteEl),
      statusEl,
      tableEl,
      pagerEl));

  // -- data loading ---------------------------------------------------------

  function showError(msg) {
    statusEl.textContent = msg;
    statusEl.style.display = msg ? 'block' : 'none';
  }

  function selectedKeys() {
    return Array.from(state.selected);
  }

  function updateSelCount() {
    selCountEl.textContent = state.selected.size
      ? `${state.selected.size} item${state.selected.size === 1 ? '' : 's'}`
      : 'nothing';
    const disabled = state.selected.size === 0;
    [...classBtns, pinBtn, unpinBtn].forEach((b) => { b.disabled = disabled; });
  }

  async function classifySelected(cls) {
    const items = selectedKeys();
    if (!items.length) return;
    showError('');
    try {
      await api('/items/classify', {
        method: 'POST',
        body: { items, cls, pin: pinClassified.checked },
      });
      state.selected.clear();
      updateSelCount();
      await load();
    } catch (err) {
      showError(err.message);
    }
  }

  async function pinSelected(pinned) {
    const items = selectedKeys();
    if (!items.length) return;
    showError('');
    try {
      await api('/items/pin', { method: 'POST', body: { items, pinned } });
      state.selected.clear();
      updateSelCount();
      await load();
    } catch (err) {
      showError(err.message);
    }
  }

  async function togglePin(key, pinned) {
    showError('');
    try {
      await api('/items/pin', { method: 'POST', body: { items: [key], pinned } });
      await load();
    } catch (err) {
      showError(err.message);
      await load();
    }
  }

  function sortHeader(col) {
    const sorted = state.sort === col.sort;
    const th = h('th', {
      class: ['sortable', col.numeric ? 'num' : '', sorted ? 'sorted' : ''].filter(Boolean).join(' '),
    }, col.label, sorted ? h('span', { class: 'arrow' }, state.dir === 'asc' ? '▲' : '▼') : null);
    th.addEventListener('click', () => {
      const nextDir = sorted ? (state.dir === 'asc' ? 'desc' : 'asc') : (col.numeric ? 'desc' : 'asc');
      state.sort = col.sort;
      state.dir = nextDir;
      state.page = 1;
      load();
    });
    return th;
  }

  function renderRows(rows) {
    const headCheck = h('input', { type: 'checkbox', title: 'Select every row on this page' });
    const pageKeys = rows.map((r) => r.stat_key);
    const allSelected = pageKeys.length > 0 && pageKeys.every((k) => state.selected.has(k));
    headCheck.checked = allSelected;
    headCheck.addEventListener('change', () => {
      if (headCheck.checked) pageKeys.forEach((k) => state.selected.add(k));
      else pageKeys.forEach((k) => state.selected.delete(k));
      updateSelCount();
      renderRows(rows);
    });

    const thead = h('thead', {},
      h('tr', {},
        h('th', { class: 'rank' }, headCheck),
        ...ITEM_COLUMNS.map(sortHeader),
        h('th', {}, 'Do not auto-classify')));

    const tbody = h('tbody');
    if (!rows.length) {
      tbody.append(h('tr', {}, h('td', { colspan: 8, class: 'empty' }, 'No items match this view.')));
    }
    for (const r of rows) {
      const sel = h('input', { type: 'checkbox' });
      sel.checked = state.selected.has(r.stat_key);
      sel.addEventListener('change', () => {
        if (sel.checked) state.selected.add(r.stat_key);
        else state.selected.delete(r.stat_key);
        updateSelCount();
      });

      const pinBox = h('input', { type: 'checkbox', title: 'Keep the automatic rule away from this item' });
      pinBox.checked = r.pinned;
      pinBox.addEventListener('change', () => togglePin(r.stat_key, pinBox.checked));

      tbody.append(h('tr', {},
        h('td', { class: 'rank' }, sel),
        h('td', {}, h('span', { class: 'mono' }, prettifyId(r.stat_key)),
          h('div', { class: 'muted mono item-key' }, r.stat_key)),
        h('td', {}, r.cls
          ? h('span', { class: `badge cls-${r.cls}` }, CLASS_LABELS[r.cls] || r.cls)
          : h('span', { class: 'muted' }, '—')),
        h('td', {}, r.auto_categorized
          ? h('span', { class: 'badge badge-yes' }, 'Yes')
          : h('span', { class: 'badge badge-no' }, 'No')),
        h('td', {}, r.source === 'manual'
          ? h('span', { class: 'badge badge-manual' }, 'Admin')
          : h('span', { class: 'badge badge-auto' }, 'Auto')),
        h('td', { class: 'num' }, formatNumber(r.uses)),
        h('td', { class: 'num' }, formatNumber(r.players)),
        h('td', { class: 'rank' }, pinBox)));
    }

    tableEl.replaceChildren(h('table', { class: 'data' }, thead, tbody));
  }

  function renderPager(data) {
    const prev = h('button', { type: 'button' }, '‹ Prev');
    const next = h('button', { type: 'button' }, 'Next ›');
    prev.disabled = data.page <= 1;
    next.disabled = data.page >= data.totalPages;
    prev.addEventListener('click', () => { state.page = data.page - 1; load(); });
    next.addEventListener('click', () => { state.page = data.page + 1; load(); });

    pagerEl.replaceChildren(
      prev,
      h('span', {}, `Page ${data.page} of ${data.totalPages} · ${formatNumber(data.total)} item${data.total === 1 ? '' : 's'}`),
      next);
  }

  async function load() {
    showError('');
    const params = new URLSearchParams({
      filter: state.filter,
      q: state.q,
      sort: state.sort,
      dir: state.dir,
      page: String(state.page),
      pageSize: String(state.pageSize),
    });
    let data;
    try {
      data = await api(`/items?${params}`);
    } catch (err) {
      showError(err.message);
      return;
    }
    state.page = data.page;
    state.totalPages = data.totalPages;

    const s = data.summary;
    summaryEl.textContent =
      `${formatNumber(s.total)} items · ${formatNumber(s.needs_review)} not auto-classified · ` +
      `${formatNumber(s.manual)} classified by an admin · ${formatNumber(s.pinned)} pinned`;

    renderRows(data.rows);
    renderPager(data);
    updateSelCount();
  }

  // -- events ---------------------------------------------------------------

  filterSel.addEventListener('change', () => {
    state.filter = filterSel.value;
    state.page = 1;
    state.selected.clear();
    load();
  });

  let searchTimer = null;
  searchI.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.q = searchI.value.trim();
      state.page = 1;
      state.selected.clear();
      load();
    }, 250);
  });

  sizeSel.addEventListener('change', () => {
    state.pageSize = parseInt(sizeSel.value, 10) || 50;
    state.page = 1;
    load();
  });

  updateSelCount();
  load();
}

function renderConsole() {
  const sqlView = h('div', {});
  const itemsView = h('div', {});
  const mergesView = h('div', {});
  const syncView = h('div', {});
  const view = h('div', {});

  const tabs = h('div', { class: 'tabs' },
    h('button', { class: 'active', type: 'button', onclick: () => showTab('sql') }, 'SQL playground'),
    h('button', { type: 'button', onclick: () => showTab('items') }, 'Item classification'),
    h('button', { type: 'button', onclick: () => showTab('merges') }, 'Player merges'),
    h('button', { type: 'button', onclick: () => showTab('sync') }, 'Sync'));

  const TAB_ORDER = ['sql', 'items', 'merges', 'sync'];
  const rendered = new Set();

  function showTab(which) {
    [...tabs.children].forEach((btn, i) => {
      btn.classList.toggle('active', TAB_ORDER[i] === which);
    });
    const selected =
      which === 'items' ? itemsView
      : which === 'merges' ? mergesView
      : which === 'sync' ? syncView
      : sqlView;
    // Build a tab on first visit only. The items and merges views issue API
    // requests when they mount, so rendering them all at login made the admin
    // page fetch data the user had not asked for.
    if (!rendered.has(which)) {
      rendered.add(which);
      if (which === 'items') renderItemsView(itemsView);
      else if (which === 'merges') renderMergesView(mergesView);
      else if (which === 'sync') renderSyncView(syncView);
      else renderSqlView(sqlView);
    }
    view.replaceChildren(selected);
  }

  app.replaceChildren(
    h('div', { class: 'page-head' },
      h('h1', {}, 'Admin console'),
      h('p', {}, 'Run read-only SQL, manage saved leaderboards, review item classification, merge Java/Bedrock players, and sync world stats or player heads.')),
    h('div', { class: 'card' }, tabs),
    view
  );

  showTab('sql');
}

function renderSyncView(container) {
  const allowDefault = h('input', { type: 'checkbox' });
  const resultEl = h('p', { class: 'hint', style: 'margin-top:0.75rem' });

  const missingBtn = h('button', { class: 'btn primary', type: 'button' }, 'Sync Missing Heads');
  const forceBtn = h('button', { class: 'btn', type: 'button' }, 'Force Sync All Heads');

  async function runSync(force, button) {
    missingBtn.disabled = true;
    forceBtn.disabled = true;
    const original = button.textContent;
    button.textContent = 'Syncing…';
    resultEl.className = 'hint';
    resultEl.textContent = force ? 'Re-downloading every player head…' : 'Downloading missing player heads…';

    try {
      const res = await api('/heads/sync', {
        method: 'POST',
        body: { force, allowDefault: allowDefault.checked },
      });
      resultEl.textContent =
        `Done. ${res.total ?? 0} players checked: ${res.downloaded} downloaded, ${res.skipped} skipped, ` +
        `${res.noSkin} without a skin, ${res.failed} failed.`;
      if (res.errors?.length) {
        resultEl.textContent += ` First error: ${res.errors[0].name} — ${res.errors[0].error}`;
      }
    } catch (err) {
      resultEl.className = 'error';
      resultEl.textContent = `Sync failed: ${err.message}`;
    } finally {
      button.textContent = original;
      missingBtn.disabled = false;
      forceBtn.disabled = false;
    }
  }

  missingBtn.addEventListener('click', () => runSync(false, missingBtn));
  forceBtn.addEventListener('click', () => runSync(true, forceBtn));

  // -- stats source ---------------------------------------------------------

  const worldI = h('input', {
    type: 'text', maxlength: '255', placeholder: '/server/world',
    autocomplete: 'off', spellcheck: 'false',
  });
  const cacheI = h('input', {
    type: 'text', maxlength: '255', placeholder: 'defaults to the folder above the world',
    autocomplete: 'off', spellcheck: 'false',
  });
  const statsI = h('input', {
    type: 'text', maxlength: '255', placeholder: '(default: <world>/stats)',
    autocomplete: 'off', spellcheck: 'false',
  });
  const advPathI = h('input', {
    type: 'text', maxlength: '255', placeholder: '(default: <world>/advancements)',
    autocomplete: 'off', spellcheck: 'false',
  });
  const formatSel = h('select', {},
    h('option', { value: 'auto' }, 'Auto-detect per file (recommended)'),
    h('option', { value: 'modern' }, 'Modern (1.13+)'),
    h('option', { value: 'legacy' }, 'Legacy (1.8–1.12)'));
  const versionI = h('input', {
    type: 'text', maxlength: '16', placeholder: 'optional, e.g. 1.8.9',
    autocomplete: 'off', spellcheck: 'false',
  });
  const autoChk = h('input', { type: 'checkbox' });
  const intervalI = h('input', {
    type: 'number', min: '0', max: '10080', step: '1', value: '60',
    style: 'max-width:8rem',
  });
  const advChk = h('input', { type: 'checkbox' });
  const saveBtn = h('button', { class: 'btn primary', type: 'button' }, 'Save settings');
  const runBtn = h('button', { class: 'btn', type: 'button' }, 'Sync now');
  const dryBtn = h('button', { class: 'btn', type: 'button' }, 'Dry run');
  const cancelBtn = h('button', { class: 'btn danger', type: 'button' }, 'Cancel');
  const statsMsg = h('div', { class: 'hint' });
  const statsStatusEl = h('p', { class: 'hint', style: 'margin:0.5rem 0' });
  const logEl = h('pre', { class: 'sync-log', hidden: true });

  intervalI.disabled = true;
  autoChk.addEventListener('change', () => {
    intervalI.disabled = !autoChk.checked;
    if (autoChk.checked && (!intervalI.value || Number(intervalI.value) <= 0)) {
      intervalI.value = '60';
    }
  });

  function showStatsMessage(msg, isError) {
    statsMsg.textContent = msg || '';
    statsMsg.className = isError ? 'error' : 'hint';
  }

  function applySettings(s) {
    worldI.value = s.worldPath || '';
    cacheI.value = s.userCachePath || '';
    statsI.value = s.statsPath || '';
    advPathI.value = s.advancementsPath || '';
    formatSel.value = s.format || 'auto';
    versionI.value = s.mcVersion || '';
    autoChk.checked = Number(s.intervalMinutes) > 0;
    intervalI.disabled = !autoChk.checked;
    intervalI.value = String(Number(s.intervalMinutes) > 0 ? s.intervalMinutes : 60);
    advChk.checked = Boolean(s.advancements);

    const notes = [];
    if (s.worldPathSource === 'env') notes.push('World path is coming from WORLD_PATH.');
    if (s.statsPathSource === 'env') notes.push('Stats folder is coming from STATS_PATH.');
    if (s.advancementsPathSource === 'env') notes.push('Advancements folder is coming from ADVANCEMENTS_PATH.');
    if (s.formatSource === 'env') notes.push('Format is coming from MC_STATS_FORMAT.');
    if (s.intervalMinutesSource === 'env') notes.push('Interval is coming from SYNC_INTERVAL_MINUTES.');
    if (!s.scripts?.stats) notes.push('The stats script is missing from this image.');
    statsMsg.textContent = notes.join(' ');
    statsMsg.className = notes.some((n) => n.startsWith('The stats')) ? 'error' : 'hint';
  }

  function setBusy(running) {
    runBtn.disabled = running;
    dryBtn.disabled = running;
    saveBtn.disabled = running;
    cancelBtn.disabled = !running;
  }

  function formatWhen(iso) {
    if (!iso) return '';
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
  }

  function renderStatus(s) {
    setBusy(Boolean(s.running));

    let text;
    if (s.running) {
      text = `Running (${s.trigger || 'manual'}${s.dryRun ? ', dry run' : ''}) — started ${formatWhen(s.startedAt)}.`;
    } else if (s.finishedAt || s.lastStatus) {
      const label = s.lastStatus === 'success'
        ? 'Last sync succeeded'
        : s.lastStatus === 'cancelled'
          ? 'Last sync was cancelled'
          : s.lastStatus === 'error'
            ? 'Last sync failed'
            : 'Last sync';
      text = `${label}${s.lastTrigger ? ` (${s.lastTrigger})` : ''} — finished ${formatWhen(s.finishedAt || s.lastFinishedAt)}` +
        (s.exitCode !== null && s.exitCode !== undefined && s.exitCode !== '' ? ` · exit code ${s.exitCode}` : '') +
        (s.summary ? ` · ${s.summary}` : '');
    } else {
      text = 'No stats sync has run yet.';
    }
    if (s.nextRunAt) text += ` Next automatic run: ${formatWhen(s.nextRunAt)}.`;
    statsStatusEl.textContent = text;
    statsStatusEl.className = s.lastStatus === 'error' && !s.running ? 'error' : 'hint';

    const lines = Array.isArray(s.log) ? s.log : [];
    logEl.hidden = lines.length === 0;
    logEl.textContent = lines.join('\n');
    if (s.running && lines.length) logEl.scrollTop = logEl.scrollHeight;
  }

  async function loadStats() {
    try {
      const data = await api('/stats-sync');
      applySettings(data.settings);
      renderStatus(data.status);
    } catch (err) {
      showStatsMessage(`Could not load sync settings: ${err.message}`, true);
    }
  }

  saveBtn.addEventListener('click', async () => {
    showStatsMessage('');
    let minutes = autoChk.checked ? parseInt(intervalI.value, 10) : 0;
    if (autoChk.checked && (!Number.isFinite(minutes) || minutes <= 0)) minutes = 60;
    saveBtn.disabled = true;
    try {
      const data = await api('/stats-sync', {
        method: 'POST',
        body: {
          worldPath: worldI.value,
          userCachePath: cacheI.value,
          statsPath: statsI.value,
          advancementsPath: advPathI.value,
          format: formatSel.value,
          mcVersion: versionI.value,
          advancements: advChk.checked,
          intervalMinutes: minutes,
        },
      });
      applySettings(data.settings);
      renderStatus(data.status);
      showStatsMessage('Saved.');
    } catch (err) {
      showStatsMessage(err.message, true);
    } finally {
      saveBtn.disabled = false;
    }
  });

  async function startRun(dryRun) {
    showStatsMessage('');
    runBtn.disabled = true;
    dryBtn.disabled = true;
    try {
      const data = await api('/stats-sync/run', { method: 'POST', body: { dryRun } });
      renderStatus(data.status);
    } catch (err) {
      showStatsMessage(err.message, true);
      setBusy(false);
    }
  }

  runBtn.addEventListener('click', () => startRun(false));
  dryBtn.addEventListener('click', () => startRun(true));

  cancelBtn.addEventListener('click', async () => {
    showStatsMessage('');
    try {
      const data = await api('/stats-sync/cancel', { method: 'POST' });
      renderStatus(data.status);
    } catch (err) {
      showStatsMessage(err.message, true);
    }
  });

  const poll = setInterval(async () => {
    if (!container.isConnected) return; // tab is not showing
    try {
      const data = await api('/stats-sync/status');
      renderStatus(data.status);
    } catch {
      // A transient error is not worth interrupting the log view.
    }
  }, 2500);

  // Stop polling when the page goes away (logout or navigation).
  window.addEventListener('beforeunload', () => clearInterval(poll));

  const field = (label, input) => h('div', { class: 'field' }, h('label', {}, label), input);

  container.replaceChildren(
    h('div', { class: 'card' },
      h('div', { class: 'card-head' },
        h('h2', {}, 'Stats source'),
        h('div', { class: 'card-sub' }, 'Run the bundled stats parser on demand or on a schedule')
      ),
      h('div', { class: 'card-body' },
        h('p', {}, 'Reads ', h('code', {}, 'world/stats/<uuid>.json'), ' and writes the same tables the site uses. ',
          'The parser understands both the legacy (1.8–1.12) and modern (1.13+) formats and detects the format per file.'),
        h('p', { class: 'hint' }, 'The container must already mount your Minecraft server folder. Set the world path to the world folder (usually ', h('code', {}, '/server/world'), '). ',
          'If your stats/advancements are in a non-standard location, set the stats/advancements folder paths explicitly (for example ', h('code', {}, '/server/world/players/stats'), ').'),
        h('div', { class: 'admin-grid' },
          field('World path', worldI),
          field('usercache.json (optional)', cacheI),
          field('Stats folder (optional)', statsI),
          field('Advancements folder (optional)', advPathI),
          field('Format', formatSel),
          field('Minecraft version hint (optional)', versionI)),
        h('div', { class: 'admin-actions', style: 'margin-top:0.85rem;flex-wrap:wrap' },
          h('label', { class: 'check' }, autoChk, ' Sync automatically every'),
          intervalI,
          h('span', { class: 'muted' }, 'minutes'),
          h('label', { class: 'check' }, advChk, ' Also sync advancements')),
        h('div', { class: 'admin-actions', style: 'margin-top:0.85rem' }, saveBtn, runBtn, dryBtn, cancelBtn),
        statsMsg,
        statsStatusEl,
        logEl,
        h('p', { class: 'hint' }, 'Environment variables (WORLD_PATH, MC_STATS_FORMAT, SYNC_INTERVAL_MINUTES, …) ',
          'remain the default when a field is left empty. Saved values win. The same database settings are inherited by the parser.'))
    ),
    h('div', { class: 'card' },
      h('div', { class: 'card-head' },
        h('h2', {}, 'Player Head Sync'),
        h('div', { class: 'card-sub' }, 'Download and refresh player head images')
      ),
      h('div', { class: 'card-body' },
        h('p', {}, 'Java players are fetched from mc-heads.net. Bedrock/Floodgate players use the GeyserMC API and only get a head if Geyser stored a converted skin for them.'),
        h('label', { class: 'check', style: 'display:flex;gap:0.5rem;align-items:center;margin-top:0.75rem' },
          allowDefault,
          ' Cache default Steve/Alex skins for Bedrock players when no real skin is available'
        ),
        h('div', { class: 'admin-actions', style: 'margin-top:1rem' }, missingBtn, forceBtn),
        resultEl,
        h('p', { class: 'hint', style: 'margin-top:0.75rem' }, 'Heads are cached in the player_skins directory. When on-demand fetching is enabled (the default), missing heads are also fetched when a player page is first viewed.')
      )
    )
  );

  setBusy(false);
  loadStats();
}

function renderSqlView(container) {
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

  container.replaceChildren(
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
