-- WhatsApp Lite: per-event switch for the WhatsApp channel (in-app and email keep the existing "enabled" switch).
ALTER TABLE "notification_templates" ADD COLUMN "whatsapp_enabled" BOOLEAN NOT NULL DEFAULT true;
