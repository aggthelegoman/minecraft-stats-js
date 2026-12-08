"""Tests for the dual-format Minecraft stats parser and sync helpers.

Run with:
    python3 -m unittest discover -s ingest/tests -v
"""

from __future__ import annotations

import json
import os
import pathlib
import shutil
import sys
import tempfile
import unittest
from unittest import mock

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
INGEST_DIR = REPO_ROOT / "ingest"
FIXTURES = pathlib.Path(__file__).resolve().parent / "fixtures"
LEGACY_MAP = REPO_ROOT / "config" / "legacy-stats-map.json"

# Make "import stats_parser" work regardless of the directory unittest uses.
sys.path.insert(0, str(INGEST_DIR))

import stats_parser  # noqa: E402
import stats_sync  # noqa: E402
import advancement_sync  # noqa: E402


def parse_fixture(name: str, **kwargs):
    return stats_parser.parse_stats_file(FIXTURES / name, **kwargs)


class DetectFormatTests(unittest.TestCase):
    def test_legacy_1_8_9(self):
        parsed = parse_fixture("stats_1.8.9.json", legacy_map=stats_parser.load_legacy_map(LEGACY_MAP))
        self.assertEqual(parsed.fmt, "legacy")

    def test_legacy_1_12_2(self):
        parsed = parse_fixture("stats_1.12.2.json", legacy_map=stats_parser.load_legacy_map(LEGACY_MAP))
        self.assertEqual(parsed.fmt, "legacy")

    def test_modern_1_13(self):
        parsed = parse_fixture("stats_1.13.json")
        self.assertEqual(parsed.fmt, "modern")

    def test_modern_1_21(self):
        parsed = parse_fixture("stats_1.21.json")
        self.assertEqual(parsed.fmt, "modern")

    def test_empty_object_is_legacy(self):
        parsed = parse_fixture("stats_empty.json", legacy_map=stats_parser.load_legacy_map(LEGACY_MAP))
        self.assertEqual(parsed.fmt, "legacy")
        self.assertEqual(parsed.sections, {})

    def test_data_version_only_is_modern(self):
        parsed = parse_fixture("stats_data_version_only.json")
        self.assertEqual(parsed.fmt, "modern")
        self.assertEqual(parsed.sections, {})

    def test_unknown_file_raises(self):
        with self.assertRaises(stats_parser.StatsFormatError):
            parse_fixture("stats_unknown.json", legacy_map=stats_parser.load_legacy_map(LEGACY_MAP))


class LegacyParsingTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.legacy_map = stats_parser.load_legacy_map(LEGACY_MAP)

    def test_1_8_9_categories(self):
        parsed = parse_fixture("stats_1.8.9.json", legacy_map=self.legacy_map)

        self.assertEqual(parsed.sections["used"], {"minecraft:stone": 5})
        self.assertEqual(parsed.sections["mined"], {"minecraft:stone": 12})
        self.assertEqual(parsed.sections["crafted"], {"minecraft:stone_pickaxe": 1})
        self.assertEqual(parsed.sections["broken"], {"minecraft:stone_pickaxe": 1})
        self.assertEqual(
            parsed.sections["killed"],
            {"minecraft:zombie": 4, "minecraft:horse": 1},
        )
        self.assertEqual(
            parsed.sections["killed_by"],
            {"minecraft:creeper": 2, "minecraft:player": 1},
        )

        # 1.8 has no per-item picked-up/dropped counters.
        self.assertNotIn("picked_up", parsed.sections)
        self.assertNotIn("dropped", parsed.sections)

    def test_1_8_9_custom_keys_are_modernized(self):
        parsed = parse_fixture("stats_1.8.9.json", legacy_map=self.legacy_map)
        custom = parsed.sections["custom"]

        self.assertEqual(custom["minecraft:play_time"], 72000)
        self.assertEqual(custom["minecraft:leave_game"], 3)
        self.assertEqual(custom["minecraft:deaths"], 2)
        self.assertEqual(custom["minecraft:mob_kills"], 10)
        self.assertEqual(custom["minecraft:player_kills"], 1)
        self.assertEqual(custom["minecraft:animals_bred"], 4)
        self.assertEqual(custom["minecraft:walk_one_cm"], 12345)
        self.assertEqual(custom["minecraft:walk_under_water_one_cm"], 100)
        self.assertEqual(custom["minecraft:jump"], 50)
        self.assertEqual(custom["minecraft:drop"], 7)
        self.assertEqual(custom["minecraft:interact_with_crafting_table"], 9)
        self.assertEqual(custom["minecraft:open_chest"], 2)

        # Legacy achievements are not custom stats.
        self.assertNotIn("minecraft:buildWorkBench", custom)
        self.assertEqual(parsed.ignored_achievements, 2)

    def test_1_9_adds_pickup_and_drop_sections(self):
        parsed = parse_fixture("stats_1.9.json", legacy_map=self.legacy_map)

        self.assertEqual(parsed.sections["picked_up"], {"minecraft:egg": 4})
        self.assertEqual(parsed.sections["dropped"], {"minecraft:stone": 3})
        # The exact "stat.drop" key is the custom Items Dropped counter.
        self.assertEqual(parsed.sections["custom"]["minecraft:drop"], 2)
        self.assertEqual(parsed.sections["custom"]["minecraft:aviate_one_cm"], 200)
        self.assertEqual(parsed.sections["custom"]["minecraft:sleep_in_bed"], 1)
        self.assertEqual(parsed.sections["custom"]["minecraft:sneak_time"], 300)
        self.assertEqual(parsed.sections["killed"], {"minecraft:zombie_pigman": 1})
        self.assertEqual(parsed.sections["killed_by"], {"minecraft:magma_cube": 1})
        self.assertEqual(parsed.sections["used"], {"pixelmon:red_apricorn": 7})

    def test_1_12_2_modded_items_and_entities(self):
        parsed = parse_fixture("stats_1.12.2.json", legacy_map=self.legacy_map)

        self.assertEqual(parsed.sections["used"], {"pixelmon:red_apricorn": 7})
        self.assertEqual(parsed.sections["mined"], {"pixelmon:crystal_ore": 2})
        self.assertEqual(parsed.sections["killed"], {"minecraft:mooshroom": 1})
        self.assertEqual(parsed.sections["killed_by"], {"minecraft:wither": 1})

        custom = parsed.sections["custom"]
        self.assertEqual(custom["minecraft:open_shulker_box"], 2)
        self.assertEqual(custom["minecraft:clean_armor"], 1)
        self.assertEqual(custom["minecraft:clean_banner"], 1)
        self.assertEqual(custom["minecraft:use_cauldron"], 1)
        self.assertEqual(custom["minecraft:treasure_fished"], 1)
        self.assertEqual(custom["minecraft:junk_fished"], 1)

    def test_unknown_legacy_item_and_entity_fallbacks(self):
        data = {
            "stat.useItem.modid.some_item": 2,
            "stat.killEntity.ModdedBoss": 1,
            "stat.modid.customStat": 3,
        }
        parsed = stats_parser.parse_legacy(data, self.legacy_map)

        self.assertEqual(parsed.sections["used"], {"modid:some_item": 2})
        self.assertEqual(parsed.sections["killed"], {"minecraft:modded_boss": 1})
        self.assertEqual(parsed.sections["custom"], {"modid:custom_stat": 3})

    def test_raw_json_is_preserved(self):
        path = FIXTURES / "stats_1.8.9.json"
        with path.open("r", encoding="utf-8") as handle:
            original = json.load(handle)
        parsed = parse_fixture("stats_1.8.9.json", legacy_map=self.legacy_map)
        self.assertEqual(parsed.raw, original)


