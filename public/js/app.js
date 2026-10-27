// Minecraft stats — vanilla JS single-page front end.

const API = '/api';

const state = {
  meta: {},
  leaderboards: [],
};

// Shown on the players views. The ingestion script stamps `first_seen` when a
// player row is created and `last_seen` every time stats are imported, so these
// are *not* login/logout times (Minecraft's stats files don't record those).
const TIMESTAMP_NOTE =
  '“First tracked” is when this database first recorded the player; ' +
  '“Last synced” is the most recent stats import. Minecraft stats do not record login times.';

// ---------------------------------------------------------------------------
// tiny helpers
// ---------------------------------------------------------------------------

async function api(path) {
  const res = await fetch(API + path);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
  return body;
}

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

function formatValue(value, col) {
  if (value === null || value === undefined) return '—';
  if (col && col.numeric) {
    const n = Number(value);
    if (Number.isNaN(n)) return String(value);
    const d = col.decimals ?? 0;
    return n.toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d });
  }
  return String(value);
}

function headImg(name, size = 24) {
  const img = h('img', {
    class: 'head',
    src: `/skins/${encodeURIComponent(name)}_head.png`,
    alt: '',
    loading: 'lazy',
    width: size,
    height: size,
  });
  img.addEventListener('error', () => { img.src = '/assets/playerhead.svg'; }, { once: true });
  return img;
}

let _mergedSet = null;
let _mergedSummary = [];
let _mergedPromise = null;
function loadMergedSet() {
  if (_mergedSet) return Promise.resolve(_mergedSet);
  if (_mergedPromise) return _mergedPromise;

  // Keep the in-flight request, not just its result. A players table can render
  // hundreds of links before the first response arrives, and without this every
  // link would fetch the same merge summary again.
  _mergedPromise = api('/merges/summary')
    .then((d) => {
      _mergedSummary = d.merged || [];
      _mergedSet = new Set(_mergedSummary.map((m) => m.primary));
      return _mergedSet;
    })
    .catch((err) => {
      console.warn('Could not load merged-account summary; merge badges will be hidden.', err);
      _mergedSummary = [];
      _mergedSet = new Set();
      return _mergedSet;
    })
    .finally(() => {
      _mergedPromise = null;
    });
  return _mergedPromise;
}

function playerLink(name) {
  const a = h('a', { href: `#/player/${encodeURIComponent(name)}` }, name);
  a.dataset.playerName = name;
  loadMergedSet().then((set) => {
    if (set && set.has(name)) {
      a.textContent = name;
      a.append(' ', h('img', { src: '/assets/merge.svg', alt: 'merged', style: 'width:1em;height:1em;vertical-align:middle' }));
    }
  });
  return a;
}

function clearApp() {
  const app = document.getElementById('app');
  app.replaceChildren(h('p', { class: 'loading' }, 'Loading…'));
  return app;
}

// A lightweight modal dialog. Returns the overlay element; the caller fills in
// the content. Closes on backdrop click or Escape.
function openModal(title, bodyEl) {
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  const close = () => {
    overlay.remove();
    document.removeEventListener('keydown', onKey);
  };

  const modal = h('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true' },
    h('div', { class: 'modal-head' },
      h('h2', {}, title),
      h('button', { class: 'modal-close', type: 'button', 'aria-label': 'Close', onclick: close }, '✕')
    ),
    h('div', { class: 'modal-body' }, bodyEl)
  );

  // Any player/advancement link inside the modal navigates the page, so close
  // the dialog first instead of leaving it floating over the new view.
  modal.addEventListener('click', (e) => {
    if (e.target.closest('a[href]')) close();
  });

  const overlay = h('div', { class: 'modal-overlay', onclick: (e) => { if (e.target === overlay) close(); } }, modal);
  overlay.closeModal = close;
  document.addEventListener('keydown', onKey);
  document.body.append(overlay);
  return overlay;
}

function showError(err) {
  const app = document.getElementById('app');
  app.replaceChildren(h('div', { class: 'error' }, `⚠️ ${err.message || err}`));
}

// ---------------------------------------------------------------------------
// theme
// ---------------------------------------------------------------------------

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
// routing
// ---------------------------------------------------------------------------

