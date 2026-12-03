-- REPLACE, and INSERT OR REPLACE or an upsert that takes that path, removes the row it replaces without firing delete triggers, so inserts bump the session epoch too. A sign-in then also ends answers other servers remember, which only costs them one lookup.
CREATE TRIGGER `nimbus_session_epoch_session_insert` AFTER INSERT ON `session` BEGIN UPDATE `nimbus_session_epoch` SET `value` = `value` + 1; END;
--> statement-breakpoint
CREATE TRIGGER `nimbus_session_epoch_user_insert` AFTER INSERT ON `user` BEGIN UPDATE `nimbus_session_epoch` SET `value` = `value` + 1; END;
