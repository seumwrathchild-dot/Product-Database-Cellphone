ALTER TABLE `Repair Table` ADD `replacement_id` integer;--> statement-breakpoint
CREATE UNIQUE INDEX `repair_replacement_row` ON `Repair Table` (`owner_id`,`replacement_id`);