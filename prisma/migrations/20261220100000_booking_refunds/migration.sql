-- Refund of a cancelled booking into the customer's wallet (paid minus the cancellation fee).
ALTER TYPE "WalletTransactionType" ADD VALUE 'CREDIT_REFUND';

ALTER TABLE "wallet_transactions" ADD COLUMN "booking_id" TEXT;
CREATE UNIQUE INDEX "wallet_transactions_booking_id_key" ON "wallet_transactions"("booking_id");
ALTER TABLE "wallet_transactions" ADD CONSTRAINT "wallet_transactions_booking_id_fkey" FOREIGN KEY ("booking_id") REFERENCES "bookings"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "bookings" ADD COLUMN "refunded_amount" DECIMAL(12,2);
