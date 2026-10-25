import { pool } from './db.js';

const STAT_TABLES = [
  'player_stats_custom',
  'player_stats_mined',
  'player_stats_used',
  'player_stats_broken',
  'player_stats_crafted',
  'player_stats_dropped',
  'player_stats_picked_up',
  'player_stats_killed',
  'player_stats_killed_by',
];

function isBedrockName(name) {
  return typeof name === 'string' && name.startsWith('.');
}

function stripBedrockDot(name) {
  return typeof name === 'string' && name.startsWith('.') ? name.slice(1) : name;
}

function normalizeForMatch(name) {
  if (typeof name !== 'string') return '';
  let n = stripBedrockDot(name).toLowerCase();
  // Remove common separators and normalize numbers/underscores
  n = n.replace(/[_\-\s]+/g, '');
  // Try to be more flexible with number patterns like 28_12 vs 2812
  return n;
}

function isSimilar(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.includes(b) && Math.abs(a.length - b.length) <= 3) return true;
  if (b.includes(a) && Math.abs(a.length - b.length) <= 3) return true;
  // Levenshtein-ish simple check for short differences
  if (Math.abs(a.length - b.length) > 5) return false;
  let diff = 0;
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if (a[i] !== b[i]) diff++;
    if (diff > 3) return false;
  }
  return diff <= 3;
}

export async function getMergeSettings() {
  await pool.query(
    `INSERT IGNORE INTO merge_settings (id, auto_merge) VALUES (1, 0)`
  );
  const [[s]] = await pool.query(`SELECT auto_merge FROM merge_settings WHERE id = 1`);
  return { auto_merge: Boolean(s?.auto_merge) };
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
}

export async function getMergedUuid(uuid) {
  const [rows] = await pool.query(
    `SELECT primary_uuid FROM player_merges WHERE member_uuid = ?`,
    [uuid]
  );
  return rows[0]?.primary_uuid || uuid;
}

export async function getAllMergedUuids(uuid) {
  const primary = await getMergedUuid(uuid);
  const [members] = await pool.query(
    `SELECT member_uuid FROM player_merges WHERE primary_uuid = ?`,
    [primary]
  );
  return [primary, ...members.map((r) => r.member_uuid)];
}

export async function findAutoMergeCandidates() {
  const [players] = await pool.query(`SELECT uuid, name FROM players ORDER BY name`);
  const bedrock = players.filter((p) => isBedrockName(p.name)).map((p) => ({ ...p, base: stripBedrockDot(p.name).toLowerCase(), norm: normalizeForMatch(p.name) }));
  const java = players.filter((p) => !isBedrockName(p.name)).map((p) => ({ ...p, base: p.name.toLowerCase(), norm: normalizeForMatch(p.name) }));
  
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
    if (matches.length === 0) {
      matches = javaByNorm.get(b.norm) || [];
    }
    if (matches.length === 0) {
      // fuzzy match
      for (const j of java) {
        if (isSimilar(j.norm, b.norm) || isSimilar(j.base, b.base)) {
          matches.push(j);
        }
      }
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
        base_name: stripBedrockDot(b.name),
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
  
  const candidates = await findAutoMergeCandidates();
  const [existing] = await pool.query(`SELECT member_uuid FROM player_merges`);
  const existingSet = new Set(existing.map((r) => r.member_uuid));
  
  let merged = 0;
  for (const c of candidates) {
    if (existingSet.has(c.bedrock_uuid) || existingSet.has(c.java_uuid)) continue;
    try {
      await pool.query(
        `INSERT IGNORE INTO player_merges (primary_uuid, member_uuid, source) VALUES (?, ?, 'auto')`,
        [c.java_uuid, c.bedrock_uuid]
      );
      merged++;
    } catch (e) {
      console.error('merge error', e.message);
    }
  }
  return { merged, candidates: candidates.length };
}

export async function mergePlayers(primaryUuid, memberUuid, source = 'manual') {
  if (primaryUuid === memberUuid) throw new Error('Cannot merge a player with themselves');
  
  // Don't merge if member is already merged
  const [[existingMember]] = await pool.query(
    `SELECT primary_uuid FROM player_merges WHERE member_uuid = ?`,
    [memberUuid]
  );
  if (existingMember) throw new Error('Member player is already merged into another account');
  
  // If primary is already a member of someone else, merge into their primary
  const primaryResolved = await getMergedUuid(primaryUuid);
  
  await pool.query(
    `INSERT INTO player_merges (primary_uuid, member_uuid, source) VALUES (?, ?, ?)`,
    [primaryResolved, memberUuid, source]
  );
  
  // If member was primary of other merges, re-point them
  await pool.query(
    `UPDATE player_merges SET primary_uuid = ? WHERE primary_uuid = ?`,
    [primaryResolved, memberUuid]
  );
  
  return { primary_uuid: primaryResolved, member_uuid: memberUuid };
}

export async function unmergePlayer(memberUuid) {
  // Re-point any members that were under this member (if it was primary)
  const [children] = await pool.query(
    `SELECT member_uuid FROM player_merges WHERE primary_uuid = ?`,
    [memberUuid]
  );
  for (const c of children) {
    await pool.query(
      `UPDATE player_merges SET primary_uuid = (SELECT pm2.primary_uuid FROM (SELECT primary_uuid FROM player_merges WHERE member_uuid = ?) pm2) WHERE member_uuid = ?`,
      [memberUuid, c.member_uuid]
    ).catch(async () => {
      // fallback: just delete and let them be unmerged
      await pool.query(`DELETE FROM player_merges WHERE member_uuid = ?`, [c.member_uuid]);
    });
  }
  await pool.query(`DELETE FROM player_merges WHERE member_uuid = ?`, [memberUuid]);
  return { unmerged: true };
}
