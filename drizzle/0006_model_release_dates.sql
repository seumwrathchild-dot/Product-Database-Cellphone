CREATE TABLE `Model Release Dates` (
	`owner_id` text NOT NULL,
	`model_key` text NOT NULL,
	`model` text NOT NULL,
	`release_date` text,
	PRIMARY KEY(`owner_id`, `model_key`)
);
