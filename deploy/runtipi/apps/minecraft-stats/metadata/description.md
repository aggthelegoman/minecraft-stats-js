# Minecraft Stats

A fast, self-hosted web front end for a Minecraft server's statistics.

Minecraft Stats reads a MariaDB database populated by the project's clean-room
ingestion scripts and shows server-wide leaderboards, per-player pages, play
time, blocks placed and broken, deaths, kills, crafted and picked-up items, and
advancements.

## Minecraft versions

Both stats formats are supported:

- **Legacy** — Minecraft 1.8, 1.9, 1.10, 1.11 and 1.12 (the `stat.*` /
  `achievement.*` layout used by most long-running 1.8 servers)
- **Modern** — Minecraft 1.13 and newer (the `stats` / `minecraft:*` layout)

The parser auto-detects the format from each stats file, so mixed worlds and
partial upgrades work without configuration.

## What is included

This app installs two containers:

- **minecraft-stats** — the Node.js web app and leaderboard UI.
- **minecraft-stats-db** — MariaDB 11.8, with a persistent data volume.

The app creates its own tables on first start. A fresh install shows an empty
site until the statistics are imported.

## Importing statistics

The Python ingestion scripts are not part of the web image. Run them from a
checkout of the project on any machine that can reach MariaDB:

```bash
git clone https://github.com/aggthelegoman/minecraft-stats-js.git
cd minecraft-stats-js
python3 -m venv .venv
. .venv/bin/activate
pip install mysql-connector-python

python ingest/stats_sync.py \
  --stats-dir /path/to/server/world/stats \
  --host 127.0.0.1 --port 3306 \
  --user minecraft_user --password 'the-database-password' \
  --database minecraft_stats
```

Point `--stats-dir` at the server's `world/stats` folder. For advancements, use
`ingest/advancement_sync.py` with the matching `world/advancements` folder. See
the project README for SFTP, batching, dry-run and legacy-format options.

## Admin page

`/admin` is protected by `ADMIN_USER` and `ADMIN_PASSWORD`. Change the generated
admin password before exposing the site to the internet.

## Links

- Source and documentation:
  <https://github.com/aggthelegoman/minecraft-stats-js>
- Issues:
  <https://github.com/aggthelegoman/minecraft-stats-js/issues>
