-- AlterTable
ALTER TABLE "bookings" ADD COLUMN     "gift" JSONB,
ADD COLUMN     "preferred_payment_method" VARCHAR(20);
