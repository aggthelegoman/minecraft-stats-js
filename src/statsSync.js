// Run the bundled Python ingestion scripts from the admin console.
//
// The settings live in `app_settings` so they can be changed without restarting
// the container. Database values win over the WORLD_PATH / MC_STATS_* /
// SYNC_* environment variables, which stay useful as deployment defaults for
// headless setups.
//
// The scripts run as a child process instead of being reimplemented in
// JavaScript: `ingest/` is the tested implementation of the dual-format stats
// parser and the advancement flattener.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { config, ROOT } from './config.js';
import { getSetting, setSetting } from './settings.js';
import { friendlyDbMessage, isDbError } from './errors.js';

const STATS_SCRIPT = 'ingest/stats_sync.py';
const ADVANCEMENT_SCRIPT = 'ingest/advancement_sync.py';
const LOG_LIMIT = 400;
const MAX_INTERVAL_MINUTES = 7 * 24 * 60;
const FORMATS = new Set(['auto', 'modern', 'legacy']);
const PYTHON = process.env.PYTHON_BIN || 'python3';
const TIMEOUT_MS =
  Math.max(30_000, parseInt(process.env.SYNC_TIMEOUT_MS || '', 10) || 30 * 60 * 1000);

const EMPTY_STATUS = {
  running: false,
  trigger: null,
  dryRun: false,
  startedAt: null,
  finishedAt: null,
  exitCode: null,
  summary: '',
  log: [],
  nextRunAt: null,
  lastStatus: '',
  lastSummary: '',
  lastFinishedAt: '',
  lastTrigger: '',
};

let current = null; // the run in progress, or null
let status = { ...EMPTY_STATUS };
let timer = null;
let nextRunAt = 0; // epoch ms, 0 = no scheduled run
let scheduleGeneration = 0;

// ---------------------------------------------------------------------------
// errors and small helpers
// ---------------------------------------------------------------------------

function httpError(statusCode, message) {
  const err = new Error(message);
  err.status = statusCode;
  return err;
}

function asBool(value, fallback = false) {
  if (value === true || value === false) return value;
  const text = String(value ?? '').trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(text)) return true;
  if (['0', 'false', 'no', 'off'].includes(text)) return false;
  return fallback;
}

function clampInt(value, min, max, fallback) {
  const parsed = parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function normalizeFormat(value) {
  const text = String(value ?? '').trim().toLowerCase();
  return FORMATS.has(text) ? text : 'auto';
}

function isAbsolutePath(value) {
  return path.isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value);
}

function pickValue(dbValue, envName) {
  const stored = String(dbValue ?? '').trim();
  if (stored) return { value: stored, source: 'settings' };
  const fromEnv = String(process.env[envName] ?? '').trim();
  if (fromEnv) return { value: fromEnv, source: 'env' };
  return { value: '', source: 'none' };
}

function pickBool(dbValue, envName, fallback = false) {
  const stored = String(dbValue ?? '').trim();
  if (stored !== '') return { value: asBool(stored, fallback), source: 'settings' };
  const fromEnv = String(process.env[envName] ?? '').trim();
  if (fromEnv !== '') return { value: asBool(fromEnv, fallback), source: 'env' };
  return { value: fallback, source: 'default' };
}

function pickInt(dbValue, envName, fallback, min, max) {
  const stored = String(dbValue ?? '').trim();
  if (stored !== '') return { value: clampInt(stored, min, max, fallback), source: 'settings' };
  const fromEnv = String(process.env[envName] ?? '').trim();
  if (fromEnv !== '') return { value: clampInt(fromEnv, min, max, fallback), source: 'env' };
  return { value: fallback, source: 'default' };
}

// ---------------------------------------------------------------------------
// settings
// ---------------------------------------------------------------------------

