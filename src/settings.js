// Runtime settings stored in the database.
//
// The app deliberately keeps deployment-specific, non-secret options here
// instead of growing `.env`: changing them from the admin page should take
// effect immediately on a running server.

import { pool } from './db.js';
import { isMissingTable } from './ensureTables.js';
import { DEFAULT_FLOODGATE_PREFIX, normalizeFloodgatePrefix } from './bedrock.js';

const cache = new Map();

export async function getSetting(key, fallback = null) {
  if (cache.has(key)) return cache.get(key);
  try {
    const [[row]] = await pool.query(
      `SELECT setting_value FROM app_settings WHERE setting_key = ? LIMIT 1`,
      [key]
    );
    const value = row ? row.setting_value : fallback;
    cache.set(key, value);
    return value;
  } catch (err) {
    if (isMissingTable(err)) {
      // Do not cache this: the table may be created later in the process's
      // lifetime, and a cached fallback would then hide the real value.
      return fallback;
    }
    throw err;
  }
}

export async function setSetting(key, value) {
  await pool.query(
    `INSERT INTO app_settings (setting_key, setting_value)
     VALUES (?, ?)
     ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
    [key, String(value)]
  );
  cache.set(key, String(value));
}

/** The username prefix Floodgate adds to Bedrock players ("" means none). */
export async function getFloodgatePrefix() {
  const raw = await getSetting('floodgate_prefix', DEFAULT_FLOODGATE_PREFIX);
  try {
    return normalizeFloodgatePrefix(raw);
  } catch (err) {
    console.warn(
      `Invalid floodgate_prefix in app_settings (${err.message}); using "${DEFAULT_FLOODGATE_PREFIX}".`
    );
    return DEFAULT_FLOODGATE_PREFIX;
  }
}

export async function setFloodgatePrefix(value) {
  const prefix = normalizeFloodgatePrefix(value);
  await setSetting('floodgate_prefix', prefix);
  return prefix;
}
