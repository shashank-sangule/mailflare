ALTER TABLE outbound_jobs ADD COLUMN resend_response_id TEXT;
CREATE UNIQUE INDEX outbound_jobs_resend_response_id
    ON outbound_jobs(resend_response_id) WHERE resend_response_id IS NOT NULL;
