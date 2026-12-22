-- AlterTable
ALTER TABLE "payment_links" ADD COLUMN     "order_id" TEXT;

-- CreateIndex
CREATE INDEX "payment_links_order_id_status_idx" ON "payment_links"("order_id", "status");
