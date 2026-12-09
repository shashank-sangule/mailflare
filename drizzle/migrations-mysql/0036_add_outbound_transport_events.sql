CREATE TABLE `outbound_transport_events` (
	`id` varchar(191) NOT NULL,
	`svix_id` varchar(191),
	`resend_email_id` varchar(191) NOT NULL,
	`mailbox_id` varchar(191),
	`message_id` varchar(191),
	`event_type` longtext NOT NULL,
	`recipient` longtext,
	`detail` longtext,
	`payload_sha256` longtext NOT NULL,
	`occurred_at` bigint NOT NULL,
	`created_at` bigint NOT NULL,
	CONSTRAINT `outbound_transport_events_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE INDEX `outbound_transport_events_resend_idx` ON `outbound_transport_events` (`resend_email_id`,`occurred_at`);
--> statement-breakpoint
CREATE INDEX `outbound_transport_events_message_idx` ON `outbound_transport_events` (`message_id`,`occurred_at`);
--> statement-breakpoint
CREATE INDEX `outbound_transport_events_mailbox_idx` ON `outbound_transport_events` (`mailbox_id`,`occurred_at`);
--> statement-breakpoint
CREATE INDEX `outbound_transport_events_svix_idx` ON `outbound_transport_events` (`svix_id`);
