import express from 'express';
import { pool } from '../db.js';
import { config } from '../config.js';
import { leaderboards, getLeaderboard, leaderboardMeta } from '../leaderboards.js';
import {
  listCustomLeaderboards,
  getCustomLeaderboard,
  toDefinition,
} from '../customLeaderboards.js';
import { STAT_CATEGORIES, STAT_CATEGORY_SET, tableForCategory, buildCategoryCounts } from '../categories.js';
import { USED_GROUPS, USED_GROUP_IDS, isUsedGroup, usedGroupFilter } from '../usedGroups.js';
import { itemClassReady } from '../itemClass.js';
import { isMissingTable } from '../ensureTables.js';
import { getAllMergedUuids, getMergedUuid, MERGE_MAP_SQL } from '../playerMerges.js';
import { CUSTOM_GROUPS } from '../customGroups.js';
import { parseOrigin, andOriginCondition, originCondition } from '../origin.js';
import { friendlyDbMessage } from '../errors.js';

export const apiRouter = express.Router();

const MAX_PAGE_SIZE = 200;
const CUSTOM_LEADERBOARD_TIMEOUT_MS = 10000;

/**
 * Run a count query and its page query at the same time. They are independent
 * reads, and the database is often on another machine, so waiting for the count
 * before starting the page would pay the network round trip twice.
 *
 * The count query must expose its result as a column named `total`.
 */
async function queryCountAndPage(countSql, countParams, pageSql, pageParams, { timeoutMs } = {}) {
  const run = (sql, params) =>
    timeoutMs ? pool.query({ sql, timeout: timeoutMs }, params) : pool.query(sql, params);

  const [countResult, pageResult] = await Promise.all([
    run(countSql, countParams),
    run(pageSql, pageParams),
  ]);
  return {
    total: Number(countResult[0]?.[0]?.total ?? 0),
    rows: pageResult[0] || [],
  };
}

/** Parse the shared page/pageSize query parameters. */
function parsePagination(query, defaultPageSize = 50) {
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const pageSize = Math.min(
    MAX_PAGE_SIZE,
    Math.max(1, parseInt(query.pageSize, 10) || defaultPageSize)
  );
  return { page, pageSize, offset: (page - 1) * pageSize };
}

/** Parse the shared sort-direction query parameter into a SQL keyword. */
function parseDirection(value, fallback = 'desc') {
  return String(value || fallback).toLowerCase() === 'asc' ? 'ASC' : 'DESC';
}

function pageCount(total, pageSize) {
  return Math.max(1, Math.ceil(total / pageSize));
}

const ADVANCEMENT_KINDS = ['achievement', 'tutorial', 'recipe'];

/**
 * Parse the repeatable/comma-separated `kind` filter used by advancement APIs.
 *
 * An absent value means the default (achievements + datapack features). An
 * explicitly empty value means "no kinds", which the UI uses when every
 * checkbox is cleared.
 */
function parseKinds(value) {
  if (value === undefined || value === null) return ['achievement', 'tutorial'];

  const requested = String(value)
    .split(',')
    .map((s) => s.trim())
    .filter((s) => ADVANCEMENT_KINDS.includes(s));
  return [...new Set(requested)];
}

/** Resolve a leaderboard id to either a built-in or a saved custom definition. */
async function resolveLeaderboard(id) {
  const builtin = getLeaderboard(id);
  if (builtin) return builtin;
  const row = await getCustomLeaderboard(id);
  if (!row) return null;
  try {
    return toDefinition(row);
  } catch (err) {
    console.warn(`[leaderboards] ignoring custom leaderboard "${id}": ${err.message}`);
    return null;
  }
}

/**
 * UUIDs to use for a player-page request. The default is every account in the
 * primary's merge group, but the UI can ask for a subset with
 * `?accounts=Name1,Name2` (used by the account checkboxes). `requestedUuid` is
 * the account named in the URL, which matters for the raw/unmerged views of a
 * merged member.
 */
async function resolvePlayerUuids(player, req, requestedUuid = player.uuid) {
  const merge = req.query.merge !== '0' && req.query.raw !== '1';
  if (!merge) return [requestedUuid];

  const all = await getAllMergedUuids(player.uuid);
  if (all.length <= 1) return all;

  const requested = String(req.query.accounts || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!requested.length) return all;

  const placeholders = all.map(() => '?').join(',');
  const [rows] = await pool.query(
    `SELECT uuid, name FROM players WHERE uuid IN (${placeholders})`,
    all
  );
  const byKey = new Map();
  for (const row of rows) {
    // Player names and UUIDs are case-insensitive for this lookup, matching the
    // database's usual collation.
    byKey.set(String(row.name).toLowerCase(), row.uuid);
    byKey.set(String(row.uuid).toLowerCase(), row.uuid);
  }

  const selected = [
    ...new Set(requested.map((key) => byKey.get(key.toLowerCase())).filter(Boolean)),
  ];
  return selected.length ? selected : all;
}

/**
 * Best-effort merge filter for custom leaderboards. A saved custom query is
 * arbitrary SQL, so we cannot aggregate its rows automatically; hiding member
 * accounts at least avoids duplicate rows. Built-in leaderboards do the full
 * aggregation in src/leaderboards.js.
 */
