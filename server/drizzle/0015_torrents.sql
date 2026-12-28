ALTER TABLE `downloads` ADD `protocol` text DEFAULT 'usenet' NOT NULL;--> statement-breakpoint
ALTER TABLE `downloads` ADD `cleared_at` integer;