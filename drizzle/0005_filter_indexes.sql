CREATE INDEX `activation_model_latest` ON `Activation Table` (`owner_id`,model COLLATE NOCASE,`id`);--> statement-breakpoint
CREATE INDEX `activation_order_latest` ON `Activation Table` (`owner_id`,orders COLLATE NOCASE,`id`);--> statement-breakpoint
CREATE INDEX `repair_model_latest` ON `Repair Table` (`owner_id`,model COLLATE NOCASE,`id`);