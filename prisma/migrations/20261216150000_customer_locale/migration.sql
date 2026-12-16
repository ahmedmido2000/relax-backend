-- Customer language for emails and notifications; English copy of in-app notifications.
ALTER TABLE "users" ADD COLUMN "locale" VARCHAR(2) NOT NULL DEFAULT 'ar';
ALTER TABLE "notifications" ADD COLUMN "title_en" TEXT, ADD COLUMN "body_en" TEXT;
