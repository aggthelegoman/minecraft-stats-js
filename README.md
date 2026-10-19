# Minecraft Stats (JS)

A lightweight web front end for a Minecraft server's statistics. It reads an
existing MariaDB database (the one produced by the
[RooByteNet *Minecraft-Statistics-to-MySQL*](https://github.com/RooByteNet/Minecraft-Statistics-to-MySQL)
ingestion) and presents leaderboards, per-player pages and datapack features in a
fast, themable, dependency-light web app.

This project **only replaces the presentation layer** (the original was a Python
Streamlit app). The database schema and the Python ingestion are unchanged, apart
from one new table (`player_advancements`) that stores a flattened copy of
`world/advancements/<uuid>.json`.

- Backend: Node.js + Express, `mysql2` (prepared statements only)
- Frontend: vanilla JavaScript, no framework, no build step
- Data: your existing MariaDB database

---

## Features

- **Leaderboards** (server-side sorting + pagination, whitelisted sort columns):
  - Play Time
  - Causes of Death (server-wide and per player)
  - Distances (per method or total, switchable units: m / km / miles / chunks)
  - Kill / Death Ratio (PvP + overall, in one table)
  - Achievements earned (per player)
  - Achievements by popularity (click a header to flip rarest / most common)
- **Player pages**: head avatar, first/last seen, achievement + feature counts,
  a paginated table for every stat category (used, mined, broken, custom, killed,
  crafted, dropped, killed by, picked up), and recent achievements.
- **Datapack Features**: tutorial/toggle "advancements" from datapacks are shown
  here instead of polluting the achievement leaderboards.
- **Theming**: light/dark following `prefers-color-scheme`, with a manual toggle
  remembered in `localStorage`. All colours are CSS custom properties in one
  block at the top of `public/css/styles.css` for easy re-theming.
- **Responsive** layout.

---

## Requirements

- Node.js 20 or newer
- A MariaDB / MySQL database populated by the stats ingestion
- Optional: player head images in `player_skins/`

---

## Setup

```bash
cp .env.example .env      # then edit it
npm install

# If you are pointing at a live database, create the one extra table:
npm run db:init

npm start                 # http://localhost:3000
```

### `.env`

| Variable | Purpose |
| --- | --- |
| `PORT` | HTTP port (default `3000`) |
| `DB_HOST` / `DB_PORT` / `DB_USER` / `DB_PASSWORD` / `DB_NAME` | Database connection |
| `ADMIN_USER` / `ADMIN_PASSWORD` | Credentials for the admin page (M2) |
| `SITE_TITLE` / `SITE_LOGO_URL` | Branding |
| `DATA_DIR` | *Dev only.* Folder with sample data for `npm run db:seed` |

Player heads are served from `./player_skins/` at `/skins`. Names follow the
existing convention:

- Java: `player_skins/<name>_head.png`
- Bedrock / Floodgate: `player_skins/.<name>_head.png` (leading dot kept)

Missing images fall back to a built-in placeholder. To fetch heads in bulk:

```bash
npm run fetch-heads            # only missing heads
npm run fetch-heads -- --force # re-download all
```

### Local development with sample data

`npm run db:seed` rebuilds every stats table from the JSON files in `DATA_DIR`
(and the `players*.csv` for names). It wipes the target tables first, so point it
only at a scratch database.

```bash
npm run db:reset      # drop + recreate schema, then seed
```

---

## Database

Existing tables used read-only: `players`, `player_stats`, and the nine
`player_stats_*` category tables.

New table created by this app:

```
player_advancements(
  id, uuid -> players.uuid, advancement_id, namespace,
  kind ENUM('achievement','recipe','tutorial'), done,
  criteria, earned_at, updated_at,
  UNIQUE(uuid, advancement_id)
)
```

`kind` is decided at ingest time by `config/advancement-classification.json`
(see below). Recipes (`*:recipes/**`) are not stored — they are auto-unlocked and
never displayed.

---

## Advancement classification

Dozens of datapacks ship "advancements" that are really toggles or tutorials
(granted automatically, usually by a `tick` criterion). To keep achievement
leaderboards meaningful, entries are classified in this order:

1. `force_achievement` (namespaces / id patterns / ids) → real achievement
2. `tutorial` (namespaces / id patterns / ids, or *all* criteria auto) → **Datapack Features**
3. `recipe` (`id_patterns`) → excluded
4. otherwise → real achievement

Rules live in `config/advancement-classification.json`, so new fake entries can
be filtered without touching code. The same rules are used by the dev seed
loader and by the production Python `advancement_sync.py`.

---

## Scripts

| Command | Description |
| --- | --- |
| `npm start` | Run the server |
| `npm run dev` | Run with `--watch` |
| `npm run db:init` | Create the database + tables (add `--drop` to reset) |
| `npm run db:seed` | Load sample data from `DATA_DIR` (dev only) |
| `npm run db:reset` | `db:init --drop` then `db:seed` |
| `npm run fetch-heads` | Download player head images into `player_skins/` |
| `npm run dev:server` | Start/stop/restart helper (`start`/`stop`/`restart`) |

---

## Bugs fixed from the original Streamlit version

- Distance totals: the `WHERE` clause was missing the `minecraft:` prefix on all
  but the first key (dropping most distance stats). Removed the redundant
  `WHERE`; the `CASE WHEN` sum already restricts to travel stats.
- Chunks: divided by `160` instead of `1600` (a chunk is 16 blocks =
  1600 cm), so chunk distances were 10× too large. Fixed.
- K/D used `INNER JOIN`s, silently dropping every player with no player kills or
  PvP deaths (notably all Bedrock players). Rewritten with `LEFT JOIN`s so every
  player appears.
- Player lookups interpolated the player name straight into SQL. All queries are
  parameterised here.
- Per-player stats page only ever showed the `mined` category; it now covers all
  nine categories with sorting and pagination.

---

## Roadmap

- **M2** — admin page behind a login (ad-hoc SQL playground + "promote query to
  leaderboard"), and the Python `advancement_sync.py` ingester for the new table.
- **M3** — containerisation, a read-only REST API, and multi-tenant/SaaS hooks.
