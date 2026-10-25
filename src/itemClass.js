// The `item_class` lookup table.
//
// It answers one question: is a given item a block, a tool/gear item, or
// something else? The answer is derived from the `mined` and `broken` tables
// (see src/usedGroups.js for the rule) but is stored once per *distinct item*
// rather than being recomputed for every row.
//
// Why bother? `player_stats_mined` holds one row per player per item, so its
// index grows with the size of the server and the optimizer estimates hundreds
// of rows to probe for each item. `item_class` holds exactly one row per item
// (867 rows today), so the lookup is a unique-key probe no matter how many
// players the server has. Measured server-side at 1x/10x/50x/100x of the
// current data, the lookup stays flat at ~0.56 ms while the EXISTS form creeps
// from 0.71 ms to 0.92 ms. See docs/performance-notes.md.
//
// The table is rebuilt rather than updated in place: a full rebuild takes ~4 ms
// and guarantees the result is exactly what the rule says, with no chance of
// drift. It is refreshed on a timer, at startup, and on demand via the admin
// endpoint.

import { pool } from './db.js';
import { config } from './config.js';
import { ITEM_CLASS_TABLE, ITEM_CLASS, itemClassExpression } from './usedGroups.js';

export { ITEM_CLASS_TABLE, ITEM_CLASS };

// Used when the source tables cannot be inspected (e.g. they do not exist yet).
const FALLBACK_CHARSET = 'utf8mb4';
const FALLBACK_COLLATION = 'utf8mb4_unicode_ci';

let ready = false;
let refreshTimer = null;
let inFlight = null;

const status = {
  at: null,
  ms: null,
  rows: null,
  error: null,
  rebuilds: 0,
};

/** True when the lookup table exists and can be used. */
export function itemClassReady() {
  return ready;
}

/** Diagnostics for the admin page / debugging. */
export function itemClassStatus() {
  return { ready, ...status, table: ITEM_CLASS_TABLE };
}

/**
 * The collation of `player_stats_used.stat_key`.
 *
 * This matters: MySQL/MariaDB refuse to compare two columns whose collations
 * differ ("Illegal mix of collations", error 1267). The live database may use a
 * different collation than our schema (e.g. utf8mb4_general_ci vs
 * utf8mb4_unicode_ci), so the lookup table copies whatever the source uses
 * instead of hardcoding one.
 */
async function sourceCollation() {
  try {
    const [[row]] = await pool.query(
      `SELECT CHARACTER_SET_NAME AS cs, COLLATION_NAME AS co
         FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME = 'player_stats_used'
          AND COLUMN_NAME = 'stat_key'`
    );
    if (row && row.cs && row.co) return { cs: row.cs, co: row.co };
  } catch {
    // fall through to the default
  }
  return { cs: FALLBACK_CHARSET, co: FALLBACK_COLLATION };
}

/**
 * Create the lookup table if it does not exist. Safe to call repeatedly.
 *
 * The table carries two extra columns beyond the classification itself:
 *
 *   source  'auto'   - the classification was derived from mined/broken
 *           'manual' - an admin set it from the admin console
 *   pinned  1        - "do not auto-classify": the automatic rule must leave
 *           this item alone, so the admin's choice survives every rebuild.
 *           0        - the automatic rule may (re)classify this item, even if
 *                      an admin has classified it by hand.
 *
 * @returns {Promise<boolean>} true when the table is present afterwards
 */
export async function ensureItemClassTable() {
  if (!config.itemClass.enabled) return false;
  try {
    const { cs, co } = await sourceCollation();
    await pool.query(
      `CREATE TABLE IF NOT EXISTS ${ITEM_CLASS_TABLE} (
         stat_key   VARCHAR(160) NOT NULL,
         cls        VARCHAR(16)  NOT NULL,
         source     ENUM('auto','manual') NOT NULL DEFAULT 'auto',
         pinned     TINYINT(1)   NOT NULL DEFAULT 0,
         updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
         PRIMARY KEY (stat_key),
         KEY idx_item_class_cls (cls)
       ) ENGINE=InnoDB DEFAULT CHARSET=${cs} COLLATE=${co}`
    );
    await migrateItemClassTable();
    ready = true;
    return true;
  } catch (err) {
    ready = false;
    status.error = err.sqlMessage || err.message;
    return false;
  }
}

/**
 * Add the `source` and `pinned` columns to a table created by an earlier
 * version of the app. Doing it here (rather than in schema.sql only) means an
 * existing database is upgraded the first time the new code runs.
 */
