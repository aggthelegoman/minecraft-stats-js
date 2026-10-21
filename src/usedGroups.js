// Splitting the `used` stat category into meaningful groups.
//
// The Minecraft stats files record only counters keyed by item id; they contain
// no item metadata (no "this is a block/tool" flag), and the world folder has no
// registry to consult. Rather than maintain a hardcoded list of items (which
// would go stale whenever the game or a mod adds an item), we derive the split
// from data the plugin already stores.
//
// The rule relies on how Minecraft counts use:
//   * `mined`  - a counter only blocks can have. If an item appears in `mined`,
//                it is placeable, i.e. a block.
//   * `broken` - a counter only items with durability can have (tools, weapons,
//                armour, shields, elytra-like gear). If an item appears in
//                `broken`, it behaves like a tool/gear item.
//
// The two sets are disjoint in practice (an item is either a block or a durable
// item, never both), but if that ever changes we prefer the `mined` evidence so
// a conflict cannot mislabel a block as a tool. Anything in neither set - food,
// dyes, eggs, fireworks, buckets, boats, and tools that simply never happened to
// break - falls into "other".
//
// Because the classification is computed from `mined`/`broken` it keeps working
// for items added by game updates or mods without any code change: as soon as
// anyone mines or breaks a new item, it is classified automatically.
//
// The rule is normally evaluated against the `item_class` lookup table (see
// src/itemClass.js), which stores one row per distinct item so the lookup cost
// does not grow with the number of players. The EXISTS form below is kept as a
// fallback for when that table is not available yet; both forms implement the
// same rule, which is written out once in `itemClassExpression` below.

/** Name of the lookup table holding one row per distinct item. */
export const ITEM_CLASS_TABLE = 'item_class';

/** The three classes an item can fall into. */
export const ITEM_CLASS = {
  BLOCK: 'block',
  TOOL: 'tool',
  OTHER: 'other',
};

/**
 * The classification rule, as SQL. This is the single source of truth: the
 * lookup table is built from it, and the EXISTS fallback is its logical
 * equivalent.
 *
 * @param {string} key SQL expression for the stat_key of the row being classified
 */
export function itemClassExpression(key = 'u.stat_key') {
  return `CASE
            WHEN EXISTS (SELECT 1 FROM player_stats_mined m WHERE m.stat_key = ${key})
              THEN '${ITEM_CLASS.BLOCK}'
            WHEN EXISTS (SELECT 1 FROM player_stats_broken b WHERE b.stat_key = ${key})
              THEN '${ITEM_CLASS.TOOL}'
            ELSE '${ITEM_CLASS.OTHER}'
          END`;
}

/**
 * A virtual stat category is a filtered view of `player_stats_used`. These ids
 * behave like real categories in the API and UI but resolve to a filtered
 * query against the `used` table.
 */
export const USED_GROUPS = {
  used_blocks: {
    id: 'used_blocks',
    label: 'Blocks Placed',
    cls: ITEM_CLASS.BLOCK,
    description: 'Items that have been mined somewhere on the server, i.e. placeable blocks.',
  },
  used_tools: {
    id: 'used_tools',
    label: 'Tools & Gear',
    cls: ITEM_CLASS.TOOL,
    description: 'Items with durability that have been used up (broken) on the server.',
  },
  used_other: {
    id: 'used_other',
    label: 'Other Items Used',
    cls: ITEM_CLASS.OTHER,
    description: 'Everything else: food, dyes, eggs, fireworks, buckets, and gear that never broke.',
  },
};

export const USED_GROUP_IDS = Object.keys(USED_GROUPS);

export function isUsedGroup(category) {
  return Object.hasOwn(USED_GROUPS, category);
}

/**
 * The SQL needed to restrict a `player_stats_used` alias to one virtual group.
 * Returns SQL fragments plus any params. `u` is the alias of the
 * `player_stats_used` table in the surrounding query.
 *
 * A row is "in mined" if the same stat_key appears anywhere in player_stats_mined
 * (for any player), which is what makes the classification server-wide rather
 * than per-player.
 *
 * With `lookup` enabled the classification comes from the `item_class` table,
 * where each distinct item has exactly one row. The join is a LEFT JOIN so that
 * an item which is not in the table yet (a brand new item, before the next
 * rebuild) still shows up - as "other" - instead of vanishing from the tab.
 *
 * Without `lookup` the rule is evaluated directly with EXISTS subqueries
 * against `mined`/`broken`. That is slower and its cost grows with the number
 * of players, but it needs no extra table, so it is the fallback used before
 * the lookup table exists.
 *
 * @param {string} category one of USED_GROUP_IDS
 * @param {string} alias alias of the player_stats_used table in the query
 * @param {{lookup?: boolean}} opts
 * @returns {{join: string, where: string, params: any[]}|null}
 */
export function usedGroupFilter(category, alias = 'u', { lookup = false } = {}) {
  const group = USED_GROUPS[category];
  if (!group) return null;
  const key = `${alias}.stat_key`;

  if (lookup) {
    return {
      join: `LEFT JOIN ${ITEM_CLASS_TABLE} ic ON ic.stat_key = ${key}`,
      where: `COALESCE(ic.cls, '${ITEM_CLASS.OTHER}') = ?`,
      params: [group.cls],
    };
  }

  // The EXISTS form of the same rule. Tools win only where there is no mined
  // evidence, so a conflicting item (never expected) is still treated as a
  // block rather than a tool.
  const mined = `EXISTS (SELECT 1 FROM player_stats_mined m WHERE m.stat_key = ${key})`;
  const broken = `EXISTS (SELECT 1 FROM player_stats_broken b WHERE b.stat_key = ${key})`;
  if (category === 'used_blocks') {
    return { join: '', where: mined, params: [] };
  }
  if (category === 'used_tools') {
    return { join: '', where: `NOT ${mined} AND ${broken}`, params: [] };
  }
  if (category === 'used_other') {
    return { join: '', where: `NOT ${mined} AND NOT ${broken}`, params: [] };
  }
  return null;
}
