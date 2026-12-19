CREATE TABLE `Workflow Settings` (
	`owner_id` text PRIMARY KEY NOT NULL,
	`filters` text NOT NULL,
	`created_dates_enabled` integer NOT NULL,
	`merge_enabled` integer NOT NULL
);
