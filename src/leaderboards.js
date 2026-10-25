// Leaderboard registry.
//
// Each definition describes one leaderboard as: metadata + selectable options + a
// `build(opts)` function returning { sql, params, columns, defaultSort, defaultDir }.
//
// `sql` is a plain SELECT (no ORDER BY / LIMIT). The API wraps it as a derived table
// and applies sorting + pagination safely:
//     SELECT * FROM (<sql>) AS t ORDER BY `<whitelisted column>` <dir> LIMIT ? OFFSET ?
// Only column keys declared in `columns` may be used for sorting, so no user input ever
// reaches the SQL text.

// ---------------------------------------------------------------------------
// Distances
// ---------------------------------------------------------------------------

// Note: the original code divided by 160 for "Chunks" (16 blocks * 100cm = 1600cm).
// Fixed to 1600 here.
const DISTANCE_SCALES = [
  { key: 'meters', label: 'Meters (blocks)', divisor: 100 },
  { key: 'km', label: 'Kilometers', divisor: 100000 },
  { key: 'miles', label: 'Miles', divisor: 160934.4 },
  { key: 'chunks', label: 'Chunks', divisor: 1600 },
];

const DISTANCE_METRICS = [
  { key: 'minecraft:walk_one_cm', label: 'Distance walked', desc: 'The total distance walked.' },
  { key: 'minecraft:sprint_one_cm', label: 'Distance sprinted', desc: 'The total distance sprinted.' },
  { key: 'minecraft:crouch_one_cm', label: 'Distance crouched', desc: 'The total distance travelled while sneaking and not in water.' },
  { key: 'minecraft:swim_one_cm', label: 'Distance swum', desc: 'The total distance covered with sprint-swimming.' },
  { key: 'minecraft:walk_on_water_one_cm', label: 'Walked on water', desc: "Distance covered while the player's head is not underwater." },
  { key: 'minecraft:walk_under_water_one_cm', label: 'Walked under water', desc: "Distance covered while the player's head is underwater." },
  { key: 'minecraft:climb_one_cm', label: 'Distance climbed', desc: 'Distance travelled up ladders or vines.' },
  { key: 'minecraft:fall_one_cm', label: 'Distance fallen', desc: 'Distance fallen, excluding jumping.' },
  { key: 'minecraft:fly_one_cm', label: 'Distance flown', desc: 'Distance travelled upward and forward at the same time, above ground.' },
  { key: 'minecraft:aviate_one_cm', label: 'Distance by elytra', desc: 'Distance travelled with an elytra.' },
  { key: 'minecraft:boat_one_cm', label: 'Distance by boat', desc: 'Distance travelled by boats.' },
  { key: 'minecraft:minecart_one_cm', label: 'Distance by minecart', desc: 'Distance travelled by minecarts.' },
  { key: 'minecraft:horse_one_cm', label: 'Distance on horse', desc: 'Distance travelled by horses and similar mounts.' },
  { key: 'minecraft:pig_one_cm', label: 'Distance on pig', desc: 'Distance travelled by pigs via saddles.' },
  { key: 'minecraft:strider_one_cm', label: 'Distance on strider', desc: 'Distance travelled by striders via saddles.' },
  { key: 'minecraft:happy_ghast_one_cm', label: 'Distance on happy ghast', desc: 'Distance travelled by happy ghasts.' },
];

// Every travel stat summed for the "total distance" view.
const DISTANCE_TOTAL_KEYS = [
  ...DISTANCE_METRICS.map((m) => m.key),
  'minecraft:nautilus_one_cm',
];

const distanceTotalExpr = DISTANCE_TOTAL_KEYS.map(
  (k) => `CASE WHEN c.stat_key = '${k}' THEN c.stat_value ELSE 0 END`
).join(' + ');

// ---------------------------------------------------------------------------
// Definitions
// ---------------------------------------------------------------------------