function parseHash() {
  const raw = location.hash.replace(/^#/, '') || '/';
  const [pathPart, queryPart] = raw.split('?');
  const parts = pathPart.split('/').filter(Boolean).map(decodeURIComponent);
  const query = Object.fromEntries(new URLSearchParams(queryPart || ''));
  return { parts, query };
}

function setQuery(patch) {
  const { parts, query } = parseHash();
  const next = { ...query, ...patch };
  for (const [k, v] of Object.entries(next)) {
    if (v === null || v === undefined || v === '') delete next[k];
  }
  const path = '/' + parts.map(encodeURIComponent).join('/');
  const qs = new URLSearchParams(next).toString();
  location.hash = qs ? `#${path}?${qs}` : `#${path}`;
}

function setNav(active) {
  document.querySelectorAll('#nav a').forEach((a) => {
    a.classList.toggle('active', a.dataset.nav === active);
  });
}

async function route() {
  loadMergedSet();
  const { parts, query } = parseHash();
  const app = clearApp();
  try {
    if (parts.length === 0) return await renderLeaderboardIndex(app);
    if (parts[0] === 'leaderboards' && parts[1]) return await renderLeaderboard(app, parts[1], query);
    if (parts[0] === 'leaderboards') return await renderLeaderboardIndex(app);
    if (parts[0] === 'advancements') return await renderAdvancements(app, query);
    if (parts[0] === 'features') return await renderFeatures(app, query);
    if (parts[0] === 'players') return await renderPlayers(app, query);
    if (parts[0] === 'player' && parts[1]) return await renderPlayer(app, parts[1], query);
    app.replaceChildren(h('div', { class: 'empty' }, 'Page not found. ', h('a', { href: '#/' }, 'Go home')));
    setNav(null);
  } catch (err) {
    showError(err);
  }
}

// ---------------------------------------------------------------------------
// views: leaderboard index
// ---------------------------------------------------------------------------

async function renderLeaderboardIndex(app) {
  setNav('leaderboards');
  app.replaceChildren(
    h('div', { class: 'page-head' },
      h('h1', {}, 'Leaderboards'),
      h('p', {}, `Server statistics across ${state.meta.playerCount ?? '?'} players.`)
    ),
    h('div', { class: 'leaderboard-list' },
      state.leaderboards.map((lb) =>
        h('a', { class: 'leaderboard-card', href: `#/leaderboards/${lb.id}` },
          h('h3', {}, lb.title, lb.custom ? h('span', { class: 'badge' }, 'custom') : null),
          h('p', {}, lb.description || '')
        )
      )
    )
  );
}

// ---------------------------------------------------------------------------
// views: one leaderboard
// ---------------------------------------------------------------------------

function buildLeaderboardTable(data) {
  const thead = h('thead');
  const headRow = h('tr');
  headRow.append(h('th', { class: 'rank' }, '#'));
  for (const col of data.columns) {
    const sorted = data.sort === col.key;
    const th = h('th', {
      class: ['sortable', col.numeric ? 'num' : '', sorted ? 'sorted' : ''].filter(Boolean).join(' '),
    }, col.label, sorted ? h('span', { class: 'arrow' }, data.dir === 'asc' ? '▲' : '▼') : null);
    th.addEventListener('click', () => {
      const nextDir = sorted ? (data.dir === 'asc' ? 'desc' : 'asc') : (col.numeric ? 'desc' : 'asc');
      setQuery({ sort: col.key, dir: nextDir, page: '1' });
    });
    headRow.append(th);
  }
  thead.append(headRow);

  const tbody = h('tbody');
  const base = (data.page - 1) * data.pageSize;
  data.rows.forEach((row, i) => {
    const tr = h('tr');
    tr.append(h('td', { class: 'rank' }, String(base + i + 1)));
    for (const col of data.columns) {
      const cell = h('td', { class: col.numeric ? 'num' : '' });
      const value = row[col.key];
      if (col.player) {
        cell.append(h('span', { class: 'player-cell' }, headImg(value), playerLink(value)));
      } else if (col.advancement) {
        cell.title = value;
        cell.append(h('span', { class: 'mono' }, prettifyId(value)));
      } else if (col.entity) {
        cell.append(h('span', {}, prettifyId(value)));
      } else {
        cell.append(formatValue(value, col));
      }
      tr.append(cell);
    }
    tbody.append(tr);
  });

  if (!data.rows.length) {
    tbody.append(h('tr', {},
      h('td', { colspan: data.columns.length + 1, class: 'empty' }, 'No rows match these filters.')
    ));
  }

  return h('table', { class: 'data' }, thead, tbody);
}

function buildPagination(data) {
  const from = data.total === 0 ? 0 : (data.page - 1) * data.pageSize + 1;
  const to = Math.min(data.total, data.page * data.pageSize);
  const pager = h('div', { class: 'pagination' },
    h('span', {}, `${from}–${to} of ${data.total.toLocaleString()}`),
    h('span', { class: 'spacer' }),
    h('button', { disabled: data.page <= 1, onclick: () => setQuery({ page: String(data.page - 1) }) }, '‹ Prev'),
    h('span', {}, `Page ${data.page} / ${data.totalPages}`),
    h('button', { disabled: data.page >= data.totalPages, onclick: () => setQuery({ page: String(data.page + 1) }) }, 'Next ›'),
    h('label', { class: 'muted' }, 'Rows ',
      h('select', {
        onchange: (e) => setQuery({ pageSize: e.target.value, page: '1' }),
      }, [10, 25, 50, 100].map((n) =>
        h('option', { value: String(n), selected: n === data.pageSize }, String(n))
      ))
    )
  );
  return pager;
}

// Player pages and built-in leaderboards can be limited to vanilla namespaces
// (`minecraft:`) or custom ones (mods/datapacks). The value is passed to the
// API as `origin`; the SQL filter runs before grouping and pagination.
const ORIGIN_CHOICES = [
  { value: '', label: 'All content' },
  { value: 'vanilla', label: 'Vanilla only' },
  { value: 'custom', label: 'Custom only' },
];

function queryOrigin(query) {
  return query.origin === 'vanilla' || query.origin === 'custom' ? query.origin : '';
}

function originField(value, onChange) {
  return h('div', { class: 'field' },
    h('label', {}, 'Vanilla / Custom'),
    h('select', {
      title: 'Filter by namespace: minecraft = vanilla, anything else = custom/modded/datapack.',
      onchange: (e) => onChange(e.target.value),
    }, ORIGIN_CHOICES.map((choice) =>
      h('option', { value: choice.value, selected: choice.value === value }, choice.label)
    ))
  );
}

async function renderLeaderboard(app, id, query) {
  setNav('leaderboards');
  const lb = state.leaderboards.find((l) => l.id === id);
  if (!lb) {
    app.replaceChildren(h('div', { class: 'empty' }, 'Unknown leaderboard. ', h('a', { href: '#/' }, 'Back')));
    return;
  }

  const origin = queryOrigin(query);

  const params = new URLSearchParams();
  for (const opt of lb.options || []) params.set(opt.key, query[opt.key] ?? opt.default);
  if (origin && !lb.custom) params.set('origin', origin);
  if (query.sort) params.set('sort', query.sort);
  if (query.dir) params.set('dir', query.dir);
  params.set('page', query.page || '1');
  params.set('pageSize', query.pageSize || '25');

  const data = await api(`/leaderboards/${id}?${params.toString()}`);

  const toolbar = h('div', { class: 'toolbar' });
  for (const opt of lb.options || []) {
    const select = h('select', {
      onchange: (e) => setQuery({ [opt.key]: e.target.value, page: '1' }),
    }, (opt.choices || []).map((c) =>
      h('option', { value: c.value, selected: c.value === data.options[opt.key] }, c.label)
    ));
    toolbar.append(h('div', { class: 'field' }, h('label', {}, opt.label), select));
  }
  if (data.originSupported) {
    toolbar.append(originField(origin, (value) => setQuery({ origin: value || null, page: '1' })));
  }

  const selectedOption = (lb.options || []).find((o) => o.key === 'metric');
  let hint = null;
  if (selectedOption) {
    const choice = (selectedOption.choices || []).find((c) => c.value === data.options.metric);
    if (choice && choice.description) hint = h('p', { class: 'hint', style: 'width:100%;margin:0' }, choice.description);
  }
  if (hint) toolbar.append(hint);

  app.replaceChildren(
    h('div', { class: 'breadcrumb' }, h('a', { href: '#/' }, '‹ All leaderboards')),
    h('div', { class: 'page-head' }, h('h1', {}, lb.title, lb.custom ? h('span', { class: 'badge' }, 'custom') : null), h('p', {}, lb.description || '')),
    toolbar,
    h('div', { class: 'card' },
      h('div', { class: 'table-wrap' }, buildLeaderboardTable(data)),
      buildPagination(data)
    )
  );
}

// ---------------------------------------------------------------------------
// views: players list
// ---------------------------------------------------------------------------

async function renderPlayers(app, query) {
  setNav('players');
  const q = query.q || '';
  const params = new URLSearchParams({
    q,
    page: query.page || '1',
    pageSize: query.pageSize || '50',
  });
  const data = await api(`/players?${params}`);
  const players = data.rows;

  const rows = players.map((p) =>
    h('tr', {},
      h('td', {}, h('span', { class: 'player-cell' }, headImg(p.name), playerLink(p.name))),
      h('td', { class: 'muted' }, p.first_seen || '—'),
      h('td', { class: 'muted' }, p.last_seen || '—')
    )
  );

  app.replaceChildren(
    h('div', { class: 'page-head' },
      h('h1', {}, 'Players'),
      h('p', {}, q ? `Results for “${q}”` : 'All players'),
      h('p', { class: 'hint' }, TIMESTAMP_NOTE)
    ),
    h('div', { class: 'card' },
      h('div', { class: 'table-wrap' },
        h('table', { class: 'data' },
          h('thead', {}, h('tr', {},
            h('th', {}, 'Player'),
            h('th', {}, 'First tracked'),
            h('th', {}, 'Last synced')
          )),
          h('tbody', {}, rows.length ? rows : h('tr', {}, h('td', { colspan: 3, class: 'empty' }, 'No players found.')))
        )
      ),
      buildPagination(data)
    )
  );
}

// ---------------------------------------------------------------------------
// views: player detail
// ---------------------------------------------------------------------------

async function renderPlayer(app, name, query) {
  setNav('players');
  await loadMergedSet();

  const origin = queryOrigin(query);

  const nameLower = name.toLowerCase();
  const mergedInfo = _mergedSummary.find(
    (x) =>
      String(x.primary).toLowerCase() === nameLower ||
      (x.members || []).some((m) => String(m).toLowerCase() === nameLower)
  ) || null;

  const primary = mergedInfo?.primary || name;
  const members = mergedInfo?.members || [];
  const allAccounts = [...new Set([primary, ...members])];
  const isMerged = Boolean(mergedInfo);

  // `sel` is a comma-separated list of account names. Unknown/removed accounts
  // are dropped, and an empty selection means "all accounts".
  let selected = String(query.sel || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const selectedKeys = new Set(selected.map((s) => s.toLowerCase()));
  selected = allAccounts.filter((account) => selectedKeys.has(account.toLowerCase()));
  if (!selected.length) selected = allAccounts.slice();

  const selectedParam = selected.length < allAccounts.length ? selected.join(',') : '';
  const withAccounts = (params = new URLSearchParams()) => {
    if (selectedParam) params.set('accounts', selectedParam);
    return params;
  };
  const withQuery = (path, params) => {
    const qs = params.toString();
    return qs ? `${path}?${qs}` : path;
  };

  const profileParams = withAccounts();
  if (origin) profileParams.set('origin', origin);
  const data = await api(withQuery(`/players/${encodeURIComponent(primary)}`, profileParams));
  const p = data.player;

  const categories = data.categories.map((c) => c.category);
  const tabs = [...categories, 'advancements'];
  const activeTab = query.tab && tabs.includes(query.tab) ? query.tab : tabs[0];

  const categoryTabs = h('div', { class: 'tabs' },
    tabs.map((cat) =>
      h('button', {
        class: cat === activeTab ? 'active' : '',
        onclick: () => setQuery({ tab: cat, page: '1', sort: null, dir: null }),
      }, CATEGORY_LABELS[cat] || cat.replace(/_/g, ' '))
    )
  );

  const header = h('div', { class: 'player-header' },
    headImg(p.name, 64),
    h('div', {},
      h('h1', {}, isMerged
        ? [p.name, ' ', h('img', { src: '/assets/merge.svg', alt: 'merged', style: 'width:1em;height:1em;vertical-align:middle' })]
        : p.name),
      h('p', { class: 'muted' },
        `First tracked ${p.first_seen || '—'} · Last synced ${p.last_seen || '—'}`
      ),
      isMerged ? h('div', { style: 'margin-top:0.75rem' },
        h('div', { class: 'muted', style: 'margin-bottom:0.4rem' }, 'Include accounts:'),
        h('div', { style: 'display:flex;gap:1rem;flex-wrap:wrap' },
          allAccounts.map((acc) => h('label', { style: 'display:flex;align-items:center;gap:0.4rem;cursor:pointer' },
            h('input', {
              type: 'checkbox',
              checked: selected.includes(acc),
              onchange: (e) => {
                const newSel = allAccounts.filter((a) =>
                  a === acc ? e.target.checked : selected.includes(a)
                );
                if (newSel.length === 0) {
                  e.target.checked = true;
                  return;
                }
                setQuery({
                  sel: newSel.length === allAccounts.length ? null : newSel.join(','),
                  page: '1',
                });
              },
            }),
            acc
          ))
        )
      ) : null
    )
  );

  const contentFilter = h('div', { class: 'toolbar' },
    originField(origin, (value) => setQuery({ origin: value || null, page: '1' })),
    h('p', { class: 'hint', style: 'margin:0' },
      'Limits this player’s stats, advancements, and achievement counts by content namespace.')
  );

  const stats = h('div', { class: 'stat-grid' },
    h('div', { class: 'stat' }, h('div', { class: 'stat-value' }, String(data.achievements.count)), h('div', { class: 'stat-label' }, 'Achievements')),
    h('div', { class: 'stat' }, h('div', { class: 'stat-value' }, String(data.features.count)), h('div', { class: 'stat-label' }, 'Datapack features')),
    h('div', { class: 'stat' }, h('div', { class: 'stat-value' }, String(categories.length)), h('div', { class: 'stat-label' }, 'Stat categories'))
  );

  app.replaceChildren(
    h('div', { class: 'breadcrumb' }, h('a', { href: '#/players' }, '‹ All players')),
    header,
    contentFilter,
    stats
  );

  // --- advancements tab ---
  if (activeTab === 'advancements') {
    const params = new URLSearchParams({ page: query.page || '1', pageSize: query.pageSize || '50' });
    if (query.sort) params.set('sort', query.sort);
    if (query.dir) params.set('dir', query.dir);
    if (query.q) params.set('q', query.q);
    if (query.kind) params.set('kind', query.kind);
    if (origin) params.set('origin', origin);
    withAccounts(params);
    const advData = await api(withQuery(`/players/${encodeURIComponent(primary)}/advancements`, params));

    const cols = [
      { key: 'advancement', label: 'Advancement', numeric: false },
      { key: 'namespace', label: 'Source', numeric: false },
      { key: 'earned', label: 'Earned', numeric: false },
    ];
    const headRow = h('tr');
    for (const col of cols) {
      const sorted = advData.sort === col.key;
      const th = h('th', { class: ['sortable', sorted ? 'sorted' : ''].filter(Boolean).join(' ') },
        col.label, sorted ? h('span', { class: 'arrow' }, advData.dir === 'asc' ? '▲' : '▼') : null);
      th.addEventListener('click', () => {
        const nextDir = sorted ? (advData.dir === 'asc' ? 'desc' : 'asc') : 'desc';
        setQuery({ sort: col.key, dir: nextDir, page: '1' });
      });
      headRow.append(th);
    }

    const bodyRows = advData.rows.map((r) => {
      const label = prettifyId(r.advancement_id);
      const tr = h('tr', { class: 'clickable', title: `Click to see who else earned “${label}”` },
        h('td', {}, h('span', { class: 'mono' }, label),
          r.kind !== 'achievement' ? h('span', { class: 'badge kind' }, KIND_LABELS[r.kind] || r.kind) : null),
        h('td', { class: 'muted' }, r.namespace),
        h('td', { class: 'muted' }, r.earned_at ? new Date(r.earned_at.replace(' ', 'T') + 'Z').toLocaleString() : '—')
      );
      tr.addEventListener('click', () => showAdvancementPlayers(r.advancement_id, label));
      return tr;
    });

    const card = h('div', { class: 'card' },
      categoryTabs,
      h('div', { class: 'table-wrap' },
        h('table', { class: 'data' },
          h('thead', {}, headRow),
          h('tbody', {}, bodyRows.length
            ? bodyRows
            : h('tr', {}, h('td', { colspan: 3, class: 'empty' }, 'No advancements recorded for this player.')))
        )
      ),
      buildPagination({
        page: advData.page,
        pageSize: advData.pageSize,
        total: advData.total,
        totalPages: advData.totalPages,
      })
    );
    app.append(card);
    return;
  }

  // --- stat category card (paginated) ---
  if (activeTab) {
    const params = new URLSearchParams({ page: query.page || '1', pageSize: query.pageSize || '50' });
    if (query.sort) params.set('sort', query.sort);
    if (query.dir) params.set('dir', query.dir);
    if (origin) params.set('origin', origin);
    withAccounts(params);
    const statsData = await api(
      withQuery(`/players/${encodeURIComponent(primary)}/stats/${activeTab}`, params)
    );

    const thead = h('thead', {}, h('tr', {},
      h('th', { class: 'sortable' }, 'Statistic', h('span', { class: 'arrow' }, statsData.sort === 'key' ? (statsData.dir === 'asc' ? '▲' : '▼') : '')),
      h('th', { class: 'sortable num' }, 'Value', h('span', { class: 'arrow' }, statsData.sort === 'value' ? (statsData.dir === 'asc' ? '▲' : '▼') : ''))
    ));

    const bodyRows = statsData.rows.map((r) => {
      const label = prettifyId(r.stat_key);
      const tr = h('tr', { class: 'clickable', title: `View leaderboard for ${label}` },
        h('td', { class: 'mono' }, label),
        h('td', { class: 'num' }, Number(r.stat_value).toLocaleString())
      );
      tr.addEventListener('click', () => {
        // Try to open a leaderboard view for this stat
        // For many stats, we can search in leaderboards or just show info
        // Navigate to advancements-like view? Or create a simple modal showing top players
        showStatLeaderboard(r.stat_key, label, activeTab);
      });
      return tr;
    });

    const card = h('div', { class: 'card' },
      categoryTabs,
      h('div', { class: 'table-wrap' },
        h('table', { class: 'data' }, thead,
          h('tbody', {}, bodyRows.length ? bodyRows : h('tr', {}, h('td', { colspan: 2, class: 'empty' }, 'No stats in this category.')))
        )
      ),
      buildPagination({
        page: statsData.page,
        pageSize: statsData.pageSize,
        total: statsData.total,
        totalPages: statsData.totalPages,
      })
    );

    card.querySelectorAll('thead th')[0].addEventListener('click', () =>
      setQuery({ sort: 'key', dir: statsData.sort === 'key' && statsData.dir === 'asc' ? 'desc' : 'asc', page: '1' }));
    card.querySelectorAll('thead th')[1].addEventListener('click', () =>
      setQuery({ sort: 'value', dir: statsData.sort === 'value' && statsData.dir === 'desc' ? 'asc' : 'desc', page: '1' }));

    app.append(card);
  }

  // --- recent achievements ---
  const recent = data.achievements.recent || [];
  app.append(
    h('div', { class: 'card' },
      h('div', { class: 'card-head' }, h('h2', {}, `Recent achievements (${data.achievements.count} total)`)),
      h('div', { class: 'table-wrap' },
        h('table', { class: 'data' },
          h('thead', {}, h('tr', {}, h('th', {}, 'Achievement'), h('th', {}, 'Earned'))),
          h('tbody', {}, recent.length ? recent.map((a) => {
            const label = prettifyId(a.advancement_id);
            const tr = h('tr', { class: 'clickable', title: `Click to see who else earned “${label}”` },
              h('td', { class: 'mono' }, label),
              h('td', { class: 'muted' }, a.earned_at || '—')
            );
            tr.addEventListener('click', () => showAdvancementPlayers(a.advancement_id, label));
            return tr;
          }) : h('tr', {}, h('td', { colspan: 2, class: 'empty' }, 'No achievements recorded.')))
        )
      )
    )
  );
}

// ---------------------------------------------------------------------------
// views: advancements
// ---------------------------------------------------------------------------

// Friendlier headings for stat categories. The `used_*` entries are virtual:
// they are filtered views of the `used` table (see src/usedGroups.js), split by
// how the item behaves in practice rather than by a hardcoded item list.
const CATEGORY_LABELS = {
  used_blocks: 'Blocks Placed',
  used_tools: 'Tools & Gear',
  used_other: 'Other Items Used',
  mined: 'Mined',
  used: 'Used',
  broken: 'Broken',
  crafted: 'Crafted',
  dropped: 'Dropped',
  picked_up: 'Picked up',
  killed: 'Killed',
  killed_by: 'Killed by',
  custom: 'Custom',
  custom_time_played: 'Time',
  custom_travel: 'Travel',
  custom_combat: 'Combat',
  custom_interaction: 'Interaction',
  custom_other: 'Other',
  advancements: 'Advancements',
};

const KIND_LABELS = {
  achievement: 'Achievements',
  tutorial: 'Datapack features',
  recipe: 'Recipes',
};

function kindFilterValues(query) {
  const raw = query.kind;
  if (raw === undefined) return ['achievement', 'tutorial'];
  if (raw === '') return [];
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
}

// Modal listing the players who earned a specific advancement. It keeps its own
// filter/sort/page state (independent of the URL) and defaults to the most
// recently earned first. `state` lets callers override the defaults, e.g. to
// sort by name by default.
function showAdvancementPlayers(advancementId, displayName, state = {}) {
  const advState = {
    q: '',
    sort: state.sort || 'earned',
    dir: state.dir || 'desc',
    page: 1,
    pageSize: 25,
  };

  const body = h('div');
  openModal(displayName, body);

  async function load() {
    const params = new URLSearchParams({
      sort: advState.sort,
      dir: advState.dir,
      page: String(advState.page),
      pageSize: String(advState.pageSize),
    });
    if (advState.q) params.set('q', advState.q);

    body.replaceChildren(h('p', { class: 'loading' }, 'Loading…'));
    try {
      const data = await api(`/advancements/${encodeURIComponent(advancementId)}/players?${params}`);

      // --- controls --------------------------------------------------------
      const search = h('input', {
        type: 'search',
        value: advState.q,
        placeholder: 'Filter by player name…',
        autocomplete: 'off',
        oninput: (e) => {
          advState.q = e.target.value.trim();
          advState.page = 1;
          // Debounce so we don't fire a request per keystroke.
          clearTimeout(search._t);
          search._t = setTimeout(load, 250);
        },
      });

      const sortSelect = h('select', {
        onchange: (e) => {
          advState.sort = e.target.value;
          // Dates read best newest-first; names read best A→Z.
          advState.dir = advState.sort === 'name' ? 'asc' : 'desc';
          advState.page = 1;
          load();
        },
      },
        h('option', { value: 'earned', selected: advState.sort === 'earned' }, 'Most recent'),
        h('option', { value: 'name', selected: advState.sort === 'name' }, 'Player name')
      );

      const dirButton = h('button', {
        class: 'btn',
        type: 'button',
        title: advState.dir === 'asc' ? 'Ascending' : 'Descending',
        onclick: () => {
          advState.dir = advState.dir === 'asc' ? 'desc' : 'asc';
          advState.page = 1;
          load();
        },
      }, advState.dir === 'asc' ? '↑ Asc' : '↓ Desc');

      const controls = h('div', { class: 'filter-row' },
        h('label', { class: 'check' }, search),
        h('span', { class: 'filter-label' }, 'Sort:'),
        sortSelect,
        dirButton
      );

      const summary = h('p', { class: 'hint', style: 'margin:0' },
        data.total === 0
          ? 'No players match.'
          : `${data.total.toLocaleString()} ${data.total === 1 ? 'player has' : 'players have'} earned this.`);

      // --- table -----------------------------------------------------------
      const sortableCols = [
        { key: 'name', label: 'Player' },
        { key: 'earned', label: 'Earned' },
      ];
      const headRow = h('tr');
      for (const col of sortableCols) {
        const sorted = data.sort === col.key;
        const th = h('th', { class: ['sortable', sorted ? 'sorted' : ''].filter(Boolean).join(' ') },
          col.label, sorted ? h('span', { class: 'arrow' }, data.dir === 'asc' ? '▲' : '▼') : null);
        th.addEventListener('click', () => {
          if (advState.sort === col.key) {
            advState.dir = advState.dir === 'asc' ? 'desc' : 'asc';
          } else {
            advState.sort = col.key;
            advState.dir = col.key === 'name' ? 'asc' : 'desc';
          }
          advState.page = 1;
          load();
        });
        headRow.append(th);
      }

      const rows = data.players.map((p) =>
        h('tr', {},
          h('td', {}, h('span', { class: 'player-cell' }, headImg(p.name), playerLink(p.name))),
          h('td', { class: 'muted' }, p.earned_at
            ? new Date(p.earned_at.replace(' ', 'T') + 'Z').toLocaleString()
            : '—')
        )
      );

      const table = h('table', { class: 'data' },
        h('thead', {}, headRow),
        h('tbody', {}, rows.length
          ? rows
          : h('tr', {}, h('td', { colspan: 2, class: 'empty' }, 'No players match.')))
      );

      // --- pager (keeps its own state, not the page URL) --------------------
      const from = data.total === 0 ? 0 : (data.page - 1) * data.pageSize + 1;
      const to = Math.min(data.total, data.page * data.pageSize);
      const pager = data.total > data.pageSize || data.page > 1
        ? h('div', { class: 'pagination' },
            h('span', {}, `${from}–${to} of ${data.total.toLocaleString()}`),
            h('span', { class: 'spacer' }),
            h('button', {
              disabled: data.page <= 1,
              onclick: () => { advState.page = data.page - 1; load(); },
            }, '‹ Prev'),
            h('span', {}, `Page ${data.page} / ${data.totalPages}`),
            h('button', {
              disabled: data.page >= data.totalPages,
              onclick: () => { advState.page = data.page + 1; load(); },
            }, 'Next ›')
          )
        : null;

      body.replaceChildren(controls, summary, h('div', { class: 'table-wrap' }, table), pager);
      // Keep focus in the search box while typing so filtering feels live.
      if (advState.q) {
        search.focus();
        search.setSelectionRange(search.value.length, search.value.length);
      }
    } catch (err) {
      body.replaceChildren(h('div', { class: 'error' }, `⚠️ ${err.message || err}`));
    }
  }

  load();
}

async function renderAdvancements(app, query) {
  setNav('advancements');

  const kinds = kindFilterValues(query);
  const params = new URLSearchParams();
  params.set('kind', kinds.join(','));
  if (query.namespace) params.set('namespace', query.namespace);
  if (query.q) params.set('q', query.q);
  if (query.sort) params.set('sort', query.sort);
  if (query.dir) params.set('dir', query.dir);
  params.set('page', query.page || '1');
  params.set('pageSize', query.pageSize || '25');

  const data = await api(`/advancements?${params.toString()}`);
  const activeNamespaces = new Set(String(query.namespace || '').split(',').filter(Boolean));

  // --- kind checkboxes -----------------------------------------------------
  const kindBoxes = h('div', { class: 'filter-row' },
    h('span', { class: 'filter-label' }, 'Types:'),
    ['achievement', 'tutorial', 'recipe'].map((kind) =>
      h('label', { class: 'check' },
        h('input', {
          type: 'checkbox',
          checked: kinds.includes(kind),
          onchange: (e) => {
            const next = new Set(kinds);
            if (e.target.checked) next.add(kind); else next.delete(kind);
            // Preserve a stable order so the URL is predictable.
            const ordered = ['achievement', 'tutorial', 'recipe'].filter((k) => next.has(k));
            setQuery({ kind: ordered.join(','), page: '1' });
          },
        }),
        KIND_LABELS[kind]
      )
    )
  );

  // --- namespace checkboxes ------------------------------------------------
  // One checkbox per source namespace. The badge shows how many distinct
  // advancements it contributes; the kinds it contains are shown as a tooltip.
  const namespaceBoxes = data.namespaces.map((ns) => {
    const kinds = String(ns.kinds || '').split(',')
      .map((k) => KIND_LABELS[k.trim()] || k.trim())
      .filter(Boolean);
    return h('label', { class: 'check', title: kinds.length ? kinds.join(' + ') : '' },
      h('input', {
        type: 'checkbox',
        checked: activeNamespaces.has(ns.namespace),
        onchange: (e) => {
          const next = new Set(activeNamespaces);
          if (e.target.checked) next.add(ns.namespace); else next.delete(ns.namespace);
          setQuery({ namespace: [...next].sort().join(','), page: '1' });
        },
      }),
      ns.namespace,
      h('span', { class: 'badge' }, String(ns.entries))
    );
  });

  const filters = h('div', { class: 'filters card' },
    h('div', { class: 'card-body' },
      kindBoxes,
      h('div', { class: 'filter-row' },
        h('span', { class: 'filter-label' }, 'Sources:'),
        namespaceBoxes.length
          ? namespaceBoxes
          : h('span', { class: 'muted' }, 'No data yet.'),
        activeNamespaces.size
          ? h('button', { class: 'btn link', onclick: () => setQuery({ namespace: '', page: '1' }) }, 'Clear')
          : null
      ),
      h('form', { class: 'filter-row', onsubmit: (e) => {
        e.preventDefault();
        setQuery({ q: e.target.q.value.trim(), page: '1' });
      } },
        h('input', { name: 'q', type: 'search', value: query.q || '', placeholder: 'Filter by advancement id…', autocomplete: 'off' }),
        h('button', { class: 'btn', type: 'submit' }, 'Filter')
      )
    )
  );

  // --- table ---------------------------------------------------------------
  const thead = h('thead');
  const headRow = h('tr');
  const sortableCols = [
    { key: 'advancement', label: 'Advancement', numeric: false },
    { key: 'namespace', label: 'Source', numeric: false },
    { key: 'players', label: 'Players', numeric: true },
  ];
  for (const col of sortableCols) {
    const sorted = data.sort === col.key;
    const th = h('th', { class: ['sortable', col.numeric ? 'num' : '', sorted ? 'sorted' : ''].filter(Boolean).join(' ') },
      col.label, sorted ? h('span', { class: 'arrow' }, data.dir === 'asc' ? '▲' : '▼') : null);
    th.addEventListener('click', () => {
      const nextDir = sorted ? (data.dir === 'asc' ? 'desc' : 'asc') : (col.numeric ? 'desc' : 'asc');
      setQuery({ sort: col.key, dir: nextDir, page: '1' });
    });
    headRow.append(th);
  }
  thead.append(headRow);

  const tbody = h('tbody');
  for (const row of data.rows) {
    const label = prettifyId(row.advancement_id);
    const tr = h('tr', { class: 'clickable', title: `Click to see who earned “${label}”` });
    tr.append(
      h('td', {}, h('span', { class: 'mono' }, label),
        row.kind !== 'achievement' ? h('span', { class: 'badge kind' }, KIND_LABELS[row.kind] || row.kind) : null),
      h('td', { class: 'muted' }, row.namespace),
      h('td', { class: 'num' }, Number(row.players).toLocaleString())
    );
    tr.addEventListener('click', () => showAdvancementPlayers(row.advancement_id, label));
    tbody.append(tr);
  }

  const table = h('table', { class: 'data' }, thead, tbody);

  const body = data.rows.length
    ? h('div', { class: 'card' }, h('div', { class: 'table-wrap' }, table), buildPagination(data))
    : h('div', { class: 'card' }, h('div', { class: 'empty' },
        kinds.length === 0
          ? 'No types selected — tick a box above to show advancements.'
          : 'No advancements match these filters.'));

  app.replaceChildren(
    h('div', { class: 'page-head' },
      h('h1', {}, 'Advancements'),
      h('p', {}, 'Every advancement earned by at least one player, with how many players have it. Click a row to see who earned it.'),
      h('p', { class: 'hint' },
        'Only advancements at least one player has earned appear here: Minecraft records per-player progress, not the game’s full advancement list, so unearned advancements cannot be listed.')
    ),
    filters,
    body
  );
}

// ---------------------------------------------------------------------------
// views: datapack features
// ---------------------------------------------------------------------------

async function renderFeatures(app, query) {
  setNav('features');
  const data = await api('/features');
  const q = (query.q || '').toLowerCase();

  const groups = new Map();
  for (const entry of data.entries) {
    if (q && !entry.advancement_id.toLowerCase().includes(q)) continue;
    if (!groups.has(entry.namespace)) groups.set(entry.namespace, []);
    groups.get(entry.namespace).push(entry);
  }

  const sections = [...groups.entries()].map(([ns, entries]) =>
    h('div', { class: 'namespace-group' },
      h('h3', {}, ns, ' ', h('span', { class: 'badge' }, `${entries.length} features`)),
      h('div', { class: 'card' },
        h('div', { class: 'table-wrap' },
          h('table', { class: 'data' },
            h('thead', {}, h('tr', {}, h('th', {}, 'Feature'), h('th', { class: 'num' }, 'Players with it'))),
            h('tbody', {}, entries.map((e) =>
              h('tr', {},
                h('td', { class: 'mono' }, prettifyId(e.advancement_id)),
                h('td', { class: 'num' }, Number(e.players).toLocaleString())
              )
            ))
          )
        )
      )
    )
  );

  app.replaceChildren(
    h('div', { class: 'page-head' },
      h('h1', {}, 'Datapack Features'),
      h('p', {}, 'Toggles and tutorial entries shipped by datapacks. These are granted automatically and are kept separate from real achievements.')
    ),
    sections.length ? h('div', {}, sections) : h('div', { class: 'empty' }, 'No datapack features found.')
  );
}

// ---------------------------------------------------------------------------
// boot
// ---------------------------------------------------------------------------

async function init() {
  initTheme();

  document.getElementById('search-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const q = document.getElementById('search-input').value.trim();
    location.hash = `#/players?q=${encodeURIComponent(q)}`;
  });

  window.addEventListener('hashchange', route);

  try {
    const [meta, leaderboards] = await Promise.all([api('/meta'), api('/leaderboards')]);
    state.meta = meta;
    state.leaderboards = leaderboards;
    if (meta.title) {
      document.title = meta.title;
      document.getElementById('brand-title').textContent = meta.title;
      const logo = document.querySelector('.brand-logo');
      if (meta.logoUrl) logo.src = meta.logoUrl;
    }
    document.getElementById('footer-note').textContent =
      `${meta.title || 'Minecraft Server Stats'} · ${meta.playerCount} players`;
  } catch (err) {
    console.error(err);
  }

  await route();
}

init();


async function showStatLeaderboard(statKey, displayName, category) {
  const title = `${displayName} — Leaderboard`;
  const body = h('div', { class: 'loading' }, 'Loading…');
  openModal(title, body);

  try {
    const params = new URLSearchParams({ stat_key: statKey, limit: '100' });
    if (category) params.set('category', category);
    const data = await api(`/stats/leaderboard?${params.toString()}`);

    if (data.rows && data.rows.length) {
      const thead = h('thead', {}, h('tr', {},
        h('th', {}, 'Rank'),
        h('th', {}, 'Player'),
        h('th', { class: 'num' }, 'Value')
      ));
      const tbody = h('tbody', {}, data.rows.map((r, i) => {
        const name = r.player || r.name || '—';
        return h('tr', {},
          h('td', { class: 'num' }, i + 1),
          h('td', {}, h('span', { class: 'player-cell' }, headImg(name), playerLink(name))),
          h('td', { class: 'num' }, Number(r.stat_value || r.value || 0).toLocaleString())
        );
      }));

      body.replaceChildren(
        h('p', { class: 'hint' }, data.merge_aware
          ? `Top ${data.rows.length} players, combined across merged accounts.`
          : `Top ${data.rows.length} players.`),
        h('div', { class: 'table-wrap' }, h('table', { class: 'data' }, thead, tbody))
      );
    } else {
      body.replaceChildren(h('div', { class: 'empty' }, 'No data available.'));
    }
  } catch (err) {
    body.replaceChildren(h('div', { class: 'error' }, err.message));
  }
}
