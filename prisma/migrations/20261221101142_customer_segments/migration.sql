-- CreateTable
CREATE TABLE "customer_segment_settings" (
    "id" TEXT NOT NULL,
    "at_risk_days" INTEGER NOT NULL DEFAULT 90,
    "lost_days" INTEGER NOT NULL DEFAULT 180,
    "new_days" INTEGER NOT NULL DEFAULT 30,
    "vip_top_percent" INTEGER NOT NULL DEFAULT 10,
    "updated_by_user_id" TEXT,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "customer_segment_settings_pkey" PRIMARY KEY ("id")
);