/** Index of a keyword at parenthesis depth 0, ignoring strings/comments. */
function findTopLevel(sql, keyword) {
  const lower = sql.toLowerCase();
  const kw = keyword.toLowerCase();
  let depth = 0;
  let quote = null;
  let lineComment = false;
  let blockComment = false;

  for (let i = 0; i < sql.length; i++) {
    const c = sql[i];
    const n = sql[i + 1];

    if (lineComment) {
      if (c === '\n') lineComment = false;
      continue;
    }
    if (blockComment) {
      if (c === '*' && n === '/') {
        blockComment = false;
        i++;
      }
      continue;
    }
    if (quote) {
      if (c === quote) {
        if (sql[i + 1] === quote) i++;
        else quote = null;
      }
      continue;
    }
    // MySQL only treats `--` as a comment when it is followed by whitespace or
    // the end of the statement; `5--3` is arithmetic, not a comment.
    if (c === '-' && n === '-' && (i + 2 >= sql.length || /\s/.test(sql[i + 2]))) {
      lineComment = true;
      i++;
      continue;
    }
    if (c === '#') {
      lineComment = true;
      continue;
    }
    if (c === '/' && n === '*') {
      blockComment = true;
      i++;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      quote = c;
      continue;
    }
    if (c === '(') {
      depth++;
      continue;
    }
    if (c === ')') {
      depth = Math.max(0, depth - 1);
      continue;
    }

    if (depth === 0 && lower.startsWith(kw, i)) {
      const before = i === 0 ? '' : sql[i - 1];
      const after = sql[i + kw.length] || '';
      if (!/[a-z0-9_]/i.test(before) && !/[a-z0-9_]/i.test(after)) return i;
    }
  }
  return -1;
}

function addCustomMergeFilter(sql) {
  // A UNION is two independent row sets; injecting a WHERE into only one side
  // would be wrong, and wrapping it safely is beyond this best-effort filter.
  if (findTopLevel(sql, 'union') >= 0) return null;
  if (/player_merges/i.test(sql)) return null;

  // Only rewrite the main query's FROM. A `players p` inside a CTE/subquery has
  // a different scope, so adding our WHERE clause there would reference an
  // alias (`pm`) that the outer query cannot see.
  const fromAt = findTopLevel(sql, 'from');
  if (fromAt < 0) return null;
  const fromPlayers = /^FROM\s+players\s+(?:AS\s+)?p\b/i.exec(sql.slice(fromAt));
  if (!fromPlayers) return null;

  const out =
    `${sql.slice(0, fromAt)}FROM players p LEFT JOIN player_merges pm ON pm.member_uuid = p.uuid` +
    sql.slice(fromAt + fromPlayers[0].length);

  const where = findTopLevel(out, 'where');
  if (where >= 0) {
    return `${out.slice(0, where)}WHERE pm.member_uuid IS NULL AND ${out.slice(where + 5)}`;
  }

  // Insert the filter immediately before the first top-level clause that has to
  // come after WHERE. This used to miss LIMIT/HAVING and produce invalid SQL.
  const clause = ['group by', 'having', 'order by', 'limit']
    .map((kw) => ({ kw, at: findTopLevel(out, kw) }))
    .filter((x) => x.at >= 0)
    .sort((a, b) => a.at - b.at)[0];
  if (clause) {
    return `${out.slice(0, clause.at)}WHERE pm.member_uuid IS NULL ${out.slice(clause.at)}`;
  }

  return `${out} WHERE pm.member_uuid IS NULL`;
}

// ---------------------------------------------------------------------------
// meta
// ---------------------------------------------------------------------------

/**
 * Liveness/readiness probe for container orchestration. It verifies that the
 * process can reach the database without depending on any ingestion table, so
 * an empty-but-reachable database still reports healthy.
 */
apiRouter.get('/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ ok: true });
  } catch (err) {
    const message = friendlyDbMessage(err);
    console.error(`[health] Database check failed: ${message}${err?.code ? ` [${err.code}]` : ''}`);
    res.status(503).json({ ok: false, error: message });
  }
});

