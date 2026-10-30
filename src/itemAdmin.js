// Admin console queries for the item classification table.
//
// The admin console shows every item that appears in `player_stats_used` and
// lets a human say "this one is a tool" or "this one is a block", overriding
// what the automatic mined/broken rule concluded.
//
// Two independent things are stored per item:
//
//   cls     the effective classification (block / tool / other)
//   source  who put it there: 'auto' (the mined/broken rule) or 'manual' (an
//           admin, from the admin console)
//   pinned  1 = "do not auto-classify". The automatic rule must leave this
//           item alone, so the admin's choice survives every rebuild.
//           0 = the automatic rule may reclassify this item, even if an admin
//           has classified it by hand.
//
// That last distinction is deliberate: an admin's manual classification sticks
// permanently only when the item is pinned. Until then the automatic rule
// keeps operating on it, which is what the admin console's warning text says.

import { pool } from './db.js';
import { ITEM_CLASS_TABLE, ITEM_CLASS } from './usedGroups.js';

const MAX_BATCH = 5000;

/** The classes an admin may choose from. */
export const CLASS_CHOICES = [ITEM_CLASS.BLOCK, ITEM_CLASS.TOOL, ITEM_CLASS.OTHER];

/** The views the admin console offers. */
export const ITEM_FILTERS = [
  { id: 'all', label: 'All items' },
  { id: 'needs_review', label: 'Not auto-classified (needs review)' },
  { id: 'no_evidence', label: 'No mined/broken evidence' },
  { id: 'has_evidence', label: 'Has mined/broken evidence' },
  { id: 'block', label: 'Classified as block' },
  { id: 'tool', label: 'Classified as tool' },
  { id: 'other', label: 'Classified as other' },
  { id: 'other_auto', label: 'Other (auto-classified)' },
  { id: 'other_manual', label: 'Other (manually classified)' },
  { id: 'auto', label: 'Classified by auto rule' },
  { id: 'manual', label: 'Classified by an admin' },
  { id: 'manual_unpinned', label: 'Manual (not pinned) — can revert on rebuild' },
  { id: 'pinned', label: 'Do not auto-classify (pinned)' },
  { id: 'unpinned', label: 'Not pinned' },
];

// One row per distinct item, with how much it is used and whether the
// automatic rule has any evidence to classify it.
const ITEM_ROWS_SQL = `
  SELECT u.stat_key AS stat_key,
         SUM(u.stat_value) AS uses,
         COUNT(DISTINCT u.uuid) AS players,
         EXISTS (SELECT 1 FROM player_stats_mined m WHERE m.stat_key = u.stat_key) AS in_mined,
         EXISTS (SELECT 1 FROM player_stats_broken b WHERE b.stat_key = u.stat_key) AS in_broken,
         ic.cls AS cls,
         ic.source AS source,
         ic.pinned AS pinned
    FROM player_stats_used u
    LEFT JOIN ${ITEM_CLASS_TABLE} ic ON ic.stat_key = u.stat_key
   GROUP BY u.stat_key, ic.cls, ic.source, ic.pinned`;

// Sorting is restricted to these keys; the column can never come from user
// input.
const SORTS = {
  item: 'stat_key',
  uses: 'uses',
  players: 'players',
  class: 'cls',
  source: 'source',
  auto: 'auto_categorized',
};

function filterClause(filter, q) {
  const where = [];
  const params = [];
  switch (filter) {
    case 'needs_review':
    case 'no_evidence':
      // Items the automatic rule has no evidence for: they appear in neither
      // the mined nor the broken table.
      where.push('in_mined = 0 AND in_broken = 0');
      break;
    case 'has_evidence':
      where.push('(in_mined = 1 OR in_broken = 1)');
      break;
    case 'block':
    case 'tool':
    case 'other':
      where.push('cls = ?');
      params.push(filter);
      break;
    case 'other_auto':
      where.push("cls = 'other' AND source = 'auto'");
      break;
    case 'other_manual':
      where.push("cls = 'other' AND source = 'manual'");
      break;
    case 'auto':
      where.push("source = 'auto'");
      break;
    case 'manual':
      where.push("source = 'manual'");
      break;
    case 'manual_unpinned':
      where.push("source = 'manual' AND pinned = 0");
      break;
    case 'pinned':
      where.push('pinned = 1');
      break;
    case 'unpinned':
      where.push('pinned = 0');
      break;
    default:
      break; // 'all'
  }
  if (q) {
    where.push('stat_key LIKE ?');
    params.push(`%${q}%`);
  }
  return { sql: where.length ? `WHERE ${where.join(' AND ')}` : '', params };
}

/**
 * List the items for the admin console.
 *
 * @param {object} opts
 * @param {string} opts.filter one of ITEM_FILTERS
 * @param {string} opts.q      search text for the item id
 * @param {string} opts.sort   one of SORTS
 * @param {string} opts.dir    'asc' | 'desc'
 * @param {number} opts.page
 * @param {number} opts.pageSize
 */
