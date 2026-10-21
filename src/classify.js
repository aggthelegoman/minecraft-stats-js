import fs from 'node:fs';
import { config } from './config.js';

// Advancement classification, driven by config/advancement-classification.json.
// This mirrors the logic the production Python ingest (advancement_sync.py) will use,
// so dev seeding and production stay consistent.
//
// Rule order: force_achievement -> tutorial -> recipe -> achievement.

function globToRegExp(glob) {
  // Escape everything except '*', then turn '*' into '.*' ("**" collapses to the same).
  const escaped = String(glob).replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  // A '/' in the pattern also matches the ':' that separates an advancement's
  // namespace from its path, so "**/technical/**" also catches
  // "blazeandcave:technical/stat_branch1_mid".
  const body = escaped.replace(/\*/g, '.*').replace(/\//g, '[:/]');
  return new RegExp('^' + body + '$');
}

let cached = null;

export function loadClassificationRules() {
  if (cached) return cached;

  const raw = JSON.parse(fs.readFileSync(config.paths.classification, 'utf8'));
  const pick = (obj) => ({
    namespaces: Array.isArray(obj?.namespaces) ? obj.namespaces : [],
    ids: Array.isArray(obj?.ids) ? obj.ids : [],
    patterns: Array.isArray(obj?.id_patterns) ? obj.id_patterns : [],
  });

  const tutorial = pick(raw.tutorial);
  const recipe = pick(raw.recipe);
  const forceAchievement = pick(raw.force_achievement);

  cached = {
    tutorial,
    recipe,
    forceAchievement,
    tutorialAutoCriteria: Array.isArray(raw.tutorial?.auto_criteria)
      ? raw.tutorial.auto_criteria
      : ['tick'],
    regexes: {
      tutorial: tutorial.patterns.map(globToRegExp),
      recipe: recipe.patterns.map(globToRegExp),
      forceAchievement: forceAchievement.patterns.map(globToRegExp),
    },
  };
  return cached;
}

function matches(spec, regexes, id, namespace) {
  return (
    spec.ids.includes(id) ||
    spec.namespaces.includes(namespace) ||
    regexes.some((rx) => rx.test(id))
  );
}

/**
 * @param {string} id  full advancement id, e.g. "minecraft:story/mine_stone"
 * @param {string[]} criteriaNames  criterion names it was granted by, e.g. ["iron"]
 * @returns {'achievement'|'recipe'|'tutorial'}
 */
export function classifyAdvancement(id, criteriaNames = [], rules = loadClassificationRules()) {
  const namespace = id.includes(':') ? id.split(':')[0] : '';

  if (matches(rules.forceAchievement, rules.regexes.forceAchievement, id, namespace)) {
    return 'achievement';
  }

  if (matches(rules.tutorial, rules.regexes.tutorial, id, namespace)) {
    return 'tutorial';
  }

  // Auto-granted tutorial/toggle: every criterion it was granted by is an "auto" one.
  if (
    criteriaNames.length > 0 &&
    criteriaNames.every((name) => rules.tutorialAutoCriteria.includes(name))
  ) {
    return 'tutorial';
  }

  if (matches(rules.recipe, rules.regexes.recipe, id, namespace)) {
    return 'recipe';
  }

  return 'achievement';
}
