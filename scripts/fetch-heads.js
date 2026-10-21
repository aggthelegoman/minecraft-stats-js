import fs from 'node:fs';
import path from 'node:path';
import { pool } from '../src/db.js';
import { config } from '../src/config.js';
import { isBedrockName, fetchBedrockHead } from '../src/skins.js';

// Downloads a front-facing head image for every player into the skins folder,
// named exactly like the ingest pipeline expects:  <name>_head.png
// (Bedrock/Floodgate names keep their leading dot, e.g. ".steve_head.png").
//
//   node scripts/fetch-heads.js            # only missing heads
//   node scripts/fetch-heads.js --force    # re-download everything
//   node scripts/fetch-heads.js --size 128
//
// Two different sources are used:
//
//   * Java players  -> mc-heads.net, which resolves Mojang accounts by name.
//   * Bedrock/Floodgate players (leading dot) -> the GeyserMC Global API. Their
//     skin is only available if Geyser converted and stored one at join time;
//     see src/skins.js for the details and the limitations.
//
// A Bedrock player whose stored skin is a default Steve/Alex is treated as "no
// skin" and left without a head, so the frontend shows its placeholder instead
// of a misleading default. Pass --allow-default to cache those anyway.

const args = process.argv.slice(2);
const force = args.includes('--force');
const allowDefault = args.includes('--allow-default');
const sizeArg = args.indexOf('--size');
const size = sizeArg !== -1 ? parseInt(args[sizeArg + 1], 10) || 64 : 64;

const dir = config.paths.playerSkins;
fs.mkdirSync(dir, { recursive: true });

const [players] = await pool.query('SELECT name, uuid FROM players ORDER BY name');
console.log(`Fetching heads for ${players.length} players into ${dir} (size ${size})`);

let ok = 0;
let skipped = 0;
let failed = 0;
let noSkin = 0;

const fileFor = (name) => path.join(dir, `${name}_head.png`);

async function fetchJavaHead(name) {
  const url = `https://mc-heads.net/head/${encodeURIComponent(name)}/${size}`;
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length === 0) throw new Error('empty body');
  return buf;
}

async function fetchOne({ name, uuid }) {
  const file = fileFor(name);
  if (!force && fs.existsSync(file)) {
    skipped += 1;
    return;
  }

  try {
    if (isBedrockName(name)) {
      const head = await fetchBedrockHead(uuid, { allowDefault });
      if (!head) {
        // No converted skin stored by Geyser (or it is a default): leave the
        // placeholder in place. Remove any stale cached file so the frontend
        // picks the placeholder rather than an old, wrong image.
        fs.rmSync(file, { force: true });
        noSkin += 1;
        process.stdout.write('_');
        return;
      }
      fs.writeFileSync(file, head.headPng);
    } else {
      fs.writeFileSync(file, await fetchJavaHead(name));
    }
    ok += 1;
    process.stdout.write('.');
  } catch (err) {
    failed += 1;
    process.stdout.write('x');
    console.warn(`\n  failed ${name}: ${err.message}`);
  }
}

// modest concurrency so we don't hammer the APIs
const queue = [...players];
const workers = Array.from({ length: 4 }, async () => {
  while (queue.length) {
    await fetchOne(queue.shift());
  }
});
await Promise.all(workers);

console.log(`\nDone. downloaded=${ok} skipped=${skipped} no-skin=${noSkin} failed=${failed}`);
if (noSkin) {
  console.log('(Bedrock players without a converted skin show the placeholder image.)');
}
await pool.end();
