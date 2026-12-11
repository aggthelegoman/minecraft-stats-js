#!/usr/bin/env python3
"""Sync Minecraft stats files into the web app's MariaDB/MySQL tables.

This is a clean-room replacement for RooByteNet's ``sync_stats.py``. It keeps
the same database layout (``players``, ``player_stats`` and the nine
``player_stats_*`` tables) but understands both stats formats:

* **Legacy (1.8-1.12)** - flat ``stat.*`` / ``achievement.*`` keys.
* **Modern (1.13+)** - the nested ``stats`` object.

The format is detected per file, so a world that was upgraded from 1.12 to
1.13 (or a network that runs both old and new servers) can be ingested in one
pass. ``[sync] format`` and ``--format`` are available as an override, and
``mc_version`` is only an optional hint for warnings.

Usage:
    python3 ingest/stats_sync.py ingest/config.ini
    python3 ingest/stats_sync.py ingest/config.ini --dry-run
    python3 ingest/stats_sync.py --format legacy --mc-version 1.8.9

The config file is optional. When it is missing, settings come from the
environment (this is how the bundled container runs the sync):

    WORLD_PATH=/srv/minecraft/server/world
    USER_CACHE_PATH=/srv/minecraft/server/usercache.json   # default: sibling of world
    DB_HOST=db DB_PORT=3306 DB_USER=... DB_PASSWORD=... DB_NAME=...
    MC_STATS_FORMAT=auto|modern|legacy
    MC_VERSION=1.8.9
    MC_STATS_LEGACY_MAP=/path/to/legacy-stats-map.json
    SFTP_ENABLED=true SFTP_HOST=... SFTP_USER=... SFTP_PASSWORD=...
    SFTP_REMOTE_WORLD_PATH=/srv/minecraft/server/world

Requires ``mysql-connector-python`` for a real sync and ``paramiko`` only when
SFTP is enabled. ``--dry-run`` works without either dependency.
"""

from __future__ import annotations

import argparse
import configparser
import json
import os
import pathlib
import shutil
import tempfile
from collections import Counter
from typing import Any, Callable, Dict, List, Optional, Tuple
from urllib.request import Request, urlopen
from urllib.error import URLError, HTTPError

try:  # Support both "python ingest/stats_sync.py" and "python -m ingest.stats_sync".
    from .stats_parser import (
        CATEGORIES,
        ParsedStats,
        StatsFormatError,
        load_legacy_map,
        parse_stats_file,
    )
except ImportError:  # pragma: no cover - exercised when run as a script
    from stats_parser import (  # type: ignore
        CATEGORIES,
        ParsedStats,
        StatsFormatError,
        load_legacy_map,
        parse_stats_file,
    )


FORMAT_CHOICES = ("auto", "modern", "legacy")
DEFAULT_COMMIT_EVERY = 200
DEFAULT_LEGACY_MAP = pathlib.Path(__file__).resolve().parent.parent / "config" / "legacy-stats-map.json"


def log(message: str) -> None:
    print(f"[stats] {message}")


# ---------------------------------------------------------------------------
# configuration
# ---------------------------------------------------------------------------

def _resolve_legacy_map(value: str, config_path: pathlib.Path) -> pathlib.Path:
    if not value:
        return DEFAULT_LEGACY_MAP

    candidate = pathlib.Path(value).expanduser()
    if candidate.is_absolute() or candidate.exists():
        return candidate

    # Config files commonly say "config/legacy-stats-map.json" and are run from
    # the repository root, but also allow running from inside ingest/.
    for base in (config_path.parent, config_path.parent.parent, pathlib.Path.cwd()):
        alternative = base / candidate
        if alternative.exists():
            return alternative
    return candidate


def _section(parser: configparser.ConfigParser, name: str) -> Dict[str, str]:
    return parser[name] if parser.has_section(name) else {}


def _env_or_section(env_name: str, section: Dict[str, str], key: str, default: str = "") -> str:
    value = os.environ.get(env_name)
    if value is None or value.strip() == "":
        value = section.get(key, default)
    return str(value or "").strip()


