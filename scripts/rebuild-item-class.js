// Rebuild the `item_class` lookup table from the command line.
//
// The web app rebuilds it at startup and then every few minutes, so running
// this is only needed if you want the split to be up to date right after a
// stats ingest and before the next timer tick. It is also handy from cron:
//
//   5 * * * * cd /path/to/minecraft-stats-js && /usr/bin/node scripts/rebuild-item-class.js >> /var/log/minecraft-stats.log 2>&1

import { pool } from '../src/db.js';
import { ensureItemClassTable, rebuildItemClass, itemClassStatus } from '../src/itemClass.js';

try {
  await ensureItemClassTable();
  const { rows, ms } = await rebuildItemClass();
  console.log(`item_class rebuilt: ${rows} items in ${ms}ms`);
  console.log(itemClassStatus());
} catch (err) {
  console.error(`item_class rebuild failed: ${err.sqlMessage || err.message}`);
  process.exitCode = 1;
} finally {
  // Release the connection pool so the process can exit.
  await pool.end();
}
