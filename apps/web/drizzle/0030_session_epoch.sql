-- One counter that changes whenever a session or an account changes or goes, whoever writes it: Better Auth in any server process, or another program on the database. A server reuses a session it looked up before only while the counter is unchanged. A new session needs no bump: it has a token no server has looked up, and a server never keeps an answer that found no session.
CREATE TABLE `nimbus_session_epoch` (
	`id` integer PRIMARY KEY NOT NULL,
	`value` integer NOT NULL,
	CONSTRAINT "nimbus_session_epoch_single_row" CHECK(id = 0)
);
--> statement-breakpoint
INSERT INTO `nimbus_session_epoch` (`id`, `value`) VALUES (0, 0);
--> statement-breakpoint
CREATE TRIGGER `nimbus_session_epoch_session_update` AFTER UPDATE ON `session` BEGIN UPDATE `nimbus_session_epoch` SET `value` = `value` + 1; END;
--> statement-breakpoint
CREATE TRIGGER `nimbus_session_epoch_session_delete` AFTER DELETE ON `session` BEGIN UPDATE `nimbus_session_epoch` SET `value` = `value` + 1; END;
--> statement-breakpoint
CREATE TRIGGER `nimbus_session_epoch_user_update` AFTER UPDATE ON `user` BEGIN UPDATE `nimbus_session_epoch` SET `value` = `value` + 1; END;
--> statement-breakpoint
CREATE TRIGGER `nimbus_session_epoch_user_delete` AFTER DELETE ON `user` BEGIN UPDATE `nimbus_session_epoch` SET `value` = `value` + 1; END;
