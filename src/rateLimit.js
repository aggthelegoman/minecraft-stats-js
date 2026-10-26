// Tiny in-memory failure limiter for the admin login.
//
// This is intentionally local to the process: the app is a single Node server
// and the goal is to stop trivial password guessing, not to replace a reverse
// proxy or a shared rate-limit store. Successful logins clear the bucket.

const WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILURES = 5;
const MAX_KEYS = 10_000;

const buckets = new Map();

function clientKey(req, username) {
  const address = req.ip || req.socket?.remoteAddress || 'unknown';
  return `${address}|${String(username || '').toLowerCase()}`;
}

function sweep(now) {
  for (const [key, bucket] of buckets) {
    if (now - bucket.startedAt >= WINDOW_MS) buckets.delete(key);
  }
}

export function loginKey(req, username) {
  return clientKey(req, username);
}

/** True while this address/username has used up its failed attempts. */
export function isLoginBlocked(key) {
  const bucket = buckets.get(key);
  if (!bucket) return false;
  if (Date.now() - bucket.startedAt >= WINDOW_MS) {
    buckets.delete(key);
    return false;
  }
  return bucket.failures >= MAX_FAILURES;
}

export function retryAfterSeconds(key) {
  const bucket = buckets.get(key);
  if (!bucket) return 0;
  return Math.max(0, Math.ceil((bucket.startedAt + WINDOW_MS - Date.now()) / 1000));
}

export function recordLoginFailure(key) {
  const now = Date.now();
  if (buckets.size >= MAX_KEYS) sweep(now);
  const bucket = buckets.get(key);
  if (!bucket || now - bucket.startedAt >= WINDOW_MS) {
    buckets.set(key, { failures: 1, startedAt: now });
    return;
  }
  bucket.failures += 1;
}

export function clearLoginFailures(key) {
  buckets.delete(key);
}