class RealServerFixtureTests(unittest.TestCase):
    """Files captured from actual 1.8.9 and 1.12.2 servers.

    They were produced by joining each server with a bot, mining/placing a
    block, and quitting. This keeps the parser honest about the real on-disk
    shape (including achievement objects such as exploreAllBiomes).
    """

    @classmethod
    def setUpClass(cls):
        cls.legacy_map = stats_parser.load_legacy_map(LEGACY_MAP)

    def test_real_1_8_9_file(self):
        parsed = parse_fixture("stats_real_1.8.9.json", legacy_map=self.legacy_map)

        self.assertEqual(parsed.fmt, "legacy")
        self.assertEqual(parsed.warnings, [])
        self.assertEqual(parsed.ignored_achievements, 1)
        self.assertEqual(parsed.sections["used"], {"minecraft:dirt": 1})
        self.assertEqual(parsed.sections["mined"], {"minecraft:dirt": 4})
        # 1.8.9 has neither per-item picked-up nor per-item dropped counters.
        self.assertNotIn("picked_up", parsed.sections)
        self.assertNotIn("dropped", parsed.sections)
        self.assertEqual(
            parsed.sections["custom"],
            {
                "minecraft:walk_one_cm": 1004,
                "minecraft:drop": 1,
                "minecraft:jump": 2,
                "minecraft:play_time": 289,
                "minecraft:leave_game": 1,
                "minecraft:time_since_death": 289,
            },
        )

    def test_real_1_12_2_file(self):
        parsed = parse_fixture("stats_real_1.12.2.json", legacy_map=self.legacy_map)

        self.assertEqual(parsed.fmt, "legacy")
        self.assertEqual(parsed.warnings, [])
        self.assertEqual(parsed.ignored_achievements, 0)
        self.assertEqual(parsed.sections["used"], {"minecraft:dirt": 1})
        self.assertEqual(parsed.sections["mined"], {"minecraft:dirt": 4})
        self.assertEqual(parsed.sections["picked_up"], {"minecraft:dirt": 5})
        self.assertEqual(parsed.sections["dropped"], {"minecraft:dirt": 1})
        self.assertEqual(
            parsed.sections["custom"],
            {
                "minecraft:walk_one_cm": 1106,
                "minecraft:drop": 1,
                "minecraft:jump": 2,
                "minecraft:play_time": 296,
                "minecraft:leave_game": 1,
                "minecraft:time_since_death": 296,
            },
        )


class LegacyMapCompletenessTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.legacy_map = stats_parser.load_legacy_map(LEGACY_MAP)
        cls.keys = json.loads((FIXTURES / "legacy_stat_keys.json").read_text(encoding="utf-8"))

    def test_every_vanilla_general_stat_is_mapped(self):
        custom = self.legacy_map["custom"]
        for version in ("1.8", "1.12"):
            for key in self.keys[version]:
                self.assertIn(
                    key,
                    custom,
                    f"{version} general stat {key} is missing from legacy-stats-map.json",
                )
        self.assertTrue(set(self.keys["1.8"]).issubset(self.keys["1.12"]))

    def test_every_mapped_target_is_namespaced(self):
        for key, target in self.legacy_map["custom"].items():
            if key.startswith("$"):
                continue
            self.assertRegex(
                target,
                r"^[a-z0-9_.-]+:[a-z0-9_./-]+$",
                f"legacy stat {key} maps to a non-namespaced key: {target}",
            )

    def test_section_prefixes_cover_item_and_entity_sections(self):
        expected = {
            "stat.useItem.": "used",
            "stat.mineBlock.": "mined",
            "stat.breakItem.": "broken",
            "stat.craftItem.": "crafted",
            "stat.killEntity.": "killed",
            "stat.entityKilledBy.": "killed_by",
            "stat.pickup.": "picked_up",
            "stat.drop.": "dropped",
        }
        for prefix, category in expected.items():
            self.assertEqual(self.legacy_map["sections"][prefix], category)


