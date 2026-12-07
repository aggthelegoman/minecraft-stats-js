import fs from 'node:fs';
import { config } from './config.js';
import { pool } from './db.js';
import { getColumnCollation, ensureTableCollation } from './migrations.js';

// The app adds its own tables on top of the existing stats schema. They are
// created idempotently at boot so `npm start` works against an already-populated
// database without a separate migration step. (`item_class` is created by
// src/itemClass.js because it must match the source collation.)
//
// Deliberately NO foreign keys here: the target database may use a different
// collation than ours (e.g. utf8mb4_general_ci), and MySQL refuses to create a
// FK between CHAR columns with mismatched collations. The app tolerates
// orphaned rows; `advancement_sync.py` replaces a player's rows wholesale.
//
// The tables are created with the *source* database's character set and
// collation, so joins against `players.uuid` cannot fail with "Illegal mix of
// collations". Existing installs are converted additively at startup.
// Names are left unquoted deliberately — they are fixed identifiers.

function appTableSql(body, { cs, co }) {
  return `CREATE TABLE IF NOT EXISTS ${body}
    ) ENGINE=InnoDB DEFAULT CHARSET=${cs} COLLATE=${co}`;
}

const APP_TABLES = [
  {
    name: 'player_advancements',
    sql: (collation) => appTableSql(`player_advancements (
      id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      uuid            CHAR(36)        NOT NULL,
      advancement_id  VARCHAR(255)    NOT NULL,
      namespace       VARCHAR(64)     NOT NULL,
      kind            ENUM('achievement','recipe','tutorial') NOT NULL DEFAULT 'achievement',
      done            TINYINT(1)      NOT NULL DEFAULT 0,
      criteria        VARCHAR(255)    NULL,
      earned_at       DATETIME        NULL,
      updated_at      DATETIME        NULL,
      PRIMARY KEY (id),
      UNIQUE KEY uk_adv_uuid_id (uuid, advancement_id),
      KEY idx_adv_uuid (uuid),
      KEY idx_adv_id (advancement_id),
      KEY idx_adv_namespace (namespace),
      KEY idx_adv_kind (kind)`, collation),
  },
  {
    name: 'custom_leaderboards',
    sql: (collation) => appTableSql(`custom_leaderboards (
      id           BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      slug         VARCHAR(64)     NOT NULL,
      title        VARCHAR(160)    NOT NULL,
      description  VARCHAR(500)    NULL,
      sql_text     TEXT            NOT NULL,
      columns_json TEXT            NOT NULL,
      created_at   DATETIME        NOT NULL,
      updated_at   DATETIME        NOT NULL,
      PRIMARY KEY (id),
      UNIQUE KEY uk_custom_slug (slug)`, collation),
  },
  {
    name: 'player_merges',
    sql: (collation) => appTableSql(`player_merges (
      id           BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      primary_uuid CHAR(36)        NOT NULL,
      member_uuid  CHAR(36)        NOT NULL,
      source       ENUM('auto','manual') NOT NULL DEFAULT 'manual',
      created_at   DATETIME        NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY uk_player_merge_member (member_uuid),
      KEY idx_player_merge_primary (primary_uuid)`, collation),
  },
  {
    name: 'merge_settings',
    sql: (collation) => appTableSql(`merge_settings (
      id    TINYINT UNSIGNED NOT NULL PRIMARY KEY,
      auto_merge TINYINT(1)   NOT NULL DEFAULT 0`, collation),
  },
  {
    name: 'app_settings',
    sql: (collation) => appTableSql(`app_settings (
      setting_key   VARCHAR(64)  NOT NULL,
      setting_value VARCHAR(255) NOT NULL,
      updated_at    DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (setting_key)`, collation),
  },
];

/** True when a query failed because an optional app table hasn't been created. */
export function isMissingTable(err) {
  return Boolean(err) && (err.code === 'ER_NO_SUCH_TABLE' || err.errno === 1146);
}

/**
 * Apply `db/schema.sql` to the configured database.
 *
 * Every statement uses `CREATE TABLE IF NOT EXISTS`, so this is safe on an
 * existing ingestion database and on every restart. It lets image-based
 * deployments (Unraid, CasaOS, Runtipi, plain `docker run`) initialise a fresh
 * database without mounting the schema file into MariaDB.
 *
 * @returns {Promise<string[]>} names of tables that did not exist yet
 */
export async function ensureCoreTables() {
  const sql = fs.readFileSync(config.paths.schema, 'utf8').replace(/^\s*--.*$/gm, '');
  const statements = sql
    .split(';')
    .map((statement) => statement.trim())
    .filter(Boolean);

  const [rows] = await pool.query(
    'SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()'
  );
  const existing = new Set(rows.map((row) => row.TABLE_NAME));
  const created = [];

  for (const statement of statements) {
    const match = /CREATE TABLE IF NOT EXISTS\s+`?([A-Za-z0-9_]+)`?/i.exec(statement);
    const name = match ? match[1] : null;
    await pool.query(statement);
    if (name && !existing.has(name)) {
      created.push(name);
      existing.add(name);
    }
  }

  return created;
}

/**
 * Create the app-owned tables if they don't exist and normalise their
 * collations to the source database's.
 * @returns {Promise<string[]>} names of tables that were created
 */
export async function ensureAppTables() {
  const collation = await getColumnCollation('players', 'uuid');
  const created = [];

  for (const table of APP_TABLES) {
    const [[row]] = await pool.query(
      `SELECT COUNT(*) AS n
         FROM information_schema.TABLES
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
      [table.name]
    );
    if (Number(row.n) === 0) created.push(table.name);
    await pool.query(table.sql(collation));
    await ensureTableCollation(table.name, collation);
  }

  // Seed the default prefix. `INSERT IGNORE` leaves an admin's saved value
  // untouched on every later startup.
  await pool.query(
    `INSERT IGNORE INTO app_settings (setting_key, setting_value)
     VALUES ('floodgate_prefix', ?)`,
    ['.']
  );

  return created;
}
