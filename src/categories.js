// The Minecraft stats JSON has top-level sections under `stats`:
//   minecraft:used, minecraft:mined, minecraft:broken, minecraft:custom,
//   minecraft:killed, minecraft:crafted, minecraft:dropped,
//   minecraft:killed_by, minecraft:picked_up
// Each maps to a table of the same short name.
//
// NOTE: the section names happen to be namespaced with `minecraft:` here, but the
// *keys inside* them are mod/datapack aware ("modid:item"). We key off the short
// name after the colon so nothing is hardcoded to the minecraft namespace.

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
