import crypto from 'node:crypto';
import { config } from './config.js';

// Minimal, dependency-free admin session handling: a signed (HMAC) stateless
// token in an HttpOnly cookie. Credentials come from the environment.

export const COOKIE_NAME = 'mcstats_admin';

export const SESSION_TTL_MS =
  (parseInt(process.env.SESSION_TTL_HOURS || '12', 10) || 12) * 3600 * 1000;

const SECRET =
  process.env.SESSION_SECRET ||
  // Fall back to a value derived from the admin credentials so the app works
  // out of the box; set SESSION_SECRET explicitly in production.
  `mcstats::${config.admin.user}::${config.admin.password}`;

function sign(value) {
  return crypto.createHmac('sha256', SECRET).update(value).digest('base64url');
}

/** Constant-time string comparison that never throws on length mismatch. */
function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export function checkCredentials(username, password) {
  // Evaluate both comparisons regardless, to avoid short-circuit timing hints.
  const userOk = safeEqual(username ?? '', config.admin.user);
  const passOk = safeEqual(password ?? '', config.admin.password);
  return userOk && passOk;
}

export function issueToken() {
  const payload = Buffer.from(JSON.stringify({ u: config.admin.user, iat: Date.now() })).toString(
    'base64url'
  );
  return `${payload}.${sign(payload)}`;
}

export function verifyToken(token) {
  if (typeof token !== 'string') return false;
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return false;
  if (!safeEqual(sig, sign(payload))) return false;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (data.u !== config.admin.user) return false;
    if (typeof data.iat !== 'number' || Date.now() - data.iat > SESSION_TTL_MS) return false;
    return true;
  } catch {
    return false;
  }
}

export function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (!k) continue;
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      // A malformed cookie must not turn into a 500 on every request.
      out[k] = v;
    }
  }
  return out;
}

export function cookieOptions(maxAgeMs = SESSION_TTL_MS) {
  return {
    httpOnly: true,
    sameSite: 'strict',
    path: '/',
    secure: process.env.COOKIE_SECURE === '1',
    maxAge: maxAgeMs,
  };
}

/** Express middleware: 401 unless a valid admin session cookie is present. */
export function requireAdmin(req, res, next) {
  const cookies = parseCookies(req.headers.cookie);
  if (verifyToken(cookies[COOKIE_NAME])) return next();
  res.status(401).json({ error: 'Not authenticated' });
}
