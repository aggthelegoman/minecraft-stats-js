import { pool } from './db.js';
import { isMissingTable } from './ensureTables.js';
import { hasFloodgatePrefix, isFloodgatePlayer, stripFloodgatePrefix } from './bedrock.js';
import { getFloodgatePrefix } from './settings.js';

// A merge maps an account (member_uuid) onto the account that owns it
// (primary_uuid). Merges are kept flat: the primary is never itself a member.
//
// MERGE_MAP_SQL turns any player uuid into its primary identity. It is used by
// the leaderboard / player-page queries so a merged account's stats are summed
// into the primary instead of disappearing from the site.
//
// The recursive walk resolves legacy chains (A -> B -> C) to the ultimate
// primary. `depth` picks the furthest ancestor for each starting account and
// also stops a malformed cycle after 64 steps. New merges are flattened by
// mergePlayers(), so the recursion is normally one level deep.
export const MERGE_MAP_SQL = `(
  WITH RECURSIVE merge_tree (start_uuid, uuid, depth) AS (
    SELECT p.uuid, p.uuid, 0
      FROM players p
    UNION ALL
    SELECT mt.start_uuid, m.primary_uuid, mt.depth + 1
      FROM merge_tree mt
      JOIN player_merges m ON m.member_uuid = mt.uuid
     WHERE mt.depth < 64
  ),
  ranked_merge_tree AS (
    SELECT start_uuid, uuid,
           ROW_NUMBER() OVER (PARTITION BY start_uuid ORDER BY depth DESC) AS rn
      FROM merge_tree
  )
  SELECT start_uuid AS uuid, uuid AS primary_uuid
    FROM ranked_merge_tree
   WHERE rn = 1
)`;

function normalizeForMatch(name, prefix) {
  if (typeof name !== 'string') return '';
  return stripFloodgatePrefix(name, prefix).toLowerCase().replace(/[_\-\s]+/g, '');
}

function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(current[j - 1] + 1, previous[j] + 1, previous[j - 1] + cost);
    }
    previous = current;
  }
  return previous[b.length];
}

// Only fuzzy-match names long enough to make a typo meaningful. Short names are
// matched exactly (after stripping the Floodgate prefix/separators) to avoid
// merging unrelated players such as "bob" and "bobby".
function isSimilar(a, b, distance = levenshtein(a, b)) {
  if (!a || !b) return false;
  if (a === b) return true;
  if (Math.min(a.length, b.length) < 4) return false;
  if (Math.abs(a.length - b.length) > 2) return false;
  return distance <= 2;
}

export async function getMergeSettings() {
  try {
    await pool.query(`INSERT IGNORE INTO merge_settings (id, auto_merge) VALUES (1, 0)`);
    const [[s]] = await pool.query(`SELECT auto_merge FROM merge_settings WHERE id = 1`);
    return { auto_merge: Boolean(s?.auto_merge) };
  } catch (err) {
    if (isMissingTable(err)) return { auto_merge: false };
    throw err;
  }
}

export async function setAutoMerge(enabled) {
  await pool.query(
    `INSERT INTO merge_settings (id, auto_merge) VALUES (1, ?)
     ON DUPLICATE KEY UPDATE auto_merge = VALUES(auto_merge)`,
    [enabled ? 1 : 0]
  );
  return { auto_merge: Boolean(enabled) };
}

export async function listMerges() {
  try {
    const [rows] = await pool.query(
      `SELECT m.primary_uuid, m.member_uuid, m.source, m.created_at,
              p1.name AS primary_name,
              p2.name AS member_name
         FROM player_merges m
         LEFT JOIN players p1 ON p1.uuid = m.primary_uuid
         LEFT JOIN players p2 ON p2.uuid = m.member_uuid
        ORDER BY m.created_at DESC`
    );
    return rows;
  } catch (err) {
    if (isMissingTable(err)) return [];
    throw err;
  }
}

// Merge lookups run on every player and stats request. Cache them briefly to
// avoid repeating the same remote-database round trips, and clear the cache on
// every write below so admin changes are visible immediately. The TTL covers
// changes made directly in the database by another process.
const MERGE_CACHE_TTL_MS = 60_000;
const MERGE_CACHE_MAX_ENTRIES = 5000;
const mergedUuidCache = new Map();
const mergeGroupCache = new Map();

function readCache(cache, key) {
  const entry = cache.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    cache.delete(key);
    return undefined;
  }
  return entry.value;
}

function writeCache(cache, key, value) {
  if (!cache.has(key) && cache.size >= MERGE_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, { value, expiresAt: Date.now() + MERGE_CACHE_TTL_MS });
}

function clearMergeCache() {
  mergedUuidCache.clear();
  mergeGroupCache.clear();
}

