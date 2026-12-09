CREATE TABLE `outbound_transport_events` (
	`id` text PRIMARY KEY NOT NULL,
	`svix_id` text,
	`resend_email_id` text NOT NULL,
	`mailbox_id` text,
	`message_id` text,
	`event_type` text NOT NULL,
	`recipient` text,
	`detail` text,
	`payload_sha256` text NOT NULL,
	`occurred_at` integer NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `outbound_transport_events_resend_idx` ON `outbound_transport_events` (`resend_email_id`,`occurred_at`);
--> statement-breakpoint
CREATE INDEX `outbound_transport_events_message_idx` ON `outbound_transport_events` (`message_id`,`occurred_at`);
--> statement-breakpoint
CREATE INDEX `outbound_transport_events_mailbox_idx` ON `outbound_transport_events` (`mailbox_id`,`occurred_at`);
--> statement-breakpoint
CREATE INDEX `outbound_transport_events_svix_idx` ON `outbound_transport_events` (`svix_id`);
