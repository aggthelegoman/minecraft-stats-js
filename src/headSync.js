// Download player head images into the skins folder.
//
// Shared by `npm run fetch-heads` and the admin console's Sync tab. Java players
// are resolved through mc-heads.net. Bedrock/Floodgate players are detected by
// their Floodgate UUID and use the GeyserMC Global API, because their skin only
// exists if Geyser converted and stored one when they joined; see src/skins.js.
//
// The sync is deliberately guarded by a module-level lock: it makes many
// outbound requests and two concurrent runs would both hammer the APIs.

import fsp from 'node:fs/promises';
import path from 'node:path';
import { pool } from './db.js';
import { config } from './config.js';
import { HEAD_NAME_RE, fetchBedrockHead, fetchJavaHead } from './skins.js';
import { isFloodgatePlayer } from './bedrock.js';
import { getFloodgatePrefix } from './settings.js';

const CONCURRENCY = 4;
const MAX_ERRORS = 50;

let active = null;

/** True while a sync is running. */
export function isHeadSyncRunning() {
  return active !== null;
}

/**
 * Download heads for every known player.
 *
 * @param {object} opts
 * @param {boolean} opts.force          re-download heads that already exist
 * @param {boolean} opts.allowDefault   cache default Steve/Alex Bedrock skins
 * @param {number}  opts.size           Java head size in pixels
 * @param {(event: object) => void} opts.onProgress
 * @returns {Promise<{
 *   total: number, downloaded: number, skipped: number,
 *   noSkin: number, failed: number, errors: Array<{name: string, error: string}>
 * }>}
 */
export async function syncHeads(opts = {}) {
  if (active) throw new Error('A head sync is already running.');
  active = run(opts).finally(() => {
    active = null;
  });
  return active;
}

async function run({ force = false, allowDefault = false, size = 64, onProgress } = {}) {
  const dir = config.paths.playerSkins;
  await fsp.mkdir(dir, { recursive: true });
  try {
    await fsp.access(dir, fsp.constants.W_OK);
  } catch {
    throw new Error(`Player skins directory is not writable: ${dir}`);
  }

  const [players] = await pool.query('SELECT name, uuid FROM players ORDER BY name');
  const prefix = await getFloodgatePrefix();
  const total = players.length;
  const requestedSize = Math.min(256, Math.max(16, parseInt(size, 10) || 64));

  const result = {
    total,
    downloaded: 0,
    skipped: 0,
    noSkin: 0,
    failed: 0,
    errors: [],
  };

  const emit = (event) => {
    if (typeof onProgress !== 'function') return;
    try {
      onProgress(event);
    } catch {
      // Progress reporting must never break the sync itself.
    }
  };

  const recordError = (name, error) => {
    if (result.errors.length < MAX_ERRORS) result.errors.push({ name, error });
  };

  emit({ type: 'start', total });

  let index = 0;
  const queue = players.slice();

  async function fetchOne(player) {
    const current = ++index;
    const { name, uuid } = player;

    if (typeof name !== 'string' || !HEAD_NAME_RE.test(name) || name.includes('..')) {
      result.failed += 1;
      recordError(name, 'invalid player name');
      emit({ type: 'failed', name, index: current, total, error: 'invalid player name' });
      return;
    }

    const file = path.join(dir, `${name}_head.png`);

    if (!force) {
      try {
        await fsp.access(file);
        result.skipped += 1;
        emit({ type: 'skipped', name, index: current, total });
        return;
      } catch {
        // Not cached yet; download it below.
      }
    }

    try {
      if (isFloodgatePlayer({ name, uuid }, prefix)) {
        const head = await fetchBedrockHead(uuid, { allowDefault });
        if (!head) {
          // No converted skin (or a default Steve/Alex that we are treating as
          // "no skin"). Remove any stale file so the placeholder is shown.
          await fsp.rm(file, { force: true });
          result.noSkin += 1;
          emit({ type: 'noSkin', name, index: current, total });
          return;
        }
        await fsp.writeFile(file, head.headPng);
      } else {
        const buf = await fetchJavaHead(name, { size: requestedSize });
        if (!buf) {
          result.failed += 1;
          recordError(name, 'no head returned');
          emit({ type: 'failed', name, index: current, total, error: 'no head returned' });
          return;
        }
        await fsp.writeFile(file, buf);
      }
      result.downloaded += 1;
      emit({ type: 'downloaded', name, index: current, total });
    } catch (err) {
      result.failed += 1;
      recordError(name, err.message || String(err));
      emit({ type: 'failed', name, index: current, total, error: err.message || String(err) });
    }
  }

  const workers = Array.from({ length: CONCURRENCY }, async () => {
    while (queue.length) {
      await fetchOne(queue.shift());
    }
  });
  await Promise.all(workers);

  emit({ type: 'done', ...result });
  return result;
}
