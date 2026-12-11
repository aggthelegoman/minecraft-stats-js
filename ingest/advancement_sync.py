#!/usr/bin/env python3
"""
Flatten Minecraft advancement files into the `player_advancements` table.

This is a companion to RooByteNet's `sync_stats.py` and deliberately mirrors its
structure: it is driven by a `config.ini`, reads a local world folder, can fetch
the world over SFTP, uses `usercache.json` for player names, and creates/updates
its table if missing.

Advancements are classified with the same rules the web app uses, loaded from
`config/advancement-classification.json`:

    force_achievement  ->  tutorial  ->  recipe  ->  achievement

Only `achievement` and `tutorial` rows are stored; recipes are auto-unlocked and
never displayed, so they are skipped (configurable via `store_recipes`).

Usage:
    python3 ingest/advancement_sync.py ingest/config.ini
    python3 ingest/advancement_sync.py --dry-run

The config file is optional. When it is missing, the same environment variables
as `stats_sync.py` are used (`WORLD_PATH`, `USER_CACHE_PATH`, `DB_*`,
`SYNC_TEMP_DIR`, `SFTP_*`).
"""

from __future__ import annotations

import argparse
import configparser
import datetime as dt
import json
import os
import pathlib
import re
import shutil
import tempfile
from typing import TYPE_CHECKING, Any, Callable, Dict, List, Optional, Tuple
from urllib.request import Request, urlopen
from urllib.error import URLError, HTTPError

if TYPE_CHECKING:  # pragma: no cover - imported for type checkers only
    from mysql.connector.connection import MySQLConnection


# ---------------------------------------------------------------------------
# config
# ---------------------------------------------------------------------------

DEFAULT_CLASSIFICATION = (
    pathlib.Path(__file__).resolve().parent.parent / "config" / "advancement-classification.json"
)


def _section(parser: configparser.ConfigParser, name: str) -> dict:
    return parser[name] if parser.has_section(name) else {}


def _env_or_section(env_name: str, section: dict, key: str, default: str = "") -> str:
    value = os.environ.get(env_name)
    if value is None or value.strip() == "":
        value = section.get(key, default)
    return str(value or "").strip()


def _env_raw(env_name: str, section: dict, key: str, default: str = "") -> str:
    if env_name in os.environ:
        return os.environ[env_name]
    return str(section.get(key, default) or "")


def _env_int(env_name: str, section: dict, key: str, default: int) -> int:
    value = _env_or_section(env_name, section, key, str(default))
    try:
        return int(value)
    except ValueError as exc:
        raise ValueError(f"{env_name} / {key} must be an integer, got {value!r}") from exc


def _env_bool(env_name: str, section: dict, key: str, default: bool) -> bool:
    value = _env_or_section(env_name, section, key)
    if not value:
        return default
    return value.lower() in {"1", "true", "yes", "on"}


def _resolve_classification(value: str, config_path: pathlib.Path) -> pathlib.Path:
    if not value:
        return DEFAULT_CLASSIFICATION

    candidate = pathlib.Path(value).expanduser()
    if candidate.is_absolute() or candidate.exists():
        return candidate

    for base in (config_path.parent, config_path.parent.parent, pathlib.Path.cwd()):
        alternative = base / candidate
        if alternative.exists():
            return alternative
    return candidate


