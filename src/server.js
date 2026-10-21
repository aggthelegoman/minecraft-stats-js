import express from 'express';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { config } from './config.js';
import { apiRouter } from './routes/api.js';
import { adminRouter } from './routes/admin.js';
import { ensureAppTables } from './ensureTables.js';
import { initItemClass } from './itemClass.js';
import { isBedrockName, fetchBedrockHead } from './skins.js';
import { pool } from './db.js';

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '64kb' }));

// Static site
app.use(express.static(config.paths.public, { extensions: ['html'] }));

// Player heads / skins. The folder may be empty or absent; the frontend falls back
// to /assets/playerhead.svg when an image is missing.
fs.mkdirSync(config.paths.playerSkins, { recursive: true });
app.use(
  '/skins',
  express.static(config.paths.playerSkins, {
    maxAge: '1h',
    fallthrough: true,
    dotfiles: 'allow', // Bedrock/Floodgate heads are dot-prefixed (.name_head.png)
  })
);

// On-demand head fetch: if a head isn't cached on disk, fetch it once and write
// it to the skins folder. Disable with FETCH_HEADS_ON_DEMAND=0. The name is
// validated and only ever used as a URL path segment, so it cannot escape the
// skins directory or hit another host.
//
// Java players come from mc-heads.net. Bedrock/Floodgate players (leading dot)
// come from the GeyserMC Global API, and only if Geyser stored a converted skin
// for them; see src/skins.js.
const HEAD_FILE_RE = /^(.+)_head\.png$/;
const HEAD_NAME_RE = /^[A-Za-z0-9_.\- ]{1,32}$/;
const headsInFlight = new Set();
const MAX_HEAD_BYTES = 512 * 1024;

async function fetchJavaHeadPng(name) {
  const response = await fetch(`https://mc-heads.net/head/${encodeURIComponent(name)}/64`, {
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) return null;
  const buf = Buffer.from(await response.arrayBuffer());
  if (buf.length === 0 || buf.length > MAX_HEAD_BYTES) return null;
  return buf;
}

async function fetchHeadPng({ name, uuid }) {
  if (isBedrockName(name)) {
    const head = await fetchBedrockHead(uuid, { allowDefault: config.skins.bedrockAllowDefault });
    return head ? head.headPng : null;
  }
  return fetchJavaHeadPng(name);
}

app.get('/skins/:file', async (req, res, next) => {
  if (!config.skins.fetchOnDemand) return next();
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
    const buf = await fetchHeadPng({ name, uuid: known[0].uuid });
    if (!buf) return next(); // no real skin -> 404 -> frontend placeholder
    await fsp.writeFile(path.join(config.paths.playerSkins, `${name}_head.png`), buf);
    res.set('Cache-Control', 'public, max-age=3600');
    res.type('png').send(buf);
  } catch {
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
app.use((err, _req, res, _next) => {
  console.error('[error]', err);
  res.status(500).json({ error: err.message || 'Internal server error' });
});

async function start() {
  try {
    const created = await ensureAppTables();
    if (created.length) console.log(`Created app tables: ${created.join(', ')}`);
  } catch (err) {
    // Not fatal: the API degrades gracefully when these tables are absent.
    console.warn(`Could not create app tables (${err.code || err.message}); continuing.`);
  }

  // The item_class lookup table caches the block/tool/other split of the
  // `used` stats. It is rebuilt at startup and then on a timer. If it cannot
  // be created the app falls back to computing the split per query.
  await initItemClass();

  app.listen(config.port, () => {
    console.log(`Minecraft stats web: http://localhost:${config.port}`);
    console.log(`  DB: ${config.db.user}@${config.db.host}:${config.db.port}/${config.db.database}`);
    console.log(`  Skins dir: ${config.paths.playerSkins}`);
  });
}

start();
