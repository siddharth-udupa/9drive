ALTER TABLE "upload_sessions"
    ADD COLUMN "client_request_id" UUID,
    ADD COLUMN "request_fingerprint" VARCHAR(64),
    ADD COLUMN "expected_provider_file_id" VARCHAR(191),
    ADD COLUMN "provider_parent_id" VARCHAR(191),
    ADD COLUMN "google_session_uri_encrypted" TEXT,
    ADD COLUMN "provider_expires_at" TIMESTAMP(3),
    ADD COLUMN "reservation_expires_at" TIMESTAMP(3),
    ADD COLUMN "transport" VARCHAR(16),
    ADD COLUMN "writer_id" UUID,
    ADD COLUMN "writer_expires_at" TIMESTAMP(3),
    ADD COLUMN "operation_id" UUID,
    ADD COLUMN "operation_expires_at" TIMESTAMP(3),
    ADD COLUMN "cleanup_after" TIMESTAMP(3),
    ADD COLUMN "completed_file_id" TEXT;

CREATE UNIQUE INDEX "upload_sessions_user_id_client_request_id_key" ON "upload_sessions"("user_id", "client_request_id");
CREATE UNIQUE INDEX "upload_sessions_expected_provider_file_id_key" ON "upload_sessions"("expected_provider_file_id");
CREATE UNIQUE INDEX "upload_sessions_completed_file_id_key" ON "upload_sessions"("completed_file_id");
CREATE INDEX "upload_sessions_user_id_status_reservation_expires_at_idx" ON "upload_sessions"("user_id", "status", "reservation_expires_at");
CREATE INDEX "upload_sessions_status_cleanup_after_idx" ON "upload_sessions"("status", "cleanup_after");

ALTER TABLE "upload_sessions" ADD CONSTRAINT "upload_sessions_completed_file_id_fkey"
    FOREIGN KEY ("completed_file_id") REFERENCES "files"("id") ON DELETE SET NULL ON UPDATE CASCADE;
