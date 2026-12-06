#!/usr/bin/env python3
"""Parse Minecraft stats files in both the legacy and modern formats.

Minecraft changed the on-disk stats format in 1.13:

* **Legacy (1.8-1.12)** - a flat object whose keys are ``stat.*`` and
  ``achievement.*``. Item keys use dots instead of colons, e.g.
  ``stat.useItem.minecraft.stone``. 1.8 has no per-item picked-up/dropped
  counters (those were added in 1.9), and entity ids are the pre-1.11 names
  such as ``Zombie`` and ``EntityHorse``.
* **Modern (1.13+)** - a ``stats`` object containing namespaced sections
  (``minecraft:used``, ``minecraft:custom``, ...). 1.13-1.16 call play time
  ``minecraft:play_one_minute``; 1.17 renamed it to ``minecraft:play_time``.

The parser normalizes both formats to the same nine categories and the same
``namespace:path`` keys the web app expects. The original JSON is kept intact
so it can still be stored in ``player_stats.stats_json``.

This module deliberately has no third-party imports, so it can be tested and
used without a database or SFTP client.
"""

from __future__ import annotations

import json
import pathlib
import re
from dataclasses import dataclass, field
from typing import Any, Dict, List, Mapping, Optional, Tuple

# The categories match the player_stats_* tables and src/categories.js.
CATEGORIES: Tuple[str, ...] = (
    "used",
    "mined",
    "broken",
    "custom",
    "killed",
    "crafted",
    "dropped",
    "killed_by",
    "picked_up",
)

# Modern section names use the same short names after the namespace.
CATEGORY_SET = set(CATEGORIES)

# 1.13-1.16 used this key; 1.17+ uses minecraft:play_time. The app reads
# play_time, so normalize the older spelling on the way in.
PLAY_TIME_ALIASES = {
    "minecraft:play_one_minute": "minecraft:play_time",
}


class StatsFormatError(ValueError):
    """Raised when a file is not recognizable as a stats file."""


@dataclass
class ParsedStats:
    """Normalized stats for one player, plus the original JSON document."""

    fmt: str
    sections: Dict[str, Dict[str, int]]
    raw: Dict[str, Any]
    warnings: List[str] = field(default_factory=list)
    ignored_achievements: int = 0

    @property
    def row_count(self) -> int:
        return sum(len(values) for values in self.sections.values())


def detect_format(data: Any) -> str:
    """Return ``"modern"``, ``"legacy"`` or ``"unknown"`` for a parsed JSON value.

    Detection is per file, not per server: a world that was upgraded from 1.12
    to 1.13 can legitimately contain both old and new player files.
    """
    if not isinstance(data, dict):
        return "unknown"

    # 1.13+ always nests the counters under "stats", even when it is empty.
    if isinstance(data.get("stats"), dict):
        return "modern"

    # 1.8-1.12 store the counters at the top level.
    for key in data:
        if isinstance(key, str) and (key.startswith("stat.") or key.startswith("achievement.")):
            return "legacy"

    # A file with only a DataVersion (e.g. a player who has not done anything
    # yet) is modern; an empty object is treated as an empty legacy file.
    if "DataVersion" in data:
        return "modern"
    if not data:
        return "legacy"
    return "unknown"


def section_to_category(section_name: str) -> Optional[str]:
    """``"minecraft:custom"`` -> ``"custom"``; unknown sections -> ``None``."""
    short = section_name.rsplit(":", 1)[-1]
    return short if short in CATEGORY_SET else None


def camel_to_snake(value: str) -> str:
    """Convert a legacy CamelCase id to a modern snake_case id."""
    value = re.sub(r"(?<=[a-z0-9])(?=[A-Z])", "_", value)
    value = re.sub(r"(?<=[A-Z])(?=[A-Z][a-z])", "_", value)
    return value.lower()


def _namespaced(value: str, *, default_namespace: str = "minecraft") -> str:
    """Return ``namespace:path`` for a modern or legacy-style id.

    Legacy ids use a dot as the separator (``minecraft.stone``) and modern ids
    use a colon (``minecraft:stone``). A bare id is assumed to be vanilla.
    """
    value = value.strip()
    if not value:
        return ""
    if ":" in value:
        return value.lower()
    if "." in value:
        namespace, path = value.split(".", 1)
        return f"{namespace.lower()}:{path.lower()}"
    return f"{default_namespace}:{value.lower()}"