export async function listItems({
  filter = 'all',
  q = '',
  sort = 'uses',
  dir = 'desc',
  page = 1,
  pageSize = 50,
} = {}) {
  const sortColumn = SORTS[sort] || SORTS.uses;
  const direction = String(dir).toLowerCase() === 'asc' ? 'ASC' : 'DESC';
  const currentPage = Math.max(1, parseInt(page, 10) || 1);
  const size = Math.min(200, Math.max(1, parseInt(pageSize, 10) || 50));
  const offset = (currentPage - 1) * size;

  const { sql: whereSql, params: whereParams } = filterClause(filter, q);

  // `auto_categorized` is a derived column of the outer select.
  const orderExpr = sortColumn === 'auto_categorized'
    ? '(in_mined + in_broken)'
    : sortColumn;

  const [rows] = await pool.query(
    `SELECT stat_key, uses, players, in_mined, in_broken, cls, source, pinned
       FROM (${ITEM_ROWS_SQL}) t
       ${whereSql}
       ORDER BY ${orderExpr} ${direction}, stat_key ASC
       LIMIT ? OFFSET ?`,
    [...whereParams, size, offset]
  );

  const [[countRow]] = await pool.query(
    `SELECT COUNT(*) AS total FROM (${ITEM_ROWS_SQL}) t ${whereSql}`,
    whereParams
  );

  // A summary of the whole table, independent of the current filter, so the
  // admin can always see how much work is left.
  const [[summary]] = await pool.query(
    `SELECT COUNT(*) AS total,
            COALESCE(SUM(CASE WHEN in_mined = 0 AND in_broken = 0 THEN 1 ELSE 0 END), 0) AS needs_review,
            COALESCE(SUM(CASE WHEN source = 'manual' THEN 1 ELSE 0 END), 0) AS manual,
            COALESCE(SUM(CASE WHEN pinned = 1 THEN 1 ELSE 0 END), 0) AS pinned
       FROM (${ITEM_ROWS_SQL}) t`
  );

  const total = Number(countRow.total);
  return {
    rows: rows.map((r) => ({
      stat_key: r.stat_key,
      uses: Number(r.uses),
      players: Number(r.players),
      in_mined: Boolean(r.in_mined),
      in_broken: Boolean(r.in_broken),
      auto_categorized: Boolean(r.in_mined || r.in_broken),
      cls: r.cls || null,
      source: r.source || null,
      pinned: Boolean(r.pinned),
    })),
    filter,
    q,
    sort: SORTS[sort] ? sort : 'uses',
    dir: direction.toLowerCase(),
    page: currentPage,
    pageSize: size,
    total,
    totalPages: Math.max(1, Math.ceil(total / size)),
    summary: {
      total: Number(summary.total),
      needs_review: Number(summary.needs_review),
      manual: Number(summary.manual),
      pinned: Number(summary.pinned),
    },
  };
}

function normaliseItems(items) {
  if (!Array.isArray(items)) return [];
  return items
    .map((s) => String(s || '').trim())
    .filter(Boolean)
    .slice(0, MAX_BATCH);
}

/**
 * Set the classification of the given items by hand.
 *
 * @param {string[]} items   stat keys
 * @param {string} cls       'block' | 'tool' | 'other'
 * @param {{pin?: boolean}} opts  pin = also mark "do not auto-classify"
 * @returns {Promise<{updated: number, cls: string, pinned?: boolean}>} `pinned`
 *   is only present when the caller asked to pin the items.
 */
export async function classifyItems(items, cls, { pin = false } = {}) {
  const keys = normaliseItems(items);
  if (!keys.length) return { updated: 0, cls };
  if (!CLASS_CHOICES.includes(cls)) {
    throw new Error(`Unknown classification "${cls}".`);
  }

  const placeholders = keys.map(() => '(?, ?, \'manual\', ?)').join(', ');
  const params = keys.flatMap((k) => [k, cls, pin ? 1 : 0]);
  // `pinned` is only touched when the caller explicitly asks for it; otherwise
  // an existing pin is left alone.
  const pinClause = pin ? ', pinned = 1' : '';

  const [res] = await pool.query(
    `INSERT INTO ${ITEM_CLASS_TABLE} (stat_key, cls, source, pinned)
     VALUES ${placeholders}
     ON DUPLICATE KEY UPDATE cls = VALUES(cls), source = 'manual'${pinClause}`,
    params
  );
  return pin
    ? { updated: res.affectedRows, cls, pinned: true }
    : { updated: res.affectedRows, cls };
}

/**
 * Turn the "do not auto-classify" flag on or off for the given items.
 *
 * @param {string[]} items
 * @param {boolean} pinned
 */
export async function setPinned(items, pinned) {
  const keys = normaliseItems(items);
  if (!keys.length) return { updated: 0, pinned: Boolean(pinned) };

  const placeholders = keys.map(() => '?').join(', ');
  const [res] = await pool.query(
    `UPDATE ${ITEM_CLASS_TABLE} SET pinned = ? WHERE stat_key IN (${placeholders})`,
    [pinned ? 1 : 0, ...keys]
  );
  return { updated: res.affectedRows, pinned: Boolean(pinned) };
}
