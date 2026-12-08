import express from 'express';
import { pool } from '../db.js';
import { config } from '../config.js';
import {
  getMergeSettings,
  setAutoMerge,
  listMerges,
  findAutoMergeCandidates,
  applyAutoMerges,
  mergePlayers,
  unmergePlayer,
} from '../playerMerges.js';
import { getFloodgatePrefix, setFloodgatePrefix } from '../settings.js';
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
  loginKey,
  isLoginBlocked,
  retryAfterSeconds,
  recordLoginFailure,
  clearLoginFailures,
} from '../rateLimit.js';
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
import { listItems, classifyItems, setPinned, ITEM_FILTERS, CLASS_CHOICES } from '../itemAdmin.js';
import { syncHeads, isHeadSyncRunning } from '../headSync.js';
import {
  getStatsSyncSettings,
  saveStatsSyncSettings,
  startStatsSync,
  getStatsSyncStatus,
  cancelStatsSync,
} from '../statsSync.js';
import { friendlyErrorMessage } from '../errors.js';
import { isReadOnlyStatement } from '../sqlGuard.js';

export const adminRouter = express.Router();

const MAX_RESULT_ROWS = 1000;
const QUERY_TIMEOUT_MS = 15000;

// ---------------------------------------------------------------------------
// auth (public)
// ---------------------------------------------------------------------------

adminRouter.post('/login', (req, res) => {
  const { username, password } = req.body || {};
  const key = loginKey(req, username);
  if (isLoginBlocked(key)) {
    const retry = retryAfterSeconds(key);
    res.set('Retry-After', String(retry));
    return res.status(429).json({
      error: `Too many failed sign-ins. Try again in ${Math.ceil(retry / 60)} minute(s).`,
    });
  }
  if (!checkCredentials(username, password)) {
    recordLoginFailure(key);
    return res.status(401).json({ error: 'Invalid username or password' });
  }
  clearLoginFailures(key);
  res.cookie(COOKIE_NAME, issueToken(), cookieOptions());
  res.json({ authenticated: true, user: config.admin.user });
});

adminRouter.post('/logout', (_req, res) => {
  res.clearCookie(COOKIE_NAME, { path: '/' });
  res.json({ authenticated: false });
});

