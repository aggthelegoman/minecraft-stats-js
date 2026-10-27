# Efficiency analysis: the `used` group classification queries

Measured on the live server (MariaDB 11.4.8 at 192.168.1.183:3307) and the local
dev DB, 2026-10-21. Live data: 80 players, 6,108 rows in `player_stats_used`,
867 distinct item keys, 650 in `mined`, 46 in `broken`.

## The question

`/players/:id/stats/used_blocks` filters `player_stats_used` with a correlated
`EXISTS` subquery against `player_stats_mined`. Does that run on every page
load, and can it be made faster?

## Answer: yes it runs every time, but it is NOT the bottleneck

### Query plan (ANALYZE FORMAT=JSON)

The subquery is executed once per candidate row of the outer table:

    "table": {
      "table_name": "m",
      "access_type": "ref",
      "key": "idx_mined_key",          <-- index on stat_key is used
      "using_index": true,             <-- covering index, no table access
      "first_match": "u",
      "loops": 475                     <-- run 475 times, once per used row
    }

It is an index lookup per row, not a table scan. `ANALYZE` reported
`r_total_time_ms: 0.068` for the whole query on the busiest player (475 used
rows).

### Where the time actually goes

The DB is on a different machine, so every query costs a network round trip.

| Measurement (live DB)                          | Time    |
| ---------------------------------------------- | ------- |
| `SELECT 1` (pure round-trip baseline)          | 39.5 ms |
| `used_blocks` WITH `EXISTS`                    | 39.3 ms |
| `used_blocks` WITHOUT `EXISTS`                 | 39.2 ms |
| one group COUNT WITH `EXISTS`                  | 39.4 ms |
| one group COUNT WITHOUT `EXISTS`               | 39.2 ms |

**The `EXISTS` costs ~0.1 ms. The round trip costs ~39 ms.**

Pure server-side cost, measured on the local DB (no network lag):

| Query                                         | Time    |
| --------------------------------------------- | ------- |
| `EXISTS` (current)                            | 0.415 ms |
| plain count, no `EXISTS`                      | 0.145 ms |
| `EXISTS` on mined + broken (worst case)       | 0.740 ms |

So the classification check is a rounding error compared to the I/O.

## The real bottleneck: query count, not query cost

`GET /api/players/:id` (the player page load) issues **14 sequential queries**:

- 1 x findPlayer
- 3 x advancement counts/recent
- 12 x per-category row counts (9 plain categories + 3 used groups)

Measured: **14 queries, 755 ms**, of which ~546 ms is round-trip latency.
`GET /api/players/:id/stats/used_blocks` is a single query but still takes
~123 ms end to end because of the same latency.

The HTTP layer adds nothing: 123 ms for the stats endpoint vs 39 ms for the
raw query - the extra is query count, not the classification.

## Options considered

### A. Do nothing to the classification, cut query count  <-- recommended

Collapse the 12 per-category COUNT queries into ONE query with `UNION ALL`:

    SELECT c, n FROM (
      (SELECT 'used' c, COUNT(*) n FROM player_stats_used WHERE uuid=?)
      UNION ALL (SELECT 'mined' c, COUNT(*) n FROM player_stats_mined WHERE uuid=?)
      ...
    ) x

Measured: **43 ms for all 12 counts**, vs 12 x 39 ms = ~470 ms today.
10x faster on that phase, no schema change, no behaviour change.

The 3 used-group counts add 2 more subqueries but stay in the same single
round trip, so the win holds.

### B. Materialise a classification lookup table  <-- viable, see below

    CREATE TABLE item_class (
      stat_key VARCHAR(160) NOT NULL PRIMARY KEY,
      cls VARCHAR(16) NOT NULL
    );

One row per **distinct item** (867 rows today), not per player-item pair. The
query becomes a plain JOIN against a unique key.

Measured server-side (local DB, no network noise), as the server grows:

| Scale | used rows | mined rows | A: EXISTS | B: JOIN | A growth | B growth |
| ----- | --------- | ---------- | --------- | ------- | -------- | -------- |
|   1x  |     6,108 |      5,597 |  0.710 ms | 0.594 ms |   1.00x  |   1.00x  |
|  10x  |    61,080 |     55,970 |  0.847 ms | 0.569 ms |   1.19x  |   0.96x  |
|  50x  |   305,400 |    279,850 |  0.912 ms | 0.561 ms |   1.28x  |   0.94x  |
| 100x  |   610,800 |    559,700 |  0.918 ms | 0.562 ms |   1.29x  |   0.95x  |

