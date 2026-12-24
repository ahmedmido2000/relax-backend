-- CreateEnum
CREATE TYPE "GatewayRefundStatus" AS ENUM ('PENDING', 'SUCCEEDED', 'FAILED', 'TO_WALLET');

-- CreateTable
CREATE TABLE "gateway_refunds" (
    "id" TEXT NOT NULL,
    "booking_id" TEXT NOT NULL,
    "payment_id" TEXT NOT NULL,
    "customer_id" TEXT NOT NULL,
    "method" VARCHAR(10) NOT NULL,
    "charge_id" TEXT NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "status" "GatewayRefundStatus" NOT NULL DEFAULT 'PENDING',
    "provider_refund_id" TEXT,
    "round" INTEGER NOT NULL DEFAULT 1,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_error" VARCHAR(300),
    "created_by_user_id" TEXT,
    "completed_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "gateway_refunds_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "gateway_refunds_amount_positive" CHECK ("amount" > 0)
);

-- CreateIndex
CREATE UNIQUE INDEX "gateway_refunds_payment_id_key" ON "gateway_refunds"("payment_id");

-- CreateIndex
CREATE UNIQUE INDEX "gateway_refunds_provider_refund_id_key" ON "gateway_refunds"("provider_refund_id");

-- CreateIndex
CREATE INDEX "gateway_refunds_booking_id_idx" ON "gateway_refunds"("booking_id");

-- CreateIndex
CREATE INDEX "gateway_refunds_status_next_attempt_at_idx" ON "gateway_refunds"("status", "next_attempt_at");

-- CreateIndex
CREATE INDEX "gateway_refunds_created_at_idx" ON "gateway_refunds"("created_at");

-- AddForeignKey
ALTER TABLE "gateway_refunds" ADD CONSTRAINT "gateway_refunds_booking_id_fkey" FOREIGN KEY ("booking_id") REFERENCES "bookings"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "gateway_refunds" ADD CONSTRAINT "gateway_refunds_payment_id_fkey" FOREIGN KEY ("payment_id") REFERENCES "payments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
