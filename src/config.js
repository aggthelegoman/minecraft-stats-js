import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(here, '..');

function intFromEnv(name, fallback) {
  const value = parseInt(process.env[name] || '', 10);
  return Number.isFinite(value) ? value : fallback;
}

export const config = {
  port: parseInt(process.env.PORT || '3000', 10),

  db: {
    host: process.env.DB_HOST || '127.0.0.1',
    port: parseInt(process.env.DB_PORT || '3306', 10),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'minecraft_stats',
  },

  admin: {
    user: process.env.ADMIN_USER || 'admin',
    password: process.env.ADMIN_PASSWORD || 'admin',
  },

  branding: {
    title: process.env.SITE_TITLE || 'Minecraft Server Stats',
    logoUrl: process.env.SITE_LOGO_URL || '',
  },

  // For local seeding only.
  dataDir: process.env.DATA_DIR || '',

  paths: {
    root: ROOT,
    public: path.join(ROOT, 'public'),
    schema: path.join(ROOT, 'db', 'schema.sql'),
    classification: path.join(ROOT, 'config', 'advancement-classification.json'),
    playerSkins: process.env.PLAYER_SKINS_DIR
      ? path.resolve(process.env.PLAYER_SKINS_DIR)
      : path.join(ROOT, 'player_skins'),
  },

  skins: {
    // When a head is missing from disk, fetch it once and cache it. Set
    // FETCH_HEADS_ON_DEMAND=0 to disable all outbound requests.
    fetchOnDemand: process.env.FETCH_HEADS_ON_DEMAND !== '0',
    // Bedrock/Floodgate players only have a skin if Geyser converted one when
    // they joined. Geyser flags a stored default Steve/Alex as `is_steve` and
    // cannot tell it apart from a failed conversion, so by default we treat it
    // as "no skin" and show the placeholder. Set BEDROCK_ALLOW_DEFAULT_SKINS=1
    // to cache and show the default head instead.
    bedrockAllowDefault: process.env.BEDROCK_ALLOW_DEFAULT_SKINS === '1',
  },

  itemClass: {
    // The `item_class` lookup table caches the block/tool/other split so the
    // cost of classifying an item does not grow with the number of players.
    // Set ITEM_CLASS=0 to turn it off; the app then computes the split per
    // query, which is slower but needs no extra table.
    enabled: process.env.ITEM_CLASS !== '0',
    // How often the table is rebuilt, in milliseconds. The split only changes
    // when a new item appears in the mined/broken tables, so a few minutes of
    // lag is invisible. Set ITEM_CLASS_REFRESH_MS=0 to only rebuild at startup
    // and on demand.
    refreshMs: intFromEnv('ITEM_CLASS_REFRESH_MS', 300000),
  },
};
