// Small, additive migration helpers for the app-owned tables.
//
// The app intentionally does not depend on a migration framework: it must start
// against an existing stats database with no setup. These helpers make the few
// schema changes that need to happen on existing installs idempotent and
// observable instead of hiding them in ad-hoc `ALTER TABLE` calls.

import { pool } from './db.js';

const IDENT_RE = /^[A-Za-z0-9_]+$/;
const COLLATION_RE = /^[A-Za-z0-9_]+$/;

function identifier(value, label) {
  if (!IDENT_RE.test(value)) throw new Error(`Invalid ${label}: ${value}`);
  return value;
}

async function tableExists(table) {
  const [[row]] = await pool.query(
    `SELECT COUNT(*) AS n
       FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
    [table]
  );
  return Number(row?.n) > 0;
}

async function columnExists(table, column) {
  const [[row]] = await pool.query(
    `SELECT COUNT(*) AS n
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
    [table, column]
  );
  return Number(row?.n) > 0;
}

/** Add a column when an older install does not have it yet. */
export async function addColumnIfMissing(table, column, definition) {
  table = identifier(table, 'table name');
  column = identifier(column, 'column name');
  if (!(await tableExists(table)) || (await columnExists(table, column))) return false;
  await pool.query(`ALTER TABLE \`${table}\` ADD COLUMN \`${column}\` ${definition}`);
  console.log(`  ${table}: added column "${column}"`);
  return true;
}

/** Add an index when an older install does not have it yet. */
export async function addIndexIfMissing(table, index, definition) {
  table = identifier(table, 'table name');
  index = identifier(index, 'index name');
  if (!(await tableExists(table))) return false;
  const [[row]] = await pool.query(
    `SELECT COUNT(*) AS n
       FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?`,
    [table, index]
  );
  if (Number(row?.n) > 0) return false;
  await pool.query(`ALTER TABLE \`${table}\` ADD INDEX \`${index}\` ${definition}`);
  console.log(`  ${table}: added index "${index}"`);
  return true;
}

/**
 * Read the character set/collation of a source column.
 *
 * The ingestion tables can use a different collation from the app's schema
 * (`utf8mb4_general_ci` is common). App tables that join them must copy the
 * source, otherwise MariaDB raises "Illegal mix of collations" (error 1267).
 */
export async function getColumnCollation(table, column) {
  table = identifier(table, 'table name');
  column = identifier(column, 'column name');
  try {
    const [[row]] = await pool.query(
      `SELECT CHARACTER_SET_NAME AS cs, COLLATION_NAME AS co
         FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
      [table, column]
    );
    if (row?.cs && row?.co && COLLATION_RE.test(row.cs) && COLLATION_RE.test(row.co)) {
      return { cs: row.cs, co: row.co };
    }
  } catch {
    // Fall through to the portable default.
  }
  return { cs: 'utf8mb4', co: 'utf8mb4_unicode_ci' };
}

/**
 * Convert an app table to the source collation when it differs.
 *
 * Only character columns are compared. A table with no text columns (for
 * example `merge_settings`) is left alone. The conversion is skipped when the
 * collations already match, so normal startups issue no DDL.
 */
export async function ensureTableCollation(table, { cs, co }) {
  table = identifier(table, 'table name');
  if (!COLLATION_RE.test(cs) || !COLLATION_RE.test(co)) {
    throw new Error(`Invalid collation: ${cs} / ${co}`);
  }
  if (!(await tableExists(table))) return false;

  const [columns] = await pool.query(
    `SELECT COLUMN_NAME, CHARACTER_SET_NAME, COLLATION_NAME
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND CHARACTER_SET_NAME IS NOT NULL`,
    [table]
  );
  const mismatched = columns.filter(
    (c) => c.CHARACTER_SET_NAME !== cs || c.COLLATION_NAME !== co
  );
  if (!mismatched.length) return false;

  await pool.query(
    `ALTER TABLE \`${table}\` CONVERT TO CHARACTER SET ${cs} COLLATE ${co}`
  );
  console.log(
    `  ${table}: converted ${mismatched.length} column(s) to ${cs}/${co}`
  );
  return true;
}