def _env_raw(env_name: str, section: Dict[str, str], key: str, default: str = "") -> str:
    if env_name in os.environ:
        return os.environ[env_name]
    return str(section.get(key, default) or "")


def _env_int(env_name: str, section: Dict[str, str], key: str, default: int) -> int:
    value = _env_or_section(env_name, section, key, str(default))
    try:
        return int(value)
    except ValueError as exc:
        raise ValueError(f"{env_name} / {key} must be an integer, got {value!r}") from exc


def _env_bool(env_name: str, section: Dict[str, str], key: str, default: bool) -> bool:
    value = _env_or_section(env_name, section, key)
    if not value:
        return default
    return value.lower() in {"1", "true", "yes", "on"}


def load_config(path: pathlib.Path) -> Dict[str, Any]:
    parser = configparser.ConfigParser()
    if path.exists():
        parser.read(path)
    # The file is optional: in a container every setting can come from the
    # environment. A missing file only matters if a required value is absent.

    paths = _section(parser, "paths")
    mysql_section = _section(parser, "mysql")
    sync_section = _section(parser, "sync")
    sftp_section = _section(parser, "sftp")

    world_value = _env_or_section("WORLD_PATH", paths, "world_path")
    if not world_value:
        raise ValueError(
            "Missing world path: set [paths] world_path in the config file "
            "or the WORLD_PATH environment variable"
        )
    world_path = pathlib.Path(world_value).expanduser()

    temp_dir_value = _env_or_section("SYNC_TEMP_DIR", paths, "temp_dir")
    temp_dir_path = pathlib.Path(temp_dir_value).expanduser() if temp_dir_value else None

    usercache_value = _env_or_section("USER_CACHE_PATH", paths, "usercache_path")
    usercache_path = (
        pathlib.Path(usercache_value).expanduser()
        if usercache_value
        else world_path.parent / "usercache.json"
    )

    stats_dir_value = _env_or_section("STATS_PATH", paths, "stats_path")
    stats_dir_path = (
        pathlib.Path(stats_dir_value).expanduser()
        if stats_dir_value
        else world_path / "stats"
    )

    fmt = _env_or_section("MC_STATS_FORMAT", sync_section, "format", "auto").lower()
    if fmt not in FORMAT_CHOICES:
        raise ValueError(f"Invalid stats format '{fmt}'; expected one of {', '.join(FORMAT_CHOICES)}")

    mc_version = _env_or_section("MC_VERSION", sync_section, "mc_version") or None

    legacy_map_value = _env_or_section("MC_STATS_LEGACY_MAP", sync_section, "legacy_map_path")

    commit_every = _env_int(
        "MC_STATS_COMMIT_EVERY", sync_section, "commit_every", DEFAULT_COMMIT_EVERY
    )

    raw_table = mysql_section.get("table", mysql_section.get("stats_table", "player_stats"))

    return {
        "config_path": path,
        "world_path": world_path,
        "stats_dir": stats_dir_path,
        "usercache_path": usercache_path,
        "temp_dir": temp_dir_path,
        "format": fmt,
        "mc_version": mc_version,
        "legacy_map_path": _resolve_legacy_map(legacy_map_value, path),
        "commit_every": max(1, commit_every),
        "store_raw": _env_bool("MC_STATS_STORE_RAW", sync_section, "store_raw", True),
        "mysql": {
            "host": _env_or_section("DB_HOST", mysql_section, "host", "localhost") or "localhost",
            "port": _env_int("DB_PORT", mysql_section, "port", 3306),
            "user": _env_or_section("DB_USER", mysql_section, "user") or None,
            "password": _env_raw("DB_PASSWORD", mysql_section, "password") or None,
            "database": _env_or_section("DB_NAME", mysql_section, "database") or None,
            "table": raw_table,
            "used_table": mysql_section.get("used_table", "player_stats_used"),
            "mined_table": mysql_section.get("mined_table", "player_stats_mined"),
            "broken_table": mysql_section.get("broken_table", "player_stats_broken"),
            "custom_table": mysql_section.get("custom_table", "player_stats_custom"),
            "killed_table": mysql_section.get("killed_table", "player_stats_killed"),
            "crafted_table": mysql_section.get("crafted_table", "player_stats_crafted"),
            "dropped_table": mysql_section.get("dropped_table", "player_stats_dropped"),
            "killed_by_table": mysql_section.get("killed_by_table", "player_stats_killed_by"),
            "picked_up_table": mysql_section.get("picked_up_table", "player_stats_picked_up"),
        },
        "sftp": {
            "enabled": _env_bool("SFTP_ENABLED", sftp_section, "enabled", False),
            "host": _env_or_section("SFTP_HOST", sftp_section, "host"),
            "port": _env_int("SFTP_PORT", sftp_section, "port", 22),
            "user": _env_or_section("SFTP_USER", sftp_section, "user"),
            "password": _env_raw("SFTP_PASSWORD", sftp_section, "password"),
            "remote_root_path": _env_or_section(
                "SFTP_REMOTE_ROOT_PATH", sftp_section, "remote_root_path"
            ),
            "world_name": _env_or_section("SFTP_WORLD_NAME", sftp_section, "world_name"),
            "remote_world_path": _env_or_section(
                "SFTP_REMOTE_WORLD_PATH", sftp_section, "remote_world_path"
            ),
        },
    }


