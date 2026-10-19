import fs from 'node:fs';
import mysql from 'mysql2/promise';
import { config } from '../src/config.js';

const drop = process.argv.includes('--drop');

async function main() {
  const { host, port, user, password, database } = config.db;

  const admin = await mysql.createConnection({ host, port, user, password, multipleStatements: true });
  try {
    if (drop) {
      console.log(`Dropping database ${database} ...`);
      await admin.query(`DROP DATABASE IF EXISTS \`${database}\``);
    }
    console.log(`Creating database ${database} (if not exists) ...`);
    await admin.query(
      `CREATE DATABASE IF NOT EXISTS \`${database}\` ` +
        `CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
    );
  } finally {
    await admin.end();
  }

  const sql = fs
    .readFileSync(config.paths.schema, 'utf8')
    .replace(/^\s*--.*$/gm, ''); // strip comment lines (none of our SQL contains '--' in strings)
  const statements = sql
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  const conn = await mysql.createConnection({ host, port, user, password, database });
  try {
    console.log(`Applying schema (${statements.length} statements) ...`);
    for (const stmt of statements) {
      await conn.query(stmt);
    }
    const [rows] = await conn.query('SHOW TABLES');
    console.log(`Done. Tables (${rows.length}):`);
    for (const row of rows) console.log('  -', Object.values(row)[0]);
  } finally {
    await conn.end();
  }
}

main().catch((err) => {
  console.error('init-db failed:', err.message);
  process.exit(1);
});