/** Read the effective sync settings, with the source of each value. */
export async function getStatsSyncSettings() {
  let worldPath;
  let userCachePath;
  let statsPath;
  let advancementsPath;
  let format;
  let mcVersion;
  let advancements;
  let intervalMinutes;
  try {
    [worldPath, userCachePath, statsPath, advancementsPath, format, mcVersion, advancements, intervalMinutes] =
      await Promise.all([
        getSetting('sync_world_path', ''),
        getSetting('sync_user_cache_path', ''),
        getSetting('sync_stats_path', ''),
        getSetting('sync_advancements_path', ''),
        getSetting('sync_format', ''),
        getSetting('sync_mc_version', ''),
        getSetting('sync_advancements', ''),
        getSetting('sync_interval_minutes', ''),
      ]);
  } catch (err) {
    const problem = dbProblem(err);
    if (problem) throw httpError(503, `Could not load sync settings from the database: ${problem}`);
    throw err;
  }

  const world = pickValue(worldPath, 'WORLD_PATH');
  const cache = pickValue(userCachePath, 'USER_CACHE_PATH');
  const stats = pickValue(statsPath, 'STATS_PATH');
  const advPath = pickValue(advancementsPath, 'ADVANCEMENTS_PATH');
  const fmt = pickValue(format, 'MC_STATS_FORMAT');
  const version = pickValue(mcVersion, 'MC_VERSION');
  const adv = pickBool(advancements, 'SYNC_ADVANCEMENTS', false);
  const minutes = pickInt(intervalMinutes, 'SYNC_INTERVAL_MINUTES', 0, 0, MAX_INTERVAL_MINUTES);

  return {
    worldPath: world.value,
    worldPathSource: world.source,
    userCachePath: cache.value,
    userCachePathSource: cache.source,
    statsPath: stats.value,
    statsPathSource: stats.source,
    advancementsPath: advPath.value,
    advancementsPathSource: advPath.source,
    format: normalizeFormat(fmt.value),
    formatSource: fmt.source,
    mcVersion: version.value,
    mcVersionSource: version.source,
    advancements: adv.value,
    advancementsSource: adv.source,
    intervalMinutes: minutes.value,
    intervalMinutesSource: minutes.source,
    python: PYTHON,
    scripts: {
      stats: fs.existsSync(path.join(ROOT, STATS_SCRIPT)),
      advancements: fs.existsSync(path.join(ROOT, ADVANCEMENT_SCRIPT)),
    },
  };
}

function validatePath(name, value) {
  const text = String(value ?? '').trim();
  if (text.length > 255) throw httpError(400, `${name} is too long (255 characters max).`);
  if (text.includes('\0')) throw httpError(400, `${name} is not a valid path.`);
  if (text && !isAbsolutePath(text)) {
    throw httpError(400, `${name} must be an absolute path (for example /server/world).`);
  }
  return text;
}

function validateVersion(value) {
  const text = String(value ?? '').trim();
  if (text && !/^\d+(\.\d+){0,3}$/.test(text)) {
    throw httpError(400, 'Minecraft version must look like 1.12.2 (numbers and dots only).');
  }
  return text;
}

function validateFormat(value) {
  const text = String(value ?? '').trim().toLowerCase();
  if (!FORMATS.has(text)) {
    throw httpError(400, 'Format must be auto, modern, or legacy.');
  }
  return text;
}

function validateInterval(value) {
  const parsed = parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > MAX_INTERVAL_MINUTES) {
    throw httpError(
      400,
      `Sync interval must be between 0 and ${MAX_INTERVAL_MINUTES} minutes (0 disables it).`
    );
  }
  return parsed;
}

/**
 * Save a partial settings patch. Unknown keys are ignored; invalid values throw
 * an error with `status = 400`.
 */
export async function saveStatsSyncSettings(input = {}) {
  const writes = [];

  if (Object.hasOwn(input, 'worldPath')) {
    writes.push(['sync_world_path', validatePath('World path', input.worldPath)]);
  }
  if (Object.hasOwn(input, 'userCachePath')) {
    writes.push([
      'sync_user_cache_path',
      validatePath('usercache path', input.userCachePath),
    ]);
  }
  if (Object.hasOwn(input, 'statsPath')) {
    writes.push(['sync_stats_path', validatePath('Stats folder path', input.statsPath)]);
  }
  if (Object.hasOwn(input, 'advancementsPath')) {
    writes.push([
      'sync_advancements_path',
      validatePath('Advancements folder path', input.advancementsPath),
    ]);
  }
  if (Object.hasOwn(input, 'format')) {
    writes.push(['sync_format', validateFormat(input.format)]);
  }
  if (Object.hasOwn(input, 'mcVersion')) {
    writes.push(['sync_mc_version', validateVersion(input.mcVersion)]);
  }
  if (Object.hasOwn(input, 'advancements')) {
    writes.push(['sync_advancements', asBool(input.advancements) ? '1' : '0']);
  }
  if (Object.hasOwn(input, 'intervalMinutes')) {
    writes.push(['sync_interval_minutes', String(validateInterval(input.intervalMinutes))]);
  }

  try {
    for (const [key, value] of writes) {
      await setSetting(key, value);
    }
  } catch (err) {
    const problem = dbProblem(err);
    if (problem) throw httpError(503, `Could not save sync settings to the database: ${problem}`);
    throw err;
  }

  await scheduleNextRun();
  return getStatsSyncSettings();
}