def category_tables(mysql_cfg: Dict[str, Any]) -> Dict[str, str]:
    """Map the parser's category names to the configured table names."""
    return {
        "used": mysql_cfg["used_table"],
        "mined": mysql_cfg["mined_table"],
        "broken": mysql_cfg["broken_table"],
        "custom": mysql_cfg["custom_table"],
        "killed": mysql_cfg["killed_table"],
        "crafted": mysql_cfg["crafted_table"],
        "dropped": mysql_cfg["dropped_table"],
        "killed_by": mysql_cfg["killed_by_table"],
        "picked_up": mysql_cfg["picked_up_table"],
    }


def _name_entries_from_json(data: Any, source: pathlib.Path) -> Dict[str, str]:
    names: Dict[str, str] = {}
    if source.name == "usernamecache.json" and isinstance(data, dict):
        # Forge format: {"uuid": "name"}
        for uuid, name in data.items():
            if isinstance(uuid, str) and isinstance(name, str) and uuid and name:
                names[uuid] = name
        return names
    if isinstance(data, list):
        for entry in data:
            if not isinstance(entry, dict):
                continue
            uuid = entry.get("uuid")
            name = entry.get("name")
            if isinstance(uuid, str) and isinstance(name, str) and uuid and name:
                names[uuid] = name
    return names


def load_usercache(path: pathlib.Path) -> Dict[str, str]:
    """Load UUID -> name mappings from usercache and common server files."""
    candidates = [path]
    parent = path.parent
    for name in ("usercache.json", "usernamecache.json", "whitelist.json", "ops.json"):
        candidate = parent / name
        if candidate not in candidates:
            candidates.append(candidate)

    names: Dict[str, str] = {}
    found = []
    for candidate in candidates:
        if not candidate.exists() or not candidate.is_file():
            continue
        try:
            with candidate.open("r", encoding="utf-8") as handle:
                data = json.load(handle)
        except (json.JSONDecodeError, OSError, TypeError) as exc:
            log(f"Failed to load {candidate.name}: {exc}")
            continue
        loaded = _name_entries_from_json(data, candidate)
        if not loaded:
            continue
        found.append(f"{candidate.name}={len(loaded)}")
        # Earlier files win (explicit/configured usercache first).
        for uuid, name in loaded.items():
            names.setdefault(uuid, name)

    if not found:
        log(f"No player-name cache found near {path}; new players will be named by UUID")
        return {}
    log(f"Loaded {len(names)} player names ({', '.join(found)})")
    return names


