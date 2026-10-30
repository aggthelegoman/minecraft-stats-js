import fs from 'node:fs';
import path from 'node:path';
import mysql from 'mysql2/promise';
import { parse } from 'csv-parse/sync';

import { config } from '../src/config.js';
import { STAT_CATEGORIES, sectionToCategory, tableForCategory } from '../src/categories.js';
import { classifyAdvancement, loadClassificationRules } from '../src/classify.js';

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function walk(dir, acc = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, acc);
    else if (entry.isFile()) acc.push(full);
  }
  return acc;
}

function findDataFiles(dataDir) {
  if (!dataDir) throw new Error('DATA_DIR is not set (see .env). Point it at your reference data folder.');
  if (!fs.existsSync(dataDir)) throw new Error(`DATA_DIR does not exist: ${dataDir}`);

  const files = walk(dataDir);
  const playersCsv = files.find((f) => /(^|[\\/])players_[0-9]+\.csv$/.test(f));
  const statsFiles = files.filter((f) => /[\\/]stats[\\/][^\\/]+\.json$/.test(f));
  const advFiles = files.filter((f) => /[\\/]advancements[\\/][^\\/]+\.json$/.test(f));
  return { playersCsv, statsFiles, advFiles };
}

function pad(n) {
  return String(n).padStart(2, '0');
}

// "2025-04-29 12:36:22 -0600" -> UTC "YYYY-MM-DD HH:MM:SS"
function mcTimestampToUtc(str) {
  if (typeof str !== 'string') return null;
  const m = str.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})\s*([+-]\d{4})?$/);
  if (!m) return null;
  const [, y, mo, d, h, mi, s, off] = m;
  let ms = Date.UTC(+y, +mo - 1, +d, +h, +mi, +s);
  if (off) {
    const sign = off[0] === '-' ? -1 : 1;
    const offMin = sign * (parseInt(off.slice(1, 3), 10) * 60 + parseInt(off.slice(3, 5), 10));
    ms -= offMin * 60000;
  }
  const dt = new Date(ms);
  return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())} ` +
    `${pad(dt.getUTCHours())}:${pad(dt.getUTCMinutes())}:${pad(dt.getUTCSeconds())}`;
}

function fileMtimeDatetime(file) {
  const dt = fs.statSync(file).mtime;
  return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())} ` +
    `${pad(dt.getHours())}:${pad(dt.getMinutes())}:${pad(dt.getSeconds())}`;
}

async function bulkInsert(conn, table, columns, rows, { chunk = 1000 } = {}) {
  if (rows.length === 0) return;
  const colList = columns.join(',');
  for (let i = 0; i < rows.length; i += chunk) {
    const slice = rows.slice(i, i + chunk);
    const placeholders = slice.map(() => `(${columns.map(() => '?').join(',')})`).join(',');
    const values = slice.flat();
    await conn.query(`INSERT INTO ${table} (${colList}) VALUES ${placeholders}`, values);
  }
}

async function truncateAll(conn) {
  await conn.query('SET FOREIGN_KEY_CHECKS = 0');
  const tables = [
    'player_advancements',
    'player_stats',
    ...STAT_CATEGORIES.map(tableForCategory),
    'players',
    // App-owned state that refers to the rows above. Leaving these behind
    // makes a reseed inherit merges/settings/leaderboards from the old data.
    'player_merges',
    'item_class',
    'custom_leaderboards',
    'merge_settings',
    'app_settings',
  ];
  for (const t of tables) {
    await conn.query(`TRUNCATE TABLE \`${t}\``);
  }
  await conn.query('SET FOREIGN_KEY_CHECKS = 1');
}

// ---------------------------------------------------------------------------
// parsing
// ---------------------------------------------------------------------------

function parseStatsJson(json) {
  const stats = json && typeof json.stats === 'object' && json.stats !== null ? json.stats : {};
  const byCategory = {};
  for (const [section, entries] of Object.entries(stats)) {
    const category = sectionToCategory(section);
    if (!category) continue;
    if (typeof entries !== 'object' || entries === null) continue;
    byCategory[category] = Object.entries(entries).map(([k, v]) => [k, Number(v) || 0]);
  }
  return byCategory;
}

