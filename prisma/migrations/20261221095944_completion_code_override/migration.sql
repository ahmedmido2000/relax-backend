-- AlterTable
ALTER TABLE "booking_settings" ADD COLUMN     "require_completion_code" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "bookings" ADD COLUMN     "availability_overridden" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "completion_code" VARCHAR(4);
