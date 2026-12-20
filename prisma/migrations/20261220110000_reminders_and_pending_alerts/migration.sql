-- Day-before reminder and the "still unconfirmed" alert to admins, each sent once per booking.
ALTER TABLE "bookings" ADD COLUMN "day_reminder_sent_at" TIMESTAMPTZ(3);
ALTER TABLE "bookings" ADD COLUMN "pending_alert_sent_at" TIMESTAMPTZ(3);
