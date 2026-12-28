CREATE TABLE `downloads` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`job_id` text NOT NULL,
	`album_mbid` text NOT NULL,
	`album_title` text NOT NULL,
	`artist_mbid` text NOT NULL,
	`artist_name` text NOT NULL,
	`release_title` text NOT NULL,
	`indexer` text NOT NULL,
	`quality` text NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`release_id` text DEFAULT '' NOT NULL,
	`automatic` integer DEFAULT false NOT NULL,
	`error` text,
	`path` text,
	`user_id` integer,
	`requested_by` text,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	`finished_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `downloads_status_idx` ON `downloads` (`status`);--> statement-breakpoint
CREATE INDEX `downloads_job_idx` ON `downloads` (`job_id`);--> statement-breakpoint
CREATE TABLE `music_albums` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`artist_id` integer NOT NULL,
	`mbid` text NOT NULL,
	`title` text NOT NULL,
	`type` text,
	`secondary_types` text DEFAULT '[]' NOT NULL,
	`release_date` text,
	`release_mbid` text,
	`monitored` integer NOT NULL,
	`added_at` integer DEFAULT (unixepoch()) NOT NULL,
	`searched_at` integer,
	FOREIGN KEY (`artist_id`) REFERENCES `music_artists`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `music_albums_mbid_unique` ON `music_albums` (`mbid`);--> statement-breakpoint
CREATE INDEX `music_albums_artist_idx` ON `music_albums` (`artist_id`);--> statement-breakpoint
CREATE TABLE `music_artists` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`mbid` text NOT NULL,
	`name` text NOT NULL,
	`sort_name` text NOT NULL,
	`disambiguation` text,
	`overview` text,
	`genres` text DEFAULT '[]' NOT NULL,
	`image_url` text,
	`banner_url` text,
	`path` text,
	`monitored` integer NOT NULL,
	`monitor_new` integer DEFAULT true NOT NULL,
	`added_at` integer DEFAULT (unixepoch()) NOT NULL,
	`refreshed_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `music_artists_mbid_unique` ON `music_artists` (`mbid`);--> statement-breakpoint
CREATE TABLE `music_files` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`artist_id` integer,
	`album_id` integer,
	`path` text NOT NULL,
	`size` integer NOT NULL,
	`modified_at` integer NOT NULL,
	`quality` text DEFAULT 'unknown' NOT NULL,
	`codec` text,
	`bitrate` integer,
	`sample_rate` integer,
	`bit_depth` integer,
	`channels` integer,
	`tags` text DEFAULT '{}' NOT NULL,
	`added_at` integer DEFAULT (unixepoch()) NOT NULL,
	FOREIGN KEY (`artist_id`) REFERENCES `music_artists`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`album_id`) REFERENCES `music_albums`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `music_files_path_unique` ON `music_files` (`path`);--> statement-breakpoint
CREATE INDEX `music_files_album_idx` ON `music_files` (`album_id`);--> statement-breakpoint
CREATE TABLE `music_history` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`event` text NOT NULL,
	`album_mbid` text NOT NULL,
	`album_title` text NOT NULL,
	`artist_mbid` text NOT NULL,
	`artist_name` text NOT NULL,
	`download_id` integer,
	`detail` text,
	`at` integer DEFAULT (unixepoch()) NOT NULL,
	FOREIGN KEY (`download_id`) REFERENCES `downloads`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `music_history_at_idx` ON `music_history` (`at`);--> statement-breakpoint
CREATE TABLE `music_tracks` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`album_id` integer NOT NULL,
	`recording_mbid` text,
	`title` text NOT NULL,
	`medium` integer DEFAULT 1 NOT NULL,
	`position` integer NOT NULL,
	`number` text NOT NULL,
	`duration_ms` integer,
	`file_id` integer,
	FOREIGN KEY (`album_id`) REFERENCES `music_albums`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`file_id`) REFERENCES `music_files`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `music_tracks_album_idx` ON `music_tracks` (`album_id`);--> statement-breakpoint
CREATE INDEX `music_tracks_file_idx` ON `music_tracks` (`file_id`);--> statement-breakpoint
CREATE TABLE `release_blocklist` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`album_mbid` text NOT NULL,
	`release_id` text NOT NULL,
	`release_title` text NOT NULL,
	`reason` text NOT NULL,
	`at` integer DEFAULT (unixepoch()) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `release_blocklist_key` ON `release_blocklist` (`album_mbid`,`release_id`);--> statement-breakpoint
CREATE TABLE `root_folders` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`path` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `root_folders_path_unique` ON `root_folders` (`path`);--> statement-breakpoint
-- These ids were Lidarr's. 0 means no file; a scan links plays to Offbeat's own files again.
UPDATE `plays` SET `track_file_id` = 0;