def normalize_item_id(value: str, item_map: Optional[Mapping[str, str]] = None) -> str:
    """Normalize a legacy item/block id to ``namespace:path``."""
    value = value.strip()
    if item_map and value in item_map:
        return item_map[value]
    # Item registry names are lowercase; normalizing here also makes the
    # origin=vanilla|custom filter in the web app work for legacy data.
    return _namespaced(value)


def normalize_entity_id(value: str, entity_map: Mapping[str, str]) -> str:
    """Normalize a legacy pre-1.11 entity id to ``namespace:path``."""
    value = value.strip()
    if value in entity_map:
        return entity_map[value]
    if ":" in value or "." in value:
        return _namespaced(value)
    return f"minecraft:{camel_to_snake(value)}"


def _coerce_int(value: Any) -> Optional[int]:
    """Convert a JSON stat value to int, or return None if it is not numeric.

    ``bool`` is rejected even though it is an ``int`` subclass in Python:
    a JSON ``true`` is not a valid counter.
    """
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        return int(value) if value.is_integer() else None
    if isinstance(value, str):
        try:
            return int(value.strip())
        except ValueError:
            return None
    return None


def _add(
    sections: Dict[str, Dict[str, int]],
    category: str,
    key: str,
    value: int,
    warnings: List[str],
    *,
    source_key: str,
) -> None:
    if value < 0:
        warnings.append(f"skipped negative value for {source_key}: {value}")
        return
    bucket = sections.setdefault(category, {})
    # Two legacy keys can map to the same modern key (for example
    # stat.craftingTableInteraction and stat.workbenchInteraction), so add.
    bucket[key] = bucket.get(key, 0) + value


def parse_legacy(data: Mapping[str, Any], legacy_map: Mapping[str, Any]) -> ParsedStats:
    """Normalize a 1.8-1.12 flat stats document."""
    sections: Dict[str, Dict[str, int]] = {}
    warnings: List[str] = []
    ignored_achievements = 0

    custom_map: Mapping[str, str] = legacy_map.get("custom") or {}
    entity_map: Mapping[str, str] = legacy_map.get("entities") or {}
    item_map: Mapping[str, str] = legacy_map.get("items") or {}

    # Longest prefix first, although the only overlapping pair is
    # "stat.drop." and the exact key "stat.drop", which is handled by the
    # custom map before this loop.
    prefixes = sorted(
        ((prefix, category) for prefix, category in (legacy_map.get("sections") or {}).items()
         if isinstance(prefix, str) and isinstance(category, str) and category in CATEGORY_SET),
        key=lambda item: len(item[0]),
        reverse=True,
    )

    for raw_key, raw_value in data.items():
        if not isinstance(raw_key, str):
            continue
        if raw_key.startswith("achievement."):
            # Legacy achievements are stored in the stats file, not in
            # world/advancements/. They are handled by a later phase.
            ignored_achievements += 1
            continue
        if not raw_key.startswith("stat."):
            # DataVersion and any other metadata.
            continue

        value = _coerce_int(raw_value)
        if value is None:
            warnings.append(f"skipped non-numeric value for {raw_key}")
            continue

        if raw_key in custom_map:
            _add(sections, "custom", custom_map[raw_key], value, warnings, source_key=raw_key)
            continue

        routed = False
        for prefix, category in prefixes:
            if not raw_key.startswith(prefix):
                continue
            suffix = raw_key[len(prefix):]
            if not suffix:
                continue
            if category in ("killed", "killed_by"):
                key = normalize_entity_id(suffix, entity_map)
            else:
                key = normalize_item_id(suffix, item_map)
            _add(sections, category, key, value, warnings, source_key=raw_key)
            routed = True
            break
        if routed:
            continue

        # Unknown general stat. Keep it instead of dropping data: a modded
        # stat such as stat.pixelmon.catch becomes pixelmon:catch, while an
        # unknown vanilla-looking key becomes minecraft:some_stat.
        suffix = raw_key[len("stat."):]
        if "." in suffix:
            namespace, path = suffix.split(".", 1)
            key = f"{namespace.lower()}:{camel_to_snake(path)}"
        else:
            key = f"minecraft:{camel_to_snake(suffix)}"
        _add(sections, "custom", key, value, warnings, source_key=raw_key)

    return ParsedStats(
        fmt="legacy",
        sections=sections,
        raw=dict(data),
        warnings=warnings,
        ignored_achievements=ignored_achievements,
    )


