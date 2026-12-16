-- Specialist notifications are also emailed; email_sent_at marks the ones already handed to the mail provider.
ALTER TABLE "notifications" ADD COLUMN "email_sent_at" TIMESTAMPTZ(3);
-- Existing notifications are history: never email them.
UPDATE "notifications" SET "email_sent_at" = "created_at";
CREATE INDEX "notifications_email_sent_at_idx" ON "notifications" ("email_sent_at") WHERE "email_sent_at" IS NULL;
