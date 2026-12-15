CREATE TABLE `oauth_client_tool_policy` (
	`client_id` text PRIMARY KEY NOT NULL,
	`allowed` text NOT NULL,
	FOREIGN KEY (`client_id`) REFERENCES `oauth_client`(`client_id`) ON UPDATE no action ON DELETE cascade
);
