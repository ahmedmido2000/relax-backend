-- Management (2026-12-17): the admin decides whether customers may pick their specialist when booking (no fee).
CREATE TABLE "booking_settings" (
  "id" TEXT NOT NULL,
  "allow_staff_choice" BOOLEAN NOT NULL DEFAULT false,
  "updated_by_user_id" TEXT,
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "booking_settings_pkey" PRIMARY KEY ("id")
);
INSERT INTO "booking_settings" ("id") VALUES ('default') ON CONFLICT DO NOTHING;
