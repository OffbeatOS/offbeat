DROP TABLE `library_artists`;--> statement-breakpoint
ALTER TABLE `requests` DROP COLUMN `lidarr_artist_id`;--> statement-breakpoint
ALTER TABLE `requests` DROP COLUMN `lidarr_album_id`;--> statement-breakpoint
-- These ids were Lidarr's. 0 means no file; a scan links plays to Offbeat's own files again.
UPDATE `plays` SET `track_file_id` = 0;
--> statement-breakpoint
-- Offbeat no longer talks to Lidarr: forget its address and key.
DELETE FROM `settings` WHERE `key` IN ('lidarr', 'lidarr-webhook', 'music-files', 'music-files-check');
--> statement-breakpoint
DELETE FROM `jobs` WHERE `name` = 'library-sync';
--> statement-breakpoint
DELETE FROM `source_cache` WHERE `key` LIKE 'lidarr:%';
