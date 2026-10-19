import fs from 'node:fs';
import path from 'node:path';
import { pool } from '../src/db.js';
import { config } from '../src/config.js';

// Downloads a front-facing head image for every player into the skins folder,
// named exactly like the ingest pipeline expects:  <name>_head.png
// (Bedrock/Floodgate names keep their leading dot, e.g. ".steve_head.png").
//
//   node scripts/fetch-heads.js            # only missing heads
//   node scripts/fetch-heads.js --force    # re-download everything
//   node scripts/fetch-heads.js --size 128
//
// Heads are looked up on mc-heads.net, which resolves both Java (by name) and
// Bedrock/Floodgate (dot-prefixed) accounts.

const args = process.argv.slice(2);
const force = args.includes('--force');
const sizeArg = args.indexOf('--size');
const size = sizeArg !== -1 ? parseInt(args[sizeArg + 1], 10) || 64 : 64;

const dir = config.paths.playerSkins;
fs.mkdirSync(dir, { recursive: true });

const [players] = await pool.query('SELECT name FROM players ORDER BY name');
console.log(`Fetching heads for ${players.length} players into ${dir} (size ${size})`);

let ok = 0;
let skipped = 0;
let failed = 0;

async function fetchOne(name) {
  const file = path.join(dir, `${name}_head.png`);
  if (!force && fs.existsSync(file)) {
    skipped += 1;
    return;
  }
  const url = `https://mc-heads.net/head/${encodeURIComponent(name)}/${size}`;
  try {
    const res = await fetch(url, { redirect: 'follow' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0) throw new Error('empty body');
    fs.writeFileSync(file, buf);
    ok += 1;
    process.stdout.write('.');
  } catch (err) {
    failed += 1;
    process.stdout.write('x');
    console.warn(`\n  failed ${name}: ${err.message}`);
  }
}

// modest concurrency so we don't hammer the API
const queue = [...players];
const workers = Array.from({ length: 5 }, async () => {
  while (queue.length) {
    const { name } = queue.shift();
    await fetchOne(name);
  }
});
await Promise.all(workers);

console.log(`\nDone. downloaded=${ok} skipped=${skipped} failed=${failed}`);
await pool.end();
