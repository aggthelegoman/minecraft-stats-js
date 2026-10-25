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
import { getAllMergedUuids } from '../playerMerges.js';
import { CUSTOM_GROUPS } from '../customGroups.js';

export const apiRouter = express.Router();

const MAX_PAGE_SIZE = 200;

/** Resolve a leaderboard id to either a built-in or a saved custom definition. */
async function resolveLeaderboard(id) {
  const builtin = getLeaderboard(id);
  if (builtin) return builtin;
  const row = await getCustomLeaderboard(id);
  return row ? toDefinition(row) : null;
}

// ---------------------------------------------------------------------------
// meta
// ---------------------------------------------------------------------------

apiRouter.get('/meta', async (_req, res, next) => {
  try {
    const [[{ player_count }]] = await pool.query('SELECT COUNT(*) AS player_count FROM players');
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
    res.json([
      ...leaderboards.map(leaderboardMeta),
      ...custom.map((row) => ({
        id: row.slug,
        title: row.title,
        description: row.description || 'Custom leaderboard',
        options: [],
        custom: true,
      })),
    ]);
  } catch (err) {
    next(err);
  }
});

apiRouter.get('/leaderboards/:id', async (req, res, next) => {
  try {
    const lb = await resolveLeaderboard(req.params.id);
    if (!lb) return res.status(404).json({ error: 'Unknown leaderboard' });

    // Collect + validate options.
    const opts = {};
    for (const o of lb.options || []) {
      const raw = req.query[o.key];
      const allowed = new Set((o.choices || []).map((c) => c.value));
      opts[o.key] = raw !== undefined && allowed.has(raw) ? raw : o.default;
    }

    const built = lb.build(opts);
    let sql = built.sql;
    const columns = built.columns;
    const params = built.params || [];

    // Merge handling: filter out merged members to avoid duplicates, aggregate will happen naturally? 
    // But better to just hide members from leaderboards
    try {
      if (sql.match(/FROM players\s+p/i)) {
        if (!sql.includes('player_merges')) {
          sql = sql.replace(/FROM players\s+p/i, "FROM players p LEFT JOIN player_merges pm ON pm.member_uuid = p.uuid");
        }
        if (!sql.toLowerCase().includes('pm.member_uuid is null')) {
          if (sql.toLowerCase().includes(' where ')) {
            sql = sql.replace(/WHERE/i, 'WHERE pm.member_uuid IS NULL AND');
          } else if (sql.toLowerCase().includes(' group by ')) {
            sql = sql.replace(/GROUP BY/i, 'WHERE pm.member_uuid IS NULL GROUP BY');
          } else if (sql.toLowerCase().includes(' order by ')) {
            sql = sql.replace(/ORDER BY/i, 'WHERE pm.member_uuid IS NULL ORDER BY');
          } else {
            sql = sql + ' WHERE pm.member_uuid IS NULL';
          }
        }
      }
    } catch (e) {
      // ignore
    }

    // Sorting is restricted to declared columns -> the identifier can never be user input.
    const sortKeys = new Set(columns.map((c) => c.key));
    const sort = sortKeys.has(req.query.sort) ? req.query.sort : built.defaultSort;
    const dir = String(req.query.dir || built.defaultDir).toLowerCase() === 'asc' ? 'ASC' : 'DESC';

    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, parseInt(req.query.pageSize, 10) || 25));
    const offset = (page - 1) * pageSize;

    // If an optional table (e.g. player_advancements) hasn't been created yet,
    // return an empty page rather than failing the whole leaderboard.
    let total = 0;
    let rows = [];
    try {
      const [[countRow]] = await pool.query(
        `SELECT COUNT(*) AS total FROM (${sql}) AS t`,
        params
      );
      total = countRow.total;

      const [result] = await pool.query(
        `SELECT * FROM (${sql}) AS t ORDER BY \`${sort}\` ${dir} LIMIT ? OFFSET ?`,
        [...params, pageSize, offset]
      );
      rows = result;
    } catch (err) {
      if (!isMissingTable(err)) throw err;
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
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
      options: opts,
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
    // The players page lists everyone; a few hundred players is the expected size.
    const limit = Math.min(1000, Math.max(1, parseInt(req.query.limit, 10) || 500));
    const [rows] = await pool.query(
      `SELECT p.uuid, p.name, p.first_seen, p.last_seen
       FROM players p
       LEFT JOIN player_merges m ON m.member_uuid = p.uuid
       WHERE m.member_uuid IS NULL AND p.name LIKE ?
       ORDER BY p.name
       LIMIT ?`,
      [`%${q}%`, limit]
    );
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

async function findPlayer(nameOrUuid) {
  const [rows] = await pool.query(
    `SELECT p.uuid, p.name, p.first_seen, p.last_seen 
     FROM players p
     LEFT JOIN player_merges m ON m.member_uuid = p.uuid
     WHERE (p.name = ? OR p.uuid = ?) AND m.member_uuid IS NULL 
     LIMIT 1`,
    [nameOrUuid, nameOrUuid]
  );
  if (rows[0]) return rows[0];
  // Also check if it's a merged member and return the primary
  const [memberRows] = await pool.query(
    `SELECT p.uuid, p.name, p.first_seen, p.last_seen 
     FROM player_merges m 
     JOIN players p ON p.uuid = m.primary_uuid 
     WHERE m.member_uuid = ? 
     LIMIT 1`,
    [nameOrUuid]
  );
  if (memberRows[0]) return memberRows[0];
  // check if searching by member name
  const [memberByName] = await pool.query(
    `SELECT p.uuid, p.name, p.first_seen, p.last_seen 
     FROM player_merges m 
     JOIN players p ON p.uuid = m.primary_uuid 
     JOIN players pm ON pm.uuid = m.member_uuid 
     WHERE pm.name = ? 
     LIMIT 1`,
    [nameOrUuid]
  );
  return memberByName[0] || null;
}

apiRouter.get('/players/:id', async (req, res, next) => {
  try {
    const merge = req.query.merge !== '0' && req.query.raw !== '1';
    let player = await findPlayer(req.params.id);
    if (!player) return res.status(404).json({ error: 'Player not found' });

    let uuid = player.uuid;
    let uuids = merge ? await getAllMergedUuids(uuid) : [uuid];

    let achievement_count = 0;
    let feature_count = 0;
    let recent = [];
    try {
      // Both counts come from one query instead of two. SUM() returns a
      // DECIMAL, so cast to SIGNED to keep the same JSON type as COUNT() did.
      // Advancement roots are excluded from achievement counts.
      const placeholders = uuids.map(() => '?').join(',');
      const [[adv]] = await pool.query(
        `SELECT CAST(COALESCE(SUM(kind = 'achievement' AND done = 1 AND advancement_id NOT LIKE '%/root'), 0) AS SIGNED) AS achievement_count,
                CAST(COALESCE(SUM(kind = 'tutorial'    AND done = 1), 0) AS SIGNED) AS feature_count
         FROM player_advancements
         WHERE uuid IN (${placeholders})`,
        uuids
      );
      const [rec] = await pool.query(
        `SELECT advancement_id, namespace, earned_at FROM player_advancements
         WHERE uuid IN (${placeholders}) AND kind = 'achievement' AND done = 1 AND earned_at IS NOT NULL
           AND advancement_id NOT LIKE '%/root'
         ORDER BY earned_at DESC LIMIT 10`,
        uuids
      );
      achievement_count = adv.achievement_count;
      feature_count = adv.feature_count;
      recent = rec;
    } catch (err) {
      // player_advancements not created yet -> show zeroes instead of failing.
      if (!isMissingTable(err)) throw err;
    }

    // Per-category row counts, for the stats tabs. All of them come back in a
    // single query (UNION ALL) so the page costs one round trip rather than
    // one per category.
    let categories = merge ? await countCategories(uuid) : await countCategoriesRaw(uuid);
    if (categories.some(c => c.category === 'custom')) {
      try {
        const ph = uuids.map(() => '?').join(',');
        const [rows] = await pool.query(
          `SELECT stat_key, SUM(stat_value) AS total FROM player_stats_custom WHERE uuid IN (${ph}) GROUP BY stat_key`,
          uuids
        );
        const groups = { time_played: 0, travel: 0, combat: 0, interaction: 0, other: 0 };
        const groupKeys = {};
        for (const [g, def] of Object.entries(CUSTOM_GROUPS)) {
          for (const k of def.keys || []) groupKeys[k] = g;
        }
        for (const r of rows) {
          const g = groupKeys[r.stat_key] || 'other';
          groups[g] += Number(r.total || 0);
        }
        categories = categories.filter(c => c.category !== 'custom');
        for (const g of ['time_played', 'travel', 'combat', 'interaction', 'other']) {
          if (groups[g] > 0) categories.push({ category: `custom_${g}`, count: groups[g] });
        }
      } catch (e) {
      }
    }

    res.json({
      player,
      achievements: { count: achievement_count, recent },
      features: { count: feature_count },
      categories,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * Row count per stat category for one player.
 *
 * Normally a single UNION ALL query. If one of the stat tables does not exist
 * (the app can run against a partially populated database) the combined query
 * fails as a whole, so it falls back to counting each category separately and
 * simply skipping the ones that are missing.
 */
async function countCategories(uuid) {
  const uuids = await getAllMergedUuids(uuid);
  const lookup = itemClassReady();
  const placeholders = uuids.map(() => '?').join(',');
  try {
    const { sql, params } = buildCategoryCounts(uuid, { lookup });
    // buildCategoryCounts expects a single uuid; replace with IN clause
    const modifiedSql = sql.replace(/u\.uuid = \?/g, `u.uuid IN (${placeholders})`);
    const modifiedParams = [...Array(11).fill().map((_, i) => {
      // Count how many times uuid placeholder appears
      return uuids;
    }).flat().concat(params.filter((_, idx) => idx % 11 !== 0))];
    // Simpler: just rebuild
    const [rows] = await pool.query(
      `SELECT 'killed_by' AS c, COUNT(*) AS n FROM player_stats_killed_by WHERE uuid IN (${placeholders})
       UNION ALL
       SELECT 'killed' AS c, COUNT(*) AS n FROM player_stats_killed WHERE uuid IN (${placeholders})
       UNION ALL
       SELECT 'custom' AS c, COUNT(*) AS n FROM player_stats_custom WHERE uuid IN (${placeholders})
       UNION ALL
       SELECT 'crafted' AS c, COUNT(*) AS n FROM player_stats_crafted WHERE uuid IN (${placeholders})
       UNION ALL
       SELECT 'used' AS c, COUNT(*) AS n FROM player_stats_used WHERE uuid IN (${placeholders})
       UNION ALL
       SELECT 'mined' AS c, COUNT(*) AS n FROM player_stats_mined WHERE uuid IN (${placeholders})
       UNION ALL
       SELECT 'broken' AS c, COUNT(*) AS n FROM player_stats_broken WHERE uuid IN (${placeholders})
       UNION ALL
       SELECT 'dropped' AS c, COUNT(*) AS n FROM player_stats_dropped WHERE uuid IN (${placeholders})
       UNION ALL
       SELECT 'picked_up' AS c, COUNT(*) AS n FROM player_stats_picked_up WHERE uuid IN (${placeholders})`,
      [...uuids, ...uuids, ...uuids, ...uuids, ...uuids, ...uuids, ...uuids, ...uuids, ...uuids]
    );
    const categories = rows
      .filter((r) => Number(r.n) > 0)
      .map((r) => ({ category: r.c, count: Number(r.n) }));
    
    // Recalculate used groups properly
    if (lookup) {
      categories.length = 0;
      for (const groupId of USED_GROUP_IDS) {
        const filter = usedGroupFilter(groupId, 'u', { lookup });
        const [[{ count }]] = await pool.query(
          `SELECT COUNT(*) AS count FROM player_stats_used u ${filter.join}
           WHERE u.uuid IN (${placeholders}) AND ${filter.where}`,
          [...uuids, ...filter.params]
        );
        if (count > 0) categories.push({ category: groupId, count });
      }
      // add others
      for (const cat of ['mined','broken','custom','killed','crafted','dropped','killed_by','picked_up']) {
        const [[{ count }]] = await pool.query(`SELECT COUNT(*) AS count FROM player_stats_${cat} WHERE uuid IN (${placeholders})`, uuids);
        if (count > 0) categories.push({ category: cat, count });
      }
    }
    return categories;
  } catch (err) {
    if (!isMissingTable(err)) throw err;
  }

  const categories = [];
  for (const category of STAT_CATEGORIES) {
    const table = tableForCategory(category);
    try {
      if (category === 'used') {
        for (const groupId of USED_GROUP_IDS) {
          const filter = usedGroupFilter(groupId, 'u', { lookup });
          const [[{ count }]] = await pool.query(
            `SELECT COUNT(*) AS count FROM ${table} u ${filter.join}
             WHERE u.uuid IN (${placeholders}) AND ${filter.where}`,
            [...uuids, ...filter.params]
          );
          if (count > 0) categories.push({ category: groupId, count });
        }
        continue;
      }
      const [[{ count }]] = await pool.query(
        `SELECT COUNT(*) AS count FROM ${table} WHERE uuid IN (${placeholders})`,
        uuids
      );
      if (count > 0) categories.push({ category, count });
    } catch (err) {
      if (!isMissingTable(err)) throw err;
    }
  }
  return categories;
}

async function countCategoriesRaw(uuid) {
  const lookup = itemClassReady();
  const categories = [];
  for (const category of STAT_CATEGORIES) {
    const table = tableForCategory(category);
    try {
      if (category === 'used') {
        for (const groupId of USED_GROUP_IDS) {
          const filter = usedGroupFilter(groupId, 'u', { lookup });
          const [[{ count }]] = await pool.query(
            `SELECT COUNT(*) AS count FROM ${table} u ${filter.join}
             WHERE u.uuid = ? AND ${filter.where}`,
            [uuid, ...filter.params]
          );
          if (count > 0) categories.push({ category: groupId, count });
        }
        continue;
      }
      const [[{ count }]] = await pool.query(
        `SELECT COUNT(*) AS count FROM ${table} WHERE uuid = ?`,
        [uuid]
      );
      if (count > 0) categories.push({ category, count });
    } catch (err) {
      if (!isMissingTable(err)) throw err;
    }
  }
  return categories;
}

apiRouter.get('/players/:id/stats/:category', async (req, res, next) => {
  try {
    const category = req.params.category;
    if (category.startsWith('custom_')) {
      const merge = req.query.merge !== '0' && req.query.raw !== '1';
      const player = await findPlayer(req.params.id);
      if (!player) return res.status(404).json({ error: 'Player not found' });
      const uuids = merge ? await getAllMergedUuids(player.uuid) : [player.uuid];
      const placeholders = uuids.map(() => '?').join(',');
      const group = category.replace('custom_', '');
      const keys = CUSTOM_GROUPS[group]?.keys || [];
      if (keys.length === 0 && group === 'other') {
        // all others
        const groupKeysSet = new Set();
        for (const [g, def] of Object.entries(CUSTOM_GROUPS)) {
          if (g !== 'other') for (const k of def.keys || []) groupKeysSet.add(k);
        }
        const [rows] = await pool.query(
          `SELECT stat_key, SUM(stat_value) AS stat_value FROM player_stats_custom WHERE uuid IN (${placeholders}) AND stat_key NOT IN (${Array(groupKeysSet.size).fill('?').join(',')}) GROUP BY stat_key ORDER BY stat_value DESC`,
          [...uuids, ...Array.from(groupKeysSet)]
        );
        return res.json({ category, rows, sort: 'value', dir: 'desc', page: 1, pageSize: rows.length, total: rows.length, totalPages: 1 });
      }
      const [rows] = await pool.query(
        `SELECT stat_key, SUM(stat_value) AS stat_value FROM player_stats_custom WHERE uuid IN (${placeholders}) AND stat_key IN (${keys.map(() => '?').join(',')}) GROUP BY stat_key ORDER BY stat_value DESC`,
        [...uuids, ...keys]
      );
      return res.json({ category, rows, sort: 'value', dir: 'desc', page: 1, pageSize: rows.length, total: rows.length, totalPages: 1 });
    }
    const isUsedGroupCategory = isUsedGroup(category);
    if (!isUsedGroupCategory && !STAT_CATEGORY_SET.has(category)) {
      return res.status(400).json({ error: 'Unknown stat category' });
    }
    const merge = req.query.merge !== '0' && req.query.raw !== '1';
    const player = await findPlayer(req.params.id);
    if (!player) return res.status(404).json({ error: 'Player not found' });
    const uuids = merge ? await getAllMergedUuids(player.uuid) : [player.uuid];
    const placeholders = uuids.map(() => '?').join(',');

    // Virtual `used_*` categories are filtered views of player_stats_used.
    const table = isUsedGroupCategory ? tableForCategory('used') : tableForCategory(category);
    // With the item_class lookup table the split is a join on a unique key;
    // without it, the rule is evaluated with EXISTS subqueries per row.
    const filter = isUsedGroupCategory
      ? usedGroupFilter(category, 'u', { lookup: itemClassReady() })
      : null;
    const extraWhere = filter ? ` AND ${filter.where}` : '';
    const extraParams = filter ? filter.params : [];
    const sortKey = req.query.sort === 'key' ? 'key' : 'value';
    const dir = String(req.query.dir || 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, parseInt(req.query.pageSize, 10) || 50));
    const offset = (page - 1) * pageSize;

    // A virtual category needs 'u' as the alias so the filter can reference it.
    const from = isUsedGroupCategory ? `${table} u ${filter.join}` : table;
    const uuidExpr = isUsedGroupCategory ? 'u.uuid' : 'uuid';
    const keyExpr = isUsedGroupCategory ? 'u.stat_key' : 'stat_key';
    const valExpr = isUsedGroupCategory ? 'u.stat_value' : 'stat_value';
    const orderExpr = sortKey === 'key' ? keyExpr : valExpr;

    let total = 0;
    let rows = [];
    try {
      const [[countRow]] = await pool.query(
        `SELECT COUNT(DISTINCT ${keyExpr}) AS total FROM ${from} WHERE ${uuidExpr} IN (${placeholders})${extraWhere}`,
        [...uuids, ...extraParams]
      );
      const [result] = await pool.query(
        `SELECT ${keyExpr} AS stat_key, SUM(${valExpr}) AS stat_value FROM ${from}
         WHERE ${uuidExpr} IN (${placeholders})${extraWhere}
         GROUP BY ${keyExpr}
         ORDER BY ${orderExpr} ${dir}
         LIMIT ? OFFSET ?`,
        [...uuids, ...extraParams, pageSize, offset]
      );
      total = countRow.total;
      rows = result;
    } catch (err) {
      if (!isMissingTable(err)) throw err;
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
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
    });
  } catch (err) {
    next(err);
  }
});

apiRouter.get('/players/:id/features', async (req, res, next) => {
  try {
    const merge = req.query.merge !== '0' && req.query.raw !== '1';
    const player = await findPlayer(req.params.id);
    if (!player) return res.status(404).json({ error: 'Player not found' });
    const uuids = merge ? await getAllMergedUuids(player.uuid) : [player.uuid];
    const placeholders = uuids.map(() => '?').join(',');
    let rows = [];
    try {
      [rows] = await pool.query(
        `SELECT advancement_id, namespace, MAX(done) AS done, MAX(earned_at) AS earned_at FROM player_advancements
         WHERE uuid IN (${placeholders}) AND kind = 'tutorial'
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
    const merge = req.query.merge !== '0' && req.query.raw !== '1';
    const player = await findPlayer(req.params.id);
    if (!player) return res.status(404).json({ error: 'Player not found' });
    const uuids = merge ? await getAllMergedUuids(player.uuid) : [player.uuid];
    const placeholders = uuids.map(() => '?').join(',');

    const requestedKinds = String(req.query.kind || 'achievement,tutorial')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s === 'achievement' || s === 'tutorial' || s === 'recipe');
    const kinds = requestedKinds.length ? requestedKinds : ['achievement', 'tutorial'];

    const q = String(req.query.q || '').trim();
    const sortKey = PLAYER_ADV_SORTS[req.query.sort] ? req.query.sort : 'earned';
    const sortColumn = PLAYER_ADV_SORTS[sortKey];
    const dir = String(req.query.dir || 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, parseInt(req.query.pageSize, 10) || 50));
    const offset = (page - 1) * pageSize;

    let total = 0;
    let rows = [];
    try {
      const where = [`uuid IN (${placeholders})`, `done = 1`, `kind IN (${kinds.map(() => '?').join(', ')})`];
      const params = [...uuids, ...kinds];
      if (q) {
        where.push('advancement_id LIKE ?');
        params.push(`%${q}%`);
      }
      const whereSql = where.join(' AND ');

      const [[countRow]] = await pool.query(
        `SELECT COUNT(DISTINCT advancement_id) AS total FROM player_advancements WHERE ${whereSql}`,
        params
      );
      total = countRow.total;

      [rows] = await pool.query(
        `SELECT advancement_id, namespace, kind, MAX(earned_at) AS earned_at
         FROM player_advancements
         WHERE ${whereSql}
         GROUP BY advancement_id, namespace, kind
         ORDER BY ${sortColumn} ${dir}, advancement_id ASC
         LIMIT ? OFFSET ?`,
        [...params, pageSize, offset]
      );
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
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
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
    let namespaces = [];
    let entries = [];
    try {
      [namespaces] = await pool.query(
        `SELECT namespace, COUNT(DISTINCT advancement_id) AS entries
         FROM player_advancements
         WHERE kind = 'tutorial'
         GROUP BY namespace
         ORDER BY entries DESC`
      );
      [entries] = await pool.query(
        `SELECT advancement_id, namespace, SUM(done) AS players, COUNT(*) AS seen_by
         FROM player_advancements
         WHERE kind = 'tutorial'
         GROUP BY advancement_id, namespace
         ORDER BY namespace, advancement_id`
      );
    } catch (err) {
      if (!isMissingTable(err)) throw err;
    }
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
    const requestedKinds = String(req.query.kind || 'achievement,tutorial')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s === 'achievement' || s === 'tutorial' || s === 'recipe');
    const kinds = requestedKinds.length ? requestedKinds : ['achievement', 'tutorial'];

    // Filter: restrict to specific namespaces (repeatable / comma-separated).
    const namespaces = String(req.query.namespace || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 100);

    const q = String(req.query.q || '').trim();
    const sortKey = ADVANCEMENT_SORTS[req.query.sort] ? req.query.sort : 'players';
    const sortColumn = ADVANCEMENT_SORTS[sortKey];
    const dir = String(req.query.dir || 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, parseInt(req.query.pageSize, 10) || 25));
    const offset = (page - 1) * pageSize;

    let total = 0;
    let rows = [];
    let availableNamespaces = [];
    try {
      const where = [`kind IN (${kinds.map(() => '?').join(', ')})`, 'done = 1'];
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

      const [[countRow]] = await pool.query(
        `SELECT COUNT(DISTINCT advancement_id) AS total
         FROM player_advancements WHERE ${whereSql}`,
        params
      );
      total = countRow.total;

      [rows] = await pool.query(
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

      // Namespaces that actually have data, for the filter UI. One row per
      // namespace, with the kinds it contains so the UI can show a breakdown.
      [availableNamespaces] = await pool.query(
        `SELECT namespace,
                COUNT(DISTINCT advancement_id) AS entries,
                GROUP_CONCAT(DISTINCT kind ORDER BY kind) AS kinds
         FROM player_advancements
         WHERE done = 1
         GROUP BY namespace
         ORDER BY entries DESC`
      );
    } catch (err) {
      if (!isMissingTable(err)) throw err;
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
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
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
    const dir = String(req.query.dir || 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, parseInt(req.query.pageSize, 10) || 50));
    const offset = (page - 1) * pageSize;

    // Players with no known name fall back to their UUID, which has no row in
    // `players`; sort/search on the coalesced value so they are not dropped.
    const nameExpr = 'COALESCE(p.name, pa.uuid)';

    let total = 0;
    let rows = [];
    try {
      const where = ['pa.advancement_id = ?', 'pa.done = 1'];
      const params = [advancementId];
      if (q) {
        where.push(`${nameExpr} LIKE ?`);
        params.push(`%${q}%`);
      }
      const whereSql = where.join(' AND ');

      const [[countRow]] = await pool.query(
        `SELECT COUNT(*) AS total
         FROM player_advancements pa
         LEFT JOIN players p ON p.uuid = pa.uuid
         WHERE ${whereSql}`,
        params
      );
      total = countRow.total;

      // NULL earned_at sorts last in both directions.
      const sortColumn = sortKey === 'name' ? nameExpr : 'pa.earned_at';
      [rows] = await pool.query(
        `SELECT ${nameExpr} AS name, pa.uuid, pa.earned_at
         FROM player_advancements pa
         LEFT JOIN players p ON p.uuid = pa.uuid
         WHERE ${whereSql}
         ORDER BY ${sortColumn} IS NULL, ${sortColumn} ${dir}, ${nameExpr} ASC
         LIMIT ? OFFSET ?`,
        [...params, pageSize, offset]
      );
    } catch (err) {
      if (!isMissingTable(err)) throw err;
    }

    res.json({
      advancement_id: advancementId,
      q,
      sort: sortKey,
      dir: dir.toLowerCase(),
      page,
      pageSize,
      total,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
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
    const [rows] = await pool.query(
      `SELECT p1.name AS primary_name, GROUP_CONCAT(DISTINCT p2.name) AS members
       FROM player_merges m
       LEFT JOIN players p1 ON p1.uuid = m.primary_uuid
       LEFT JOIN players p2 ON p2.uuid = m.member_uuid
       GROUP BY m.primary_uuid, p1.name`
    );
    res.json({ merged: rows.map(r => ({ primary: r.primary_name, members: (r.members||'').split(',').filter(Boolean) })) });
  } catch (err) {
    next(err);
  }
});