function parseAdvancementJson(json) {
  const rows = [];
  for (const [id, value] of Object.entries(json)) {
    // Skip non-advancement top-level keys such as "DataVersion" (a number).
    if (typeof value !== 'object' || value === null) continue;
    if (!('done' in value)) continue;

    const criteria = value.criteria && typeof value.criteria === 'object' ? value.criteria : {};
    const criteriaNames = Object.keys(criteria);
    const done = value.done === true;

    let earnedAt = null;
    if (done) {
      let max = null;
      for (const ts of Object.values(criteria)) {
        const utc = mcTimestampToUtc(ts);
        if (utc && (max === null || utc > max)) max = utc;
      }
      earnedAt = max;
    }
    rows.push({ id, done, criteriaNames, earnedAt });
  }
  return rows;
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main() {
  const rules = loadClassificationRules();
  const { playersCsv, statsFiles, advFiles } = findDataFiles(config.dataDir);
  console.log(`Data dir : ${config.dataDir}`);
  console.log(`Players  : ${playersCsv || '(none found)'}`);
  console.log(`Stats    : ${statsFiles.length} files`);
  console.log(`Advances : ${advFiles.length} files`);

  // 1) players from CSV (authoritative for names)
  const playerByName = new Map();
  if (playersCsv) {
    const records = parse(fs.readFileSync(playersCsv, 'utf8'), {
      columns: true,
      skip_empty_lines: true,
      relax_quotes: true,
      relax_column_count: true,
    });
    for (const r of records) {
      playerByName.set(r.uuid, {
        name: r.name,
        first: (r.first_seen || '').replace(/\.\d+$/, '') || null,
        last: (r.last_seen || '').replace(/\.\d+$/, '') || null,
      });
    }
  }

  const uuidFromFile = (f) => path.basename(f, '.json');

  // Union of every uuid we have JSON for, so nothing is silently dropped.
  const allUuids = new Set(
    [...statsFiles, ...advFiles].map(uuidFromFile).filter((u) => /^[0-9a-f-]{36}$/i.test(u))
  );
  for (const uuid of playerByName.keys()) allUuids.add(uuid);

  const players = [];
  let placeholders = 0;
  for (const uuid of allUuids) {
    const known = playerByName.get(uuid);
    if (known) {
      players.push([uuid, known.name, known.first, known.last]);
    } else {
      placeholders += 1;
      players.push([uuid, `Unknown-${uuid.slice(0, 8)}`, null, null]);
    }
  }
  console.log(`Players  : ${players.length} total (${placeholders} without a name in players.csv)`);

  const conn = await mysql.createConnection({
    host: config.db.host,
    port: config.db.port,
    user: config.db.user,
    password: config.db.password,
    database: config.db.database,
    multipleStatements: true,
    dateStrings: true,
  });

  try {
    console.log('Clearing existing data ...');
    await truncateAll(conn);

    await bulkInsert(conn, 'players', ['uuid', 'name', 'first_seen', 'last_seen'], players);

    // 2) raw stats + flattened categories
    const rawStats = [];
    const categoryRows = Object.fromEntries(STAT_CATEGORIES.map((c) => [c, []]));
    for (const file of statsFiles) {
      const uuid = uuidFromFile(file);
      const updatedAt = fileMtimeDatetime(file);
      const json = JSON.parse(fs.readFileSync(file, 'utf8'));
      rawStats.push([uuid, JSON.stringify(json), updatedAt]);
      const byCategory = parseStatsJson(json);
      for (const [category, entries] of Object.entries(byCategory)) {
        for (const [key, value] of entries) {
          categoryRows[category].push([uuid, key, value, updatedAt]);
        }
      }
    }
    await bulkInsert(conn, 'player_stats', ['uuid', 'stats_json', 'updated_at'], rawStats, { chunk: 200 });
    for (const category of STAT_CATEGORIES) {
      const rows = categoryRows[category];
      if (rows.length === 0) continue;
      await bulkInsert(
        conn,
        tableForCategory(category),
        ['uuid', 'stat_key', 'stat_value', 'updated_at'],
        rows
      );
      console.log(`  ${tableForCategory(category).padEnd(24)} ${rows.length}`);
    }

    // 3) advancements
    const advRows = [];
    const kindCounts = { achievement: 0, tutorial: 0, recipe: 0 };
    for (const file of advFiles) {
      const uuid = uuidFromFile(file);
      const updatedAt = fileMtimeDatetime(file);
      const json = JSON.parse(fs.readFileSync(file, 'utf8'));
      for (const { id, done, criteriaNames, earnedAt } of parseAdvancementJson(json)) {
        const kind = classifyAdvancement(id, criteriaNames, rules);
        kindCounts[kind] += 1;
        if (kind === 'recipe') continue; // recipes are never displayed; skip storing them
        const namespace = id.includes(':') ? id.split(':')[0] : 'unknown';
        advRows.push([
          uuid,
          id,
          namespace,
          kind,
          done ? 1 : 0,
          criteriaNames.join(',').slice(0, 255),
          earnedAt,
          updatedAt,
        ]);
      }
    }
    await bulkInsert(
      conn,
      'player_advancements',
      ['uuid', 'advancement_id', 'namespace', 'kind', 'done', 'criteria', 'earned_at', 'updated_at'],
      advRows
    );
    console.log(`player_advancements        ${advRows.length} rows stored`);
    console.log(`  classified: ${JSON.stringify(kindCounts)} (recipes not stored)`);

    console.log('Seed complete.');
  } finally {
    await conn.end();
  }
}

main().catch((err) => {
  console.error('seed failed:', err.message);
  if (process.env.DEBUG) console.error(err);
  process.exit(1);
});