// ---------------------------------------------------------------------------
// status and log
// ---------------------------------------------------------------------------

function appendLog(line) {
  const text = String(line ?? '').replace(/\s+$/, '');
  if (!text) return;
  status.log = status.log.concat(text).slice(-LOG_LIMIT);
  const summary = summarizeLine(text);
  if (summary) status.summary = summary;
}

function summarizeLine(line) {
  let text = '';
  if (/stat rows/i.test(line)) text = line;
  else if (/Players processed:/i.test(line)) text = line;
  if (!text) return '';
  const summary = text.replace(/^\[[^\]]*\]\s*/, '').slice(0, 120);
  if (!status.summary) return summary;
  if (status.summary.includes(summary)) return '';
  return `${status.summary} · ${summary}`.slice(0, 240);
}

/** Current run and last-run information. Never includes secrets. */
export function getStatsSyncStatus() {
  return {
    ...status,
    running: current !== null,
    nextRunAt: nextRunAt ? new Date(nextRunAt).toISOString() : null,
  };
}

export function isStatsSyncRunning() {
  return current !== null;
}

async function persistLastRun(runStatus) {
  await Promise.all([
    setSetting('sync_last_status', runStatus.lastStatus || ''),
    setSetting('sync_last_summary', (runStatus.summary || '').slice(0, 240)),
    setSetting('sync_last_finished_at', runStatus.finishedAt || ''),
    setSetting('sync_last_exit_code', String(runStatus.exitCode ?? '')),
    setSetting('sync_last_trigger', runStatus.trigger || ''),
  ]);
}

function dbProblem(err) {
  if (isDbError(err)) return friendlyDbMessage(err);
  if (/^(ER_|EACCES$|ENOENT$)/.test(String(err?.code || ''))) return err.sqlMessage || err.message;
  return null;
}

// ---------------------------------------------------------------------------
// running the scripts
// ---------------------------------------------------------------------------

function assertRunnable(settings, scriptPath) {
  if (!settings.worldPath) {
    throw httpError(
      400,
      'Set a world path first: the folder that contains stats/ (for example /server/world).'
    );
  }

  let worldStat;
  try {
    worldStat = fs.statSync(settings.worldPath);
  } catch (err) {
    const reason = err.code === 'EACCES'
      ? 'permission denied'
      : err.code === 'ENOENT'
        ? 'not found'
        : err.code || err.message;
    throw httpError(
      400,
      `World path is not accessible inside this container (${reason}): ${settings.worldPath}. ` +
        'Mount the Minecraft server folder read-only and use the path of the world inside the mount ' +
        '(for example /server/world).'
    );
  }
  if (!worldStat.isDirectory()) {
    throw httpError(
      400,
      `World path is not a directory: ${settings.worldPath}. Point it at the world folder (for example /server/world).`
    );
  }

  if (scriptPath === STATS_SCRIPT) {
    const statsDir = settings.statsPath || path.join(settings.worldPath, 'stats');
    let statsStat;
    try {
      statsStat = fs.statSync(statsDir);
    } catch (err) {
      const reason = err.code === 'EACCES'
        ? 'permission denied'
        : err.code === 'ENOENT'
          ? 'not found'
          : err.code || err.message;
      throw httpError(
        400,
        `Stats folder is not accessible (${reason}): ${statsDir}. Set the stats folder path to the folder that contains the <uuid>.json stats files.`
      );
    }
    if (!statsStat.isDirectory()) {
      throw httpError(400, `Stats path exists but is not a directory: ${statsDir}.`);
    }
  }

  if (scriptPath === ADVANCEMENT_SCRIPT) {
    const advDir = settings.advancementsPath || path.join(settings.worldPath, 'advancements');
    let advStat;
    try {
      advStat = fs.statSync(advDir);
    } catch (err) {
      const reason = err.code === 'EACCES'
        ? 'permission denied'
        : err.code === 'ENOENT'
          ? 'not found'
          : err.code || err.message;
      throw httpError(
        400,
        `Advancements folder is not accessible (${reason}): ${advDir}. Set the advancements folder path to the folder that contains the <uuid>.json advancement files.`
      );
    }
    if (!advStat.isDirectory()) {
      throw httpError(400, `Advancements path exists but is not a directory: ${advDir}.`);
    }
  }

  if (!fs.existsSync(path.join(ROOT, scriptPath))) {
    throw httpError(500, `Ingestion script is missing from the image: ${scriptPath}.`);
  }
}

