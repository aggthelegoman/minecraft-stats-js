import { pool } from '../src/db.js';
import { config } from '../src/config.js';
import { syncHeads } from '../src/headSync.js';

// Downloads a front-facing head image for every player into the skins folder,
// named exactly like the ingest pipeline expects:  <name>_head.png
// (Bedrock/Floodgate names keep the configured prefix, e.g. ".steve_head.png"
// for the default "." prefix).
//
//   node scripts/fetch-heads.js            # only missing heads
//   node scripts/fetch-heads.js --force    # re-download everything
//   node scripts/fetch-heads.js --size 128
//   node scripts/fetch-heads.js --allow-default
//
// Java players use mc-heads.net. Bedrock/Floodgate players use the GeyserMC
// Global API and only get a head if Geyser stored a converted skin for them.
// Pass --allow-default to cache their default Steve/Alex skin too.

const args = process.argv.slice(2);
const force = args.includes('--force');
const allowDefault = args.includes('--allow-default');
const sizeArg = args.indexOf('--size');
const size = sizeArg !== -1 ? parseInt(args[sizeArg + 1], 10) || 64 : 64;

console.log(`Fetching player heads into ${config.paths.playerSkins} (size ${size})`);

try {
  const result = await syncHeads({
    force,
    allowDefault,
    size,
    onProgress: (event) => {
      if (event.type === 'start') {
        console.log(`Players: ${event.total}`);
      } else if (event.type === 'downloaded') {
        process.stdout.write('.');
      } else if (event.type === 'noSkin') {
        process.stdout.write('_');
      } else if (event.type === 'failed') {
        process.stdout.write('x');
        console.warn(`\n  failed ${event.name}: ${event.error || 'unknown error'}`);
      }
    },
  });

  console.log(
    `\nDone. downloaded=${result.downloaded} skipped=${result.skipped} ` +
      `no-skin=${result.noSkin} failed=${result.failed}`
  );
  if (result.noSkin) {
    console.log('(Bedrock players without a converted skin show the placeholder image.)');
  }
} finally {
  await pool.end();
}
