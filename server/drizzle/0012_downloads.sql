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
CREATE INDEX `downloads_job_idx` ON `downloads` (`job_id`);