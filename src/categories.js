// The Minecraft stats JSON has top-level sections under `stats`:
//   minecraft:used, minecraft:mined, minecraft:broken, minecraft:custom,
//   minecraft:killed, minecraft:crafted, minecraft:dropped,
//   minecraft:killed_by, minecraft:picked_up
// Each maps to a table of the same short name.
//
// NOTE: the section names happen to be namespaced with `minecraft:` here, but the
// *keys inside* them are mod/datapack aware ("modid:item"). We key off the short
// name after the colon so nothing is hardcoded to the minecraft namespace.

import { USED_GROUP_IDS, usedGroupFilter } from './usedGroups.js';
import { andOriginCondition } from './origin.js';

export const STAT_CATEGORIES = [
  'used',
  'mined',
  'broken',
  'custom',
  'killed',
  'crafted',
  'dropped',
  'killed_by',
  'picked_up',
];

export const STAT_CATEGORY_SET = new Set(STAT_CATEGORIES);

/** "minecraft:custom" -> "custom" */
export function sectionToCategory(sectionName) {
  const short = sectionName.includes(':') ? sectionName.split(':').pop() : sectionName;
  return STAT_CATEGORY_SET.has(short) ? short : null;
}

export function tableForCategory(category) {
  return `player_stats_${category}`;
}

/**
 * Build a single query that returns the row count of every stat category for a
 * player (or for several UUIDs that belong to one merged player).
 *
 * The counts are produced with UNION ALL so they all come back in one round
 * trip instead of one query per category. That matters a lot when the database
 * is on another machine: a player page used to fire 11 count queries, each
 * paying the full network round trip.
 *
 * The `used` category is presented as three virtual categories (blocks /
 * tools / other) rather than one flat table, so it expands to three counts.
 *
 * @param {string|string[]} uuids one UUID, or every UUID in a merged player
 * @param {{lookup?: boolean, origin?: string|null}} opts `lookup` uses the
 *   item_class lookup table; `origin` limits rows to vanilla/custom namespaces
 * @returns {{sql: string, params: any[]}}
 */
export function buildCategoryCounts(uuids, { lookup = false, origin = null } = {}) {
  const list = [...new Set((Array.isArray(uuids) ? uuids : [uuids]).filter(Boolean))];
  if (!list.length) throw new Error('buildCategoryCounts requires at least one UUID');

  const marks = list.map(() => '?').join(',');
  const parts = [];
  const params = [];

  for (const groupId of USED_GROUP_IDS) {
    const filter = usedGroupFilter(groupId, 'u', { lookup });
    parts.push(
      `SELECT '${groupId}' AS c, COUNT(*) AS n
         FROM ${tableForCategory('used')} u
         ${filter.join}
        WHERE u.uuid IN (${marks}) AND ${filter.where}${andOriginCondition(origin, 'u.stat_key')}`
    );
    params.push(...list, ...filter.params);
  }

  for (const category of STAT_CATEGORIES) {
    if (category === 'used') continue; // already expanded into the groups above
    parts.push(
      `SELECT '${category}' AS c, COUNT(*) AS n
         FROM ${tableForCategory(category)}
        WHERE uuid IN (${marks})${andOriginCondition(origin, 'stat_key')}`
    );
    params.push(...list);
  }

  return {
    sql: `SELECT c, n FROM (${parts.map((p) => `(${p})`).join(' UNION ALL ')}) x`,
    params,
  };
}
