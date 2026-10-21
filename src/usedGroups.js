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
// Because the classification is computed from `mined`/`broken` at query time, it
// keeps working for items added by game updates or mods without any code change:
// as soon as anyone mines or breaks a new item, it is classified automatically.

/**
 * A virtual stat category is a filtered view of `player_stats_used`. These ids
 * behave like real categories in the API and UI but resolve to a filtered
 * query against the `used` table.
 */
export const USED_GROUPS = {
  used_blocks: {
    id: 'used_blocks',
    label: 'Blocks Placed',
    description: 'Items that have been mined somewhere on the server, i.e. placeable blocks.',
  },
  used_tools: {
    id: 'used_tools',
    label: 'Tools & Gear',
    description: 'Items with durability that have been used up (broken) on the server.',
  },
  used_other: {
    id: 'used_other',
    label: 'Other Items Used',
    description: 'Everything else: food, dyes, eggs, fireworks, buckets, and gear that never broke.',
  },
};

export const USED_GROUP_IDS = Object.keys(USED_GROUPS);

export function isUsedGroup(category) {
  return Object.hasOwn(USED_GROUPS, category);
}

/**
 * Extra predicates constraining a `player_stats_used` alias for a virtual
 * category. Returns SQL fragments plus any params. `u` is the alias of the
 * `player_stats_used` table in the surrounding query.
 *
 * A row is "in mined" if the same stat_key appears anywhere in player_stats_mined
 * (for any player), which is what makes the classification server-wide rather
 * than per-player.
 */
export function usedGroupPredicate(category, alias = 'u') {
  const key = `${alias}.stat_key`;
  if (category === 'used_blocks') {
    return {
      sql: `EXISTS (SELECT 1 FROM player_stats_mined m WHERE m.stat_key = ${key})`,
      params: [],
    };
  }
  if (category === 'used_tools') {
    // Tools win only where there is no mined evidence, so a conflicting item
    // (never expected) is still treated as a block rather than a tool.
    return {
      sql: `NOT EXISTS (SELECT 1 FROM player_stats_mined m WHERE m.stat_key = ${key})
            AND EXISTS (SELECT 1 FROM player_stats_broken b WHERE b.stat_key = ${key})`,
      params: [],
    };
  }
  if (category === 'used_other') {
    return {
      sql: `NOT EXISTS (SELECT 1 FROM player_stats_mined m WHERE m.stat_key = ${key})
            AND NOT EXISTS (SELECT 1 FROM player_stats_broken b WHERE b.stat_key = ${key})`,
      params: [],
    };
  }
  return null;
}