def resolve_names_via_mojang(uuids: List[str], known: Dict[str, str]) -> Dict[str, str]:
    """Best-effort online lookup for Java UUIDs missing from local caches."""
    missing = []
    for uuid in uuids:
        clean = uuid.replace("-", "").lower()
        if len(clean) != 32:
            continue
        if uuid in known or clean in known:
            continue
        missing.append((uuid, clean))
    if not missing:
        return {}

    resolved: Dict[str, str] = {}
    for uuid, clean in missing:
        url = f"https://sessionserver.mojang.com/session/minecraft/profile/{clean}"
        try:
            req = Request(url, headers={"User-Agent": "minecraft-stats-js/1.0"})
            with urlopen(req, timeout=5) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            name = data.get("name")
            if isinstance(name, str) and name:
                resolved[uuid] = name
        except (HTTPError, URLError, TimeoutError, ValueError, OSError):
            continue
    if resolved:
        log(f"Resolved {len(resolved)} player names via Mojang API")
    else:
        log("No missing player names could be resolved via Mojang API")
    return resolved


# ---------------------------------------------------------------------------
# database helpers
# ---------------------------------------------------------------------------

def connect_database(mysql_cfg: Dict[str, Any]):
    try:
        import mysql.connector
    except ImportError as exc:  # pragma: no cover - depends on the environment
        raise RuntimeError(
            "mysql-connector-python is required for a real sync. "
            "Install it with: pip install mysql-connector-python"
        ) from exc

    return mysql.connector.connect(
        host=mysql_cfg["host"],
        port=mysql_cfg["port"],
        user=mysql_cfg["user"],
        password=mysql_cfg["password"],
        database=mysql_cfg["database"],
        autocommit=False,
    )


def ensure_column(conn, schema: str, table: str, column: str, definition: str) -> None:
    """Add a column to an existing table if an older schema is missing it."""
    query = """
        SELECT COUNT(*) FROM information_schema.columns
        WHERE table_schema = %s AND table_name = %s AND column_name = %s
    """
    with conn.cursor() as cur:
        cur.execute(query, (schema, table, column))
        exists = cur.fetchone()[0] > 0
        if not exists:
            log(f"Adding missing column {table}.{column}")
            cur.execute(f"ALTER TABLE `{table}` ADD COLUMN {definition}")


def ensure_players_table(conn, schema: str) -> None:
    create_sql = """
    CREATE TABLE IF NOT EXISTS `players` (
        uuid CHAR(36) NOT NULL,
        name VARCHAR(32) NOT NULL,
        first_seen DATETIME NULL,
        last_seen DATETIME NULL,
        PRIMARY KEY (uuid),
        KEY idx_players_name (name)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    """
    with conn.cursor() as cur:
        cur.execute(create_sql)
    # Older ingestion databases may have been created before these columns
    # existed. Added columns are nullable so the ALTER cannot fail on rows that
    # are already present.
    ensure_column(conn, schema, "players", "name", "name VARCHAR(32) NULL")
    ensure_column(conn, schema, "players", "first_seen", "first_seen DATETIME NULL")
    ensure_column(conn, schema, "players", "last_seen", "last_seen DATETIME NULL")
    conn.commit()


def ensure_raw_table(conn, schema: str, table: str) -> None:
    create_sql = f"""
    CREATE TABLE IF NOT EXISTS `{table}` (
        uuid CHAR(36) NOT NULL,
        stats_json LONGTEXT NOT NULL,
        updated_at DATETIME NULL,
        PRIMARY KEY (uuid)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    """
    with conn.cursor() as cur:
        cur.execute(create_sql)
    ensure_column(conn, schema, table, "stats_json", "stats_json LONGTEXT NULL")
    ensure_column(conn, schema, table, "updated_at", "updated_at DATETIME NULL")
    conn.commit()


def ensure_section_table(conn, schema: str, table: str) -> None:
    create_sql = f"""
    CREATE TABLE IF NOT EXISTS `{table}` (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        uuid CHAR(36) NOT NULL,
        stat_key VARCHAR(160) NOT NULL,
        stat_value BIGINT UNSIGNED NOT NULL DEFAULT 0,
        updated_at DATETIME NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uk_{table}_uuid_key (uuid, stat_key),
        KEY idx_{table}_key (stat_key)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    """
    with conn.cursor() as cur:
        cur.execute(create_sql)
    # Do not add the unique key here: an old table may already contain
    # duplicate rows, and the sync deletes a player's rows before inserting.
    ensure_column(conn, schema, table, "stat_key", "stat_key VARCHAR(160) NULL")
    ensure_column(conn, schema, table, "stat_value", "stat_value BIGINT UNSIGNED NULL")
    ensure_column(conn, schema, table, "updated_at", "updated_at DATETIME NULL")
    conn.commit()