apiRouter.get('/meta', async (_req, res, next) => {
  try {
    let player_count;
    try {
      // Count the identities shown on the players page, not the individual
      // member accounts hidden behind a merge.
      [[{ player_count }]] = await pool.query(
        `SELECT COUNT(*) AS player_count
           FROM players p
           LEFT JOIN player_merges m ON m.member_uuid = p.uuid
          WHERE m.member_uuid IS NULL`
      );
    } catch (err) {
      if (!isMissingTable(err)) throw err;
      [[{ player_count }]] = await pool.query('SELECT COUNT(*) AS player_count FROM players');
    }
    res.json({
      title: config.branding.title,
      logoUrl: config.branding.logoUrl,
      playerCount: player_count,
    });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// leaderboards
// ---------------------------------------------------------------------------

apiRouter.get('/leaderboards', async (_req, res, next) => {
  try {
    const custom = await listCustomLeaderboards();
    const customMeta = custom.flatMap((row) => {
      try {
        const def = toDefinition(row);
        return [{
          id: def.id,
          title: def.title,
          description: def.description,
          options: [],
          custom: true,
        }];
      } catch (err) {
        console.warn(`[leaderboards] skipping custom leaderboard "${row.slug}": ${err.message}`);
        return [];
      }
    });
    res.json([
      ...leaderboards.map(leaderboardMeta),
      ...customMeta,
    ]);
  } catch (err) {
    next(err);
  }
});

apiRouter.get('/leaderboards/:id', async (req, res, next) => {
  try {
    const lb = await resolveLeaderboard(req.params.id);
    if (!lb) return res.status(404).json({ error: 'Unknown leaderboard' });

    const origin = parseOrigin(req.query.origin);
    if (origin === undefined) {
      return res.status(400).json({ error: 'Unknown content origin' });
    }

    // Saved custom leaderboards are arbitrary SQL, so their content cannot be
    // namespace-filtered reliably. Built-in leaderboards all support it.
    const originSupported = !lb.custom;
    const activeOrigin = originSupported ? origin : null;

    // Collect + validate options.
    const opts = {};
    for (const o of lb.options || []) {
      const raw = req.query[o.key];
      const allowed = new Set((o.choices || []).map((c) => c.value));
      opts[o.key] = raw !== undefined && allowed.has(raw) ? raw : o.default;
    }

    // Sorting is restricted to declared columns -> the identifier can never be
    // user input. Shape the metadata without executing any SQL first.
    const shape = lb.build(opts, { merges: false, lookup: false, origin: activeOrigin });
    const columns = shape.columns;
    const sortKeys = new Set(columns.map((c) => c.key));
    const sort = sortKeys.has(req.query.sort) ? req.query.sort : shape.defaultSort;
    const dir = parseDirection(req.query.dir, shape.defaultDir);
    const { page, pageSize, offset } = parsePagination(req.query, 25);

    const execute = (sql, params) =>
      queryCountAndPage(
        `SELECT COUNT(*) AS total FROM (${sql}) AS t`,
        params,
        `SELECT * FROM (${sql}) AS t ORDER BY \`${sort}\` ${dir} LIMIT ? OFFSET ?`,
        [...params, pageSize, offset],
        // Saved leaderboards contain arbitrary SQL, so bound how long a
        // public request can keep the database busy.
        { timeoutMs: lb.custom ? CUSTOM_LEADERBOARD_TIMEOUT_MS : undefined }
      );

    // If optional tables (player_merges / item_class) are missing, retry with
    // the corresponding feature disabled. If a required source table is missing,
    // all attempts fail and the endpoint still returns an empty page.
    let total = 0;
    let rows = [];

    if (lb.custom) {
      const built = lb.build(opts, {});
      const params = built.params || [];
      const attempts = [];
      const filtered = addCustomMergeFilter(built.sql);
      if (filtered) attempts.push(filtered);
      attempts.push(built.sql);

      for (const [index, sql] of attempts.entries()) {
        try {
          const data = await execute(sql, params);
          total = data.total;
          rows = data.rows;
          break;
        } catch (err) {
          // The merge filter is best-effort. If it produced invalid SQL for
          // some unusual saved query, fall back to that query unchanged.
          const filteredAttempt = filtered && index === 0;
          if (!isMissingTable(err) && !filteredAttempt) throw err;
          if (filteredAttempt && !isMissingTable(err)) {
            console.warn(
              `[leaderboards] custom query "${lb.id}" could not be merge-filtered; ` +
                `showing unfiltered rows: ${err.message}`
            );
          }
        }
      }
    } else {
      const contexts = [
        { merges: true, lookup: itemClassReady(), origin: activeOrigin },
        { merges: true, lookup: false, origin: activeOrigin },
        { merges: false, lookup: false, origin: activeOrigin },
      ];
      const seen = new Set();

      for (const ctx of contexts) {
        const key = `${ctx.merges}:${ctx.lookup}`;
        if (seen.has(key)) continue;
        seen.add(key);

        const built = lb.build(opts, ctx);
        try {
          const data = await execute(built.sql, built.params || []);
          total = data.total;
          rows = data.rows;
          break;
        } catch (err) {
          if (!isMissingTable(err)) throw err;
        }
      }
    }

    res.json({
      id: lb.id,
      title: lb.title,
      description: lb.description,
      columns,
      rows,
      sort,
      dir: dir.toLowerCase(),
      page,
      pageSize,
      total,
      totalPages: pageCount(total, pageSize),
      options: opts,
      origin: activeOrigin,
      originSupported,
    });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// players
// ---------------------------------------------------------------------------

apiRouter.get('/players', async (req, res, next) => {
  try {
    const q = String(req.query.q || '').trim();
    const { page: requestedPage, pageSize } = parsePagination(req.query, 50);
    const pattern = `%${q}%`;

    const sendPage = async ({ countSql, pageSql }) => {
      const { total, rows: firstRows } = await queryCountAndPage(
        countSql,
        [pattern],
        pageSql,
        [pattern, pageSize, (requestedPage - 1) * pageSize]
      );
      const totalPages = pageCount(total, pageSize);
      const page = Math.min(requestedPage, totalPages);
      let rows = firstRows;
      // A page beyond the end is clamped to the last page, as before. Only that
      // uncommon case needs the extra query.
      if (page !== requestedPage) {
        [rows] = await pool.query(pageSql, [pattern, pageSize, (page - 1) * pageSize]);
      }
      res.json({ rows, q, page, pageSize, total, totalPages });
    };

    try {
      await sendPage({
        countSql: `SELECT COUNT(*) AS total
                     FROM players p
                     LEFT JOIN player_merges m ON m.member_uuid = p.uuid
                    WHERE m.member_uuid IS NULL AND p.name LIKE ?`,
        pageSql: `SELECT p.uuid, p.name, p.first_seen, p.last_seen
                    FROM players p
                    LEFT JOIN player_merges m ON m.member_uuid = p.uuid
                   WHERE m.member_uuid IS NULL AND p.name LIKE ?
                   ORDER BY p.name, p.uuid
                   LIMIT ? OFFSET ?`,
      });
      return;
    } catch (err) {
      if (!isMissingTable(err)) throw err;
    }

    await sendPage({
      countSql: `SELECT COUNT(*) AS total FROM players WHERE name LIKE ?`,
      pageSql: `SELECT uuid, name, first_seen, last_seen
                  FROM players
                 WHERE name LIKE ?
                 ORDER BY name, uuid
                 LIMIT ? OFFSET ?`,
    });
  } catch (err) {
    next(err);
  }
});

async function findPlayer(nameOrUuid) {
  // Find the account the URL names, then resolve any merge chain to the
  // primary. This also makes /player/<member-name> show the group's page.
  // `requestedUuid` is the account that was actually named, so raw / unmerged
  // views can still target a member instead of falling back to the primary.
  const [rows] = await pool.query(
    `SELECT uuid, name, first_seen, last_seen
       FROM players
      WHERE name = ? OR uuid = ?
      LIMIT 1`,
    [nameOrUuid, nameOrUuid]
  );
  const found = rows[0];
  if (!found) return null;

  const primaryUuid = await getMergedUuid(found.uuid);
  if (primaryUuid === found.uuid) return { player: found, requestedUuid: found.uuid };

  const [primaryRows] = await pool.query(
    `SELECT uuid, name, first_seen, last_seen
       FROM players
      WHERE uuid = ?
      LIMIT 1`,
    [primaryUuid]
  );
  return {
    player: primaryRows[0] || found,
    requestedUuid: found.uuid,
  };
}

apiRouter.get('/players/:id', async (req, res, next) => {
  try {
    const origin = parseOrigin(req.query.origin);
    if (origin === undefined) {
      return res.status(400).json({ error: 'Unknown content origin' });
    }

    const found = await findPlayer(req.params.id);
    if (!found) return res.status(404).json({ error: 'Player not found' });
    const { player, requestedUuid } = found;

    const uuids = await resolvePlayerUuids(player, req, requestedUuid);

    const loadAdvancementSummary = async () => {
      try {
        // Both counts come from one query instead of two. COUNT(DISTINCT ...)
        // makes a shared achievement count once across merged accounts. The
        // counts are integers, unlike the old SUM() expression.
        // Advancement roots are excluded from achievement counts.
        const placeholders = uuids.map(() => '?').join(',');
        const [countResult, recentResult] = await Promise.all([
          pool.query(
            `SELECT COUNT(DISTINCT CASE
                       WHEN kind = 'achievement' AND done = 1 AND advancement_id NOT LIKE '%/root'
                       THEN advancement_id END) AS achievement_count,
                    COUNT(DISTINCT CASE
                       WHEN kind = 'tutorial' AND done = 1
                       THEN advancement_id END) AS feature_count
             FROM player_advancements
             WHERE uuid IN (${placeholders})${andOriginCondition(origin, 'advancement_id')}`,
            uuids
          ),
          pool.query(
            `SELECT advancement_id, namespace, MAX(earned_at) AS earned_at
             FROM player_advancements
             WHERE uuid IN (${placeholders}) AND kind = 'achievement' AND done = 1 AND earned_at IS NOT NULL
               AND advancement_id NOT LIKE '%/root'${andOriginCondition(origin, 'advancement_id')}
             GROUP BY advancement_id, namespace
             ORDER BY earned_at DESC
             LIMIT 10`,
            uuids
          ),
        ]);
        const [[adv]] = countResult;
        return {
          achievement_count: adv.achievement_count,
          feature_count: adv.feature_count,
          recent: recentResult[0],
        };
      } catch (err) {
        // player_advancements not created yet -> show zeroes instead of failing.
        if (!isMissingTable(err)) throw err;
        return { achievement_count: 0, feature_count: 0, recent: [] };
      }
    };

    const loadCustomCategoryRows = async () => {
      try {
        const ph = uuids.map(() => '?').join(',');
        const [rows] = await pool.query(
          `SELECT stat_key FROM player_stats_custom
            WHERE uuid IN (${ph})${andOriginCondition(origin, 'stat_key')}
            GROUP BY stat_key`,
          uuids
        );
        return rows;
      } catch (err) {
        // player_stats_custom may genuinely be absent on a partial install.
        // Anything else (bad SQL, lost connection, permissions) must surface.
        if (!isMissingTable(err)) throw err;
        return null;
      }
    };

    // These three reads are independent; start them all before waiting so the
    // page pays one round trip instead of three.
    const [advancementSummary, initialCategories, customRows] = await Promise.all([
      loadAdvancementSummary(),
      // Per-category row counts, for the stats tabs. All of them come back in a
      // single query (UNION ALL) so the page costs one round trip rather than
      // one per category, even when several merged accounts are selected.
      countCategories(uuids, origin),
      loadCustomCategoryRows(),
    ]);
    const { achievement_count, feature_count, recent } = advancementSummary;
    let categories = initialCategories;
    if (customRows && categories.some((c) => c.category === 'custom')) {
      const groups = { time_played: 0, travel: 0, combat: 0, interaction: 0, other: 0 };
      const groupKeys = {};
      for (const [g, def] of Object.entries(CUSTOM_GROUPS)) {
        for (const k of def.keys || []) groupKeys[k] = g;
      }
      // The tab badges show how many stat rows the tab contains, not a sum of
      // the stat values (play_time nanoseconds would be enormous).
      for (const r of customRows) {
        const g = groupKeys[r.stat_key] || 'other';
        groups[g] += 1;
      }
      categories = categories.filter((c) => c.category !== 'custom');
      for (const g of ['time_played', 'travel', 'combat', 'interaction', 'other']) {
        if (groups[g] > 0) categories.push({ category: `custom_${g}`, count: groups[g] });
      }
    }

    res.json({
      player,
      achievements: { count: achievement_count, recent },
      features: { count: feature_count },
      categories,
      origin,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * Row count per stat category for a set of UUIDs (one player, or every account
 * in a merged player).
 *
 * Normally a single UNION ALL query. If one of the stat tables does not exist
 * (the app can run against a partially populated database) the combined query
 * fails as a whole, so it falls back to counting each category separately and
 * simply skipping the ones that are missing. The `used` category is expanded
 * into its three virtual groups.
 */
async function countCategories(uuids, origin = null) {
  const lookupOptions = itemClassReady() ? [true, false] : [false];

  for (const lookup of lookupOptions) {
    try {
      const { sql, params } = buildCategoryCounts(uuids, { lookup, origin });
      const [rows] = await pool.query(sql, params);
      return rows
        .filter((r) => Number(r.n) > 0)
        .map((r) => ({ category: r.c, count: Number(r.n) }));
    } catch (err) {
      if (!isMissingTable(err)) throw err;
    }
  }

  return countCategoriesFallback(uuids, false, origin);
}

async function countCategoriesFallback(uuids, lookup, origin = null) {
  const placeholders = uuids.map(() => '?').join(',');
  const categories = [];

  for (const groupId of USED_GROUP_IDS) {
    const filter = usedGroupFilter(groupId, 'u', { lookup });
    try {
      const [[{ count }]] = await pool.query(
        `SELECT COUNT(*) AS count FROM player_stats_used u ${filter.join}
         WHERE u.uuid IN (${placeholders}) AND ${filter.where}${andOriginCondition(origin, 'u.stat_key')}`,
        [...uuids, ...filter.params]
      );
      if (Number(count) > 0) categories.push({ category: groupId, count: Number(count) });
    } catch (err) {
      if (!isMissingTable(err)) throw err;
    }
  }

  for (const category of STAT_CATEGORIES) {
    if (category === 'used') continue;
    const table = tableForCategory(category);
    try {
      const [[{ count }]] = await pool.query(
        `SELECT COUNT(*) AS count FROM ${table}
          WHERE uuid IN (${placeholders})${andOriginCondition(origin, 'stat_key')}`,
        uuids
      );
      if (Number(count) > 0) categories.push({ category, count: Number(count) });
    } catch (err) {
      if (!isMissingTable(err)) throw err;
    }
  }

  return categories;
}

apiRouter.get('/players/:id/stats/:category', async (req, res, next) => {
  try {
    const origin = parseOrigin(req.query.origin);
    if (origin === undefined) {
      return res.status(400).json({ error: 'Unknown content origin' });
    }

    const category = req.params.category;
    if (category.startsWith('custom_')) {
      const group = category.replace('custom_', '');
      if (!Object.hasOwn(CUSTOM_GROUPS, group)) {
        return res.status(400).json({ error: 'Unknown custom stat group' });
      }

      const found = await findPlayer(req.params.id);
      if (!found) return res.status(404).json({ error: 'Player not found' });
      const { player, requestedUuid } = found;
      const uuids = await resolvePlayerUuids(player, req, requestedUuid);
      const placeholders = uuids.map(() => '?').join(',');

      const keys = CUSTOM_GROUPS[group].keys || [];
      const params = [...uuids];
      let groupWhere;
      if (keys.length === 0) {
        // "Other" means every custom key that is not in another group.
        const groupKeysSet = new Set();
        for (const [g, def] of Object.entries(CUSTOM_GROUPS)) {
          if (g !== 'other') for (const k of def.keys || []) groupKeysSet.add(k);
        }
        const excluded = [...groupKeysSet];
        groupWhere = excluded.length
          ? `stat_key NOT IN (${excluded.map(() => '?').join(',')})`
          : '1 = 1';
        params.push(...excluded);
      } else {
        groupWhere = `stat_key IN (${keys.map(() => '?').join(',')})`;
        params.push(...keys);
      }

      const sortKey = req.query.sort === 'key' ? 'key' : 'value';
      const dir = parseDirection(req.query.dir);
      const { page, pageSize, offset } = parsePagination(req.query, 50);
      const whereSql = `uuid IN (${placeholders}) AND ${groupWhere}${andOriginCondition(origin, 'stat_key')}`;

      let total = 0;
      let rows = [];
      try {
        ({ total, rows } = await queryCountAndPage(
          `SELECT COUNT(DISTINCT stat_key) AS total
             FROM player_stats_custom
            WHERE ${whereSql}`,
          params,
          `SELECT stat_key, SUM(stat_value) AS stat_value
             FROM player_stats_custom
            WHERE ${whereSql}
            GROUP BY stat_key
            ORDER BY ${sortKey === 'key' ? 'stat_key' : 'stat_value'} ${dir}
            LIMIT ? OFFSET ?`,
          [...params, pageSize, offset]
        ));
      } catch (err) {
        if (!isMissingTable(err)) throw err;
      }

      return res.json({
        category,
        label: CUSTOM_GROUPS[group].label,
        rows,
        sort: sortKey,
        dir: dir.toLowerCase(),
        page,
        pageSize,
        total,
        totalPages: pageCount(total, pageSize),
        origin,
      });
    }
    const isUsedGroupCategory = isUsedGroup(category);
    if (!isUsedGroupCategory && !STAT_CATEGORY_SET.has(category)) {
      return res.status(400).json({ error: 'Unknown stat category' });
    }
    const found = await findPlayer(req.params.id);
    if (!found) return res.status(404).json({ error: 'Player not found' });
    const { player, requestedUuid } = found;
    const uuids = await resolvePlayerUuids(player, req, requestedUuid);
    const placeholders = uuids.map(() => '?').join(',');

    // Virtual `used_*` categories are filtered views of player_stats_used.
    const table = isUsedGroupCategory ? tableForCategory('used') : tableForCategory(category);
    const sortKey = req.query.sort === 'key' ? 'key' : 'value';
    const dir = parseDirection(req.query.dir);
    const { page, pageSize, offset } = parsePagination(req.query, 50);

    const uuidExpr = isUsedGroupCategory ? 'u.uuid' : 'uuid';
    const keyExpr = isUsedGroupCategory ? 'u.stat_key' : 'stat_key';
    const valExpr = isUsedGroupCategory ? 'u.stat_value' : 'stat_value';
    // Sort by the SELECT aliases so the aggregate query also works under
    // ONLY_FULL_GROUP_BY (sorting by the raw non-grouped stat_value would not).
    const orderExpr = sortKey === 'key' ? 'stat_key' : 'stat_value';

    // The item_class lookup table may be missing on a half-migrated database;
    // retry with the slower EXISTS form in that case.
    const lookupOptions = isUsedGroupCategory
      ? (itemClassReady() ? [true, false] : [false])
      : [false];

    let total = 0;
    let rows = [];
    for (const lookup of lookupOptions) {
      const filter = isUsedGroupCategory
        ? usedGroupFilter(category, 'u', { lookup })
        : null;
      const extraWhere = `${filter ? ` AND ${filter.where}` : ''}${andOriginCondition(origin, keyExpr)}`;
      const extraParams = filter ? filter.params : [];
      // A virtual category needs 'u' as the alias so the filter can reference it.
      const from = isUsedGroupCategory ? `${table} u ${filter.join}` : table;

      try {
        ({ total, rows } = await queryCountAndPage(
          `SELECT COUNT(DISTINCT ${keyExpr}) AS total FROM ${from} WHERE ${uuidExpr} IN (${placeholders})${extraWhere}`,
          [...uuids, ...extraParams],
          `SELECT ${keyExpr} AS stat_key, SUM(${valExpr}) AS stat_value FROM ${from}
           WHERE ${uuidExpr} IN (${placeholders})${extraWhere}
           GROUP BY ${keyExpr}
           ORDER BY ${orderExpr} ${dir}
           LIMIT ? OFFSET ?`,
          [...uuids, ...extraParams, pageSize, offset]
        ));
        break;
      } catch (err) {
        if (!isMissingTable(err)) throw err;
      }
    }

    res.json({
      category,
      label: isUsedGroupCategory ? USED_GROUPS[category].label : undefined,
      rows,
      sort: sortKey,
      dir: dir.toLowerCase(),
      page,
      pageSize,
      total,
      totalPages: pageCount(total, pageSize),
      origin,
    });
  } catch (err) {
    next(err);
  }
});

apiRouter.get('/players/:id/features', async (req, res, next) => {
  try {
    const origin = parseOrigin(req.query.origin);
    if (origin === undefined) {
      return res.status(400).json({ error: 'Unknown content origin' });
    }

    const found = await findPlayer(req.params.id);
    if (!found) return res.status(404).json({ error: 'Player not found' });
    const { player, requestedUuid } = found;
    const uuids = await resolvePlayerUuids(player, req, requestedUuid);
    const placeholders = uuids.map(() => '?').join(',');
    let rows = [];
    try {
      [rows] = await pool.query(
        `SELECT advancement_id, namespace, MAX(done) AS done, MAX(earned_at) AS earned_at FROM player_advancements
         WHERE uuid IN (${placeholders}) AND kind = 'tutorial'${andOriginCondition(origin, 'advancement_id')}
         GROUP BY advancement_id, namespace
         ORDER BY namespace, advancement_id`,
        uuids
      );
    } catch (err) {
      if (!isMissingTable(err)) throw err;
    }
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

// A single player's advancements, paginated and sortable like a stat category.
// Unlike /stats/:category these rows are clickable in the UI (they open the list
// of everyone who earned the same advancement).
const PLAYER_ADV_SORTS = {
  advancement: 'advancement_id',
  namespace: 'namespace',
  earned: 'earned_at',
};

apiRouter.get('/players/:id/advancements', async (req, res, next) => {
  try {
    const origin = parseOrigin(req.query.origin);
    if (origin === undefined) {
      return res.status(400).json({ error: 'Unknown content origin' });
    }

    const found = await findPlayer(req.params.id);
    if (!found) return res.status(404).json({ error: 'Player not found' });
    const { player, requestedUuid } = found;
    const uuids = await resolvePlayerUuids(player, req, requestedUuid);
    const placeholders = uuids.map(() => '?').join(',');

    const kinds = parseKinds(req.query.kind);

    const q = String(req.query.q || '').trim();
    const sortKey = PLAYER_ADV_SORTS[req.query.sort] ? req.query.sort : 'earned';
    const sortColumn = PLAYER_ADV_SORTS[sortKey];
    const dir = parseDirection(req.query.dir);
    const { page, pageSize, offset } = parsePagination(req.query, 50);

    let total = 0;
    let rows = [];
    try {
      // An empty selection must match nothing; `IN ()` is invalid SQL.
      const kindWhere = kinds.length
        ? `kind IN (${kinds.map(() => '?').join(', ')})`
        : '1 = 0';
      const where = [`uuid IN (${placeholders})`, `done = 1`, kindWhere];
      const originWhere = originCondition(origin, 'advancement_id');
      if (originWhere) where.push(originWhere);
      const params = [...uuids, ...kinds];
      if (q) {
        where.push('advancement_id LIKE ?');
        params.push(`%${q}%`);
      }
      const whereSql = where.join(' AND ');

      ({ total, rows } = await queryCountAndPage(
        `SELECT COUNT(DISTINCT advancement_id) AS total FROM player_advancements WHERE ${whereSql}`,
        params,
        `SELECT advancement_id, namespace, kind, MAX(earned_at) AS earned_at
         FROM player_advancements
         WHERE ${whereSql}
         GROUP BY advancement_id, namespace, kind
         ORDER BY ${sortColumn} ${dir}, advancement_id ASC
         LIMIT ? OFFSET ?`,
        [...params, pageSize, offset]
      ));
    } catch (err) {
      if (!isMissingTable(err)) throw err;
    }

    res.json({
      rows,
      kind: kinds,
      q,
      sort: sortKey,
      dir: dir.toLowerCase(),
      page,
      pageSize,
      total,
      totalPages: pageCount(total, pageSize),
      origin,
    });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// datapack features (server-wide)
// ---------------------------------------------------------------------------

apiRouter.get('/features', async (_req, res, next) => {
  try {
    const loadNamespaces = async () => {
      try {
        const [rows] = await pool.query(
          `SELECT namespace, COUNT(DISTINCT advancement_id) AS entries
           FROM player_advancements
           WHERE kind = 'tutorial'
           GROUP BY namespace
           ORDER BY entries DESC`
        );
        return rows;
      } catch (err) {
        if (!isMissingTable(err)) throw err;
        return [];
      }
    };

    const loadEntries = async () => {
      try {
        const [rows] = await pool.query(
          `SELECT pa.advancement_id, pa.namespace,
                  COUNT(DISTINCT CASE WHEN pa.done = 1 THEN map.primary_uuid END) AS players,
                  COUNT(*) AS seen_by
           FROM player_advancements pa
           JOIN ${MERGE_MAP_SQL} map ON map.uuid = pa.uuid
           WHERE pa.kind = 'tutorial'
           GROUP BY pa.advancement_id, pa.namespace
           ORDER BY pa.namespace, pa.advancement_id`
        );
        return rows;
      } catch (err) {
        if (!isMissingTable(err)) throw err;
      }
      try {
        const [rows] = await pool.query(
          `SELECT advancement_id, namespace, SUM(done) AS players, COUNT(*) AS seen_by
           FROM player_advancements
           WHERE kind = 'tutorial'
           GROUP BY advancement_id, namespace
           ORDER BY namespace, advancement_id`
        );
        return rows;
      } catch (err) {
        if (!isMissingTable(err)) throw err;
        return [];
      }
    };

    const [namespaces, entries] = await Promise.all([loadNamespaces(), loadEntries()]);
    res.json({ namespaces, entries });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// advancements (server-wide)
// ---------------------------------------------------------------------------

// Sorting is restricted to these keys; the column cannot come from user input.
const ADVANCEMENT_SORTS = {
  advancement: 'advancement_id',
  players: 'players',
  namespace: 'namespace',
};

apiRouter.get('/advancements', async (req, res, next) => {
  try {
    // Filter: which kinds to include (achievement / tutorial / recipe). Defaults
    // to real achievements + datapack features.
    const kinds = parseKinds(req.query.kind);

    // Filter: restrict to specific namespaces (repeatable / comma-separated).
    const namespaces = String(req.query.namespace || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 100);

    const q = String(req.query.q || '').trim();
    const sortKey = ADVANCEMENT_SORTS[req.query.sort] ? req.query.sort : 'players';
    const sortColumn = ADVANCEMENT_SORTS[sortKey];
    const dir = parseDirection(req.query.dir);
    const { page, pageSize, offset } = parsePagination(req.query, 25);

    let total = 0;
    let rows = [];
    let availableNamespaces = [];
    let warning = null;
    try {
      // An empty selection must match nothing; `IN ()` is invalid SQL.
      const kindWhere = kinds.length
        ? `kind IN (${kinds.map(() => '?').join(', ')})`
        : '1 = 0';
      const where = [kindWhere, 'done = 1'];
      const params = [...kinds];
      if (namespaces.length) {
        where.push(`namespace IN (${namespaces.map(() => '?').join(', ')})`);
        params.push(...namespaces);
      }
      if (q) {
        where.push('advancement_id LIKE ?');
        params.push(`%${q}%`);
      }
      const whereSql = where.join(' AND ');

      const loadRows = async () => {
        try {
          const [result] = await pool.query(
            `SELECT advancement_id, namespace, kind,
                    COUNT(DISTINCT map.primary_uuid) AS players,
                    MAX(earned_at) AS last_earned
             FROM player_advancements pa
             JOIN ${MERGE_MAP_SQL} map ON map.uuid = pa.uuid
             WHERE ${whereSql}
             GROUP BY advancement_id, namespace, kind
             ORDER BY ${sortColumn} ${dir}, advancement_id ASC
             LIMIT ? OFFSET ?`,
            [...params, pageSize, offset]
          );
          return result;
        } catch (mergeErr) {
          if (!isMissingTable(mergeErr)) throw mergeErr;
          const [result] = await pool.query(
            `SELECT advancement_id, namespace, kind,
                    COUNT(DISTINCT uuid) AS players,
                    MAX(earned_at) AS last_earned
             FROM player_advancements
             WHERE ${whereSql}
             GROUP BY advancement_id, namespace, kind
             ORDER BY ${sortColumn} ${dir}, advancement_id ASC
             LIMIT ? OFFSET ?`,
            [...params, pageSize, offset]
          );
          return result;
        }
      };

      // Count, rows and the namespace filter are independent reads.
      const [countResult, loadedRows, namespaceResult] = await Promise.all([
        pool.query(
          `SELECT COUNT(DISTINCT advancement_id) AS total
           FROM player_advancements WHERE ${whereSql}`,
          params
        ),
        loadRows(),
        // Namespaces that actually have data, for the filter UI. One row per
        // namespace, with the kinds it contains so the UI can show a breakdown.
        pool.query(
          `SELECT namespace,
                  COUNT(DISTINCT advancement_id) AS entries,
                  GROUP_CONCAT(DISTINCT kind ORDER BY kind) AS kinds
           FROM player_advancements
           WHERE done = 1
           GROUP BY namespace
           ORDER BY entries DESC`
        ),
      ]);
      total = countResult[0][0].total;
      rows = loadedRows;
      [availableNamespaces] = namespaceResult;
    } catch (err) {
      if (!isMissingTable(err)) throw err;
      warning = 'Advancement data table was not found. Run an advancements sync from /admin first.';
    }

    res.json({
      rows,
      namespaces: availableNamespaces,
      kind: kinds,
      namespace: namespaces,
      q,
      sort: sortKey,
      dir: dir.toLowerCase(),
      page,
      pageSize,
      total,
      totalPages: pageCount(total, pageSize),
      warning,
    });
  } catch (err) {
    next(err);
  }
});

// The players who have earned a specific advancement. Supports a name search,
// sorting (defaults to most recently earned) and pagination so the modal stays
// usable for advancements that nearly everyone has.
const ADVANCEMENT_PLAYER_SORTS = {
  earned: 'earned_at',
  name: 'name',
};

apiRouter.get('/advancements/:id/players', async (req, res, next) => {
  try {
    const advancementId = String(req.params.id || '');
    const q = String(req.query.q || '').trim();
    const sortKey = ADVANCEMENT_PLAYER_SORTS[req.query.sort] ? req.query.sort : 'earned';
    const dir = parseDirection(req.query.dir);
    const { page, pageSize, offset } = parsePagination(req.query, 50);

    // Players with no known name fall back to their UUID. With merges, the
    // primary account represents every member, so one row per primary.
    let total = 0;
    let rows = [];
    try {
      const where = ['pa.advancement_id = ?', 'pa.done = 1'];
      const params = [advancementId];
      const mergedNameExpr = 'COALESCE(p.name, map.primary_uuid)';
      if (q) {
        where.push(`${mergedNameExpr} LIKE ?`);
        params.push(`%${q}%`);
      }
      const whereSql = where.join(' AND ');

      // NULL earned_at sorts last in both directions.
      const sortColumn = sortKey === 'name' ? mergedNameExpr : 'MAX(pa.earned_at)';
      ({ total, rows } = await queryCountAndPage(
        `SELECT COUNT(DISTINCT map.primary_uuid) AS total
         FROM player_advancements pa
         JOIN ${MERGE_MAP_SQL} map ON map.uuid = pa.uuid
         LEFT JOIN players p ON p.uuid = map.primary_uuid
         WHERE ${whereSql}`,
        params,
        `SELECT ${mergedNameExpr} AS name, map.primary_uuid AS uuid, MAX(pa.earned_at) AS earned_at
         FROM player_advancements pa
         JOIN ${MERGE_MAP_SQL} map ON map.uuid = pa.uuid
         LEFT JOIN players p ON p.uuid = map.primary_uuid
         WHERE ${whereSql}
         GROUP BY map.primary_uuid, p.name
         ORDER BY ${sortColumn} IS NULL, ${sortColumn} ${dir}, ${mergedNameExpr} ASC
         LIMIT ? OFFSET ?`,
        [...params, pageSize, offset]
      ));
    } catch (err) {
      if (!isMissingTable(err)) throw err;
      try {
        const nameExpr = 'COALESCE(p.name, pa.uuid)';
        const where = ['pa.advancement_id = ?', 'pa.done = 1'];
        const params = [advancementId];
        if (q) {
          where.push(`${nameExpr} LIKE ?`);
          params.push(`%${q}%`);
        }
        const whereSql = where.join(' AND ');
        const sortColumn = sortKey === 'name' ? nameExpr : 'pa.earned_at';
        ({ total, rows } = await queryCountAndPage(
          `SELECT COUNT(*) AS total
           FROM player_advancements pa
           LEFT JOIN players p ON p.uuid = pa.uuid
           WHERE ${whereSql}`,
          params,
          `SELECT ${nameExpr} AS name, pa.uuid, pa.earned_at
           FROM player_advancements pa
           LEFT JOIN players p ON p.uuid = pa.uuid
           WHERE ${whereSql}
           ORDER BY ${sortColumn} IS NULL, ${sortColumn} ${dir}, ${nameExpr} ASC
           LIMIT ? OFFSET ?`,
          [...params, pageSize, offset]
        ));
      } catch (fallbackErr) {
        if (!isMissingTable(fallbackErr)) throw fallbackErr;
      }
    }

    res.json({
      advancement_id: advancementId,
      q,
      sort: sortKey,
      dir: dir.toLowerCase(),
      page,
      pageSize,
      total,
      totalPages: pageCount(total, pageSize),
      count: total,
      players: rows.map((r) => ({
        uuid: r.uuid,
        // Fall back to the UUID when no name is known (e.g. not in usercache).
        name: r.name || r.uuid,
        earned_at: r.earned_at,
      })),
    });
  } catch (err) {
    next(err);
  }
});


apiRouter.get('/merges/summary', async (_req, res, next) => {
  try {
    let rows = [];
    try {
      [rows] = await pool.query(
        `SELECT p.name AS primary_name, GROUP_CONCAT(DISTINCT pm.name) AS members
           FROM players p
           JOIN ${MERGE_MAP_SQL} map ON map.primary_uuid = p.uuid
           JOIN players pm ON pm.uuid = map.uuid
          WHERE map.uuid <> map.primary_uuid
          GROUP BY p.uuid, p.name`
      );
    } catch (err) {
      if (!isMissingTable(err)) throw err;
    }
    res.json({
      merged: rows.map((r) => ({
        primary: r.primary_name,
        members: (r.members || '').split(',').filter(Boolean),
      })),
    });
  } catch (err) {
    next(err);
  }
});


apiRouter.get('/stats/leaderboard', async (req, res, next) => {
  try {
    const statKey = String(req.query.stat_key || '').trim();
    if (!statKey) return res.status(400).json({ error: 'Missing stat_key' });

    const category = String(req.query.category || 'custom');
    const usedGroup = isUsedGroup(category);
    let table;
    if (usedGroup) {
      table = tableForCategory('used');
    } else if (category === 'custom' || category.startsWith('custom_')) {
      table = tableForCategory('custom');
    } else if (STAT_CATEGORY_SET.has(category)) {
      table = tableForCategory(category);
    } else {
      return res.status(400).json({ error: 'Unknown stat category' });
    }

    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 100));

    // Try merged accounts first, then fall back without player_merges. When the
    // category is a virtual used group, also try without item_class.
    const mergeOptions = [true, false];
    const lookupOptions = usedGroup ? (itemClassReady() ? [true, false] : [false]) : [false];

    let rows = [];
    let mergeAware = false;
    for (const merges of mergeOptions) {
      for (const lookup of lookupOptions) {
        const filter = usedGroup ? usedGroupFilter(category, 't', { lookup }) : null;
        const params = [statKey];
        if (filter) params.push(...filter.params);

        const mergeJoin = merges ? `JOIN ${MERGE_MAP_SQL} map ON map.uuid = t.uuid` : '';
        const playerUuid = merges ? 'map.primary_uuid' : 't.uuid';

        try {
          [rows] = await pool.query(
            `SELECT p.name AS player, SUM(t.stat_value) AS stat_value
             FROM ${table} t
             ${filter ? filter.join : ''}
             ${mergeJoin}
             JOIN players p ON p.uuid = ${playerUuid}
             WHERE t.stat_key = ?${filter ? ` AND ${filter.where}` : ''}
             GROUP BY p.uuid, p.name
             ORDER BY stat_value DESC
             LIMIT ?`,
            [...params, limit]
          );
          mergeAware = merges;
          break;
        } catch (err) {
          if (!isMissingTable(err)) throw err;
        }
      }
      if (rows.length || mergeAware) break;
    }

    res.json({ rows, merge_aware: mergeAware, limit });
  } catch (err) {
    next(err);
  }
});
