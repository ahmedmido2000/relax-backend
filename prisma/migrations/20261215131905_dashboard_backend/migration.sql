-- CreateEnum
CREATE TYPE "BookingSource" AS ENUM ('WEBSITE', 'DASHBOARD', 'PHONE', 'WHATSAPP', 'INSTAGRAM');

-- CreateEnum
CREATE TYPE "ContactMessageKind" AS ENUM ('INQUIRY', 'COMPLAINT');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "BookingStatus" ADD VALUE 'ON_THE_WAY';
ALTER TYPE "BookingStatus" ADD VALUE 'IN_PROGRESS';

-- AlterTable
ALTER TABLE "bookings" ADD COLUMN     "created_by_user_id" TEXT,
ADD COLUMN     "source" "BookingSource" NOT NULL DEFAULT 'WEBSITE';

-- AlterTable
ALTER TABLE "branches" ADD COLUMN     "max_daily_bookings" INTEGER;

-- AlterTable
ALTER TABLE "contact_messages" ADD COLUMN     "booking_id" TEXT,
ADD COLUMN     "kind" "ContactMessageKind" NOT NULL DEFAULT 'INQUIRY';

-- AlterTable
ALTER TABLE "reviews" ADD COLUMN     "staff_id" TEXT;

-- AlterTable
ALTER TABLE "staff" ADD COLUMN     "max_daily_bookings" INTEGER;

-- CreateTable
CREATE TABLE "customer_notes" (
    "id" TEXT NOT NULL,
    "customer_id" TEXT NOT NULL,
    "author_user_id" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "customer_notes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "customer_notes_customer_id_created_at_idx" ON "customer_notes"("customer_id", "created_at");

-- CreateIndex
CREATE INDEX "bookings_source_created_at_idx" ON "bookings"("source", "created_at");

-- CreateIndex
CREATE INDEX "contact_messages_kind_status_idx" ON "contact_messages"("kind", "status");

-- CreateIndex
CREATE INDEX "reviews_staff_id_status_idx" ON "reviews"("staff_id", "status");

-- AddForeignKey
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_staff_id_fkey" FOREIGN KEY ("staff_id") REFERENCES "staff"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_notes" ADD CONSTRAINT "customer_notes_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_notes" ADD CONSTRAINT "customer_notes_author_user_id_fkey" FOREIGN KEY ("author_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Existing reviews take the specialist of their booking.
UPDATE "reviews" r SET "staff_id" = b."staff_id" FROM "bookings" b WHERE b."id" = r."booking_id" AND r."staff_id" IS NULL;

ALTER TABLE "staff" ADD CONSTRAINT "staff_max_daily_bookings_positive" CHECK ("max_daily_bookings" IS NULL OR "max_daily_bookings" > 0);
ALTER TABLE "branches" ADD CONSTRAINT "branches_max_daily_bookings_positive" CHECK ("max_daily_bookings" IS NULL OR "max_daily_bookings" > 0);