class ModernParsingTests(unittest.TestCase):
    def test_1_13_play_one_minute_is_normalized(self):
        parsed = parse_fixture("stats_1.13.json")

        self.assertEqual(parsed.fmt, "modern")
        self.assertEqual(parsed.sections["custom"]["minecraft:play_time"], 72000)
        self.assertNotIn("minecraft:play_one_minute", parsed.sections["custom"])
        self.assertEqual(parsed.sections["mined"], {"minecraft:stone": 3})
        self.assertEqual(parsed.sections["used"], {"minecraft:stone": 2})
        self.assertEqual(parsed.sections["killed"], {"minecraft:zombie": 1})

    def test_1_16_modern(self):
        parsed = parse_fixture("stats_1.16.json")
        self.assertEqual(parsed.sections["custom"]["minecraft:play_time"], 100)
        self.assertEqual(parsed.sections["custom"]["minecraft:strider_one_cm"], 50)
        self.assertEqual(parsed.sections["killed"], {"minecraft:zombie_piglin": 1})

    def test_1_17_modern(self):
        parsed = parse_fixture("stats_1.17.json")
        self.assertEqual(parsed.sections["custom"]["minecraft:play_time"], 200)
        self.assertEqual(parsed.sections["custom"]["minecraft:total_world_time"], 300)
        self.assertEqual(parsed.sections["picked_up"], {"minecraft:oak_log": 4})
        self.assertEqual(parsed.sections["dropped"], {"minecraft:dirt": 1})

    def test_1_21_modern(self):
        parsed = parse_fixture("stats_1.21.json")
        self.assertEqual(parsed.sections["custom"]["minecraft:play_time"], 400)
        self.assertEqual(parsed.sections["custom"]["minecraft:happy_ghast_one_cm"], 10)
        self.assertEqual(parsed.sections["used"], {"minecraft:wind_charge": 5})

    def test_unknown_section_is_warned(self):
        data = {"stats": {"modid:weird": {"modid:key": 1}}, "DataVersion": 1}
        parsed = stats_parser.parse_modern(data)
        self.assertEqual(parsed.sections, {})
        self.assertTrue(any("unknown stats section" in warning for warning in parsed.warnings))

    def test_raw_json_is_preserved(self):
        path = FIXTURES / "stats_1.17.json"
        with path.open("r", encoding="utf-8") as handle:
            original = json.load(handle)
        parsed = parse_fixture("stats_1.17.json")
        self.assertEqual(parsed.raw, original)


class ValidationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.legacy_map = stats_parser.load_legacy_map(LEGACY_MAP)

    def test_invalid_values_are_skipped(self):
        parsed = parse_fixture("stats_invalid_values.json", legacy_map=self.legacy_map)
        custom = parsed.sections["custom"]

        self.assertNotIn("minecraft:play_time", custom)
        self.assertNotIn("minecraft:damage_dealt", custom)
        self.assertEqual(custom["minecraft:deaths"], 2)
        self.assertEqual(custom["minecraft:jump"], 1)
        self.assertEqual(len(parsed.warnings), 2)

    def test_mc_version_hint_warns_on_mismatch(self):
        parsed = parse_fixture("stats_1.8.9.json", legacy_map=self.legacy_map, mc_version="1.17")
        self.assertTrue(any("1.13+" in warning for warning in parsed.warnings))

        parsed = parse_fixture("stats_1.17.json", mc_version="1.8.9")
        self.assertTrue(any("before 1.13" in warning for warning in parsed.warnings))

    def test_format_override(self):
        parsed = parse_fixture("stats_1.17.json", fmt="legacy", legacy_map=self.legacy_map)
        self.assertEqual(parsed.fmt, "legacy")
        self.assertEqual(parsed.sections, {})