def load_config(path: pathlib.Path) -> dict:
    parser = configparser.ConfigParser()
    if path.exists():
        parser.read(path)
    # The file is optional: in a container every setting can come from the
    # environment. A missing file only matters if a required value is absent.

    paths = _section(parser, "paths")
    mysql_section = _section(parser, "mysql")
    classification_section = _section(parser, "classification")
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

    advancements_dir_value = _env_or_section("ADVANCEMENTS_PATH", paths, "advancements_path")
    advancements_dir_path = (
        pathlib.Path(advancements_dir_value).expanduser()
        if advancements_dir_value
        else world_path / "advancements"
    )

    classification_value = _env_or_section(
        "MC_STATS_CLASSIFICATION",
        classification_section,
        "config_path",
        "config/advancement-classification.json",
    )

    return {
        "world_path": world_path,
        "advancements_dir": advancements_dir_path,
        "usercache_path": usercache_path,
        "temp_dir": temp_dir_path,
        "classification_path": _resolve_classification(classification_value, path),
        "store_recipes": _env_bool(
            "MC_STATS_STORE_RECIPES", classification_section, "store_recipes", False
        ),
        "mysql": {
            "host": _env_or_section("DB_HOST", mysql_section, "host", "localhost") or "localhost",
            "port": _env_int("DB_PORT", mysql_section, "port", 3306),
            "user": _env_or_section("DB_USER", mysql_section, "user") or None,
            "password": _env_raw("DB_PASSWORD", mysql_section, "password") or None,
            "database": _env_or_section("DB_NAME", mysql_section, "database") or None,
            "advancements_table": mysql_section.get("advancements_table", "player_advancements"),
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


def log(msg: str) -> None:
    print(f"[advancements] {msg}")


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
        for uuid, name in loaded.items():
            names.setdefault(uuid, name)

    if not found:
        log(f"No player-name cache found near {path}; names will not be populated")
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
# classification (mirrors config/advancement-classification.json + the web app)
# ---------------------------------------------------------------------------

def _glob_to_regex(glob: str) -> "re.Pattern[str]":
    """Translate a simple `*` glob into a regex.

    A `/` in the pattern also matches the `:` that separates an advancement's
    namespace from its path, so a rule like `**/technical/**` catches
    `blazeandcave:technical/stat_branch1_mid` as well as plain paths.
    """
    parts = str(glob).split("*")
    pattern = ".*".join(re.escape(p) for p in parts)
    # After escaping, a literal '/' appears as '/' (not escaped by re.escape in
    # Python 3.7+), so it is safe to swap for a character class.
    pattern = pattern.replace("/", "[:/]")
    return re.compile("^" + pattern + "$")


class Classifier:
    def __init__(self, config_path: pathlib.Path):
        with config_path.open("r", encoding="utf-8") as f:
            raw = json.load(f)

        def pick(section: dict) -> dict:
            section = section or {}
            return {
                "namespaces": list(section.get("namespaces") or []),
                "ids": list(section.get("ids") or []),
                "patterns": [_glob_to_regex(p) for p in (section.get("id_patterns") or [])],
            }

        self.tutorial = pick(raw.get("tutorial"))
        self.recipe = pick(raw.get("recipe"))
        self.force_achievement = pick(raw.get("force_achievement"))
        self.auto_criteria = set((raw.get("tutorial") or {}).get("auto_criteria") or ["tick"])

    @staticmethod
    def _matches(spec: dict, advancement_id: str, namespace: str) -> bool:
        return (
            advancement_id in spec["ids"]
            or namespace in spec["namespaces"]
            or any(rx.match(advancement_id) for rx in spec["patterns"])
        )

    def classify(self, advancement_id: str, criteria_names: List[str]) -> str:
        namespace = advancement_id.split(":", 1)[0] if ":" in advancement_id else ""

        if self._matches(self.force_achievement, advancement_id, namespace):
            return "achievement"
        if self._matches(self.tutorial, advancement_id, namespace):
            return "tutorial"
        if criteria_names and all(name in self.auto_criteria for name in criteria_names):
            return "tutorial"
        if self._matches(self.recipe, advancement_id, namespace):
            return "recipe"
        return "achievement"


def mc_timestamp_to_utc(value: str) -> Optional[str]:
    """\"2025-04-29 12:36:22 -0600\" -> UTC \"YYYY-MM-DD HH:MM:SS\"."""
    if not isinstance(value, str):
        return None
    m = re.match(
        r"^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})\s*([+-]\d{4})?$", value
    )
    if not m:
        return None
    year, month, day, hour, minute, second, offset = m.groups()
    stamp = dt.datetime(
        int(year), int(month), int(day), int(hour), int(minute), int(second),
        tzinfo=dt.timezone.utc,
    )
    if offset:
        sign = -1 if offset[0] == "-" else 1
        offset_minutes = sign * (int(offset[1:3]) * 60 + int(offset[3:5]))
        stamp -= dt.timedelta(minutes=offset_minutes)
    return stamp.strftime("%Y-%m-%d %H:%M:%S")


def parse_advancements(path: pathlib.Path, classifier: Classifier) -> List[Tuple]:
    """Return rows: (advancement_id, namespace, kind, done, criteria, earned_at)."""
    try:
        with path.open("r", encoding="utf-8") as f:
            data = json.load(f)
    except (json.JSONDecodeError, OSError):
        return []

    rows = []
    for advancement_id, value in data.items():
        # Skip non-advancement top-level keys such as "DataVersion" (a number).
        if not isinstance(value, dict) or "done" not in value:
            continue

        criteria = value.get("criteria") if isinstance(value.get("criteria"), dict) else {}
        criteria_names = list(criteria.keys())
        done = value.get("done") is True

        earned_at = None
        if done:
            stamps = [mc_timestamp_to_utc(v) for v in criteria.values()]
            stamps = [s for s in stamps if s]
            earned_at = max(stamps) if stamps else None

        kind = classifier.classify(advancement_id, criteria_names)
        namespace = advancement_id.split(":", 1)[0] if ":" in advancement_id else "unknown"
        rows.append(
            (advancement_id, namespace, kind, 1 if done else 0, ",".join(criteria_names)[:255], earned_at)
        )
    return rows


# ---------------------------------------------------------------------------
# schema helpers
# ---------------------------------------------------------------------------

def ensure_players_table(conn: MySQLConnection) -> None:
    create_sql = """
    CREATE TABLE IF NOT EXISTS `players` (
        uuid CHAR(36) PRIMARY KEY,
        name VARCHAR(32),
        first_seen TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        last_seen TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_name (name)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    """
    with conn.cursor() as cur:
        cur.execute(create_sql)
    conn.commit()


def ensure_advancements_table(conn: MySQLConnection, table: str) -> None:
    create_sql = f"""
    CREATE TABLE IF NOT EXISTS `{table}` (
        id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        uuid CHAR(36) NOT NULL,
        advancement_id VARCHAR(255) NOT NULL,
        namespace VARCHAR(64) NOT NULL,
        kind ENUM('achievement','recipe','tutorial') NOT NULL DEFAULT 'achievement',
        done TINYINT(1) NOT NULL DEFAULT 0,
        criteria VARCHAR(255) NULL,
        earned_at DATETIME NULL,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uk_adv_uuid_id (uuid, advancement_id),
        INDEX idx_adv_uuid (uuid),
        INDEX idx_adv_id (advancement_id),
        INDEX idx_adv_namespace (namespace),
        INDEX idx_adv_kind (kind)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    """
    # No foreign key on purpose: an existing `players` table may use a different
    # collation, and MySQL/MariaDB rejects a FK between CHAR columns whose
    # collations differ (errno 150). Orphaned rows are harmless here.
    with conn.cursor() as cur:
        cur.execute(create_sql)
    conn.commit()


PLAYER_NAME_MAX = 32


def player_name_for_storage(uuid: str, name: Optional[str]) -> str:
    """Return a name that fits ``players.name VARCHAR(32)``.

    usercache.json is optional and can be stale, so a missing name falls back to
    the UUID without hyphens (exactly 32 characters). The 36-character UUID
    would not fit the column.
    """
    value = name or uuid.replace("-", "")
    return value[:PLAYER_NAME_MAX]


def upsert_player(conn: MySQLConnection, uuid: str, name: Optional[str]) -> None:
    """Insert/update the player row.

    ``players.name`` is NOT NULL, so a missing usercache entry must fall back to
    the UUID on insert. The ON DUPLICATE clause only replaces the name when a
    real name is known, so a later sync can fill it in.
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


def replace_advancements(
    conn: MySQLConnection,
    table: str,
    uuid: str,
    rows: List[Tuple],
    store_recipes: bool,
    dry_run: bool,
) -> int:
    if not store_recipes:
        rows = [r for r in rows if r[2] != "recipe"]

    if dry_run:
        return len(rows)

    # The JSON file is a full snapshot, so replace this player's rows wholesale.
    with conn.cursor() as cur:
        cur.execute(f"DELETE FROM `{table}` WHERE uuid = %s", (uuid,))
        if rows:
            insert_sql = f"""
            INSERT INTO `{table}`
                (uuid, advancement_id, namespace, kind, done, criteria, earned_at, updated_at)
            VALUES (%s, %s, %s, %s, %s, %s, %s, CURRENT_TIMESTAMP)
            ON DUPLICATE KEY UPDATE
                namespace = VALUES(namespace),
                kind = VALUES(kind),
                done = VALUES(done),
                criteria = VALUES(criteria),
                earned_at = VALUES(earned_at),
                updated_at = CURRENT_TIMESTAMP;
            """
            cur.executemany(insert_sql, [(uuid, *row) for row in rows])
    return len(rows)


# ---------------------------------------------------------------------------
# SFTP (same shape as sync_stats.py)
# ---------------------------------------------------------------------------

def maybe_fetch_world_via_sftp(
    sftp_cfg: dict, temp_dir: Optional[pathlib.Path]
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

    port = sftp_cfg.get("port", 22)
    user = sftp_cfg.get("user")
    password = sftp_cfg.get("password")

    temp_root = pathlib.Path(
        tempfile.mkdtemp(prefix="mcadv_sftp_", dir=str(temp_dir) if temp_dir else None)
    )
    local_world = temp_root / "world"
    local_world.mkdir(parents=True, exist_ok=True)

    log(f"SFTP fetch enabled; connecting to {host}:{port}")
    try:
        import paramiko
    except ImportError as exc:  # pragma: no cover - depends on the environment
        raise RuntimeError(
            "paramiko is required when [sftp] enabled = true. "
            "Install it with: pip install paramiko"
        ) from exc

    transport = paramiko.Transport((host, port))
    try:
        transport.connect(username=user, password=password)
        sftp = paramiko.SFTPClient.from_transport(transport)
        try:
            if remote_root:
                try:
                    sftp.get(f"{remote_root.rstrip('/')}/usercache.json", str(temp_root / "usercache.json"))
                    log("Downloaded usercache.json")
                except IOError:
                    log("usercache.json not found on remote")

            remote_dir = f"{remote_world.rstrip('/')}/advancements"
            local_dir = local_world / "advancements"
            local_dir.mkdir(parents=True, exist_ok=True)

            entries = sftp.listdir(remote_dir)
            log(f"Found {len(entries)} advancement files on remote; downloading")
            for entry in entries:
                if entry.endswith(".json"):
                    sftp.get(f"{remote_dir}/{entry}", str(local_dir / entry))
        finally:
            sftp.close()
    except Exception:
        shutil.rmtree(temp_root, ignore_errors=True)
        raise
    finally:
        transport.close()

    return local_world, lambda: shutil.rmtree(temp_root, ignore_errors=True)


# ---------------------------------------------------------------------------
# main sync
# ---------------------------------------------------------------------------

def sync(config_path: pathlib.Path, dry_run: bool = False) -> None:
    cfg = load_config(config_path)
    mysql_cfg = cfg["mysql"]
    sftp_cfg = cfg.get("sftp", {})
    temp_dir = cfg.get("temp_dir")

    log("Starting advancement sync")
    classifier = Classifier(cfg["classification_path"])

    advancements_dir = cfg["advancements_dir"]
    usercache_path = cfg["usercache_path"]
    cleanup_fn: Optional[Callable[[], None]] = None

    try:
        if temp_dir:
            temp_dir.mkdir(parents=True, exist_ok=True)
        fetched_world, cleanup = maybe_fetch_world_via_sftp(sftp_cfg, temp_dir)
        if fetched_world:
            advancements_dir = fetched_world / "advancements"
            usercache_path = fetched_world.parent / "usercache.json"
            cleanup_fn = cleanup
            log(f"Using downloaded world at {advancements_dir}")
        else:
            log(f"Using local world path {advancements_dir}")
    except Exception:
        if cleanup_fn:
            cleanup_fn()
        raise

    if not advancements_dir.exists():
        # 1.8-1.12 servers have no world/advancements/ folder: achievements are
        # stored in the stats JSON instead. Treat that as "nothing to do" so a
        # legacy server can still run this helper without a traceback.
        log(
            f"Advancements directory not found at {advancements_dir}; "
            "nothing to sync (legacy servers keep achievements in stats JSON)"
        )
        if cleanup_fn:
            cleanup_fn()
        return

    files = sorted(advancements_dir.glob("*.json"))
    if not files:
        log(f"No advancement files found in {advancements_dir}; nothing to sync")
        if cleanup_fn:
            cleanup_fn()
        return

    uuid_to_name = load_usercache(usercache_path)
    uuid_to_name.update(resolve_names_via_mojang([f.stem for f in files], uuid_to_name))

    log("Connecting to MySQL")
    try:
        import mysql.connector
    except ImportError as exc:  # pragma: no cover - depends on the environment
        raise RuntimeError(
            "mysql-connector-python is required for a real sync. "
            "Install it with: pip install mysql-connector-python"
        ) from exc

    conn = mysql.connector.connect(
        host=mysql_cfg["host"],
        port=mysql_cfg["port"],
        user=mysql_cfg["user"],
        password=mysql_cfg["password"],
        database=mysql_cfg["database"],
        autocommit=False,
    )

    table = mysql_cfg["advancements_table"]
    kind_counts = {"achievement": 0, "tutorial": 0, "recipe": 0}

    try:
        ensure_players_table(conn)
        ensure_advancements_table(conn, table)

        processed = 0
        stored = 0
        for adv_file in sorted(advancements_dir.glob("*.json")):
            uuid = adv_file.stem
            rows = parse_advancements(adv_file, classifier)
            if not rows:
                continue
            for row in rows:
                kind_counts[row[2]] = kind_counts.get(row[2], 0) + 1

            upsert_player(conn, uuid, uuid_to_name.get(uuid))
            stored += replace_advancements(conn, table, uuid, rows, cfg["store_recipes"], dry_run)

            processed += 1
            if processed % 50 == 0:
                log(f"Processed {processed} advancement files...")

        if dry_run:
            conn.rollback()
        else:
            conn.commit()
        log(f"Sync complete. Players processed: {processed}, rows stored: {stored}")
        log(f"Classified: {kind_counts}")
    finally:
        conn.close()
        if cleanup_fn:
            cleanup_fn()
            log("Cleaned up temporary download")


def main() -> None:
    parser = argparse.ArgumentParser(description="Sync Minecraft advancements into MySQL.")
    parser.add_argument(
        "config", nargs="?", default="ingest/config.ini", help="Path to config.ini"
    )
    parser.add_argument("--config", dest="config_opt", help="Path to config.ini (alternative)")
    parser.add_argument("--dry-run", action="store_true", help="Parse and classify without writing")
    args = parser.parse_args()

    sync(pathlib.Path(args.config_opt or args.config), dry_run=args.dry_run)
    print("Advancement sync complete.")


if __name__ == "__main__":
    main()
