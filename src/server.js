import express from 'express';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { config } from './config.js';
import { apiRouter } from './routes/api.js';
import { adminRouter } from './routes/admin.js';
import { ensureAppTables, ensureCoreTables } from './ensureTables.js';
import { initItemClass } from './itemClass.js';
import { fetchBedrockHead, fetchJavaHead, HEAD_NAME_RE } from './skins.js';
import { isFloodgatePlayer } from './bedrock.js';
import { getFloodgatePrefix } from './settings.js';
import { startStatsSyncScheduler } from './statsSync.js';
import { pool } from './db.js';
import { friendlyDbMessage, friendlyErrorMessage, isDbError, logError } from './errors.js';

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '64kb' }));

// Static site
app.use(express.static(config.paths.public, { extensions: ['html'] }));

// Player heads / skins. The folder may be empty or absent; the frontend falls back
// to /assets/playerhead.svg when an image is missing. A read-only deployment
// can still serve the site; it just cannot cache newly fetched heads.
let skinsWritable = true;
try {
  fs.mkdirSync(config.paths.playerSkins, { recursive: true });
} catch (err) {
  skinsWritable = false;
  console.warn(
    `Could not create skins directory (${config.paths.playerSkins}): ${err.message}. ` +
      'On-demand head caching is disabled.'
  );
}
app.use(
  '/skins',
  express.static(config.paths.playerSkins, {
    maxAge: '1h',
    fallthrough: true,
    dotfiles: 'allow', // Bedrock/Floodgate heads may be dot-prefixed (.name_head.png)
  })
);

// On-demand head fetch: if a head isn't cached on disk, fetch it once and write
// it to the skins folder. Disable with FETCH_HEADS_ON_DEMAND=0. The name is
// validated and only ever used as a URL path segment, so it cannot escape the
// skins directory or hit another host.
//
// Java players come from mc-heads.net. Bedrock/Floodgate players are detected
// by their Floodgate UUID, so this works even when the server uses no username
// prefix. Their skin comes from the GeyserMC Global API, and only if Geyser
// stored a converted skin for them; see src/skins.js.
const HEAD_FILE_RE = /^(.+)_head\.png$/;
const headsInFlight = new Set();

async function fetchHeadPng({ name, uuid }, prefix) {
  if (isFloodgatePlayer({ name, uuid }, prefix)) {
    // Bedrock/Floodgate players only have a skin if Geyser converted and
    // stored one when they joined. See src/skins.js for the limitations.
    const head = await fetchBedrockHead(uuid, {
      allowDefault: config.skins.bedrockAllowDefault,
    });
    return head ? head.headPng : null;
  }
  return fetchJavaHead(name, { size: 64 });
}

app.get('/skins/:file', async (req, res, next) => {
  if (!config.skins.fetchOnDemand || !skinsWritable) return next();
  const match = HEAD_FILE_RE.exec(req.params.file);
  if (!match) return next();
  const name = match[1];
  if (!HEAD_NAME_RE.test(name) || name.includes('..')) return next();
  if (headsInFlight.has(name)) return next(); // another request is already fetching it
  headsInFlight.add(name);
  try {
    // Only known players are looked up: this keeps arbitrary names from being
    // sent to the third-party API (and stops the cache from being filled).
    const [known] = await pool.query('SELECT uuid FROM players WHERE name = ? LIMIT 1', [name]);
    if (known.length === 0) return next();
    const prefix = await getFloodgatePrefix();
    const buf = await fetchHeadPng({ name, uuid: known[0].uuid }, prefix);
    if (!buf) return next(); // no real skin -> 404 -> frontend placeholder
    await fsp.writeFile(path.join(config.paths.playerSkins, `${name}_head.png`), buf);
    res.set('Cache-Control', 'public, max-age=3600');
    res.type('png').send(buf);
  } catch (err) {
    // A missing skin is normal and returns null above. A thrown error means the
    // lookup itself failed, so leave a diagnostic before showing the placeholder.
    console.warn(`[skins] could not resolve ${name}: ${err.message}`);
    next(); // fall through to the 404 below -> frontend shows its placeholder
  } finally {
    headsInFlight.delete(name);
  }
});

// A missing head should 404 (so the <img onerror> fallback kicks in), not fall
// through to the single-page app and return HTML.
app.use('/skins', (_req, res) => res.status(404).end());

// API
app.use('/api/admin', adminRouter);
app.use('/api', apiRouter);
app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found' }));

// Client-side routing: everything else renders the single page.
app.get('*', (_req, res) => {
  res.sendFile(path.join(config.paths.public, 'index.html'));
});

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  // Let Express close a partially written response instead of leaving the
  // request open with no handler.
  if (res.headersSent) return next(err);
  const status =
    Number.isInteger(err.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
  if (status >= 500) {
    logError(`[error] ${req.method} ${req.originalUrl}`, err);
  }
  const message =
    status >= 500
      ? (isDbError(err) ? friendlyDbMessage(err) : 'Internal server error')
      : err.message || 'Request failed';
  res.status(status).json({ error: message });
});

async function start() {
  try {
    const created = await ensureCoreTables();
    if (created.length) console.log(`Created core tables: ${created.join(', ')}`);
  } catch (err) {
    // Not fatal when the database already has the ingestion tables. A fresh
    // deployment with a database user that cannot create tables will fail its
    // health check and should be fixed by granting CREATE on the database.
    console.warn(`[db] Could not create core tables: ${friendlyDbMessage(err)}`);
    if (!isDbError(err)) console.warn(err.stack || err.message);
  }

  try {
    const created = await ensureAppTables();
    if (created.length) console.log(`Created app tables: ${created.join(', ')}`);
  } catch (err) {
    // Not fatal: the API degrades gracefully when these tables are absent.
    console.warn(`[db] Could not create app tables: ${friendlyDbMessage(err)}`);
    if (!isDbError(err)) console.warn(err.stack || err.message);
  }

  // The item_class lookup table caches the block/tool/other split of the
  // `used` stats. It is rebuilt at startup and then on a timer. If it cannot
  // be created the app falls back to computing the split per query.
  await initItemClass();

  // Arm the optional automatic stats sync. It only runs when an interval has
  // been saved in the admin console (or SYNC_INTERVAL_MINUTES is set).
  await startStatsSyncScheduler();

  if (config.admin.user === 'admin' && config.admin.password === 'admin') {
    console.warn(
      'WARNING: ADMIN_USER/ADMIN_PASSWORD are still the built-in defaults. ' +
        'Set them in .env before exposing /admin.'
    );
  }

  const server = app.listen(config.port, () => {
    console.log(`Minecraft stats web: http://localhost:${config.port}`);
    console.log(`  DB: ${config.db.user}@${config.db.host}:${config.db.port}/${config.db.database}`);
    console.log(`  Skins dir: ${config.paths.playerSkins}`);
  });
  server.on('error', (err) => {
    console.error(`Could not start web server on port ${config.port}: ${err.message}`);
    process.exitCode = 1;
  });
}

start().catch((err) => {
  console.error('Startup failed:', err);
  process.exitCode = 1;
});
