CREATE TABLE `nimbus_file_activity` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`file_id` integer NOT NULL,
	`at` integer NOT NULL,
	`action` text NOT NULL,
	`actor_id` text,
	`actor_label` text,
	`details` text,
	FOREIGN KEY (`file_id`) REFERENCES `nimbus_file_identity`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `nimbus_file_activity_file` ON `nimbus_file_activity` (`file_id`,`id`);--> statement-breakpoint
CREATE INDEX `nimbus_file_activity_at` ON `nimbus_file_activity` (`at`);--> statement-breakpoint
CREATE TABLE `nimbus_file_identity` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`path` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `nimbus_file_identity_path_unique` ON `nimbus_file_identity` (`path`);