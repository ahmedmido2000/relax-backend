-- Management (2026-12-17): turn each customer notification on or off and edit its text from the dashboard.
-- No row = the built-in text, enabled. Text columns null = the built-in text for that part.
CREATE TABLE "notification_templates" (
  "key" VARCHAR(40) NOT NULL,
  "enabled" BOOLEAN NOT NULL DEFAULT true,
  "title_ar" TEXT,
  "body_ar" TEXT,
  "title_en" TEXT,
  "body_en" TEXT,
  "reminder_minutes" INTEGER,
  "updated_by_user_id" TEXT,
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "notification_templates_pkey" PRIMARY KEY ("key")
);