**The lookup table is flat** (it stays ~0.56 ms, actually marginally faster as
data grows) while `EXISTS` creeps up ~1.3x and then plateaus.

The EXPLAIN shows exactly why. At 50x:

    EXISTS version          JOIN version
    table=m type=ref        table=c type=eq_ref
    key=idx_mined_key       key=PRIMARY
    rows=463                rows=1
    extra=Using index;      extra=Using where
          FirstMatch(u)

`player_stats_mined` stores one row **per player per item**, so its index grows
with the player count and the optimizer estimates 463 rows to probe. The
lookup table has exactly one row per item, so the probe is `eq_ref` on a unique
key - 1 row, forever.

Note the growth is sub-linear and modest (0.71 -> 0.92 ms) because the probe
is index-backed and `FirstMatch` short-circuits on the first hit. So this is
about *predictability* and removing a dependence on player count, not about a
big absolute win.

**Sync options** (all measured cheap):

| Approach | Cost | Notes |
| -------- | ---- | ----- |
| Full rebuild (idempotent upsert) | 4.0 ms | simplest; 867 rows |
| Incremental (only mined+broken keys) | 3.3 ms | a key's class only changes if it is new to mined/broken |
| Triggers on mined/broken INSERT | per-row | fires once per inserted row, so bulk ingest pays per-row cost; produced the correct 650 block / 46 tool split |

A full rebuild is only ~4 ms, so the cache can simply be rebuilt on a timer or
at the start of each stats ingest - no trigger complexity needed.

**Important gotcha:** the lookup table's `stat_key` column MUST use the same
collation as `player_stats_*.stat_key`, otherwise the join fails with
"Illegal mix of collations" (error 1267). Derive it from
`information_schema.COLUMNS` rather than hardcoding it.

### C. Denormalise a `cls` column onto `player_stats_used`

Same idea as B but stored per row instead of per item. More storage, same
speed, and it needs re-classification whenever mined/broken changes. Worse than
B. **Not recommended.**

### D. Add a covering index

Already effectively present: `idx_mined_key (stat_key)` and `idx_broken_key`
are covering for the EXISTS probe (`using_index: true`). **Nothing to gain.**

### E. Move the DB closer / same host

Would cut the 39 ms round trip to ~0.1 ms and make the whole app ~10x faster.
This is the single biggest lever, but it is an infrastructure change, not a
code change. Worth considering if the site ever gets busy.

## Recommendation

**Implemented: A and B.**

A (collapse to one UNION ALL query) is the big end-to-end win. B (the lookup
table) removes the dependence on player count and makes server-wide aggregates
practical. C is not worth it, and D has nothing left to give.

E (DB on the same host) remains the single biggest lever if the site ever gets
busy, but it is an infrastructure change rather than a code change.

### What was implemented

| Change | Where |
| ------ | ----- |
| All 11 per-category counts in one `UNION ALL` query | `src/categories.js` → `buildCategoryCounts()` |
| The `used` split read from the `item_class` lookup table | `src/usedGroups.js` → `usedGroupFilter()` |
| The lookup table: create, rebuild, timer | `src/itemClass.js` |
| Startup + timer wiring | `src/server.js` → `initItemClass()` |
| Manual rebuild (admin / CLI) | `POST /api/admin/item-class/rebuild`, `npm run rebuild-item-class` |
| Server-wide "Most Used Items" leaderboard | `src/leaderboards.js` → `most-used-items` |

### Measured result on the live database (39 ms round trip)

    player page (GET /api/players/:id)
      before: 690 ms   (14 sequential queries)
      after:  179 ms   (4 queries)
      saving: 511 ms per page load (3.9x faster)

The lookup table is rebuilt at startup and then every 5 minutes
(`ITEM_CLASS_REFRESH_MS`). A full rebuild costs ~5 ms locally and ~135 ms
against the remote database, so the timer is essentially free. The rebuild only
affects how *fresh* the classification is; the queries use the same plan
whether the table is fresh or stale, so the speed-up never depends on it.

If the table cannot be created (permissions, collation mismatch, a missing
`player_stats_used` table) the app logs a warning and falls back to the
per-row rule, which is the behaviour the code had before.

### Query form actually used

    -- with the lookup table
    FROM player_stats_used u
    LEFT JOIN item_class ic ON ic.stat_key = u.stat_key
    WHERE u.uuid = ? AND COALESCE(ic.cls, 'other') = ?