PLAYER_NAME_MAX = 32


def player_name_for_storage(uuid: str, name: Optional[str]) -> str:
    """Return a name that fits ``players.name VARCHAR(32)``.

    usercache.json normally has a name for every player who has joined, but it
    can be missing or stale. In that case fall back to the UUID without hyphens
    (exactly 32 characters) instead of the 36-character UUID, which does not fit
    the column. Real names are also capped defensively.
    """
    value = name or uuid.replace("-", "")
    return value[:PLAYER_NAME_MAX]


def upsert_player(conn, uuid: str, name: Optional[str]) -> None:
    """Insert/update the player row.

    ``players.name`` is NOT NULL in db/schema.sql but nullable in the original
    ingestion, so a missing usercache entry falls back to the UUID on insert.
    The ON DUPLICATE clause only replaces the name when usercache actually has
    one, so a later sync can fill in a real name without an earlier one being
    overwritten by the fallback.
    """
    sql = """
    INSERT INTO `players` (uuid, name, first_seen, last_seen)
    VALUES (%s, %s, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    ON DUPLICATE KEY UPDATE
        name = COALESCE(%s, name),
        last_seen = CURRENT_TIMESTAMP;
    """
    stored_name = player_name_for_storage(uuid, name)
    update_name = name[:PLAYER_NAME_MAX] if name else None
    with conn.cursor() as cur:
        cur.execute(sql, (uuid, stored_name, update_name))


def upsert_raw(conn, table: str, uuid: str, raw: Dict[str, Any]) -> None:
    sql = f"""
    INSERT INTO `{table}` (uuid, stats_json, updated_at)
    VALUES (%s, %s, CURRENT_TIMESTAMP)
    ON DUPLICATE KEY UPDATE
        stats_json = VALUES(stats_json),
        updated_at = CURRENT_TIMESTAMP;
    """
    with conn.cursor() as cur:
        cur.execute(sql, (uuid, json.dumps(raw, ensure_ascii=False, separators=(",", ":"))))


def replace_section(conn, table: str, uuid: str, stats: Dict[str, int]) -> int:
    """Replace all rows for one player in one category.

    The stats file is a complete snapshot, so deleting first also removes keys
    that disappeared (for example after a server upgrade or a datapack change).
    """
    with conn.cursor() as cur:
        cur.execute(f"DELETE FROM `{table}` WHERE uuid = %s", (uuid,))
        if not stats:
            return 0
        insert_sql = f"""
        INSERT INTO `{table}` (uuid, stat_key, stat_value, updated_at)
        VALUES (%s, %s, %s, CURRENT_TIMESTAMP)
        ON DUPLICATE KEY UPDATE
            stat_value = VALUES(stat_value),
            updated_at = CURRENT_TIMESTAMP;
        """
        cur.executemany(insert_sql, [(uuid, key, value) for key, value in stats.items()])
    return len(stats)


# ---------------------------------------------------------------------------
# SFTP (optional)
# ---------------------------------------------------------------------------

