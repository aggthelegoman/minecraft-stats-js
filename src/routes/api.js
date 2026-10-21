import express from 'express';
import { pool } from '../db.js';
import { config } from '../config.js';
import { leaderboards, getLeaderboard, leaderboardMeta } from '../leaderboards.js';
import {
  listCustomLeaderboards,
  getCustomLeaderboard,
  toDefinition,
} from '../customLeaderboards.js';
import { STAT_CATEGORIES, STAT_CATEGORY_SET, tableForCategory } from '../categories.js';
import { isMissingTable } from '../ensureTables.js';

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
    const columns = built.columns;
    const params = built.params || [];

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
        `SELECT COUNT(*) AS total FROM (${built.sql}) AS t`,
        params
      );
      total = countRow.total;

      const [result] = await pool.query(
        `SELECT * FROM (${built.sql}) AS t ORDER BY \`${sort}\` ${dir} LIMIT ? OFFSET ?`,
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
      `SELECT uuid, name, first_seen, last_seen
       FROM players
       WHERE name LIKE ?
       ORDER BY name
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
    'SELECT uuid, name, first_seen, last_seen FROM players WHERE name = ? OR uuid = ? LIMIT 1',
    [nameOrUuid, nameOrUuid]
  );
  return rows[0] || null;
}

apiRouter.get('/players/:id', async (req, res, next) => {
  try {
    const player = await findPlayer(req.params.id);
    if (!player) return res.status(404).json({ error: 'Player not found' });

    const uuid = player.uuid;

    let achievement_count = 0;
    let feature_count = 0;
    let recent = [];
    try {
      const [[ach]] = await pool.query(
        `SELECT COUNT(*) AS achievement_count FROM player_advancements
         WHERE uuid = ? AND kind = 'achievement' AND done = 1`,
        [uuid]
      );
      const [[feat]] = await pool.query(
        `SELECT COUNT(*) AS feature_count FROM player_advancements
         WHERE uuid = ? AND kind = 'tutorial' AND done = 1`,
        [uuid]
      );
      const [rec] = await pool.query(
        `SELECT advancement_id, namespace, earned_at FROM player_advancements
         WHERE uuid = ? AND kind = 'achievement' AND done = 1 AND earned_at IS NOT NULL
         ORDER BY earned_at DESC LIMIT 10`,
        [uuid]
      );
      achievement_count = ach.achievement_count;
      feature_count = feat.feature_count;
      recent = rec;
    } catch (err) {
      // player_advancements not created yet -> show zeroes instead of failing.
      if (!isMissingTable(err)) throw err;
    }

    // Per-category row counts + top entry, for the stats tabs.
    const categories = [];
    for (const category of STAT_CATEGORIES) {
      const table = tableForCategory(category);
      try {
        const [[{ count }]] = await pool.query(
          `SELECT COUNT(*) AS count FROM ${table} WHERE uuid = ?`,
          [uuid]
        );
        if (count > 0) categories.push({ category, count });
      } catch (err) {
        if (!isMissingTable(err)) throw err;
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

apiRouter.get('/players/:id/stats/:category', async (req, res, next) => {
  try {
    const category = req.params.category;
    if (!STAT_CATEGORY_SET.has(category)) {
      return res.status(400).json({ error: 'Unknown stat category' });
    }
    const player = await findPlayer(req.params.id);
    if (!player) return res.status(404).json({ error: 'Player not found' });

    const table = tableForCategory(category);
    const sortKey = req.query.sort === 'key' ? 'key' : 'value';
    const sortColumn = sortKey === 'key' ? 'stat_key' : 'stat_value';
    const dir = String(req.query.dir || 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, parseInt(req.query.pageSize, 10) || 50));
    const offset = (page - 1) * pageSize;

    let total = 0;
    let rows = [];
    try {
      const [[countRow]] = await pool.query(
        `SELECT COUNT(*) AS total FROM ${table} WHERE uuid = ?`,
        [player.uuid]
      );
      const [result] = await pool.query(
        `SELECT stat_key, stat_value FROM ${table}
         WHERE uuid = ? ORDER BY ${sortColumn} ${dir} LIMIT ? OFFSET ?`,
        [player.uuid, pageSize, offset]
      );
      total = countRow.total;
      rows = result;
    } catch (err) {
      if (!isMissingTable(err)) throw err;
    }

    res.json({
      category,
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
    const player = await findPlayer(req.params.id);
    if (!player) return res.status(404).json({ error: 'Player not found' });
    let rows = [];
    try {
      [rows] = await pool.query(
        `SELECT advancement_id, namespace, done, earned_at FROM player_advancements
         WHERE uuid = ? AND kind = 'tutorial'
         ORDER BY namespace, advancement_id`,
        [player.uuid]
      );
    } catch (err) {
      if (!isMissingTable(err)) throw err;
    }
    res.json(rows);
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
