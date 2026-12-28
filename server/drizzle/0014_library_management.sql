CREATE TABLE `quality_profiles` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`qualities` text NOT NULL,
	`upgrade_until` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `quality_profiles_name_unique` ON `quality_profiles` (`name`);--> statement-breakpoint
ALTER TABLE `downloads` ADD `client_id` text DEFAULT 'sabnzbd' NOT NULL;--> statement-breakpoint
ALTER TABLE `music_albums` ADD `search_note` text;--> statement-breakpoint
ALTER TABLE `music_artists` ADD `profile_id` integer REFERENCES quality_profiles(id) ON DELETE SET NULL;