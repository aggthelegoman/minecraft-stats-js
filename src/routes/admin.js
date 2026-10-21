import express from 'express';
import { pool } from '../db.js';
import { config } from '../config.js';
import {
  checkCredentials,
  issueToken,
  verifyToken,
  parseCookies,
  requireAdmin,
  COOKIE_NAME,
  cookieOptions,
} from '../auth.js';
import {
  createCustomLeaderboard,
  deleteCustomLeaderboard,
  listCustomLeaderboards,
  slugify,
} from '../customLeaderboards.js';
import { leaderboards } from '../leaderboards.js';
import {
  rebuildItemClass,
  itemClassStatus,
  ensureItemClassTable,
} from '../itemClass.js';

export const adminRouter = express.Router();

const MAX_RESULT_ROWS = 1000;
const QUERY_TIMEOUT_MS = 15000;

// A statement that is considered a write and needs an explicit opt-in.
const WRITE_RE =
  /^\s*(insert|update|delete|replace|drop|alter|create|truncate|rename|grant|revoke|load|call|set|use|lock|unlock|analyze|optimize|repair|flush|kill)\b/i;

// ---------------------------------------------------------------------------
// auth (public)
// ---------------------------------------------------------------------------

adminRouter.post('/login', (req, res) => {
  const { username, password } = req.body || {};
  if (!checkCredentials(username, password)) {
    return res.status(401).json({ error: 'Invalid username or password' });
  }
  res.cookie(COOKIE_NAME, issueToken(), cookieOptions(12 * 3600 * 1000));
  res.json({ authenticated: true, user: config.admin.user });
});

adminRouter.post('/logout', (_req, res) => {
  res.clearCookie(COOKIE_NAME, { path: '/' });
  res.json({ authenticated: false });
});

adminRouter.get('/session', (req, res) => {
  const cookies = parseCookies(req.headers.cookie);
  res.json({ authenticated: verifyToken(cookies[COOKIE_NAME]), user: config.admin.user });
});

// ---------------------------------------------------------------------------
// everything below requires a session
// ---------------------------------------------------------------------------

adminRouter.use(requireAdmin);

adminRouter.post('/query', async (req, res, next) => {
  try {
    const sql = String(req.body?.sql || '').trim();
    const allowWrite = Boolean(req.body?.allowWrite);
    if (!sql) return res.status(400).json({ error: 'No SQL provided' });

    if (WRITE_RE.test(sql) && !allowWrite) {
      return res.status(400).json({
        error: 'This looks like a write statement. Tick “allow write” to run it.',
      });
    }

    const started = Date.now();
    let result;
    let fields;
    try {
      [result, fields] = await pool.query({ sql, timeout: QUERY_TIMEOUT_MS });
    } catch (err) {
      return res.status(400).json({ error: err.sqlMessage || err.message, code: err.code });
    }
    const elapsedMs = Date.now() - started;

    if (Array.isArray(result)) {
      const columns = (fields || []).map((f) => ({ key: f.name, label: f.name }));
      return res.json({
        type: 'rows',
        columns,
        rows: result.slice(0, MAX_RESULT_ROWS),
        rowCount: result.length,
        truncated: result.length > MAX_RESULT_ROWS,
        elapsedMs,
      });
    }
    res.json({
      type: 'result',
      affectedRows: result.affectedRows ?? 0,
      insertId: result.insertId ?? null,
      info: result.info ?? '',
      elapsedMs,
    });
  } catch (err) {
    next(err);
  }
});

adminRouter.get('/leaderboards', async (_req, res, next) => {
  try {
    const rows = await listCustomLeaderboards();
    res.json(rows.map((r) => ({ slug: r.slug, title: r.title, description: r.description })));
  } catch (err) {
    next(err);
  }
});

adminRouter.post('/leaderboards', async (req, res, next) => {
  try {
    const { title, description, sql } = req.body || {};
    if (!title || !String(title).trim()) {
      return res.status(400).json({ error: 'A title is required.' });
    }
    const desiredSlug = slugify(req.body?.slug || title);
    if (leaderboards.some((lb) => lb.id === desiredSlug)) {
      return res.status(400).json({ error: `“${desiredSlug}” is already a built-in leaderboard.` });
    }
    const row = await createCustomLeaderboard({ slug: desiredSlug, title, description, sql });
    res.status(201).json({ slug: row.slug, title: row.title, description: row.description });
  } catch (err) {
    // Validation / SQL errors are the user's fault -> 400.
    res.status(400).json({ error: err.sqlMessage || err.message });
  }
});

adminRouter.delete('/leaderboards/:slug', async (req, res, next) => {
  try {
    const ok = await deleteCustomLeaderboard(req.params.slug);
    if (!ok) return res.status(404).json({ error: 'Not found' });
    res.json({ deleted: true });
  } catch (err) {
    next(err);
  }
});

// The item_class lookup table caches which items are blocks, tools or other.
// It refreshes on a timer, but you can force a rebuild here - useful right
// after a stats ingest so the split is up to date immediately.
adminRouter.get('/item-class', (_req, res, next) => {
  try {
    res.json(itemClassStatus());
  } catch (err) {
    next(err);
  }
});

adminRouter.post('/item-class/rebuild', async (_req, res, next) => {
  try {
    await ensureItemClassTable();
    const { rows, ms } = await rebuildItemClass();
    res.json({ rebuilt: true, rows, ms, ...itemClassStatus() });
  } catch (err) {
    res.status(500).json({ error: err.sqlMessage || err.message });
  }
});
