CREATE TABLE `nimbus_listening` (
	`file_id` integer NOT NULL,
	`user_id` text NOT NULL,
	`version` text NOT NULL,
	`revision` integer NOT NULL,
	`position_ms` integer NOT NULL,
	`speed` integer NOT NULL,
	`bookmarks` text NOT NULL,
	PRIMARY KEY(`file_id`, `user_id`),
	FOREIGN KEY (`file_id`) REFERENCES `nimbus_file_identity`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