async function migrateItemClassTable() {
  const [cols] = await pool.query(
    `SELECT COLUMN_NAME FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
    [ITEM_CLASS_TABLE]
  );
  const have = new Set(cols.map((c) => c.COLUMN_NAME));
  const want = [
    { name: 'source', ddl: `ADD COLUMN source ENUM('auto','manual') NOT NULL DEFAULT 'auto' AFTER cls` },
    { name: 'pinned', ddl: `ADD COLUMN pinned TINYINT(1) NOT NULL DEFAULT 0 AFTER source` },
  ];
  for (const col of want) {
    if (have.has(col.name)) continue;
    await pool.query(`ALTER TABLE ${ITEM_CLASS_TABLE} ${col.ddl}`);
    console.log(`  item_class: added column "${col.name}"`);
  }
}

/**
 * Recompute the whole lookup table.
 *
 * The rebuild deletes and re-inserts every row inside a transaction, so
 * readers either see the old table or the new one, never a half-filled one.
 * That also drops rows for items that are no longer used by anybody.
 *
 * Two rules decide what happens to a row that already exists:
 *
 *   * `pinned = 1` ("do not auto-classify") - the row is left exactly as the
 *     admin set it. The automatic rule does not touch it, ever.
 *   * `pinned = 0` - the automatic rule wins. This includes rows an admin
 *     classified by hand: if not pinned, the auto rule will recompute from
 *     mined/broken and will revert manual changes back to `other` if there
 *     is no evidence.
 *
 * @returns {Promise<{rows: number, ms: number}>}
 */
export async function rebuildItemClass() {
  if (!config.itemClass.enabled) {
    throw new Error('The item_class lookup table is disabled (ITEM_CLASS=0).');
  }
  // Only one rebuild at a time - the timer and the admin endpoint can overlap.
  if (inFlight) return inFlight;

  inFlight = (async () => {
    const conn = await pool.getConnection();
    const started = Date.now();
    try {
      await conn.beginTransaction();
      // Keep only pinned rows
      const [kept] = await conn.query(
        `SELECT stat_key, cls, source, pinned FROM ${ITEM_CLASS_TABLE} WHERE pinned = 1`
      );
      await conn.query(`DELETE FROM ${ITEM_CLASS_TABLE}`);
      const [res] = await conn.query(
        `INSERT INTO ${ITEM_CLASS_TABLE} (stat_key, cls, source, pinned)
         SELECT u.stat_key, ${itemClassExpression('u.stat_key')}, 'auto', 0
           FROM (SELECT DISTINCT stat_key FROM player_stats_used) u`
      );
      if (kept.length) {
        // Re-apply the pinned rows on top of the freshly computed ones.
        const placeholders = kept.map(() => '(?, ?, ?, 1)').join(', ');
        await conn.query(
          `INSERT INTO ${ITEM_CLASS_TABLE} (stat_key, cls, source, pinned)
           VALUES ${placeholders}
           ON DUPLICATE KEY UPDATE cls = VALUES(cls), source = VALUES(source), pinned = 1`,
          kept.flatMap((r) => [r.stat_key, r.cls, r.source])
        );
      }
      await conn.commit();
      const ms = Date.now() - started;
      const rows = res.affectedRows;
      status.at = new Date().toISOString();
      status.ms = ms;
      status.rows = rows;
      status.error = null;
      status.rebuilds += 1;
      ready = true;
      return { rows, ms };
    } catch (err) {
      try {
        await conn.rollback();
      } catch {
        // the connection is already broken; releasing it discards the transaction
      }
      status.error = err.sqlMessage || err.message;
      throw err;
    } finally {
      conn.release();
      inFlight = null;
    }
  })();

  return inFlight;
}

/**
 * Refresh the lookup table on a timer.
 *
 * The classification only changes when a new item appears in `mined`/`broken`,
 * so a few minutes of lag is invisible. The interval is configurable with
 * ITEM_CLASS_REFRESH_MS (0 disables the timer).
 */
export function startItemClassRefresh(intervalMs = config.itemClass.refreshMs) {
  stopItemClassRefresh();
  if (!config.itemClass.enabled || !intervalMs || intervalMs <= 0) return;
  refreshTimer = setInterval(() => {
    rebuildItemClass().catch((err) => {
      console.warn(`[item_class] rebuild failed: ${err.sqlMessage || err.message}`);
    });
  }, intervalMs);
  // Do not hold the event loop open just for the refresh.
  if (typeof refreshTimer.unref === 'function') refreshTimer.unref();
}

export function stopItemClassRefresh() {
  if (refreshTimer) {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }
}

/**
 * Bring the lookup table up at boot: create it if needed, then rebuild it so
 * the very first request already sees fresh data.
 */
export async function initItemClass() {
  if (!config.itemClass.enabled) {
    console.log('  item_class lookup table: disabled');
    return;
  }
  const created = await ensureItemClassTable();
  if (!created) {
    console.warn(
      `  item_class lookup table: unavailable (${status.error || 'unknown error'}); ` +
        'falling back to computing the split per query'
    );
    return;
  }
  try {
    const { rows, ms } = await rebuildItemClass();
    console.log(`  item_class lookup table: ${rows} items classified in ${ms}ms`);
  } catch (err) {
    console.warn(
      `  item_class lookup table: initial rebuild failed (${err.sqlMessage || err.message}); ` +
        'falling back to computing the split per query'
    );
  }
  startItemClassRefresh();
}