def parse_modern(data: Mapping[str, Any]) -> ParsedStats:
    """Normalize a 1.13+ stats document."""
    sections: Dict[str, Dict[str, int]] = {}
    warnings: List[str] = []
    stats = data.get("stats")
    if not isinstance(stats, dict):
        return ParsedStats(fmt="modern", sections=sections, raw=dict(data), warnings=warnings)

    for section_name, values in stats.items():
        if not isinstance(section_name, str):
            continue
        category = section_to_category(section_name)
        if category is None:
            warnings.append(f"ignored unknown stats section {section_name}")
            continue
        if not isinstance(values, dict):
            warnings.append(f"ignored non-object stats section {section_name}")
            continue

        for raw_key, raw_value in values.items():
            if not isinstance(raw_key, str):
                continue
            value = _coerce_int(raw_value)
            if value is None:
                warnings.append(f"skipped non-numeric value for {section_name}/{raw_key}")
                continue
            key = _namespaced(raw_key)
            key = PLAY_TIME_ALIASES.get(key, key)
            _add(sections, category, key, value, warnings, source_key=f"{section_name}/{raw_key}")

    return ParsedStats(fmt="modern", sections=sections, raw=dict(data), warnings=warnings)


def load_legacy_map(path: pathlib.Path) -> Dict[str, Any]:
    """Load and minimally validate config/legacy-stats-map.json."""
    with path.open("r", encoding="utf-8") as handle:
        data = json.load(handle)
    if not isinstance(data, dict):
        raise StatsFormatError(f"Legacy stats map must be a JSON object: {path}")
    return data


def parse_stats_file(
    path: pathlib.Path,
    *,
    fmt: str = "auto",
    legacy_map: Optional[Mapping[str, Any]] = None,
    mc_version: Optional[str] = None,
) -> ParsedStats:
    """Read and normalize one stats file.

    ``fmt`` may be ``"auto"`` (detect from the file), ``"modern"`` or
    ``"legacy"``. ``mc_version`` is only a hint used for warnings; the actual
    format is always determined from the file contents unless overridden.
    """
    try:
        with path.open("r", encoding="utf-8") as handle:
            data = json.load(handle)
    except json.JSONDecodeError as exc:
        raise StatsFormatError(f"{path.name}: invalid JSON ({exc})") from exc

    detected = detect_format(data)
    chosen = detected if fmt == "auto" else fmt
    if chosen not in ("modern", "legacy"):
        raise StatsFormatError(f"{path.name}: unrecognized stats format")
    if fmt == "auto" and detected == "unknown":
        raise StatsFormatError(f"{path.name}: unrecognized stats format")

    if chosen == "modern":
        parsed = parse_modern(data)
    else:
        if legacy_map is None:
            raise StatsFormatError(f"{path.name}: legacy stats require a legacy map")
        parsed = parse_legacy(data, legacy_map)

    if mc_version:
        major_minor = _major_minor(mc_version)
        if major_minor is not None:
            if chosen == "legacy" and major_minor >= (1, 13):
                parsed.warnings.append(
                    f"file looks legacy but mc_version={mc_version} is 1.13+"
                )
            elif chosen == "modern" and major_minor < (1, 13):
                parsed.warnings.append(
                    f"file looks modern but mc_version={mc_version} is before 1.13"
                )
    return parsed


def _major_minor(version: str) -> Optional[Tuple[int, int]]:
    match = re.match(r"^\s*(\d+)\.(\d+)", version)
    if not match:
        return None
    return int(match.group(1)), int(match.group(2))