export const leaderboards = [
  {
    id: 'playtime',
    title: 'Play Time',
    description: 'Hours played, from each player\'s play_time statistic.',
    build: () => ({
      sql: `SELECT p.name AS player, c.stat_value / 72000 AS hours
            FROM players p
            JOIN player_stats_custom c ON c.uuid = p.uuid
            WHERE c.stat_key = 'minecraft:play_time'`,
      columns: [
        { key: 'player', label: 'Player', player: true },
        { key: 'hours', label: 'Hours played', numeric: true, decimals: 1 },
      ],
      defaultSort: 'hours',
      defaultDir: 'desc',
    }),
  },

  {
    id: 'deaths-by-mob',
    title: 'Causes of Death',
    description: 'Total deaths across the server, grouped by cause.',
    build: () => ({
      sql: `SELECT k.stat_key AS cause, SUM(k.stat_value) AS deaths
            FROM player_stats_killed_by k
            GROUP BY k.stat_key`,
      columns: [
        { key: 'cause', label: 'Cause of death', entity: true },
        { key: 'deaths', label: 'Deaths', numeric: true },
      ],
      defaultSort: 'deaths',
      defaultDir: 'desc',
    }),
  },

  {
    id: 'deaths-by-mob-per-player',
    title: 'Causes of Death (by player)',
    description: 'Deaths per player, grouped by the mob or cause that killed them.',
    build: () => ({
      sql: `SELECT p.name AS player, k.stat_key AS cause, k.stat_value AS deaths
            FROM players p
            JOIN player_stats_killed_by k ON k.uuid = p.uuid`,
      columns: [
        { key: 'player', label: 'Player', player: true },
        { key: 'cause', label: 'Cause of death', entity: true },
        { key: 'deaths', label: 'Deaths', numeric: true },
      ],
      defaultSort: 'deaths',
      defaultDir: 'desc',
    }),
  },

  {
    id: 'distances',
    title: 'Distances',
    description: 'Distance travelled by each player, by method or as a total.',
    options: [
      {
        key: 'metric',
        label: 'Distance type',
        type: 'select',
        default: 'minecraft:walk_one_cm',
        choices: [
          { value: '__total__', label: 'Total (all methods)' },
          ...DISTANCE_METRICS.map((m) => ({ value: m.key, label: m.label, description: m.desc })),
        ],
      },
      {
        key: 'unit',
        label: 'Unit',
        type: 'select',
        default: 'km',
        choices: DISTANCE_SCALES.map((s) => ({ value: s.key, label: s.label })),
      },
    ],
    build: (opts) => {
      const scale = DISTANCE_SCALES.find((s) => s.key === opts.unit) || DISTANCE_SCALES[1];

      if (opts.metric === '__total__') {
        return {
          sql: `SELECT p.name AS player,
                       ROUND(SUM(${distanceTotalExpr}) / ?, 2) AS distance
                FROM players p
                JOIN player_stats_custom c ON c.uuid = p.uuid
                GROUP BY p.uuid, p.name`,
          params: [scale.divisor],
          columns: [
            { key: 'player', label: 'Player', player: true },
            { key: 'distance', label: `Total distance (${scale.label})`, numeric: true, decimals: 2 },
          ],
          defaultSort: 'distance',
          defaultDir: 'desc',
        };
      }

      const metric =
        DISTANCE_METRICS.find((m) => m.key === opts.metric) || DISTANCE_METRICS[0];
      return {
        sql: `SELECT p.name AS player, ROUND(c.stat_value / ?, 2) AS distance
              FROM players p
              JOIN player_stats_custom c ON c.uuid = p.uuid
              WHERE c.stat_key = ?`,
        params: [scale.divisor, metric.key],
        columns: [
          { key: 'player', label: 'Player', player: true },
          { key: 'distance', label: `${metric.label} (${scale.label})`, numeric: true, decimals: 2 },
        ],
        defaultSort: 'distance',
        defaultDir: 'desc',
      };
    },
  },

  {
    id: 'kdr',
    title: 'Kill / Death Ratio',
    description:
      'Player-vs-player combat. K/D (PvP) = player kills / deaths caused by players. ' +
      'K/D (Overall) = player kills / all deaths.',
    build: () => ({
      sql: `SELECT p.name AS player,
                   ROUND(COALESCE(k.stat_value, 0) / NULLIF(COALESCE(kb.stat_value, 0), 0), 2) AS pvp_kd,
                   COALESCE(k.stat_value, 0)  AS player_kills,
                   COALESCE(kb.stat_value, 0) AS pvp_deaths,
                   COALESCE(d.stat_value, 0)  AS total_deaths,
                   ROUND(COALESCE(k.stat_value, 0) / NULLIF(COALESCE(d.stat_value, 0), 0), 2) AS overall_kd
            FROM players p
            LEFT JOIN player_stats_killed    k  ON k.uuid  = p.uuid AND k.stat_key  = 'minecraft:player'
            LEFT JOIN player_stats_killed_by kb ON kb.uuid = p.uuid AND kb.stat_key = 'minecraft:player'
            LEFT JOIN player_stats_custom    d  ON d.uuid  = p.uuid AND d.stat_key  = 'minecraft:deaths'`,
      columns: [
        { key: 'player', label: 'Player', player: true },
        { key: 'pvp_kd', label: 'K/D (PvP)', numeric: true, decimals: 2 },
        { key: 'player_kills', label: 'Player kills', numeric: true },
        { key: 'pvp_deaths', label: 'PvP deaths', numeric: true },
        { key: 'total_deaths', label: 'Total deaths', numeric: true },
        { key: 'overall_kd', label: 'K/D (overall)', numeric: true, decimals: 2 },
      ],
      defaultSort: 'pvp_kd',
      defaultDir: 'desc',
    }),
  },

  {
    id: 'achievements',
    title: 'Achievements Earned',
    description: 'Count of real achievements earned per player (recipes, datapack features, and advancement roots excluded).',
    build: () => ({
      sql: `SELECT p.name AS player, COUNT(*) AS achievements
            FROM players p
            JOIN player_advancements a ON a.uuid = p.uuid
            WHERE a.kind = 'achievement' AND a.done = 1
              AND a.advancement_id NOT LIKE '%/root'
            GROUP BY p.uuid, p.name`,
      columns: [
        { key: 'player', label: 'Player', player: true },
        { key: 'achievements', label: 'Achievements', numeric: true },
      ],
      defaultSort: 'achievements',
      defaultDir: 'desc',
    }),
  },

  {
    id: 'rarest-achievements',
    title: 'Achievements by popularity',
    description:
      'How many players have each achievement. Click a column header to switch between rarest and most common. Advancement roots are excluded.',
    build: () => ({
      sql: `SELECT a.advancement_id AS achievement, a.namespace AS pack, COUNT(*) AS players
            FROM player_advancements a
            WHERE a.kind = 'achievement' AND a.done = 1
              AND a.advancement_id NOT LIKE '%/root'
            GROUP BY a.advancement_id, a.namespace`,
      columns: [
        { key: 'achievement', label: 'Achievement', advancement: true },
        { key: 'pack', label: 'Pack' },
        { key: 'players', label: 'Players', numeric: true },
      ],
      defaultSort: 'players',
      defaultDir: 'asc',
    }),
  },

  {
    id: 'most-used-items',
    title: 'Most Used Items',
    description:
      'Which items the server uses most, in total and per player. The item type ' +
      'follows the same block / tool / other split as the player pages.',
    options: [
      {
        key: 'group',
        label: 'Item type',
        type: 'select',
        default: 'block',
        choices: [
          { value: 'block', label: 'Blocks Placed' },
          { value: 'tool', label: 'Tools & Gear' },
          { value: 'other', label: 'Other Items Used' },
        ],
      },
    ],
    build: (opts) => {
      const cls = ['block', 'tool', 'other'].includes(opts.group) ? opts.group : 'block';
      return {
        // The item_class lookup table holds one row per distinct item, so this
        // stays a fast join no matter how many players the server has.
        sql: `SELECT u.stat_key AS item,
                     SUM(u.stat_value) AS uses,
                     COUNT(DISTINCT u.uuid) AS players
              FROM player_stats_used u
              JOIN item_class ic ON ic.stat_key = u.stat_key
              WHERE ic.cls = ?
              GROUP BY u.stat_key`,
        params: [cls],
        columns: [
          { key: 'item', label: 'Item', entity: true },
          { key: 'uses', label: 'Total uses', numeric: true },
          { key: 'players', label: 'Players', numeric: true },
        ],
        defaultSort: 'uses',
        defaultDir: 'desc',
      };
    },
  },
];

export function getLeaderboard(id) {
  return leaderboards.find((lb) => lb.id === id) || null;
}

/** Public metadata (no query builder) for the list endpoint. */
export function leaderboardMeta(lb) {
  return {
    id: lb.id,
    title: lb.title,
    description: lb.description,
    options: (lb.options || []).map((o) => ({
      key: o.key,
      label: o.label,
      type: o.type || 'select',
      default: o.default,
      choices: (o.choices || []).map((c) => ({ value: c.value, label: c.label, description: c.description })),
    })),
  };
}