/** Follow any legacy merge chain to its ultimate primary account. */
export async function getMergedUuid(uuid) {
  if (!uuid) return uuid;
  const cached = readCache(mergedUuidCache, uuid);
  if (cached !== undefined) return cached;

  let current = uuid;
  const seen = new Set();
  const visited = [];
  try {
    while (current && !seen.has(current)) {
      seen.add(current);
      visited.push(current);
      const [rows] = await pool.query(
        `SELECT primary_uuid FROM player_merges WHERE member_uuid = ? LIMIT 1`,
        [current]
      );
      const next = rows[0]?.primary_uuid;
      if (!next || next === current) break;
      current = next;
    }
  } catch (err) {
    if (!isMissingTable(err)) throw err;
  }
  const resolved = current || uuid;
  for (const visitedUuid of visited) {
    writeCache(mergedUuidCache, visitedUuid, resolved);
  }
  return resolved;
}

export async function getAllMergedUuids(uuid) {
  if (!uuid) return [];
  const cached = readCache(mergeGroupCache, uuid);
  if (cached) return cached.slice();

  const primary = await getMergedUuid(uuid);
  let memberUuids = [];
  try {
    // Use the identity map rather than a single-level lookup so legacy chains
    // (A -> B -> C) still return every account that rolls up to the primary.
    const [members] = await pool.query(
      `SELECT map.uuid
         FROM ${MERGE_MAP_SQL} map
        WHERE map.primary_uuid = ?
        ORDER BY map.uuid`,
      [primary]
    );
    memberUuids = members.map((r) => r.uuid);
  } catch (err) {
    if (!isMissingTable(err)) throw err;
  }
  const all = [...new Set([primary, ...memberUuids])];
  writeCache(mergeGroupCache, uuid, all);
  if (primary !== uuid) writeCache(mergeGroupCache, primary, all);
  return all.slice();
}

export async function findAutoMergeCandidates() {
  const prefix = await getFloodgatePrefix();
  // Without a prefix the name-based heuristic cannot tell a Bedrock account
  // from a Java one. Heads still work through the Floodgate UUID, but automatic
  // matching would risk merging the wrong accounts.
  if (!prefix) return [];

  let players;
  try {
    [players] = await pool.query(`SELECT uuid, name FROM players ORDER BY name`);
  } catch (err) {
    if (isMissingTable(err)) return [];
    throw err;
  }

  const bedrock = players
    // A prefix is required for the name heuristic: if it doesn't match the
    // Bedrock username we cannot safely strip it, so leave that account for a
    // manual merge instead of fuzzy-matching through the prefix.
    .filter((p) => isFloodgatePlayer(p, prefix) && hasFloodgatePrefix(p.name, prefix))
    .map((p) => ({
      ...p,
      base: stripFloodgatePrefix(p.name, prefix).toLowerCase(),
      norm: normalizeForMatch(p.name, prefix),
    }));
  const java = players
    .filter((p) => !isFloodgatePlayer(p, prefix))
    .map((p) => ({ ...p, base: p.name.toLowerCase(), norm: normalizeForMatch(p.name, prefix) }));

  const javaByBase = new Map();
  const javaByNorm = new Map();
  for (const j of java) {
    if (!javaByBase.has(j.base)) javaByBase.set(j.base, []);
    javaByBase.get(j.base).push(j);
    if (!javaByNorm.has(j.norm)) javaByNorm.set(j.norm, []);
    javaByNorm.get(j.norm).push(j);
  }

  const candidates = [];
  const seen = new Set();

  for (const b of bedrock) {
    let matches = javaByBase.get(b.base) || [];
    let match = 'exact';

    if (!matches.length) {
      matches = javaByNorm.get(b.norm) || [];
      match = 'normalized';
    }

    if (!matches.length) {
      match = 'fuzzy';
      // Score each Java account once instead of recomputing Levenshtein in the
      // filter and again on every comparison in sort().
      const scored = [];
      for (const j of java) {
        // Cheap length gate first: isSimilar() rejects these anyway, and
        // skipping them avoids running Levenshtein over every player.
        const normClose = Math.abs(j.norm.length - b.norm.length) <= 2;
        const baseClose = Math.abs(j.base.length - b.base.length) <= 2;
        if (!normClose && !baseClose) continue;
        const normDistance = levenshtein(j.norm, b.norm);
        const baseDistance = levenshtein(j.base, b.base);
        if (
          isSimilar(j.norm, b.norm, normDistance) ||
          isSimilar(j.base, b.base, baseDistance)
        ) {
          scored.push({ player: j, distance: normDistance });
        }
      }
      scored.sort(
        (x, y) =>
          x.distance - y.distance ||
          x.player.name.localeCompare(y.player.name)
      );
      matches = scored.map((entry) => entry.player);
    }

    for (const j of matches) {
      const key = `${j.uuid}:${b.uuid}`;
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push({
        bedrock_uuid: b.uuid,
        bedrock_name: b.name,
        java_uuid: j.uuid,
        java_name: j.name,
        base_name: stripFloodgatePrefix(b.name, prefix),
        match,
        distance: match === 'fuzzy' ? levenshtein(j.norm, b.norm) : 0,
      });
    }
  }

  return candidates;
}

