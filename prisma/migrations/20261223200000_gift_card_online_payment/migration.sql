-- AlterTable
ALTER TABLE "gift_card_orders" ADD COLUMN     "paid_at" TIMESTAMPTZ(3),
ADD COLUMN     "paid_method" TEXT;

-- AlterTable
ALTER TABLE "payment_links" ADD COLUMN     "gift_card_order_id" TEXT,
ALTER COLUMN "booking_id" DROP NOT NULL,
ALTER COLUMN "created_by_user_id" DROP NOT NULL;

-- CreateIndex
CREATE INDEX "payment_links_gift_card_order_id_status_idx" ON "payment_links"("gift_card_order_id", "status");