class HelperTests(unittest.TestCase):
    def test_section_to_category(self):
        self.assertEqual(stats_parser.section_to_category("minecraft:custom"), "custom")
        self.assertEqual(stats_parser.section_to_category("minecraft:killed_by"), "killed_by")
        self.assertIsNone(stats_parser.section_to_category("modid:weird"))

    def test_camel_to_snake(self):
        self.assertEqual(stats_parser.camel_to_snake("playOneMinute"), "play_one_minute")
        self.assertEqual(stats_parser.camel_to_snake("PigZombie"), "pig_zombie")
        self.assertEqual(stats_parser.camel_to_snake("XPOrb"), "xp_orb")

    def test_namespaced_ids(self):
        self.assertEqual(stats_parser.normalize_item_id("minecraft.stone"), "minecraft:stone")
        self.assertEqual(stats_parser.normalize_item_id("modid.some_item"), "modid:some_item")
        self.assertEqual(stats_parser.normalize_item_id("stone"), "minecraft:stone")
        self.assertEqual(
            stats_parser.normalize_entity_id("EntityHorse", {"EntityHorse": "minecraft:horse"}),
            "minecraft:horse",
        )
        self.assertEqual(
            stats_parser.normalize_entity_id("ModdedBoss", {}),
            "minecraft:modded_boss",
        )

    def test_legacy_map_has_expected_sections(self):
        legacy_map = stats_parser.load_legacy_map(LEGACY_MAP)
        self.assertEqual(legacy_map["sections"]["stat.useItem."], "used")
        self.assertEqual(legacy_map["sections"]["stat.drop."], "dropped")
        self.assertEqual(legacy_map["custom"]["stat.playOneMinute"], "minecraft:play_time")
        self.assertEqual(legacy_map["entities"]["EntityHorse"], "minecraft:horse")

    def test_player_name_fallback_fits_column(self):
        uuid = "11111111-2222-3333-4444-555555555555"
        fallback = stats_sync.player_name_for_storage(uuid, None)
        self.assertEqual(fallback, "11111111222233334444555555555555")
        self.assertEqual(len(fallback), 32)
        self.assertEqual(stats_sync.player_name_for_storage(uuid, "RealName"), "RealName")
        self.assertEqual(stats_sync.player_name_for_storage(uuid, "A" * 40), "A" * 32)


class AdvancementPlayerUpsertTests(unittest.TestCase):
    """Regression tests for the NOT NULL players.name column.

    Advancement files are keyed by UUID, and usercache.json is optional, so an
    unknown player must not try to insert a NULL name.
    """

    class _Cursor:
        def __init__(self):
            self.sql = None
            self.params = None

        def execute(self, sql, params):
            self.sql = sql
            self.params = params

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

    class _Conn:
        def __init__(self):
            self._cursor = AdvancementPlayerUpsertTests._Cursor()

        def cursor(self):
            return self._cursor

    UUID = "11111111-2222-3333-4444-555555555555"

    def test_missing_usercache_name_uses_uuid_fallback(self):
        conn = self._Conn()
        advancement_sync.upsert_player(conn, self.UUID, None)
        _uuid, insert_name, update_name = conn._cursor.params
        self.assertEqual(insert_name, "11111111222233334444555555555555")
        self.assertEqual(len(insert_name), 32)
        self.assertIsNone(update_name)

    def test_real_name_is_used_for_insert_and_update(self):
        conn = self._Conn()
        advancement_sync.upsert_player(conn, self.UUID, "RealName")
        self.assertEqual(conn._cursor.params[1], "RealName")
        self.assertEqual(conn._cursor.params[2], "RealName")

    def test_long_name_is_capped_to_column_width(self):
        conn = self._Conn()
        advancement_sync.upsert_player(conn, self.UUID, "A" * 40)
        self.assertEqual(conn._cursor.params[1], "A" * 32)
        self.assertEqual(conn._cursor.params[2], "A" * 32)