export async function applyAutoMerges() {
  const settings = await getMergeSettings();
  if (!settings.auto_merge) {
    throw new Error('Auto-merge is disabled. Enable it in the admin panel first.');
  }
  const prefix = await getFloodgatePrefix();
  if (!prefix) {
    throw new Error(
      'Auto-merge needs a Floodgate username prefix. Set one on the Player merges tab, or merge accounts manually.'
    );
  }

  const candidates = await findAutoMergeCandidates();
  let existing;
  try {
    [existing] = await pool.query(`SELECT primary_uuid, member_uuid FROM player_merges`);
  } catch (err) {
    if (isMissingTable(err)) throw new Error('The player_merges table does not exist.');
    throw err;
  }

  const members = new Set(existing.map((r) => r.member_uuid));
  const primaries = new Set(existing.map((r) => r.primary_uuid));

  // Candidates are generated per Bedrock player with the best match first.
  // Auto-merge is intentionally one-to-one and never adds a second member to an
  // account that already has merges; use the manual merge form for that.
  const byBedrock = new Map();
  for (const c of candidates) {
    if (!byBedrock.has(c.bedrock_uuid)) byBedrock.set(c.bedrock_uuid, c);
  }

  let merged = 0;
  for (const c of byBedrock.values()) {
    if (members.has(c.bedrock_uuid) || members.has(c.java_uuid)) continue;
    if (primaries.has(c.java_uuid) || primaries.has(c.bedrock_uuid)) continue;

    try {
      const [res] = await pool.query(
        `INSERT IGNORE INTO player_merges (primary_uuid, member_uuid, source) VALUES (?, ?, 'auto')`,
        [c.java_uuid, c.bedrock_uuid]
      );
      if (res.affectedRows) {
        merged += 1;
        members.add(c.bedrock_uuid);
        primaries.add(c.java_uuid);
      }
    } catch (err) {
      console.error('merge error', err.message);
    }
  }

  if (merged) clearMergeCache();
  return { merged, candidates: candidates.length };
}

export async function mergePlayers(primaryUuid, memberUuid, source = 'manual') {
  if (!primaryUuid || !memberUuid) throw new Error('Both accounts are required');
  if (primaryUuid === memberUuid) throw new Error('Cannot merge a player with themselves');

  // Make sure the chain resolution below sees the database, not a cached group.
  clearMergeCache();
  const primaryResolved = await getMergedUuid(primaryUuid);
  if (primaryResolved === memberUuid) {
    throw new Error('Cannot merge a player into one of its own merged accounts');
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [[existingMember]] = await conn.query(
      `SELECT primary_uuid FROM player_merges WHERE member_uuid = ? LIMIT 1 FOR UPDATE`,
      [memberUuid]
    );
    if (existingMember) throw new Error('Member player is already merged into another account');

    // If the member was itself the primary of other merges (legacy data),
    // re-point those accounts to the new primary before making it a member.
    await conn.query(
      `UPDATE player_merges SET primary_uuid = ? WHERE primary_uuid = ?`,
      [primaryResolved, memberUuid]
    );

    await conn.query(
      `INSERT INTO player_merges (primary_uuid, member_uuid, source) VALUES (?, ?, ?)`,
      [primaryResolved, memberUuid, source === 'auto' ? 'auto' : 'manual']
    );

    await conn.commit();
    clearMergeCache();
    return { primary_uuid: primaryResolved, member_uuid: memberUuid };
  } catch (err) {
    try {
      await conn.rollback();
    } catch {
      // Connection already broken; releasing it discards the transaction.
    }
    throw err;
  } finally {
    conn.release();
  }
}

export async function unmergePlayer(memberUuid) {
  clearMergeCache();
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [[row]] = await conn.query(
      `SELECT primary_uuid FROM player_merges WHERE member_uuid = ? LIMIT 1 FOR UPDATE`,
      [memberUuid]
    );
    if (!row) {
      await conn.commit();
      return { unmerged: false };
    }

    // Legacy safety: if anything was still pointing at this member as its
    // primary, move it up to the group primary.
    await conn.query(
      `UPDATE player_merges SET primary_uuid = ? WHERE primary_uuid = ?`,
      [row.primary_uuid, memberUuid]
    );

    const [res] = await conn.query(`DELETE FROM player_merges WHERE member_uuid = ?`, [memberUuid]);
    await conn.commit();
    clearMergeCache();
    return { unmerged: res.affectedRows > 0 };
  } catch (err) {
    try {
      await conn.rollback();
    } catch {
      // Connection already broken; releasing it discards the transaction.
    }
    throw err;
  } finally {
    conn.release();
  }
}
