-- Admin reply to a contact message / complaint (shown to the sender in her account and emailed).
ALTER TABLE "contact_messages" ADD COLUMN "reply" TEXT;
ALTER TABLE "contact_messages" ADD COLUMN "replied_at" TIMESTAMPTZ(3);