class ConfigTests(unittest.TestCase):
    def _write_config(
        self,
        directory: pathlib.Path,
        *,
        fmt: str = "auto",
        mc_version: str = "",
    ) -> pathlib.Path:
        config = directory / "config.ini"
        config.write_text(
            "\n".join(
                [
                    "[paths]",
                    f"world_path = {directory / 'world'}",
                    "temp_dir =",
                    "",
                    "[mysql]",
                    "host = localhost",
                    "port = 3306",
                    "user = test",
                    "password = test",
                    "database = test_db",
                    "",
                    "[sync]",
                    f"format = {fmt}",
                    f"mc_version = {mc_version}",
                    f"legacy_map_path = {LEGACY_MAP}",
                    "commit_every = 25",
                    "store_raw = false",
                    "",
                ]
            ),
            encoding="utf-8",
        )
        return config

    def test_load_config(self):
        with tempfile.TemporaryDirectory() as temp:
            config = self._write_config(pathlib.Path(temp))
            cfg = stats_sync.load_config(config)

        self.assertEqual(cfg["format"], "auto")
        self.assertEqual(cfg["commit_every"], 25)
        self.assertFalse(cfg["store_raw"])
        self.assertEqual(cfg["legacy_map_path"], LEGACY_MAP)
        self.assertEqual(cfg["mysql"]["table"], "player_stats")
        self.assertEqual(cfg["stats_dir"], pathlib.Path(temp) / "world" / "stats")

    def test_environment_overrides(self):
        with tempfile.TemporaryDirectory() as temp:
            config = self._write_config(pathlib.Path(temp))
            with mock.patch.dict(
                os.environ,
                {"MC_STATS_FORMAT": "modern", "MC_VERSION": "1.17"},
                clear=False,
            ):
                cfg = stats_sync.load_config(config)

        self.assertEqual(cfg["format"], "modern")
        self.assertEqual(cfg["mc_version"], "1.17")

    def test_environment_only_configuration(self):
        """The bundled container has no config.ini; every value comes from env."""
        with tempfile.TemporaryDirectory() as temp:
            root = pathlib.Path(temp)
            env = {
                "WORLD_PATH": str(root / "server" / "world"),
                "DB_HOST": "db",
                "DB_PORT": "3307",
                "DB_USER": "user",
                "DB_PASSWORD": "secret",
                "DB_NAME": "stats",
                "MC_STATS_FORMAT": "legacy",
                "MC_STATS_COMMIT_EVERY": "50",
                "SFTP_ENABLED": "true",
                "SFTP_HOST": "mc.example.com",
                "SFTP_REMOTE_WORLD_PATH": "/srv/world",
            }
            with mock.patch.dict(os.environ, env, clear=False):
                cfg = stats_sync.load_config(root / "does-not-exist.ini")

        self.assertEqual(cfg["stats_dir"], root / "server" / "world" / "stats")
        self.assertEqual(cfg["usercache_path"], root / "server" / "usercache.json")
        self.assertEqual(cfg["format"], "legacy")
        self.assertEqual(cfg["commit_every"], 50)
        self.assertEqual(cfg["mysql"]["host"], "db")
        self.assertEqual(cfg["mysql"]["port"], 3307)
        self.assertEqual(cfg["mysql"]["user"], "user")
        self.assertEqual(cfg["mysql"]["password"], "secret")
        self.assertEqual(cfg["mysql"]["database"], "stats")
        self.assertTrue(cfg["sftp"]["enabled"])
        self.assertEqual(cfg["sftp"]["host"], "mc.example.com")
        self.assertEqual(cfg["sftp"]["remote_world_path"], "/srv/world")

    def test_usercache_override(self):
        with tempfile.TemporaryDirectory() as temp:
            root = pathlib.Path(temp)
            with mock.patch.dict(
                os.environ,
                {
                    "WORLD_PATH": str(root / "world"),
                    "USER_CACHE_PATH": str(root / "custom-usercache.json"),
                },
                clear=False,
            ):
                cfg = stats_sync.load_config(root / "missing.ini")

        self.assertEqual(cfg["usercache_path"], root / "custom-usercache.json")

    def test_missing_world_path_is_rejected(self):
        with tempfile.TemporaryDirectory() as temp:
            root = pathlib.Path(temp)
            with mock.patch.dict(os.environ, {"WORLD_PATH": ""}, clear=False):
                with self.assertRaises(ValueError):
                    stats_sync.load_config(root / "missing.ini")

    def test_invalid_format_is_rejected(self):
        with tempfile.TemporaryDirectory() as temp:
            config = self._write_config(pathlib.Path(temp), fmt="nope")
            with self.assertRaises(ValueError):
                stats_sync.load_config(config)

    def test_category_tables(self):
        tables = stats_sync.category_tables(
            {
                "used_table": "u",
                "mined_table": "m",
                "broken_table": "b",
                "custom_table": "c",
                "killed_table": "k",
                "crafted_table": "cr",
                "dropped_table": "d",
                "killed_by_table": "kb",
                "picked_up_table": "p",
            }
        )
        self.assertEqual(tables["killed_by"], "kb")
        self.assertEqual(set(tables), set(stats_parser.CATEGORIES))


