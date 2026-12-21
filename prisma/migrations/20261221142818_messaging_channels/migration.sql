-- AlterTable
ALTER TABLE "notification_templates" ADD COLUMN     "sms_enabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "whatsapp_cloud_enabled" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "message_logs" (
    "id" TEXT NOT NULL,
    "channel" VARCHAR(20) NOT NULL,
    "kind" VARCHAR(40) NOT NULL,
    "user_id" TEXT,
    "campaign_id" TEXT,
    "to_masked" VARCHAR(20) NOT NULL,
    "status" VARCHAR(20) NOT NULL,
    "error" VARCHAR(200),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "message_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "message_logs_created_at_idx" ON "message_logs"("created_at");

-- CreateIndex
CREATE INDEX "message_logs_campaign_id_idx" ON "message_logs"("campaign_id");
