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

### B. Materialise a classification lookup table

    CREATE TABLE item_class (stat_key VARCHAR(160) PRIMARY KEY, cls VARCHAR(16));

Populated at ingest time (or by a trigger) with one row per distinct item
(867 rows today). The query then becomes a plain JOIN instead of EXISTS.

Measured: JOIN 40.0 ms vs EXISTS 43.1 ms per query over the network - i.e.
**no meaningful difference**, because the EXISTS is already an index lookup.
Server-side it would save ~0.3 ms.

Cost: a new table that must be kept in sync with `mined`/`broken`, i.e. a new
thing to maintain and a new failure mode. **Not worth it for the speed.**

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