class AdvancementConfigTests(unittest.TestCase):
    def test_environment_only_configuration(self):
        with tempfile.TemporaryDirectory() as temp:
            root = pathlib.Path(temp)
            env = {
                "WORLD_PATH": str(root / "server" / "world"),
                "DB_HOST": "db",
                "DB_PORT": "3307",
                "DB_USER": "user",
                "DB_PASSWORD": "secret",
                "DB_NAME": "stats",
                "MC_STATS_CLASSIFICATION": str(root / "classification.json"),
                "MC_STATS_STORE_RECIPES": "true",
            }
            with mock.patch.dict(os.environ, env, clear=False):
                cfg = advancement_sync.load_config(root / "does-not-exist.ini")

        self.assertEqual(cfg["advancements_dir"], root / "server" / "world" / "advancements")
        self.assertEqual(cfg["usercache_path"], root / "server" / "usercache.json")
        self.assertEqual(cfg["classification_path"], root / "classification.json")
        self.assertTrue(cfg["store_recipes"])
        self.assertEqual(cfg["mysql"]["host"], "db")
        self.assertEqual(cfg["mysql"]["port"], 3307)
        self.assertEqual(cfg["mysql"]["user"], "user")
        self.assertEqual(cfg["mysql"]["password"], "secret")
        self.assertEqual(cfg["mysql"]["database"], "stats")


class DryRunTests(unittest.TestCase):
    def _build_world(self, root: pathlib.Path) -> pathlib.Path:
        world = root / "world"
        stats = world / "stats"
        stats.mkdir(parents=True)
        for fixture in FIXTURES.glob("stats_*.json"):
            shutil.copy(fixture, stats / fixture.name)
        (root / "usercache.json").write_text(
            json.dumps([{"uuid": "stats_1.8.9", "name": "LegacyPlayer"}]),
            encoding="utf-8",
        )
        return world

    def _write_config(self, root: pathlib.Path, world: pathlib.Path) -> pathlib.Path:
        config = root / "config.ini"
        config.write_text(
            "\n".join(
                [
                    "[paths]",
                    f"world_path = {world}",
                    "temp_dir =",
                    "",
                    "[mysql]",
                    "host = localhost",
                    "port = 3306",
                    "user = test",
                    "password = test",
                    "database = test_db",
                    "",
                    "[sync]",
                    "format = auto",
                    f"legacy_map_path = {LEGACY_MAP}",
                    "commit_every = 10",
                    "",
                ]
            ),
            encoding="utf-8",
        )
        return config

    def test_dry_run_parses_without_database(self):
        with tempfile.TemporaryDirectory() as temp:
            root = pathlib.Path(temp)
            world = self._build_world(root)
            config = self._write_config(root, world)
            # A real sync would try to import mysql.connector; dry-run must not.
            stats_sync.sync(config, dry_run=True)

    def test_dry_run_limit(self):
        with tempfile.TemporaryDirectory() as temp:
            root = pathlib.Path(temp)
            world = self._build_world(root)
            config = self._write_config(root, world)
            stats_sync.sync(config, dry_run=True, limit=2)

    def test_missing_stats_directory_exits_cleanly(self):
        with tempfile.TemporaryDirectory() as temp:
            root = pathlib.Path(temp)
            world = root / "world"  # deliberately no stats/ subdirectory
            world.mkdir()
            config = self._write_config(root, world)
            stats_sync.sync(config, dry_run=True)


if __name__ == "__main__":
    unittest.main()
