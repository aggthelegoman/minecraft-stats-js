// Filtering content by its namespace ("vanilla" vs "custom").
//
// Minecraft resource locations are `namespace:path`. Vanilla content uses the
// `minecraft` namespace; mods and datapacks use their own namespace (for
// example `blazeandcave:...` for datapack advancements or `gardnercraft:...`
// for custom items). The stats ingestion stores the full key, so the namespace
// is the only reliable way to separate the two groups without maintaining a
// hardcoded list.
//
// The parsed origin is passed through the API as `?origin=vanilla|custom`.
// An absent/empty value (or `all`) means no filter.

export const ORIGIN_VALUES = ['vanilla', 'custom'];

/**
 * Parse an `origin` query value.
 *
 * @returns {'vanilla'|'custom'|null|undefined} `null` for "no filter",
 *   `undefined` when the value is not a recognized origin.
 */
export function parseOrigin(value) {
  if (value === undefined || value === null) return null;
  // Express exposes repeated query parameters as arrays; reject those instead
  // of silently picking one of the values.
  if (typeof value !== 'string') return undefined;

  const normalized = value.trim().toLowerCase();
  if (normalized === '' || normalized === 'all') return null;
  return ORIGIN_VALUES.includes(normalized) ? normalized : undefined;
}

/**
 * SQL condition selecting one origin for a namespaced key expression, such as
 * `c.stat_key` or `a.advancement_id`. Returns `null` when no filter is active.
 *
 * `expr` must be a trusted, internal SQL expression; the origin itself is
 * limited to the `ORIGIN_VALUES` whitelist above.
 */
export function originCondition(origin, expr) {
  if (origin === 'vanilla') return `${expr} LIKE 'minecraft:%'`;
  if (origin === 'custom') return `${expr} NOT LIKE 'minecraft:%'`;
  return null;
}

/** `originCondition` prefixed with `AND`, for a query that already has WHERE. */
export function andOriginCondition(origin, expr) {
  const condition = originCondition(origin, expr);
  return condition ? ` AND ${condition}` : '';
}