function childEnv(settings) {
  const env = {
    ...process.env,
    // Keep the child on the same database as the web app, even when the app
    // was configured through dotenv rather than the container environment.
    DB_HOST: config.db.host,
    DB_PORT: String(config.db.port),
    DB_USER: config.db.user,
    DB_PASSWORD: config.db.password,
    DB_NAME: config.db.database,
    WORLD_PATH: settings.worldPath,
    MC_STATS_FORMAT: settings.format,
  };

  if (settings.userCachePath) env.USER_CACHE_PATH = settings.userCachePath;
  else delete env.USER_CACHE_PATH;

  if (settings.statsPath) env.STATS_PATH = settings.statsPath;
  else delete env.STATS_PATH;

  if (settings.advancementsPath) env.ADVANCEMENTS_PATH = settings.advancementsPath;
  else delete env.ADVANCEMENTS_PATH;

  if (settings.mcVersion) env.MC_VERSION = settings.mcVersion;
  else delete env.MC_VERSION;

  // `python3` lives in the image's normal PATH; the venv only adds packages.
  // Adding it here keeps the spawn working if PATH was overridden.
  const venvBin = '/opt/ingest/bin';
  if (fs.existsSync(venvBin)) {
    const parts = String(env.PATH || '').split(path.delimiter);
    if (!parts.includes(venvBin)) env.PATH = `${venvBin}${path.delimiter}${env.PATH || ''}`;
  }

  return env;
}

function runScript(scriptPath, settings, dryRun, run) {
  return new Promise((resolve) => {
    const args = [path.join(ROOT, scriptPath)];
    if (dryRun) args.push('--dry-run');
    if (scriptPath === STATS_SCRIPT) {
      args.push('--format', settings.format);
      if (settings.mcVersion) args.push('--mc-version', settings.mcVersion);
    }

    const shown = args.map((arg) => (arg === path.join(ROOT, scriptPath) ? scriptPath : arg));
    appendLog(`[admin] $ python3 ${shown.join(' ')}`);

    let child;
    try {
      child = spawn(PYTHON, args, { cwd: ROOT, env: childEnv(settings) });
    } catch (err) {
      appendLog(`[admin] Could not start ${PYTHON}: ${err.message}`);
      resolve(1);
      return;
    }
    run.child = child;

    let settled = false;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      run.child = null;
      resolve(code);
    };

    const onData = (chunk) => {
      for (const line of String(chunk).split(/\r?\n/)) appendLog(line);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);

    const timeout = setTimeout(() => {
      appendLog(
        `[admin] Timed out after ${Math.round(TIMEOUT_MS / 60000)} minute(s); stopping the sync.`
      );
      try {
        child.kill('SIGTERM');
      } catch {
        // already gone
      }
      const hardKill = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // already gone
        }
      }, 5000);
      hardKill.unref?.();
    }, TIMEOUT_MS);
    timeout.unref?.();

    child.on('error', (err) => {
      appendLog(`[admin] Could not run ${PYTHON}: ${err.message}`);
      finish(1);
    });

    child.on('close', (code, signal) => {
      if (run.cancelled) appendLog('[admin] Stopped by request.');
      else if (code === 0) appendLog(`[admin] ${scriptPath} finished successfully.`);
      else appendLog(`[admin] ${scriptPath} exited with ${code ?? `signal ${signal}`}.`);
      finish(code === 0 ? 0 : (typeof code === 'number' ? code : 1));
    });
  });
}

