import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { apiRouter } from './routes/api.js';
import { adminRouter } from './routes/admin.js';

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

app.listen(config.port, () => {
  console.log(`Minecraft stats web: http://localhost:${config.port}`);
  console.log(`  DB: ${config.db.user}@${config.db.host}:${config.db.port}/${config.db.database}`);
  console.log(`  Skins dir: ${config.paths.playerSkins}`);
});
