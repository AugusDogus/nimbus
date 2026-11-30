-- Grouping becomes a default for every list plus a choice of its own per list. An account that had turned off grouping by type keeps its folders ungrouped, as the folder list's own choice.
ALTER TABLE `nimbus_user_preferences` ADD `group_lists` integer DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE `nimbus_user_preferences` ADD `list_grouping` text DEFAULT '{}' NOT NULL;--> statement-breakpoint
UPDATE `nimbus_user_preferences` SET `list_grouping` = '{"files":"none"}' WHERE `group_by_type` = 0;--> statement-breakpoint
ALTER TABLE `nimbus_user_preferences` DROP COLUMN `group_by_type`;