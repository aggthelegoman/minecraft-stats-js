# Minecraft Stats (JS)

[![Docker Hub](https://img.shields.io/badge/Docker_Hub-aggthelegoman%2Fminecraft--stats--js-2496ED?style=for-the-badge&logo=docker&logoColor=white)](https://hub.docker.com/r/aggthelegoman/minecraft-stats-js)
[![Unraid](https://img.shields.io/badge/Unraid-Community_Apps-F15A2C?style=for-the-badge)](https://ca.unraid.net/apps?q=Minecraft-Stats)

A lightweight web front end for a Minecraft server's statistics. It reads a
MariaDB database with the same layout as the
[IcyRooPaws *Minecraft-Statistics-to-MySQL*](https://github.com/IcyRooPaws/Minecraft-Statistics-to-MySQL)
ingestion and presents leaderboards, per-player pages and datapack features in a
fast, themable, dependency-light web app.

This project **only replaces the presentation layer** (the original was a Python
Streamlit app). The database tables are unchanged. The repository also ships
clean-room ingestion scripts in `ingest/`: `stats_sync.py` reads both the legacy
(1.8–1.12) and modern (1.13+) stats formats, and `advancement_sync.py` flattens
`world/advancements/<uuid>.json`. The app adds a small set of its own tables,
including `player_advancements` (a flattened copy of
`world/advancements/<uuid>.json`), `custom_leaderboards`, `item_class`,
`player_merges`, `merge_settings`, and `app_settings`.

- Backend: Node.js + Express, `mysql2` (prepared statements only)
- Frontend: vanilla JavaScript, no framework, no build step
- Data: your existing MariaDB database

## Table of contents

- [Features](#features)
- [Requirements](#requirements)
- [Quick start (Docker Compose)](#quick-start-docker-compose)
  - [1. Get the code](#1-get-the-code)
  - [2. Configure](#2-configure)
  - [3. Start the stack](#3-start-the-stack)
  - [4. Load your stats](#4-load-your-stats)
  - [5. Everyday commands](#5-everyday-commands)
- [Configuration](#configuration)
  - [`.env`](#env)
  - [Player heads](#player-heads)
- [Docker details](#docker-details)
  - [What the stack contains](#what-the-stack-contains)
  - [Using an existing database](#using-an-existing-database)
  - [Backups and restores](#backups-and-restores)
  - [Running the web image without Compose](#running-the-web-image-without-compose)
  - [Prebuilt images and app stores](#prebuilt-images-and-app-stores)
- [Running without Docker](#running-without-docker)
  - [Local development with sample data](#local-development-with-sample-data)
- [Database](#database)
  - [Player merges](#player-merges)
- [Advancement classification](#advancement-classification)
- [Splitting the `used` category](#splitting-the-used-category)
  - [The `item_class` lookup table](#the-item_class-lookup-table)
- [Scripts](#scripts)
- [Admin page](#admin-page)
  - [Ingesting stats](#ingesting-stats)
  - [Ingesting advancements](#ingesting-advancements)
- [Bugs fixed from the original Streamlit version](#bugs-fixed-from-the-original-streamlit-version)
- [Roadmap](#roadmap)
- [License](#license)
- [AI Disclosure](#ai-disclosure)

---

## Features

- **Leaderboards** (server-side sorting + pagination, whitelisted sort columns):
  - Play Time
  - Causes of Death (server-wide and per player)
  - Distances (per method or total, switchable units: m / km / miles / chunks)
  - Kill / Death Ratio (PvP + overall, in one table)
  - Achievements earned (per player)
  - Achievements by popularity (click a header to flip rarest / most common)
- **Merged accounts**: link a Java and a Bedrock/Floodgate account (manually or
  with the auto-matcher). Player pages and built-in leaderboards combine the
  accounts' stats, achievements, and play time instead of hiding the member.
- **Advancements**: every advancement earned by at least one player, with the
  number of players who have it. Filter by type (achievements / datapack
  features / recipes) and by source namespace, search by id, sort and paginate.
  Clicking a row opens a list of the players who earned it, with dates —
  searchable by name, sortable (defaults to most recently earned first) and
  paginated within the dialog.
- **Player pages**: head avatar, first-tracked / last-synced timestamps,
  achievement + feature counts, a paginated table for every stat category (used,
  mined, broken, custom, killed, crafted, dropped, killed by, picked up), an
  **Advancements** tab listing the advancements that player has earned, and
  recent achievements. Clicking any advancement row (on the player page or in
  the recent-achievements list) opens the list of everyone who earned it.
  Clicking a stat row opens a top-players dialog for that stat, with merged
  accounts already combined. The `used` category is split into three tabs —
  **Blocks Placed**, **Tools & Gear** and **Other Items Used** (see below).
- **Merged player pages**: when a player has merged accounts, checkboxes let you
  include/exclude each one; every tab and count uses the selected accounts. The
  all-server top-player dialog for a stat still includes every account.
- **Vanilla / Custom filter**: player pages and built-in leaderboards can show
  only `minecraft:` content or only custom content from mods/datapacks. The
  filter is applied in SQL before grouping and pagination, so totals and page
  counts stay accurate. Saved custom leaderboards are not filtered because
  their SQL is arbitrary.
- **Datapack Features**: tutorial/toggle "advancements" from datapacks are shown
  here instead of polluting the achievement leaderboards.
- **Theming**: light/dark following `prefers-color-scheme`, with a manual toggle
  remembered in `localStorage`. All colours are CSS custom properties in one
  block at the top of `public/css/styles.css` for easy re-theming.
- **Admin page** (`/admin`, behind a login): run ad-hoc SQL and promote a query
  into a saved leaderboard, manage player merges, rebuild item classification,
  and sync player heads.
- **Responsive** layout.

---

## Requirements

- **Docker Engine + Docker Compose v2** for the recommended setup, **or**
  **Node.js 20+** and npm to run it directly.
- **MariaDB 10.2+ or MySQL 8+** populated by the stats ingestion. The app uses
  window functions and recursive CTEs for merged accounts. Docker Compose can
  run a matching MariaDB 11.8 for you.
- A database user that can read the ingestion tables and create/alter tables.
  The app applies `db/schema.sql` at startup. If the user cannot create tables,
  create the schema first; set `ITEM_CLASS=0` to avoid the `item_class` cache and
  expect the merge/advancement features to degrade gracefully (see below).
- Optional: **Python 3** for running `ingest/stats_sync.py` and
  `ingest/advancement_sync.py` on the host. Install the dependencies with
  `python3 -m pip install -r ingest/requirements.txt`. The Docker image already
  bundles Python and both scripts, so host Python is not needed for Compose.
- Optional: outbound HTTPS access for Java heads (`mc-heads.net`) and
  Bedrock/Floodgate skins (`api.geysermc.org`). Set `FETCH_HEADS_ON_DEMAND=0`
  for an offline deployment.
- Optional: player head images already present in `player_skins/`.

---

## Quick start (Docker Compose)

If you use Unraid or CasaOS/ZimaOS, install **Minecraft-Stats** from the app
store instead — see
[Prebuilt images and app stores](#prebuilt-images-and-app-stores). The steps
below are for a plain Docker host. If you do not want to build from source, use
the pull-only [`docker-compose.hub.yml`](docker-compose.hub.yml) template
instead.

Docker Compose starts two containers:

- **`db`** — MariaDB 11.8, initialised from `db/schema.sql`.
- **`app`** — this Node web app, connected to `db`.

### 1. Get the code

```bash
git clone https://github.com/aggthelegoman/minecraft-stats-js.git
cd minecraft-stats-js
```

### 2. Configure

```bash
cp .env.example .env
```

Edit `.env` and change at least:

| Variable | Change it to |
| --- | --- |
| `DB_PASSWORD` | a password for the app's database user |
| `DB_ROOT_PASSWORD` | a password for MariaDB's root user |
| `ADMIN_PASSWORD` | a password for `/admin` |
| `SESSION_SECRET` | a long random string |
| `SITE_TITLE` | your server's name (optional) |

Leave `DB_HOST` commented out to use the bundled `db` service. `DB_PORT=3306`
and `DB_NAME=minecraft_stats` already match it. If port `3306` is already used
on the host, change `DB_HOST_PORT` (for example `DB_HOST_PORT=3307`); the app
still talks to the database internally on port `3306`.

### 3. Start the stack

```bash
docker compose up -d --build
```

The first run pulls MariaDB, creates the database, and applies the schema. It
can take a minute. Check progress with:

```bash
docker compose ps
docker compose logs -f
```

Open **http://localhost:3000** (or the `PORT` from `.env`) once both containers
show `healthy`.

### 4. Load your stats

The database starts empty. The web image bundles the ingestion scripts. The
Compose file mounts your Minecraft server root into the app container at
`/server` as **read-only** (so it can read stats but cannot modify your server).

Set `SERVER_DIR` in `.env` to the folder that contains `world/` and
`usercache.json` (not `world/stats`), or place/copy the server files into
`./server` in this project.

```bash
# In .env (optional if you use ./server):
# SERVER_DIR=/srv/minecraft/server

docker compose run --rm app python3 ingest/stats_sync.py --dry-run   # checks the files are found
```

Drop `--dry-run` to write the stats:

```bash
docker compose run --rm app python3 ingest/stats_sync.py
```

The container reads the database from the bundled `db` service automatically.
Refresh the site after a sync; re-running is idempotent.

With the same mount, you can also use **/admin → Sync → Stats source**: enter
the world path (usually `/server/world`) and press *Dry run* or *Sync now*.
If your server uses a non-standard layout, set the optional **Stats folder**
and **Advancements folder** fields too (for example
`/server/world/players/stats` and `/server/world/players/advancements`). The
admin page can also run the sync on an interval (1–10080 minutes) and shows the
log. Blank fields fall back to the environment variables.

If you prefer to run the sync from the host, copy the example config and edit
`[paths] world_path` plus the `[mysql]` values from `.env`, then install the
dependencies and run it:

```bash
cp ingest/config.ini.example ingest/config.ini
python3 -m pip install -r ingest/requirements.txt
python3 ingest/stats_sync.py ingest/config.ini
```

See [Ingesting stats](#ingesting-stats) for legacy versions, SFTP, environment
variables, and dry runs.

### 5. Everyday commands

```bash
docker compose logs -f app       # web app logs
docker compose logs -f db        # database logs
docker compose restart app       # restart the web app
docker compose up -d --build     # rebuild after pulling changes
docker compose down              # stop; data is kept
docker compose down -v           # stop and DELETE database + head caches
```

> `docker compose down -v` permanently deletes the `db_data` and
> `player_skins` volumes. Back up first if the data matters.

The app also creates its own tables (`player_advancements`,
`custom_leaderboards`, `item_class`, `player_merges`, `merge_settings`,
`app_settings`) automatically at startup. If a table cannot be created, the
related feature degrades gracefully instead of taking the site down.

> **Player timestamps:** the stats ingestion stamps `players.first_seen` when it
> first inserts a row and `players.last_seen` every time it imports stats.
> Minecraft's stats files do not record logins, so these are *not* real
> join/logout times; the UI labels them **First tracked** and **Last synced**.

---

## Configuration

### `.env`

| Variable | Purpose |
| --- | --- |
| `PORT` | HTTP port (default `3000`) |
| `DB_HOST` | Database host. Leave unset for the bundled Compose database, or set an external host (see below) |
| `DB_PORT` | Database port (default `3306`) |
| `DB_USER` / `DB_PASSWORD` / `DB_NAME` | Database credentials |
| `DB_ROOT_PASSWORD` | MariaDB root password for the bundled Compose database only |
| `DB_HOST_PORT` | Host port published for the bundled database, used by ingestion scripts run on the host (default `3306`) |
| `ADMIN_USER` / `ADMIN_PASSWORD` | Credentials for the admin page |
| `SESSION_SECRET` | HMAC key for admin session cookies (optional; derived from the admin credentials if unset) |
| `SESSION_TTL_HOURS` | Admin session lifetime (default `12`) |
| `COOKIE_SECURE` | Set to `1` when serving over HTTPS |
| `SITE_TITLE` / `SITE_LOGO_URL` | Branding |
| `FETCH_HEADS_ON_DEMAND` | Set to `0` to disable fetching missing heads at request time (default: enabled) |
| `BEDROCK_ALLOW_DEFAULT_SKINS` | Set to `1` to cache a Bedrock player's default Steve/Alex skin when no real one is available (default: show the placeholder) |
| `PLAYER_SKINS_DIR` | Override the head-image folder (default: `./player_skins`) |
| `DATA_DIR` | *Dev only.* Folder with sample data for `npm run db:seed` |

### Player heads

Player heads are served from `./player_skins/` at `/skins`. Names follow the
existing convention:

- Java: `player_skins/<name>_head.png`
- Bedrock / Floodgate: `player_skins/<prefixed-name>_head.png` (the configured
  prefix is kept as part of the filename, e.g. `.name_head.png` for the default
  `.` prefix)

Missing images fall back to a built-in placeholder. Heads are also fetched
**on demand** the first time a known player's image is requested, then cached in
`player_skins/`. To fetch everything up front:

```bash
npm run fetch-heads                    # only missing heads
npm run fetch-heads -- --force         # re-download all
npm run fetch-heads -- --allow-default # cache Bedrock default skins too
```

In Docker, **/admin → Sync → Player Head Sync** runs the same download. The
`player_skins` folder/volume must be writable by the app container (uid/gid
`1000`). If the sync reports `EACCES`/permission denied, fix ownership and retry
(for a named Docker volume):

```bash
docker compose run --rm --no-deps --user root --entrypoint sh app -c "chown -R 1000:1000 /app/player_skins"
```

Java names are resolved through [mc-heads.net](https://mc-heads.net).

#### Bedrock / Floodgate skins (important limitations)

Bedrock has no username → skin lookup like Java, and services that claim to
provide one (e.g. mcprofile.io) are unreliable. On a Geyser + Floodgate server,
Geyser **converts and uploads** a Bedrock player's skin to Mojang *when they
join*, via the [GeyserMC Global API](https://geysermc.org/wiki/api/api.geysermc.org/global-api).
The only retrievable copy is that stored Java skin:

```
GET https://api.geysermc.org/v2/skin/{xuid}     # {} when nothing is stored
```

Consequences:

- A Bedrock head is only available if Geyser successfully converted a skin at
  some point in the past. Players who never triggered a successful upload get
  no head (the placeholder is shown).
- Geyser flags a stored default Steve/Alex texture as `is_steve`, which cannot
  be distinguished from a failed conversion. These are treated as "no skin" by
  default; set `BEDROCK_ALLOW_DEFAULT_SKINS=1` to display them anyway.
- The XUID is derived from the player's Floodgate UUID (the 12-hex-digit suffix
  prefixed with `9`), so no rate-limited gamertag lookup is needed. See
  `src/bedrock.js` and `src/skins.js`.
- Floodgate's username prefix is configurable on the **Player merges** tab
  (default `.`). Bedrock players are detected by their Floodgate UUID, so
  heads and manual merges still work if the prefix is empty or has been
  changed. Only automatic name matching needs a prefix; it is disabled while
  the prefix is empty to avoid merging unrelated accounts.
- If two players have exactly the same cached filename (for example a Java
  player and a no-prefix Bedrock player with the same name), the skin cache
  cannot distinguish them. Give Bedrock a prefix, or manage those heads
  directly in `player_skins/`.

Set `FETCH_HEADS_ON_DEMAND=0` to keep the server from making outbound requests;
new players then show the placeholder until `npm run fetch-heads` is run.

## Docker details

### What the stack contains

- **`db`** runs the official `mariadb:11.8` image. On first start it creates
  `DB_NAME`, creates `DB_USER`, and runs `db/schema.sql`.
- **`app`** builds this repository's `Dockerfile` and runs as the non-root
  `node` user with production dependencies only.
- **`db_data`** stores MariaDB's files. **`player_skins`** stores cached player
  heads. Both survive `docker compose down` and image rebuilds; only
  `docker compose down -v` deletes them.

The app health check calls `GET /api/health`, which runs `SELECT 1` against the
database and returns HTTP 503 when it is unreachable. Compose waits for the
database to be healthy before starting the app.

### Using an existing database

If you already have a populated MariaDB, you do not need the bundled `db`
service. Set the connection in `.env` and start only the app:

```bash
# In .env:
# DB_HOST=host.docker.internal   # MariaDB on the Docker host (Linux/macOS/Windows)
# DB_HOST=192.168.1.50           # MariaDB on another machine
# DB_PORT=3306
# DB_USER=...
# DB_PASSWORD=...
# DB_NAME=minecraft_stats

docker compose up -d --no-deps app
```

`127.0.0.1` inside a container means the container itself, not the host. The
Compose file already adds the `host-gateway` mapping on Linux, so
`host.docker.internal` works on all three platforms. If the database is another
container, put it on the same Docker network and use its service name as
`DB_HOST`.

The bundled `db` service is always defined, but `--no-deps` prevents Compose
from starting it. If it is already running from an earlier attempt, stop it with
`docker compose stop db`.

### Backups and restores

```bash
# Backup
docker compose exec -T db sh -c \
  'mariadb-dump -uroot -p"$MARIADB_ROOT_PASSWORD" "$MARIADB_DATABASE"' \
  > minecraft_stats.sql

# Restore into an empty database
docker compose exec -T db sh -c \
  'mariadb -uroot -p"$MARIADB_ROOT_PASSWORD" "$MARIADB_DATABASE"' \
  < minecraft_stats.sql
```

The schema in `db/schema.sql` only runs when the `db_data` volume is first
created. Changing `DB_USER`, `DB_PASSWORD`, or `DB_ROOT_PASSWORD` later does
**not** update credentials in an existing volume. Either change them inside
MariaDB or, for a disposable database, recreate the volume:

```bash
docker compose down -v
docker compose up -d --build
```

### Running the web image without Compose

```bash
docker build -t minecraft-stats-js .
docker run -d --name minecraft-stats \
  --env-file .env \
  -e DB_HOST=host.docker.internal \
  -p 3000:3000 \
  --add-host=host.docker.internal:host-gateway \
  -v minecraft-stats-skins:/app/player_skins \
  minecraft-stats-js
```

The Python ingestion scripts and their dependencies are included in the image,
so the same container can sync stats and advancements. Run a one-off container
on the database network and mount the server folder read-only:

```bash
docker run --rm \
  --network minecraft-stats-js_default \
  -v /srv/minecraft/server:/server:ro \
  -e DB_HOST=db \
  -e DB_PORT=3306 \
  -e DB_USER=minecraft_user \
  -e DB_PASSWORD='...' \
  -e DB_NAME=minecraft_stats \
  -e WORLD_PATH=/server/world \
  minecraft-stats-js \
  python3 ingest/stats_sync.py
```

Use `DB_HOST=host.docker.internal` (with
`--add-host=host.docker.internal:host-gateway`) when the database is on the
host instead. The network name comes from `docker network ls`; Compose names it
after the project directory (`minecraft-stats-js_default` here).

### Prebuilt images and app stores

Release images are published for `linux/amd64` and `linux/arm64` to both GitHub
Container Registry and Docker Hub. The same tags exist on each registry:

- `ghcr.io/aggthelegoman/minecraft-stats-js:<tag>`
- [`aggthelegoman/minecraft-stats-js:<tag>`](https://hub.docker.com/r/aggthelegoman/minecraft-stats-js)
  (Docker Hub)

For a pull-only Compose stack (web app + bundled MariaDB), download
[`docker-compose.hub.yml`](docker-compose.hub.yml) and start it:

```bash
curl -fsSLO https://raw.githubusercontent.com/aggthelegoman/minecraft-stats-js/main/docker-compose.hub.yml
mv docker-compose.hub.yml docker-compose.yml
# create .env first (see the Docker Hub page or .env.example)
docker compose up -d
```

The same template and an environment-variable table are on the
[Docker Hub page](https://hub.docker.com/r/aggthelegoman/minecraft-stats-js).

To run just the web container against an existing database instead:

```bash
docker run -d --name minecraft-stats \
  -e DB_HOST=host.docker.internal \
  -e DB_PORT=3306 \
  -e DB_USER=minecraft_user \
  -e DB_PASSWORD='...' \
  -e DB_NAME=minecraft_stats \
  -e ADMIN_PASSWORD='...' \
  -e SESSION_SECRET='...' \
  -p 3000:3000 \
  --add-host=host.docker.internal:host-gateway \
  -v minecraft-stats-skins:/app/player_skins \
  ghcr.io/aggthelegoman/minecraft-stats-js:latest
```

Use a version tag such as `:0.1.1` instead of `:latest` if you want predictable
upgrades. Available tags include `latest`, `0.1`, `0.1.1`, `v0.1.1`, `main`, and
`sha-<commit>` on both registries. Swap the image name in the command above for
the Docker Hub one if you prefer it.

On a brand-new database the app now applies `db/schema.sql` at startup, so
neither `npm run db:init` nor a host-mounted schema file is required. The
database user needs `CREATE` on the database; if it does not have that, create
the schema first.

Store listings:

- **Unraid Community Apps** — live; search for **Minecraft-Stats** in the Apps
  tab. The Unraid template runs a single web container, so point `DB_HOST` at an
  existing MariaDB/MySQL server (the default `172.17.0.1` is the Unraid host).
  The app creates its tables on first start. Template:
  `templates/minecraft-stats-js.xml`.
- **CasaOS / ZimaOS** — a third-party store with a bundled MariaDB is available:
  add
  `https://cdn.jsdelivr.net/gh/aggthelegoman/minecraft-stats-casaos-store@gh-pages/store.json`
  as a custom store. The official-store pull request is pending review; you can
  also paste `deploy/casaos/Apps/MinecraftStats/docker-compose.yml` into the
  custom-app installer.
- **Runtipi** — `deploy/runtipi/apps/minecraft-stats/` is a schema-v2 app with a
  bundled MariaDB for private or community Runtipi stores. The official Runtipi
  store no longer accepts new apps.

See `deploy/README.md` for publishing and release steps, and the
[releases page](https://github.com/aggthelegoman/minecraft-stats-js/releases)
for version notes. Templates bundle MariaDB where the catalog supports
multi-container apps and rely on the app's startup schema creation elsewhere.

---

## Running without Docker

```bash
cp .env.example .env
# Set DB_HOST=127.0.0.1 and DB_PORT to your MariaDB/MySQL server.
npm install
npm run db:init           # only for a brand-new database
npm start                 # http://localhost:3000
```

If you are pointing at an existing stats database, you can skip `db:init`: the
app applies the idempotent schema at startup, creates any missing tables and
leaves the ingestion data alone.

### Local development with sample data

`npm run db:seed` rebuilds every stats table from the JSON files in `DATA_DIR`
(and the `players*.csv` for names). It wipes the target tables first, so point it
only at a scratch database.

```bash
npm run db:reset      # drop + recreate schema, then seed
```

---

## Database

Ingestion-owned tables (the web app only reads these): `players`,
`player_stats`, and the nine `player_stats_*` category tables.

App-owned tables:

```
player_advancements(
  id, uuid, advancement_id, namespace,
  kind ENUM('achievement','recipe','tutorial'), done,
  criteria, earned_at, updated_at,
  UNIQUE(uuid, advancement_id)
)

custom_leaderboards(
  id, slug, title, description, sql_text, columns_json,
  created_at, updated_at, UNIQUE(slug)
)

item_class(stat_key, cls, source, pinned, updated_at)

player_merges(
  id, primary_uuid, member_uuid,
  source ENUM('auto','manual'), created_at,
  UNIQUE(member_uuid), KEY(primary_uuid)
)

merge_settings(id, auto_merge)

app_settings(setting_key, setting_value, updated_at)
```

All are created with `CREATE TABLE IF NOT EXISTS` at startup (and by
`npm run db:init`). The app copies the character set/collation of
`players.uuid` for its tables and converts mismatched existing app tables at
startup, so joins cannot fail with an "Illegal mix of collations" error.
`player_advancements` deliberately has no foreign key: existing `players`
tables may use a different collation, and MariaDB rejects a foreign key across
mismatched `CHAR` collations.

### Player merges

A merge maps a secondary account (`member_uuid`) onto the account that owns it
(`primary_uuid`). The primary is never itself a member, so merging an account
that already owns children into another account moves those children up to the
new primary. Merges are managed on the **Player merges** tab of `/admin`:

- **Manual merge** — pick any two players. The server rejects self-merges,
  duplicate members, and cycles.
- **Auto-merge** — only runs when enabled in the settings row *and* a
  Floodgate username prefix is configured. It looks for Bedrock players whose
  Java counterpart matches exactly, after stripping the configured prefix and
  separators, or within an edit distance of 2 (for names of at least four
  characters). Bedrock accounts are identified by their Floodgate UUID; the
  prefix is used to strip the username before matching, so a misconfigured
  prefix produces no candidates instead of fuzzy false positives.
  Auto-merge is intentionally one-to-one and will not attach a second member
  to an account that already has merges; use the manual form for that.
- **Unmerge** — removes the member row. If legacy data had children pointing at
  that member, they are moved up to the group primary first.

Merge lookups are cached in memory for up to 60 seconds. Changes made through
the admin panel clear the cache immediately; if you edit `player_merges`
directly in SQL, allow up to a minute for every page to see the change.

Merged stats are aggregated in SQL through `MERGE_MAP_SQL` (`src/playerMerges.js`):
player pages sum the primary + selected members, while per-stat top-player
dialogs and the built-in leaderboards sum every account in the group and count
distinct identities for "number of players" columns. Custom leaderboards are
arbitrary SQL, so they cannot be aggregated automatically; the API hides member
rows where it can (a top-level `FROM players p`) to avoid duplicates, and leaves
`UNION` queries unchanged. Write merge-aware custom SQL against `player_merges`
if you need exact aggregation there.

If the merge tables are missing or cannot be created, leaderboards fall back to
non-merged queries and player pages still work with individual accounts.

Player-page and built-in-leaderboard requests accept `origin=vanilla` or
`origin=custom` (omit it to show everything). The check is a namespace prefix on
`stat_key` / `advancement_id`, so new modded or datapack content is classified
without maintaining an item list. It is applied inside each query before
`GROUP BY`, `LIMIT` and `OFFSET`.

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

## Splitting the `used` category

The **used** counter counts *any* right-click / use, so it mixes placed blocks
(dirt, planks) with tools (pickaxes, axes) and everything else (food, dyes,
eggs, fireworks). Splitting it makes the table far easier to read, but the stats
files contain no item metadata, and the world folder has no item registry to
consult — so there is nothing that simply says "diamond_pickaxe is a tool".

Rather than hardcode an item list (which would go stale whenever the game or a
mod adds an item), the split is **derived from counters the plugin already
stores**:

| Tab | Rule | Why |
| --- | --- | --- |
| **Blocks Placed** | the item appears anywhere in `mined` | only blocks can be mined |
| **Tools & Gear** | appears in `broken`, and *not* in `mined` | only durable items break |
| **Other Items Used** | appears in neither | food, dyes, eggs, fireworks, buckets, and gear that never broke |

The two rules are disjoint in practice (an item is either a block or a durable
item, never both); if that ever changed, `mined` evidence wins so a block can
never be mislabelled as a tool. The three groups exactly partition the `used`
table — verified as 867 of 867 item keys and 2,145,100 of 2,145,100 uses.

Because the classification is derived from `mined`/`broken`, **no config or code
change is ever needed for new items**: as soon as anyone on the server mines or
breaks a newly added item, it is classified automatically.

Caveats worth knowing:

- A block that has only ever been *placed* and never mined will show under
  **Other Items Used** until someone mines one somewhere on the server.
- "Tools & Gear" also catches armour, shields and other durable items, since
  they share the `broken` counter. This is why the tab is named for gear
  generally rather than "Tools".
- Tools that never broke (e.g. `diamond_sword`, `elytra`) land in **Other Items
  Used** for the same reason.

Logic lives in `src/usedGroups.js`.

### The `item_class` lookup table

The classification is stored in a small table called `item_class` — **one row
per distinct item** (867 rows today), not one row per player per item:

| `stat_key` | `cls` |
| --- | --- |
| `minecraft:dirt` | `block` |
| `minecraft:diamond_pickaxe` | `tool` |
| `minecraft:carrot` | `other` |

Why bother, when the rule could just be evaluated per row?

`player_stats_mined` stores one row **per player per item**, so its index grows
with the size of the server and the optimizer estimates hundreds of rows to
probe for every item. `item_class` holds exactly one row per item, so the lookup
is a unique-key probe no matter how many players the server has. Measured
server-side as the server grows 1x → 100x, the lookup stays flat at ~0.56 ms
while the per-row form creeps from 0.71 ms to 0.92 ms. See
`docs/performance-notes.md`.

**The table is rebuilt automatically:**

| Trigger | Where |
| --- | --- |
| Server startup | `src/server.js` → `initItemClass()` |
| Every 5 minutes | `setInterval` in `src/itemClass.js` → `startItemClassRefresh()` |
| On demand | `POST /api/admin/item-class/rebuild` (admin only) |
| From cron | `npm run rebuild-item-class` |

A full rebuild takes ~5 ms locally / ~135 ms on a remote database, so running
it every few minutes costs almost nothing. The refresh interval is set with
`ITEM_CLASS_REFRESH_MS` (milliseconds, `0` disables the timer), and the whole
feature can be switched off with `ITEM_CLASS=0` — the app then falls back to
evaluating the rule per row, which is slower but needs no extra table.

**The speed-up does not depend on the rebuild.** The queries use the lookup
table whether it is fresh or five minutes old; a stale table only affects the
*classification* of a brand-new item (it shows as "other" until the next
rebuild), never the query plan.

If the table cannot be created — no permission, a collation mismatch, a missing
`player_stats_used` table — the app logs a warning and falls back to the
per-row rule automatically. Nothing breaks.

> **Collation gotcha:** `item_class.stat_key` must use the *same* collation as
> `player_stats_used.stat_key`, otherwise the join fails with
> "Illegal mix of collations" (error 1267). The app creates the table using
> the source column's own collation (the live database uses
> `utf8mb4_general_ci` while the schema file says `utf8mb4_unicode_ci`), so
> `db/schema.sql` is only a fallback for a brand new database.

---

## Scripts

| Command | Description |
| --- | --- |
| `npm start` | Run the server |
| `npm run dev` | Run with `--watch` |
| `npm run db:init` | Create a new database + tables (add `--drop` to reset) |
| `npm run db:seed` | Load sample data from `DATA_DIR` (dev only) |
| `npm run db:reset` | `db:init --drop` then `db:seed` |
| `npm run fetch-heads` | Download player head images into `player_skins/` |
| `npm run rebuild-item-class` | Rebuild the `item_class` lookup table now |
| `npm run dev:server` | Start/stop/restart helper (`start`/`stop`/`restart`) |

---

## Admin page

`/admin` is protected by credentials from `.env` (`ADMIN_USER` / `ADMIN_PASSWORD`).
On success the server sets a signed, HttpOnly session cookie (stateless HMAC; set
`SESSION_SECRET` explicitly in production). Failed sign-ins are rate-limited
(5 attempts per IP/username per 15 minutes) to slow down password guessing.

- **SQL playground** — run a query and see the result as a table. Single
  statements only. `SELECT` / `WITH` / `SHOW` / `DESCRIBE` / `EXPLAIN` run freely;
  anything that looks like a write needs the *allow write* box ticked.
- **Save as leaderboard** — any valid single `SELECT` can be promoted to a
  leaderboard. The columns are inspected (nullable, numeric, player-ish) and the
  query is stored in `custom_leaderboards`; it then appears in the public
  leaderboard list (with a *custom* badge) and supports the same server-side
  sort/pagination. Results are wrapped as `SELECT * FROM (<your sql>) t`, so a
  saved query must **not** contain a semicolon or a trailing `ORDER BY` that
  conflicts with the chosen sort.
- **Item classification** — inspect and override the `block` / `tool` / `other`
  classification, pin manual choices, and rebuild the lookup table.
- **Player merges** — set the Floodgate username prefix, manage Java/Bedrock
  links, toggle auto-merge, inspect candidates, and unmerge accounts.
- **Stats sync** — set the world path, format, Minecraft version hint and an
  automatic interval, then run the bundled `ingest/stats_sync.py` on demand or
  as a dry run. Settings live in `app_settings`; environment variables remain
  the fallback when a field is empty. The container must already mount the
  server folder (see [Load your stats](#4-load-your-stats)). One run at a time;
  the log is streamed back to the page. Endpoints are under
  `/api/admin/stats-sync` (`/run`, `/status`, `/cancel`).
- **Player heads** — run the same head download as `npm run fetch-heads` from the
  browser. The endpoint is `POST /api/admin/heads/sync` and returns counts for
  downloaded / skipped / no-skin / failed. Only one sync can run at a time.

### Ingesting stats

`ingest/stats_sync.py` reads `world/stats/<uuid>.json` and writes the same
tables the app reads (`players`, `player_stats`, and the nine `player_stats_*`
tables). It is a clean-room replacement for the upstream `sync_stats.py` and
understands **both** on-disk formats:

- **Legacy (1.8–1.12)** — flat `stat.*` / `achievement.*` keys.
- **Modern (1.13+)** — the nested `stats` object.

The format is detected per file, so a world upgraded from 1.12 to 1.13 (or a
network running both) can be synced in one pass without splitting the database.

The scripts are bundled in the Docker image, and they also run directly with
Python on a host checkout.

**In the container**

Mount the server root (the folder that contains `world/` and `usercache.json`)
read-only and point `WORLD_PATH` at the world folder inside the container:

```bash
docker compose run --rm \
  -v /srv/minecraft/server:/server:ro \
  -e WORLD_PATH=/server/world \
  app python3 ingest/stats_sync.py --dry-run

docker compose run --rm \
  -v /srv/minecraft/server:/server:ro \
  -e WORLD_PATH=/server/world \
  app python3 ingest/stats_sync.py
```

The database settings come from `.env`. Parser flags work the same way, for
example `--limit 50` or `--format legacy --mc-version 1.8.9`. If you mount only
the world folder itself, also set `USER_CACHE_PATH`; otherwise player names are
not populated.

**From the admin page**

With the same mount in place, open **/admin → Sync → Stats source**, enter the
world path (`/server/world` above), and press *Dry run* or *Sync now*. The form
also sets the format, an optional version hint, whether advancements are synced
too, and an automatic interval (1–10080 minutes, 0 = off). Saved values are
stored in `app_settings` and win over the environment; blank fields fall back to
`WORLD_PATH`, `MC_STATS_FORMAT`, `SYNC_INTERVAL_MINUTES`, and so on. The page
streams the parser output and keeps the last-run summary across restarts.

The admin run uses the same container and database as the site, so the mount has
to exist before the path can be used. One sync can run at a time; there is also a
*Cancel* button. The same `--format`/`--version` checks apply, and the parser is
never given a shell, so the path is only ever used as a value.

**From the host**

```bash
cp ingest/config.ini.example ingest/config.ini        # then edit
python3 -m pip install -r ingest/requirements.txt
python3 ingest/stats_sync.py ingest/config.ini         # full sync
python3 ingest/stats_sync.py ingest/config.ini --dry-run    # parse/count only
python3 ingest/stats_sync.py ingest/config.ini --limit 50   # first 50 files
python3 ingest/stats_sync.py ingest/config.ini --format legacy --mc-version 1.8.9
```

Run it from the repository root so the default `config/legacy-stats-map.json`
resolves. On the host, `--dry-run` needs neither `mysql-connector-python` nor
`paramiko`; the container image always has them.

**Configuration**

The config file is optional. The scripts read `ingest/config.ini` when it
exists, otherwise (or for any value that is set) they use environment variables:

| Variable | Meaning |
| --- | --- |
| `WORLD_PATH` | World folder (the one containing `stats/`) |
| `USER_CACHE_PATH` | `usercache.json`; defaults to the folder above the world |
| `STATS_PATH` | Optional override for the stats folder (default: `<WORLD_PATH>/stats`) |
| `ADVANCEMENTS_PATH` | Optional override for the advancements folder (default: `<WORLD_PATH>/advancements`) |
| `SYNC_TEMP_DIR` | Scratch directory for SFTP downloads |
| `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME` | Database connection |
| `MC_STATS_FORMAT`, `MC_VERSION`, `MC_STATS_LEGACY_MAP` | Parser settings |
| `MC_STATS_COMMIT_EVERY`, `MC_STATS_STORE_RAW` | Batch size and raw-JSON storage |
| `SFTP_ENABLED`, `SFTP_HOST`, `SFTP_PORT`, `SFTP_USER`, `SFTP_PASSWORD` | SFTP source |
| `SFTP_REMOTE_WORLD_PATH`, `SFTP_REMOTE_ROOT_PATH`, `SFTP_WORLD_NAME` | SFTP world location |

The web app reads three more variables as defaults for the **Stats source**
section of `/admin`. Values saved there take precedence; a blank field falls back
to these:

| Variable | Meaning |
| --- | --- |
| `SYNC_INTERVAL_MINUTES` | Automatic sync interval (0 = off, max 10080) |
| `SYNC_ADVANCEMENTS` | `1` also runs `advancement_sync.py` after the stats sync |
| `SYNC_TIMEOUT_MS` | Kill a sync after this many milliseconds (default 1800000) |

`PYTHON_BIN` overrides the interpreter name (`python3` by default).

The `[sync]` section of `config.ini` controls the parser:

| Key | Meaning |
| --- | --- |
| `format` | `auto` (default; detect each file), `legacy`, or `modern` |
| `mc_version` | Optional hint (e.g. `1.8.9`). Used only for mismatch warnings, never to pick a parser. |
| `legacy_map_path` | Legacy key/entity mapping (default `config/legacy-stats-map.json`). |
| `commit_every` | Commit every N players (default `200`). |
| `store_raw` | Keep the original JSON in `player_stats.stats_json` (default `true`). |

Environment variables take precedence over values in the file, which makes the
same settings usable from a cron job or the bundled container.

**What legacy support can and cannot do**

- 1.8.9 has no per-item `picked_up` / `dropped` counters; those sections appear
  from 1.9 onward. The app shows empty tabs rather than failing.
- 1.8–1.12 item ids lose their metadata variant (`minecraft:wool` covers every
  colour). Canonicalising those ids is a later phase.
- Legacy achievements (`achievement.*`) are counted and skipped; they are not
  imported yet (advancement ingestion is a separate phase).
- `stat.playOneMinute` (1.8–1.12) and `minecraft:play_one_minute` (1.13–1.16)
  are both stored as `minecraft:play_time`, so the Play Time leaderboard works
  across versions.
- Stats that only exist in newer versions (for example
  `minecraft:damage_resisted` or `minecraft:damage_blocked_by_shield`) are
  simply absent for legacy players.

Legacy servers have no `world/advancements/` folder, so
`ingest/advancement_sync.py` logs that there is nothing to sync instead of
failing.

**Testing the parser**

The parser has no database dependency, so its tests run anywhere Python 3 does:

```bash
python3 -m unittest discover -s ingest/tests -v
```

`ingest/tests/fixtures/` includes files captured from real 1.8.9 and 1.12.2
servers (alongside synthetic 1.9–1.21 files), so the legacy path is tested
against genuine game output. `legacy_stat_keys.json` lists every general stat
from the 1.8/1.12 language files; a test fails if
`config/legacy-stats-map.json` ever misses one.

### Ingesting advancements

`ingest/advancement_sync.py` flattens `world/advancements/<uuid>.json` into the
`player_advancements` table. It mirrors the upstream `sync_stats.py`: it reads a
local world folder or pulls it over SFTP, uses `usercache.json` for names, and
creates its table if missing. Classification uses the same
`config/advancement-classification.json` the web app uses, so the two always
agree. The script is bundled in the Docker image and accepts the same
`WORLD_PATH`, `USER_CACHE_PATH`, `STATS_PATH`/`ADVANCEMENTS_PATH` (when needed),
`DB_*` and SFTP environment variables as the stats sync.

If your server stores advancements in a non-default location (for example
`/server/world/players/advancements`), set `ADVANCEMENTS_PATH` (or the admin
**Advancements folder** field) and make sure the admin **Also sync advancements**
box is enabled when running from the UI.

```bash
# In Docker Compose (server root mounted read-only)
docker compose run --rm \
  -v /srv/minecraft/server:/server:ro \
  -e WORLD_PATH=/server/world \
  app python3 ingest/advancement_sync.py --dry-run

docker compose run --rm \
  -v /srv/minecraft/server:/server:ro \
  -e WORLD_PATH=/server/world \
  app python3 ingest/advancement_sync.py

# On the host
cp ingest/config.ini.example ingest/config.ini   # then edit
python3 -m pip install -r ingest/requirements.txt
python3 ingest/advancement_sync.py ingest/config.ini
python3 ingest/advancement_sync.py ingest/config.ini --dry-run   # count only
```

`mysql-connector-python` is always required; `paramiko` is bundled in the image
and only needed on the host when SFTP is enabled.

Until it has run once, the two achievement leaderboards, the **Advancements**
page and the **Datapack Features** page are empty (they render normally, with no
rows). Run it against the same database the web app uses, then reload the site.

#### What the Advancements page can and cannot show

Only advancements that **at least one player has earned** can ever be listed.
Minecraft stores per-player *progress* (`world/advancements/<uuid>.json`), not
the game's catalogue of advancements; the definitions live inside the datapacks
and the server jar, which the parser does not read. There is therefore no source
of truth for "advancements that exist but nobody has earned", and they cannot be
listed. A player file may contain entries marked `done: false` (partially
progressed, e.g. some biomes for `adventuring_time`); those are still only
visible because a player has touched them.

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

- ** plugin or fabric mod: ** have the option for the minecraft server to connect to the app via something that runs inside of the server jar, to provide for easier installation that won't require telling docker where the server folder is (should especially be useful if app can not run on the same server as the minecraft server). A mod could also potentially expand what data is able to be shown. I do not plan to make the entire app run inside a server mod/plugin at the moment but I could be persuaded if demand is sufficient
- ** better mobile experience: **  site looks awful on mobile screens right now, I will try to make the design more responsive. If I can find an inexpensive way to publish a client app to Apple/Android app stores I will.
- ** better auto classification of items: ** vanilla minecraft statistics put everything in the "used" table inside the database, and there is no way to sort between blocks and tools. Right now the app checks for entries in the "used" table to see if they exist in the "broken" or "mined" tables to determine if they are blocks or tools
- ** multi-server support: ** currently this only supports a single server, and I am considering adding multi-server support so that if you have both a creative and survival server for example, you can see the combined statistics across both
- ** more site themes: ** the current theme looks a little slopcoded and not very minecrafty, so I hope to add some more themes to choose from eventually
- ** more icons: ** have items display their in game texture on leaderboards, and create icons for different server leaderboards
- ** more leaderboards: ** I have ideas for more leaderboards that I have yet to implement. And I also want to make some more complex leaderboards that may not be trackable with the vanilla statistics this app uses, such as how many times one player has been killed by another player.
---

## License

MIT. See `LICENSE`.

## AI Disclosure
While I know some programming and the original python version of this app was written by me, much of this code base was written with AI, specifically using opencode. Please open an Issue if you find any bugs.
