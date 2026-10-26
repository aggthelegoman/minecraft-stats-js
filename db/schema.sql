-- Schema for the Minecraft stats web app.
-- Matches the existing tables produced by the RooByteNet "Minecraft-Statistics-to-MySQL"
-- ingestion, plus the app-owned tables (player_advancements, custom_leaderboards,
-- item_class, player_merges, merge_settings, app_settings).
--
-- Safe to run repeatedly (IF NOT EXISTS). Use `npm run db:reset` to drop and rebuild.

CREATE TABLE IF NOT EXISTS players (
  uuid        CHAR(36)    NOT NULL,
  name        VARCHAR(32) NOT NULL,
  first_seen  DATETIME    NULL,
  last_seen   DATETIME    NULL,
  PRIMARY KEY (uuid),
  KEY idx_players_name (name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Raw per-player stats JSON (kept as-is from the server's stats/<uuid>.json).
CREATE TABLE IF NOT EXISTS player_stats (
  uuid        CHAR(36) NOT NULL,
  stats_json  LONGTEXT NOT NULL,
  updated_at  DATETIME NULL,
  PRIMARY KEY (uuid),
  CONSTRAINT fk_player_stats_player FOREIGN KEY (uuid)
    REFERENCES players (uuid) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Per-category flattened stats. One table per Minecraft stats category.
-- stat_key is namespaced ("minecraft:cobblestone", "modid:some_item"), so modded content
-- flows through unchanged.
CREATE TABLE IF NOT EXISTS player_stats_used (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  uuid        CHAR(36)        NOT NULL,
  stat_key    VARCHAR(160)    NOT NULL,
  stat_value  BIGINT UNSIGNED NOT NULL DEFAULT 0,
  updated_at  DATETIME        NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_used_uuid_key (uuid, stat_key),
  KEY idx_used_key (stat_key),
  CONSTRAINT fk_used_player FOREIGN KEY (uuid) REFERENCES players (uuid) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS player_stats_mined (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  uuid        CHAR(36)        NOT NULL,
  stat_key    VARCHAR(160)    NOT NULL,
  stat_value  BIGINT UNSIGNED NOT NULL DEFAULT 0,
  updated_at  DATETIME        NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_mined_uuid_key (uuid, stat_key),
  KEY idx_mined_key (stat_key),
  CONSTRAINT fk_mined_player FOREIGN KEY (uuid) REFERENCES players (uuid) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS player_stats_broken (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  uuid        CHAR(36)        NOT NULL,
  stat_key    VARCHAR(160)    NOT NULL,
  stat_value  BIGINT UNSIGNED NOT NULL DEFAULT 0,
  updated_at  DATETIME        NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_broken_uuid_key (uuid, stat_key),
  KEY idx_broken_key (stat_key),
  CONSTRAINT fk_broken_player FOREIGN KEY (uuid) REFERENCES players (uuid) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS player_stats_custom (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  uuid        CHAR(36)        NOT NULL,
  stat_key    VARCHAR(160)    NOT NULL,
  stat_value  BIGINT UNSIGNED NOT NULL DEFAULT 0,
  updated_at  DATETIME        NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_custom_uuid_key (uuid, stat_key),
  KEY idx_custom_key (stat_key),
  CONSTRAINT fk_custom_player FOREIGN KEY (uuid) REFERENCES players (uuid) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS player_stats_killed (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  uuid        CHAR(36)        NOT NULL,
  stat_key    VARCHAR(160)    NOT NULL,
  stat_value  BIGINT UNSIGNED NOT NULL DEFAULT 0,
  updated_at  DATETIME        NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_killed_uuid_key (uuid, stat_key),
  KEY idx_killed_key (stat_key),
  CONSTRAINT fk_killed_player FOREIGN KEY (uuid) REFERENCES players (uuid) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS player_stats_crafted (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  uuid        CHAR(36)        NOT NULL,
  stat_key    VARCHAR(160)    NOT NULL,
  stat_value  BIGINT UNSIGNED NOT NULL DEFAULT 0,
  updated_at  DATETIME        NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_crafted_uuid_key (uuid, stat_key),
  KEY idx_crafted_key (stat_key),
  CONSTRAINT fk_crafted_player FOREIGN KEY (uuid) REFERENCES players (uuid) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS player_stats_dropped (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  uuid        CHAR(36)        NOT NULL,
  stat_key    VARCHAR(160)    NOT NULL,
  stat_value  BIGINT UNSIGNED NOT NULL DEFAULT 0,
  updated_at  DATETIME        NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_dropped_uuid_key (uuid, stat_key),
  KEY idx_dropped_key (stat_key),
  CONSTRAINT fk_dropped_player FOREIGN KEY (uuid) REFERENCES players (uuid) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS player_stats_killed_by (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  uuid        CHAR(36)        NOT NULL,
  stat_key    VARCHAR(160)    NOT NULL,
  stat_value  BIGINT UNSIGNED NOT NULL DEFAULT 0,
  updated_at  DATETIME        NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_killed_by_uuid_key (uuid, stat_key),
  KEY idx_killed_by_key (stat_key),
  CONSTRAINT fk_killed_by_player FOREIGN KEY (uuid) REFERENCES players (uuid) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS player_stats_picked_up (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  uuid        CHAR(36)        NOT NULL,
  stat_key    VARCHAR(160)    NOT NULL,
  stat_value  BIGINT UNSIGNED NOT NULL DEFAULT 0,
  updated_at  DATETIME        NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_picked_up_uuid_key (uuid, stat_key),
  KEY idx_picked_up_key (stat_key),
  CONSTRAINT fk_picked_up_player FOREIGN KEY (uuid) REFERENCES players (uuid) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Advancements, flattened from world/advancements/<uuid>.json.
-- `kind` is decided at ingest time from config/advancement-classification.json:
--   achievement : a real, earned achievement (counts toward achievement leaderboards)
--   recipe      : an auto-unlocked crafting recipe (excluded from counts)
--   tutorial    : a datapack toggle / tutorial entry (shown in the "Datapack Features" menu)
CREATE TABLE IF NOT EXISTS player_advancements (
  id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  uuid            CHAR(36)        NOT NULL,
  advancement_id  VARCHAR(255)    NOT NULL,
  namespace       VARCHAR(64)     NOT NULL,
  kind            ENUM('achievement','recipe','tutorial') NOT NULL DEFAULT 'achievement',
  done            TINYINT(1)      NOT NULL DEFAULT 0,
  criteria        VARCHAR(255)    NULL,
  earned_at       DATETIME        NULL,
  updated_at      DATETIME        NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_adv_uuid_id (uuid, advancement_id),
  KEY idx_adv_uuid (uuid),
  KEY idx_adv_id (advancement_id),
  KEY idx_adv_namespace (namespace),
  KEY idx_adv_kind (kind)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Leaderboards saved from the admin SQL playground. Each row is a single SELECT
-- that the public leaderboard API wraps in a derived table for sort/pagination.
CREATE TABLE IF NOT EXISTS custom_leaderboards (
  id           BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  slug         VARCHAR(64)     NOT NULL,
  title        VARCHAR(160)    NOT NULL,
  description  VARCHAR(500)    NULL,
  sql_text     TEXT            NOT NULL,
  columns_json TEXT            NOT NULL,
  created_at   DATETIME        NOT NULL,
  updated_at   DATETIME        NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_custom_slug (slug)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Cached classification of the items in `player_stats_used`: is it a block, a
-- tool/gear item, or something else? The rule is derived from the mined and
-- broken tables (see src/usedGroups.js) and is recomputed by the app at
-- startup and on a timer - see src/itemClass.js.
--
-- There is exactly ONE row per distinct item (867 rows today), which is what
-- makes the lookup independent of the number of players. The mined/broken
-- tables hold one row per player per item, so probing them directly gets
-- slower as the server grows.
--
--   cls     the effective classification: block / tool / other
--   source  who set it: 'auto' (the mined/broken rule) or 'manual' (an admin,
--           from the admin console)
--   pinned  1 = "do not auto-classify": the automatic rule leaves this item
--           alone, so the admin's choice survives every rebuild.
--           0 = the automatic rule may reclassify this item, even if an admin
--           has classified it by hand.
--
-- IMPORTANT: stat_key must use the same collation as
-- player_stats_used.stat_key, otherwise the join fails with
-- "Illegal mix of collations" (error 1267). The app creates this table using
-- the source column's own collation; the definition below is only the
-- fallback for a brand new database.
CREATE TABLE IF NOT EXISTS item_class (
  stat_key   VARCHAR(160) NOT NULL,
  cls        VARCHAR(16)  NOT NULL,
  source     ENUM('auto','manual') NOT NULL DEFAULT 'auto',
  pinned     TINYINT(1)   NOT NULL DEFAULT 0,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (stat_key),
  KEY idx_item_class_cls (cls)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Player merges connect a secondary account (usually a Bedrock/Floodgate name)
-- to the primary account that represents it on the site. Floodgate usernames
-- may use a configurable prefix (default "."), stored in app_settings.
-- Merges are kept flat: primary_uuid is never itself a member_uuid. Stats,
-- achievements, and leaderboards are aggregated across the primary + members.
CREATE TABLE IF NOT EXISTS player_merges (
  id           BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  primary_uuid CHAR(36)        NOT NULL,
  member_uuid  CHAR(36)        NOT NULL,
  source       ENUM('auto','manual') NOT NULL DEFAULT 'manual',
  created_at   DATETIME        NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_player_merge_member (member_uuid),
  KEY idx_player_merge_primary (primary_uuid)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- A single-row settings table. auto_merge controls the one-to-one Java/Bedrock
-- matching action in the admin console; manual merges always work.
CREATE TABLE IF NOT EXISTS merge_settings (
  id         TINYINT UNSIGNED NOT NULL PRIMARY KEY,
  auto_merge TINYINT(1)       NOT NULL DEFAULT 0
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Runtime settings that should be editable from the admin page. The app creates
-- this table and seeds `floodgate_prefix` on an existing database at startup.
CREATE TABLE IF NOT EXISTS app_settings (
  setting_key   VARCHAR(64)  NOT NULL,
  setting_value VARCHAR(255) NOT NULL,
  updated_at    DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (setting_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT IGNORE INTO app_settings (setting_key, setting_value)
VALUES ('floodgate_prefix', '.');

