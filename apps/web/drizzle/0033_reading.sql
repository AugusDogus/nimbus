CREATE TABLE `nimbus_reading` (
	`file_id` integer NOT NULL,
	`user_id` text NOT NULL,
	`version` text NOT NULL,
	`revision` integer NOT NULL,
	`location` text NOT NULL,
	`fraction` real NOT NULL,
	`chapter` text,
	PRIMARY KEY(`file_id`, `user_id`),
	FOREIGN KEY (`file_id`) REFERENCES `nimbus_file_identity`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
