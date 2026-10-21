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

function playerLink(name) {
  return h('a', { href: `#/player/${encodeURIComponent(name)}` }, name);
}

function clearApp() {
  const app = document.getElementById('app');
  app.replaceChildren(h('p', { class: 'loading' }, 'Loading…'));
  return app;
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
  const { parts, query } = parseHash();
  const app = clearApp();
  try {
    if (parts.length === 0) return await renderLeaderboardIndex(app);
    if (parts[0] === 'leaderboards' && parts[1]) return await renderLeaderboard(app, parts[1], query);
    if (parts[0] === 'leaderboards') return await renderLeaderboardIndex(app);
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

async function renderLeaderboard(app, id, query) {
  setNav('leaderboards');
  const lb = state.leaderboards.find((l) => l.id === id);
  if (!lb) {
    app.replaceChildren(h('div', { class: 'empty' }, 'Unknown leaderboard. ', h('a', { href: '#/' }, 'Back')));
    return;
  }

  const params = new URLSearchParams();
  for (const opt of lb.options || []) params.set(opt.key, query[opt.key] ?? opt.default);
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
  const players = await api(`/players?q=${encodeURIComponent(q)}`);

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
      )
    )
  );
}

// ---------------------------------------------------------------------------
// views: player detail
// ---------------------------------------------------------------------------

async function renderPlayer(app, name, query) {
  setNav('players');
  const data = await api(`/players/${encodeURIComponent(name)}`);
  const p = data.player;

  const categories = data.categories.map((c) => c.category);
  const activeTab = query.tab && categories.includes(query.tab) ? query.tab : categories[0];

  const categoryTabs = h('div', { class: 'tabs' },
    categories.map((cat) =>
      h('button', {
        class: cat === activeTab ? 'active' : '',
        onclick: () => setQuery({ tab: cat, page: '1', sort: null, dir: null }),
      }, cat.replace(/_/g, ' '))
    )
  );

  const header = h('div', { class: 'player-header' },
    headImg(p.name, 64),
    h('div', {},
      h('h1', {}, p.name),
      h('p', { class: 'muted' },
        `First tracked ${p.first_seen || '—'} · Last synced ${p.last_seen || '—'}`)
    )
  );

  const stats = h('div', { class: 'stat-grid' },
    h('div', { class: 'stat' }, h('div', { class: 'stat-value' }, String(data.achievements.count)), h('div', { class: 'stat-label' }, 'Achievements')),
    h('div', { class: 'stat' }, h('div', { class: 'stat-value' }, String(data.features.count)), h('div', { class: 'stat-label' }, 'Datapack features')),
    h('div', { class: 'stat' }, h('div', { class: 'stat-value' }, String(categories.length)), h('div', { class: 'stat-label' }, 'Stat categories'))
  );

  app.replaceChildren(
    h('div', { class: 'breadcrumb' }, h('a', { href: '#/players' }, '‹ All players')),
    header,
    stats
  );

  // --- stat category card (paginated) ---
  if (activeTab) {
    const params = new URLSearchParams({ page: query.page || '1', pageSize: query.pageSize || '50' });
    if (query.sort) params.set('sort', query.sort);
    if (query.dir) params.set('dir', query.dir);
    const statsData = await api(`/players/${encodeURIComponent(name)}/stats/${activeTab}?${params}`);

    const thead = h('thead', {}, h('tr', {},
      h('th', { class: 'sortable' }, 'Statistic', h('span', { class: 'arrow' }, statsData.sort === 'key' ? (statsData.dir === 'asc' ? '▲' : '▼') : '')),
      h('th', { class: 'sortable num' }, 'Value', h('span', { class: 'arrow' }, statsData.sort === 'value' ? (statsData.dir === 'asc' ? '▲' : '▼') : ''))
    ));

    const bodyRows = statsData.rows.map((r) =>
      h('tr', {},
        h('td', { class: 'mono' }, prettifyId(r.stat_key)),
        h('td', { class: 'num' }, Number(r.stat_value).toLocaleString())
      )
    );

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
          h('tbody', {}, recent.length ? recent.map((a) =>
            h('tr', {},
              h('td', { class: 'mono' }, prettifyId(a.advancement_id)),
              h('td', { class: 'muted' }, a.earned_at || '—')
            )
          ) : h('tr', {}, h('td', { colspan: 2, class: 'empty' }, 'No achievements recorded.')))
        )
      )
    )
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
