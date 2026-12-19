-- Conversation on a contact message / complaint: admin replies and the customer's follow-ups, oldest first.
CREATE TABLE "contact_message_replies" (
  "id" TEXT NOT NULL,
  "message_id" TEXT NOT NULL,
  "author_role" TEXT NOT NULL,
  "author_user_id" TEXT,
  "body" TEXT NOT NULL,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "contact_message_replies_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "contact_message_replies_author_role_check" CHECK ("author_role" IN ('ADMIN', 'CUSTOMER'))
);
CREATE INDEX "contact_message_replies_message_id_created_at_idx" ON "contact_message_replies"("message_id", "created_at");
ALTER TABLE "contact_message_replies" ADD CONSTRAINT "contact_message_replies_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "contact_messages"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- Keep earlier single replies as the first entry of their thread.
INSERT INTO "contact_message_replies" ("id", "message_id", "author_role", "body", "created_at")
SELECT 'mig_' || "id", "id", 'ADMIN', "reply", COALESCE("replied_at", "updated_at") FROM "contact_messages" WHERE "reply" IS NOT NULL;