def maybe_fetch_world_via_sftp(
    sftp_cfg: Dict[str, Any],
    temp_dir: Optional[pathlib.Path],
) -> Tuple[Optional[pathlib.Path], Optional[Callable[[], None]]]:
    if not sftp_cfg.get("enabled"):
        return None, None

    host = sftp_cfg.get("host")
    remote_world = sftp_cfg.get("remote_world_path")
    remote_root = sftp_cfg.get("remote_root_path", "")
    world_name = sftp_cfg.get("world_name", "")

    if world_name and remote_root:
        remote_world = f"{remote_root.rstrip('/')}/{world_name.strip('/')}"
    if not host or not remote_world:
        return None, None

    try:
        import paramiko
    except ImportError as exc:  # pragma: no cover - depends on the environment
        raise RuntimeError(
            "paramiko is required when [sftp] enabled = true. "
            "Install it with: pip install paramiko"
        ) from exc

    port = sftp_cfg.get("port", 22)
    user = sftp_cfg.get("user")
    password = sftp_cfg.get("password")

    temp_root = pathlib.Path(
        tempfile.mkdtemp(prefix="mcstats_sftp_", dir=str(temp_dir) if temp_dir else None)
    )
    local_world = temp_root / "world"
    local_stats = local_world / "stats"
    local_stats.mkdir(parents=True, exist_ok=True)

    log(f"SFTP enabled; connecting to {host}:{port}")
    transport = paramiko.Transport((host, port))
    try:
        transport.connect(username=user, password=password)
        sftp = paramiko.SFTPClient.from_transport(transport)
        try:
            if remote_root:
                remote_usercache = f"{remote_root.rstrip('/')}/usercache.json"
                try:
                    sftp.get(remote_usercache, str(temp_root / "usercache.json"))
                    log("Downloaded usercache.json")
                except IOError:
                    log("usercache.json not found on remote")

            remote_stats = f"{remote_world.rstrip('/')}/stats"
            entries = sftp.listdir(remote_stats)
            json_entries = [entry for entry in entries if entry.endswith(".json")]
            log(f"Found {len(json_entries)} stats files on remote; downloading")
            for entry in json_entries:
                sftp.get(f"{remote_stats}/{entry}", str(local_stats / entry))
        finally:
            sftp.close()
    except Exception:
        shutil.rmtree(temp_root, ignore_errors=True)
        raise
    finally:
        transport.close()

    def cleanup() -> None:
        shutil.rmtree(temp_root, ignore_errors=True)

    return local_world, cleanup


# ---------------------------------------------------------------------------
# sync
# ---------------------------------------------------------------------------

def _log_file_warnings(path: pathlib.Path, parsed: ParsedStats, remaining_budget: int) -> int:
    """Log at most a few warnings per file so a broken world cannot flood logs."""
    if not parsed.warnings:
        return 0
    for warning in parsed.warnings[:remaining_budget]:
        log(f"{path.name}: {warning}")
    if len(parsed.warnings) > remaining_budget:
        log(f"{path.name}: {len(parsed.warnings) - remaining_budget} more warning(s) suppressed")
    return len(parsed.warnings)


