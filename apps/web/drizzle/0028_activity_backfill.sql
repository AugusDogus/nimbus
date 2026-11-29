CREATE TABLE `nimbus_activity_backfill` (
	`id` integer PRIMARY KEY NOT NULL,
	`cutoff` integer NOT NULL,
	`id_offset` integer NOT NULL,
	`next_audit_id` integer DEFAULT 0 NOT NULL,
	`finished_at` integer,
	CONSTRAINT "nimbus_activity_backfill_single_row" CHECK(id = 0)
);
