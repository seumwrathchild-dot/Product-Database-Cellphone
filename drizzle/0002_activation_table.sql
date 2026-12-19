CREATE TABLE `Activation Table` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`owner_id` text NOT NULL,
	`source_hash` text NOT NULL,
	`source_path` text NOT NULL,
	`source_row` integer NOT NULL,
	`imported_at` text NOT NULL,
	`barcode_1` text,
	`barcode_2` text,
	`model` text,
	`color` text,
	`phone_number` text,
	`registration_date` text,
	`warranty_months` text,
	`validity_date` text,
	`warranty` text,
	`orders` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `activation_file_row` ON `Activation Table` (`owner_id`,`source_hash`,`source_row`);--> statement-breakpoint
CREATE INDEX `activation_latest` ON `Activation Table` (`owner_id`,`id`);--> statement-breakpoint
CREATE INDEX `activation_match_ids` ON `Activation Table` (`owner_id`,`barcode_1`,`barcode_2`);