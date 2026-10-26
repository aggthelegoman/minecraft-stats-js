// Shared Bedrock / Floodgate helpers.
//
// Floodgate gives every Bedrock account a deterministic UUID in the reserved
// `00000000-0000-0000-xxxx-xxxxxxxxxxxx` range. The UUID is the reliable
// identifier: a server can configure Floodgate with a different username prefix
// (or no prefix at all), but the UUID shape does not change.
//
// The username prefix is still useful for display and for the auto-merge
// heuristic, so it is stored in `app_settings` and read at runtime.

export const DEFAULT_FLOODGATE_PREFIX = '.';

// Keep prefixes file-name safe. The common Floodgate values are ".", "+", "-",
// "*" and ""; words such as "bedrock_" are also allowed. A prefix must never
// contain a path separator or "..", because it becomes part of the cached head
// file name.
const SAFE_PREFIX_RE = /^[A-Za-z0-9_.+*\-]{0,16}$/;

// `00000000-0000-0000-xxxx-xxxxxxxxxxxx` (the fourth group is normally 0009).
const FLOODGATE_UUID_RE = /^00000000-0000-0000-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True when the UUID is a Floodgate Bedrock UUID. */
export function isFloodgateUuid(uuid) {
  if (typeof uuid !== 'string') return false;
  return FLOODGATE_UUID_RE.test(uuid) && uuid !== '00000000-0000-0000-0000-000000000000';
}

/**
 * Normalise and validate a Floodgate username prefix.
 *
 * An empty string is valid and means "this server does not use a prefix".
 * Anything containing a path separator, a control character, or `..` is
 * rejected because the prefix is used in cache file names.
 */
export function normalizeFloodgatePrefix(value) {
  const prefix = String(value ?? '').trim();
  if (!SAFE_PREFIX_RE.test(prefix) || prefix.includes('..')) {
    throw new Error(
      'Floodgate prefix may contain only letters, numbers, and . _ + * - (maximum 16 characters).'
    );
  }
  return prefix;
}

/** True when a player name starts with the configured Floodgate prefix. */
export function hasFloodgatePrefix(name, prefix = DEFAULT_FLOODGATE_PREFIX) {
  return Boolean(prefix) && typeof name === 'string' && name.startsWith(prefix);
}

/** Remove the configured Floodgate prefix from a username. */
export function stripFloodgatePrefix(name, prefix = DEFAULT_FLOODGATE_PREFIX) {
  if (typeof name !== 'string') return '';
  return hasFloodgatePrefix(name, prefix) ? name.slice(prefix.length) : name;
}

/**
 * True for a Bedrock player.
 *
 * The UUID is authoritative: every Floodgate account gets the reserved UUID
 * shape, while a name may legitimately start with a configured prefix (for
 * example a multi-letter prefix). The name fallback is only for rows that have
 * no UUID at all, which can happen in hand-imported data.
 */
export function isFloodgatePlayer(player, prefix = DEFAULT_FLOODGATE_PREFIX) {
  if (!player) return false;
  if (isFloodgateUuid(player.uuid)) return true;
  if (typeof player.uuid === 'string' && player.uuid.trim()) return false;
  return hasFloodgatePrefix(player.name, prefix);
}

/**
 * Derive the Xbox XUID from a Floodgate UUID.
 *
 * The real Xbox XUID is the 12-hex-digit suffix prefixed with a `9` nibble.
 * Deriving it locally avoids the gamertag lookup endpoint, which is rate-limited
 * and often answers 503.
 *
 *   ...-01f5ab52fc11  ->  2535429443353617  (0x901f5ab52fc11)
 *
 * Returns null when the UUID is not a Floodgate UUID.
 */
export function xuidFromFloodgateUuid(uuid) {
  if (!isFloodgateUuid(uuid)) return null;
  const hex = uuid.replace(/-/g, '').slice(-12);
  if (!/^[0-9a-f]{12}$/i.test(hex)) return null;
  return BigInt('0x9' + hex).toString();
}
