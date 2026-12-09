ALTER TABLE `outbound_jobs` ADD COLUMN `resend_response_id` varchar(191);
--> statement-breakpoint
CREATE UNIQUE INDEX `outbound_jobs_resend_response_id` ON `outbound_jobs` (`resend_response_id`);
