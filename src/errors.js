import { config } from './config.js';

const DB_CONNECT_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ETIMEDOUT',
  'ECONNRESET',
  'EPIPE',
  'PROTOCOL_CONNECTION_LOST',
]);

/** True when the error looks like a database connectivity/auth/config problem. */
export function isDbError(err) {
  if (!err || typeof err !== 'object') return false;
  if (DB_CONNECT_CODES.has(err.code)) return true;
  return /^(ER_ACCESS_DENIED|ER_BAD_DB_ERROR|ER_DBACCESS_DENIED_ERROR|ER_CON_COUNT_ERROR)/.test(
    String(err.code || '')
  );
}

/**
 * Turn common database errors into actionable messages. The returned string is
 * safe to show to an admin and to write to logs (no passwords).
 */
export function friendlyDbMessage(err, db = config.db) {
  const host = db?.host ?? 'unknown';
  const port = db?.port ?? 'unknown';
  const where = `${host}:${port}`;
  const code = String(err?.code || '');

  switch (code) {
    case 'ECONNREFUSED':
      return (
        `Cannot connect to the database at ${where} (connection refused). ` +
        'Check that DB_HOST/DB_PORT are correct and that the database is running.'
      );
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return (
        `Cannot find database host "${host}". ` +
        'Check DB_HOST (use "db" for the bundled Docker Compose database, or the real database hostname/IP).'
      );
    case 'ETIMEDOUT':
      return (
        `Timed out connecting to the database at ${where}. ` +
        'Check DB_HOST/DB_PORT and that the database is reachable from this container.'
      );
    case 'EHOSTUNREACH':
    case 'ENETUNREACH':
      return (
        `The database at ${where} is not reachable (${code}). ` +
        'Check DB_HOST/DB_PORT and container/network settings.'
      );
    case 'ECONNRESET':
    case 'EPIPE':
    case 'PROTOCOL_CONNECTION_LOST':
      return `The database connection to ${where} was lost (${code}). The database may have restarted; try again.`;
    case 'ER_ACCESS_DENIED_ERROR':
    case 'ER_ACCESS_DENIED_NO_PASSWORD_ERROR':
    case 'ER_DBACCESS_DENIED_ERROR':
      return (
        `Database login was rejected for user "${db?.user ?? 'unknown'}" on ${where}. ` +
        'Check DB_USER/DB_PASSWORD (and that the user has access to the database).'
      );
    case 'ER_BAD_DB_ERROR':
      return `Database "${db?.database ?? 'unknown'}" was not found on ${where}. Check DB_NAME.`;
    case 'ER_NO_SUCH_TABLE':
      return `A required database table is missing: ${err?.sqlMessage || err?.message || 'unknown table'}.`;
    case 'ER_CON_COUNT_ERROR':
      return `The database at ${where} refused the connection because it has too many connections.`;
    default:
      return err?.sqlMessage || err?.message || String(err);
  }
}

/** A user-facing message for common errors; falls back to the original message. */
export function friendlyErrorMessage(err, db = config.db) {
  if (isDbError(err) || /^ER_/.test(String(err?.code || ''))) {
    return friendlyDbMessage(err, db);
  }
  return err?.message || String(err);
}

/** Log an error with a clear, actionable message. */
export function logError(prefix, err, db = config.db) {
  const friendly = friendlyErrorMessage(err, db);
  const detail = err?.code && !friendly.includes(err.code) ? ` [${err.code}]` : '';
  console.error(`${prefix}: ${friendly}${detail}`);
  // Keep the raw stack for unexpected/internal errors to aid debugging.
  if (!isDbError(err) && !(err && typeof err.status === 'number' && err.status < 500)) {
    if (err?.stack) console.error(err.stack);
  }
}
