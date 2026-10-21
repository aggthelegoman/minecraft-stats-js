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

Do A (collapse to one UNION ALL query). Optionally E if the site grows.

Do NOT do B or C: they add maintenance and a new sync surface for a ~0.3 ms
server-side saving, while the round trip is 39 ms.

Reconsider B only if the server grows large enough that the `EXISTS` probe's
dependence on player count becomes the limiting factor, or if the
classification is ever needed for server-wide aggregates (see below) - in
which case the lookup table makes those queries far simpler.

### Server-wide aggregates: where the lookup table really pays

The current per-player queries are cheap, but a question like "which block was
placed most across the whole server" cannot be answered from the `EXISTS`
form without a scan of the whole `used` table. With a lookup table it is a
straight join against a 867-row table, and the answer can be cached in the app
or refreshed on a timer. Worth having if server-wide leaderboards over item
usage are ever wanted.

## Summary of the numbers

| Change | Server-side saving | End-to-end saving |
| ------ | ------------------ | ------------------ |
| A (UNION ALL, 12 queries -> 1) | n/a (same work) | ~430 ms per player page load |
| B (lookup table) | ~0.3 ms per query | ~0 (round trip dominates) |
| E (DB on same host) | ~39 ms per query | ~39 ms per query |