The `LEFT JOIN` (rather than `INNER JOIN`) is deliberate: an item that is not in
the table yet - a brand new item, before the next rebuild - still appears in the
tab, classified as "other", instead of disappearing from the list. Measured, the
LEFT JOIN is no slower than the INNER JOIN (0.617 ms vs 0.630 ms).

### Server-wide aggregates: where the lookup table really pays

The per-player queries are cheap either way, but a question like "which block
was placed most across the whole server" cannot be answered from the `EXISTS`
form without a scan of the whole `used` table. With the lookup table it is a
straight join against an 867-row table. That is now exposed as the **Most Used
Items** leaderboard, which totals each item across all players and can be
filtered to blocks, tools or other items.

## Summary of the numbers

| Change | Server-side saving | End-to-end saving |
| ------ | ------------------ | ------------------ |
| A (UNION ALL, 11 queries -> 1) | n/a (same work) | ~511 ms per player page load (measured) |
| B (lookup table) | ~0.3 ms per query, and flat as the server grows | ~0 (round trip dominates) |
| E (DB on same host) | ~39 ms per query | ~39 ms per query |

## Follow-up: ordering independent queries (2026-10-26)

Once the per-category counts were collapsed, the remaining avoidable cost was
**sequential independent reads**. A count query and its page query do not need
to wait for each other, and the same is true for several parts of the player
page and server-wide views.

The API now:

- runs count + page together (`queryCountAndPage()` in `src/routes/api.js`);
- loads the player's advancement summary, category counts, and custom-tab
  breakdown together;
- runs the count, rows, and namespace list for the advancements view together;
- loads the two halves of the Datapack Features view together;
- parses pagination, direction, and advancement kinds in one place.

On the front end, the players list can render hundreds of links before the
first merge-summary response arrives. `loadMergedSet()` now caches the in-flight
request instead of issuing one request per link. A DOM test with 50 visible rows
confirmed exactly one `/api/merges/summary` request and one `/api/players`
request.

Median of five requests against the live database (74 players, remote DB):

| Endpoint | Before | After |
| -------- | -----: | ----: |
| `/api/players` (50 rows) | 146 ms | 47 ms |
| `/api/players/:id` | 400 ms | 224 ms |
| `/api/players/:id/stats/custom` | 276 ms | 222 ms |
| `/api/leaderboards/playtime` | 99 ms | 55 ms |
| `/api/advancements/:id/players` | 100 ms | 54 ms |
| `/api/features` | 174 ms | 91 ms |

These measurements vary with the remote database's latency; the saving is the
removed round trip, not a change to the SQL work itself. The remaining
first-request player-page latency is mostly the sequential identity/merge
lookups that must resolve before the stat queries can start.

## Follow-up: caching merge lookups (2026-10-26)

Player and stats requests resolve the same identity/merge chain before running
their stat queries. That chain was read from the remote database on every
request, even though it only changes when an account is merged, unmerged, or
auto-merged.

`src/playerMerges.js` now keeps the resolved primary UUID and the full group of
account UUIDs in small in-memory caches:

- entries expire after 60 seconds, which covers direct database edits made by
  another process;
- manual merges, unmerges, and auto-merges clear the cache immediately, so
  admin-panel changes are visible on the next request;
- the cache is capped at 5,000 entries per lookup to keep memory bounded if the
  site is given unusual input;
- group arrays are copied on the way out so callers cannot mutate cached data.

The first request after a restart still fills the cache, but it avoids one
duplicate lookup. The browser then loads the player's stats, features, or
advancements after the profile request, so those follow-up requests run with a
warm cache.

Measured on the live database with the same remote server, baseline and cached
instances running side by side (39 ms round trip; median of five warm requests
unless noted):

| Request | Baseline | Cached | Saving |
| ------- | -------: | -----: | -----: |
| `/api/players/:id` (first request) | 393 ms | 330 ms | 63 ms |
| `/api/players/:id` | 249 ms | 113 ms | 136 ms |
| `/api/players/:id/stats/custom` | 227 ms | 90 ms | 137 ms |
| `/api/players/:id/features` | 228 ms | 98 ms | 130 ms |
| `/api/players/:id/advancements` | 248 ms | 106 ms | 142 ms |

The saving is roughly three avoided remote round trips per warm request. No
schema change is involved.

