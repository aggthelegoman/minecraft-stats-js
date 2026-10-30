import { pool } from './db.js';
import { isMissingTable } from './ensureTables.js';
import { isReadOnlyStatement, isSelectStatement } from './sqlGuard.js';

// Saved leaderboards created from the admin SQL playground. Each row holds a
// single SELECT; the leaderboard API wraps it exactly like the built-in ones.

const DESCRIBE_TIMEOUT_MS = 10000;

// mysql2 field type codes that should be treated as numeric.
const NUMERIC_TYPES = new Set([0, 1, 2, 3, 4, 5, 8, 9, 13, 246]);

function humanize(name) {
  return String(name)
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

export function slugify(text) {
  return String(text)
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

/**
 * Validate that `sql` is a single, safe-to-wrap SELECT/WITH statement.
 * @returns {string} the cleaned SQL (no trailing semicolon)
 * @throws {Error} with a human-readable message
 */
export function validateSelect(sql) {
  const cleaned = String(sql || '').trim().replace(/;\s*$/, '');
  if (!cleaned) throw new Error('SQL is empty');
  if (cleaned.includes(';')) {
    throw new Error('Only a single statement is allowed (no semicolons in the middle).');
  }
  if (!isSelectStatement(cleaned)) {
    throw new Error('A saved leaderboard must be a single SELECT (or WITH ... SELECT) query.');
  }
  if (!isReadOnlyStatement(cleaned)) {
    throw new Error('Saved leaderboards cannot write files or take row locks.');
  }
  return cleaned;
}

/**
 * Inspect a SELECT by running it with LIMIT 0, returning column metadata.
 */
export async function describeSql(sql) {
  const cleaned = validateSelect(sql);
  const [, fields] = await pool.query({
    sql: `SELECT * FROM (${cleaned}) AS t LIMIT 0`,
    timeout: DESCRIBE_TIMEOUT_MS,
  });
  return (fields || []).map((f) => ({
    key: f.name,
    label: humanize(f.name),
    numeric: NUMERIC_TYPES.has(f.type),
    player: /^(player|name)$/i.test(f.name) || undefined,
    advancement: /advancement/i.test(f.name) || undefined,
  }));
}

export async function listCustomLeaderboards() {
  try {
    const [rows] = await pool.query(
      'SELECT slug, title, description, sql_text, columns_json, created_at, updated_at FROM custom_leaderboards ORDER BY title'
    );
    return rows;
  } catch (err) {
    if (isMissingTable(err)) return [];
    throw err;
  }
}

export async function getCustomLeaderboard(slug) {
  try {
    const [rows] = await pool.query('SELECT * FROM custom_leaderboards WHERE slug = ? LIMIT 1', [slug]);
    return rows[0] || null;
  } catch (err) {
    if (isMissingTable(err)) return null;
    throw err;
  }
}

export async function createCustomLeaderboard({ slug, title, description, sql }) {
  const cleaned = validateSelect(sql);
  const columns = await describeSql(cleaned);
  if (columns.length === 0) throw new Error('The query returned no columns.');

  let finalSlug = slugify(slug || title);
  if (!finalSlug) throw new Error('Could not derive a slug; provide one.');

  // Ensure the slug is unique.
  const [existing] = await pool.query('SELECT slug FROM custom_leaderboards WHERE slug = ?', [finalSlug]);
  if (existing.length) finalSlug = `${finalSlug}-${Date.now().toString(36).slice(-4)}`;

  const now = new Date();
  await pool.query(
    `INSERT INTO custom_leaderboards (slug, title, description, sql_text, columns_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [finalSlug, title || finalSlug, description || null, cleaned, JSON.stringify(columns), now, now]
  );
  return getCustomLeaderboard(finalSlug);
}

export async function deleteCustomLeaderboard(slug) {
  const [result] = await pool.query('DELETE FROM custom_leaderboards WHERE slug = ?', [slug]);
  return result.affectedRows > 0;
}

/** Turn a stored row into the same shape as a built-in leaderboard definition. */
export function toDefinition(row) {
  let columns;
  try {
    const parsed = JSON.parse(row.columns_json);
    if (!Array.isArray(parsed)) throw new Error('columns_json is not an array');
    columns = parsed.filter((c) => c && typeof c === 'object' && typeof c.key === 'string' && c.key);
  } catch (err) {
    // Do not hide the corrupt metadata, but do not let one bad row break the
    // public leaderboard either.
    console.warn(
      `[leaderboards] invalid columns_json for custom leaderboard "${row.slug}": ${err.message}`
    );
    columns = [];
  }

  const firstNumeric = columns.find((c) => c.numeric);
  const defaultSort = (firstNumeric || columns[0])?.key;
  if (!defaultSort) {
    throw new Error(`Custom leaderboard "${row.slug}" has no usable column metadata`);
  }

  return {
    id: row.slug,
    title: row.title,
    description: row.description || 'Custom leaderboard',
    custom: true,
    build: () => ({
      sql: row.sql_text,
      columns,
      defaultSort,
      defaultDir: firstNumeric ? 'desc' : 'asc',
    }),
  };
}