async function beginRun({ trigger = 'manual', dryRun = false, settings: provided } = {}) {
  if (current) throw httpError(409, 'A stats sync is already running.');

  const settings = provided || (await getStatsSyncSettings());
  const scripts = [STATS_SCRIPT];
  if (settings.advancements) scripts.push(ADVANCEMENT_SCRIPT);
  for (const script of scripts) assertRunnable(settings, script);

  const run = { cancelled: false, child: null, done: null };
  status = {
    ...EMPTY_STATUS,
    running: true,
    trigger,
    dryRun,
    startedAt: new Date().toISOString(),
    lastStatus: status.lastStatus,
    lastSummary: status.lastSummary,
    lastFinishedAt: status.lastFinishedAt,
    lastTrigger: status.lastTrigger,
  };
  appendLog(
    `[admin] ${dryRun ? 'Dry run' : 'Sync'} started (${trigger}); world ${settings.worldPath}.`
  );

  current = run;

  run.done = (async () => {
    try {
      for (const script of scripts) {
        if (run.cancelled) break;
        status.exitCode = await runScript(script, settings, dryRun, run);
        if (status.exitCode !== 0) break;
      }
      if (!run.cancelled && status.exitCode === null) status.exitCode = 0;
    } catch (err) {
      appendLog(`[admin] ${err.message || err}`);
      status.exitCode = status.exitCode ?? 1;
    } finally {
      current = null;
      status.running = false;
      status.finishedAt = new Date().toISOString();
      if (run.cancelled) {
        status.exitCode = status.exitCode ?? 130;
        status.lastStatus = 'cancelled';
      } else {
        status.lastStatus = status.exitCode === 0 ? 'success' : 'error';
      }
      status.lastSummary = status.summary;
      status.lastFinishedAt = status.finishedAt;
      status.lastTrigger = trigger;
      try {
        await persistLastRun(status);
      } catch {
        // The settings table may be absent or read-only; the run still counts.
      }
    }
  })();

  return { settings, status: getStatsSyncStatus(), done: run.done };
}

/**
 * Start a sync and return immediately. The returned status reflects the run in
 * progress; poll `getStatsSyncStatus()` (or the admin status endpoint) for the
 * log and completion.
 */
export async function startStatsSync(options = {}) {
  const { status } = await beginRun(options);
  return status;
}

export function cancelStatsSync() {
  if (!current) throw httpError(409, 'No stats sync is running.');
  current.cancelled = true;
  appendLog('[admin] Cancel requested.');
  try {
    current.child?.kill('SIGTERM');
  } catch {
    // already gone
  }
  return getStatsSyncStatus();
}

// ---------------------------------------------------------------------------
// scheduling
// ---------------------------------------------------------------------------

async function scheduleNextRun() {
  const generation = ++scheduleGeneration;
  clearTimeout(timer);
  timer = null;

  let settings;
  try {
    settings = await getStatsSyncSettings();
  } catch (err) {
    nextRunAt = 0;
    console.warn(`[stats-sync] Could not read sync settings; automatic sync is paused: ${err.message}`);
    return;
  }

  if (generation !== scheduleGeneration) return;

  if (settings.intervalMinutes <= 0) {
    nextRunAt = 0;
    return;
  }

  const delay = settings.intervalMinutes * 60 * 1000;
  nextRunAt = Date.now() + delay;
  timer = setTimeout(async () => {
    timer = null;
    if (generation !== scheduleGeneration) return;

    let done = null;
    if (!current) {
      try {
        ({ done } = await beginRun({ trigger: 'schedule', settings }));
      } catch (err) {
        appendLog(`[admin] Scheduled sync skipped: ${err.message}`);
      }
    }
    if (done) await done.catch(() => {});
    if (generation === scheduleGeneration) await scheduleNextRun();
  }, delay);
  timer.unref?.();
}

/** Load the last-run summary and arm the timer. Called once at startup. */
export async function startStatsSyncScheduler() {
  try {
    const [lastStatus, lastSummary, lastFinishedAt, lastTrigger] = await Promise.all([
      getSetting('sync_last_status', ''),
      getSetting('sync_last_summary', ''),
      getSetting('sync_last_finished_at', ''),
      getSetting('sync_last_trigger', ''),
    ]);
    status = { ...status, lastStatus, lastSummary, lastFinishedAt, lastTrigger };
  } catch (err) {
    // No settings table yet, or DB unavailable; start with empty last-run data.
    const problem = dbProblem(err);
    if (problem) console.warn(`[stats-sync] Could not load last sync status: ${problem}`);
  }
  await scheduleNextRun();
}
