CREATE TABLE `hub_member` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text,
	`name` text NOT NULL,
	`email` text NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`tools` text DEFAULT '[]' NOT NULL,
	`instructions` text DEFAULT '' NOT NULL,
	`invite_hash` text,
	`invite_expires` integer,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE UNIQUE INDEX `hub_member_user_id_unique` ON `hub_member` (`user_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `hub_member_email_unique` ON `hub_member` (`email`);--> statement-breakpoint
CREATE UNIQUE INDEX `hub_member_invite_hash_unique` ON `hub_member` (`invite_hash`);