adminRouter.get('/session', (req, res) => {
  const cookies = parseCookies(req.headers.cookie);
  const authenticated = verifyToken(cookies[COOKIE_NAME]);
  // Only reveal the configured admin name to an authenticated session.
  res.json(authenticated ? { authenticated: true, user: config.admin.user } : { authenticated: false });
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

    if (!allowWrite && !isReadOnlyStatement(sql)) {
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

// ---------------------------------------------------------------------------
// player head sync
// ---------------------------------------------------------------------------

adminRouter.get('/heads/sync', (_req, res) => {
  res.json({ running: isHeadSyncRunning() });
});

adminRouter.post('/heads/sync', async (req, res) => {
  try {
    if (isHeadSyncRunning()) {
      return res.status(409).json({ error: 'A head sync is already running.' });
    }
    const result = await syncHeads({
      force: Boolean(req.body?.force),
      allowDefault:
        req.body?.allowDefault === undefined
          ? config.skins.bedrockAllowDefault
          : Boolean(req.body.allowDefault),
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.sqlMessage || err.message });
  }
});

// ---------------------------------------------------------------------------
// stats sync (bundled ingestion scripts)
// ---------------------------------------------------------------------------

adminRouter.get('/stats-sync', async (_req, res) => {
  try {
    res.json({
      settings: await getStatsSyncSettings(),
      status: getStatsSyncStatus(),
    });
  } catch (err) {
    console.error('[admin] stats-sync status failed:', err);
    res.status(err.status || 500).json({ error: friendlyErrorMessage(err) });
  }
});

adminRouter.get('/stats-sync/status', (_req, res) => {
  res.json({ status: getStatsSyncStatus() });
});

adminRouter.post('/stats-sync', async (req, res) => {
  try {
    const settings = await saveStatsSyncSettings(req.body || {});
    res.json({ settings, status: getStatsSyncStatus() });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('[admin] stats-sync save failed:', err);
    res.status(500).json({ error: friendlyErrorMessage(err) });
  }
});

adminRouter.post('/stats-sync/run', async (req, res) => {
  try {
    const status = await startStatsSync({
      trigger: 'manual',
      dryRun: Boolean(req.body?.dryRun),
    });
    res.status(202).json({ status });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('[admin] stats-sync run failed:', err);
    res.status(500).json({ error: friendlyErrorMessage(err) });
  }
});

adminRouter.post('/stats-sync/cancel', (_req, res) => {
  try {
    res.json({ status: cancelStatsSync() });
  } catch (err) {
    if (!err.status) console.error('[admin] stats-sync cancel failed:', err);
    res.status(err.status || 500).json({ error: err.message || 'Internal server error' });
  }
});

// ---------------------------------------------------------------------------
// item classification
// ---------------------------------------------------------------------------

// Every item that appears in the `used` table, with the automatic
// classification, who set it, and whether it is protected from the automatic
// rule. Supports filtering, sorting, searching and pagination.
adminRouter.get('/items', async (req, res, next) => {
  try {
    const data = await listItems({
      filter: String(req.query.filter || 'all'),
      q: String(req.query.q || '').trim(),
      sort: String(req.query.sort || 'uses'),
      dir: String(req.query.dir || 'desc'),
      page: req.query.page,
      pageSize: req.query.pageSize,
    });
    res.json({ ...data, filters: ITEM_FILTERS, classes: CLASS_CHOICES });
  } catch (err) {
    next(err);
  }
});

// Classify items by hand. `pin` also marks them "do not auto-classify", which
// is what makes the manual choice survive the next automatic rebuild.
adminRouter.post('/items/classify', async (req, res, next) => {
  try {
    const { items, cls, pin } = req.body || {};
    const result = await classifyItems(items, cls, { pin: Boolean(pin) });
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.sqlMessage || err.message });
  }
});

// Turn the "do not auto-classify" flag on or off.
adminRouter.post('/items/pin', async (req, res, next) => {
  try {
    const { items, pinned } = req.body || {};
    const result = await setPinned(items, Boolean(pinned));
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.sqlMessage || err.message });
  }
});

// ---------------------------------------------------------------------------
// player merges
// ---------------------------------------------------------------------------

adminRouter.get('/merges', async (_req, res, next) => {
  try {
    const [settings, floodgatePrefix, merges, candidates, playersRes] = await Promise.all([
      getMergeSettings(),
      getFloodgatePrefix(),
      listMerges(),
      findAutoMergeCandidates(),
      pool.query('SELECT uuid, name FROM players ORDER BY name'),
    ]);
    const players = Array.isArray(playersRes[0]) ? playersRes[0] : playersRes;
    res.json({
      settings: {
        ...settings,
        floodgate_prefix: floodgatePrefix,
        auto_merge_allowed: Boolean(floodgatePrefix),
      },
      merges,
      candidates,
      players,
    });
  } catch (err) {
    next(err);
  }
});

adminRouter.post('/merges/settings', async (req, res, next) => {
  try {
    const body = req.body || {};
    if (Object.hasOwn(body, 'auto_merge')) {
      await setAutoMerge(Boolean(body.auto_merge));
    }
    if (Object.hasOwn(body, 'floodgate_prefix')) {
      await setFloodgatePrefix(body.floodgate_prefix);
    }
    const [settings, floodgatePrefix] = await Promise.all([
      getMergeSettings(),
      getFloodgatePrefix(),
    ]);
    res.json({
      ...settings,
      floodgate_prefix: floodgatePrefix,
      auto_merge_allowed: Boolean(floodgatePrefix),
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

adminRouter.post('/merges/auto', async (_req, res, next) => {
  try {
    const result = await applyAutoMerges();
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

adminRouter.post('/merges', async (req, res, next) => {
  try {
    const { primary_uuid, member_uuid } = req.body || {};
    const result = await mergePlayers(primary_uuid, member_uuid, 'manual');
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

adminRouter.delete('/merges/:memberUuid', async (req, res, next) => {
  try {
    const result = await unmergePlayer(req.params.memberUuid);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});
