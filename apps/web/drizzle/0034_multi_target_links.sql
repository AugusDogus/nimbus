-- A public link opens one or more items, each a row here. Existing links keep their one item.
CREATE TABLE `nimbus_share_target` (
	`share_id` text NOT NULL,
	`path` text NOT NULL,
	PRIMARY KEY(`share_id`, `path`),
	FOREIGN KEY (`share_id`) REFERENCES `nimbus_share`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `nimbus_share_target` (`share_id`, `path`) SELECT `id`, `path` FROM `nimbus_share`;--> statement-breakpoint
CREATE INDEX `nimbus_share_target_path` ON `nimbus_share_target` (`path`);--> statement-breakpoint
CREATE INDEX `nimbus_share_target_path_nocase` ON `nimbus_share_target` ("path" COLLATE NOCASE);--> statement-breakpoint
DROP INDEX `nimbus_share_path`;--> statement-breakpoint
DROP INDEX `nimbus_share_path_nocase`;--> statement-breakpoint
ALTER TABLE `nimbus_share` DROP COLUMN `path`;