def sync(
    config_path: pathlib.Path,
    *,
    dry_run: bool = False,
    format_override: Optional[str] = None,
    mc_version_override: Optional[str] = None,
    limit: Optional[int] = None,
) -> None:
    cfg = load_config(config_path)
    if format_override:
        cfg["format"] = format_override
    if mc_version_override:
        cfg["mc_version"] = mc_version_override

    fmt = cfg["format"]
    if fmt not in FORMAT_CHOICES:
        raise ValueError(f"Invalid stats format '{fmt}'")

    mysql_cfg = cfg["mysql"]
    tables = category_tables(mysql_cfg)
    legacy_map = load_legacy_map(cfg["legacy_map_path"])

    log(f"Starting stats sync (format={fmt}, mc_version={cfg['mc_version'] or 'unspecified'})")

    stats_dir: pathlib.Path = cfg["stats_dir"]
    usercache_path: pathlib.Path = cfg["usercache_path"]
    cleanup_fn: Optional[Callable[[], None]] = None

    try:
        if cfg["temp_dir"]:
            cfg["temp_dir"].mkdir(parents=True, exist_ok=True)
        fetched_world, cleanup = maybe_fetch_world_via_sftp(cfg["sftp"], cfg["temp_dir"])
        if fetched_world:
            stats_dir = fetched_world / "stats"
            usercache_path = fetched_world.parent / "usercache.json"
            cleanup_fn = cleanup
            log(f"Using downloaded world at {stats_dir}")
        else:
            log(f"Using local world at {stats_dir}")
    except Exception:
        if cleanup_fn:
            cleanup_fn()
        raise

    if not stats_dir.exists():
        log(f"Stats directory not found at {stats_dir}; nothing to sync")
        if cleanup_fn:
            cleanup_fn()
        return

    files = sorted(stats_dir.glob("*.json"))
    if limit is not None:
        files = files[: max(0, limit)]
    if not files:
        log(f"No stats files found in {stats_dir}; nothing to sync")
        if cleanup_fn:
            cleanup_fn()
        return

    uuid_to_name = load_usercache(usercache_path)
    uuid_to_name.update(resolve_names_via_mojang([f.stem for f in files], uuid_to_name))

    processed = 0
    skipped = 0
    rows_written = 0
    ignored_achievements = 0
    warning_count = 0
    format_counts: Counter[str] = Counter()
    parse_errors: List[str] = []

    conn = None
    try:
        if not dry_run:
            log("Connecting to MySQL")
            conn = connect_database(mysql_cfg)
            schema = mysql_cfg["database"]
            ensure_players_table(conn, schema)
            ensure_raw_table(conn, schema, mysql_cfg["table"])
            for table in tables.values():
                ensure_section_table(conn, schema, table)

        for stats_file in files:
            uuid = stats_file.stem
            try:
                parsed = parse_stats_file(
                    stats_file,
                    fmt=fmt,
                    legacy_map=legacy_map,
                    mc_version=cfg["mc_version"],
                )
            except (StatsFormatError, OSError, UnicodeDecodeError) as exc:
                skipped += 1
                parse_errors.append(str(exc))
                log(f"Skipping {exc}")
                continue

            format_counts[parsed.fmt] += 1
            ignored_achievements += parsed.ignored_achievements
            warning_count += _log_file_warnings(stats_file, parsed, remaining_budget=3)

            if dry_run:
                rows_written += parsed.row_count
                processed += 1
                if processed % 100 == 0:
                    log(f"Parsed {processed}/{len(files)} files...")
                continue

            assert conn is not None
            upsert_player(conn, uuid, uuid_to_name.get(uuid))
            if cfg["store_raw"]:
                upsert_raw(conn, mysql_cfg["table"], uuid, parsed.raw)
            for category in CATEGORIES:
                rows_written += replace_section(
                    conn,
                    tables[category],
                    uuid,
                    parsed.sections.get(category, {}),
                )

            processed += 1
            if processed % cfg["commit_every"] == 0:
                conn.commit()
                log(f"Processed {processed}/{len(files)} files (committed)...")

        if conn is not None:
            conn.commit()
    finally:
        if conn is not None:
            conn.close()
        if cleanup_fn:
            cleanup_fn()
            log("Cleaned up temporary download")

    verb = "Parsed" if dry_run else "Synced"
    log(
        f"{verb} {processed}/{len(files)} files, {rows_written} stat rows, "
        f"skipped {skipped}"
    )
    log(f"Formats: {dict(format_counts)}")
    if ignored_achievements:
        log(
            f"Ignored {ignored_achievements} legacy achievement entries "
            "(advancement ingestion is a separate phase)"
        )
    if warning_count:
        log(f"Parser warnings: {warning_count}")
    if parse_errors:
        log(f"Parse errors: {len(parse_errors)}")
        for error in parse_errors[:5]:
            log(f"  {error}")


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Sync Minecraft stats files (1.8-1.21+) into MySQL/MariaDB."
    )
    parser.add_argument(
        "config",
        nargs="?",
        default="ingest/config.ini",
        help="Path to config.ini (default: ingest/config.ini)",
    )
    parser.add_argument("--config", dest="config_opt", help="Path to config.ini (alternative)")
    parser.add_argument("--dry-run", action="store_true", help="Parse and count without writing")
    parser.add_argument(
        "--format",
        choices=FORMAT_CHOICES,
        help="Override the configured format (auto detects each file)",
    )
    parser.add_argument(
        "--mc-version",
        help="Optional Minecraft version hint, e.g. 1.8.9 (used only for warnings)",
    )
    parser.add_argument("--limit", type=int, help="Process only the first N stats files")
    args = parser.parse_args()

    sync(
        pathlib.Path(args.config_opt or args.config),
        dry_run=args.dry_run,
        format_override=args.format,
        mc_version_override=args.mc_version,
        limit=args.limit,
    )
    print("Stats sync complete.")


if __name__ == "__main__":
    main()
