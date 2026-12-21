-- AlterEnum
ALTER TYPE "PaymentMethod" ADD VALUE 'SESSION_PACK';

-- CreateTable
CREATE TABLE "session_plans" (
    "id" TEXT NOT NULL,
    "name_ar" TEXT NOT NULL,
    "service_id" TEXT NOT NULL,
    "sessions" INTEGER NOT NULL,
    "price" DECIMAL(12,2) NOT NULL,
    "validity_days" INTEGER NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "session_plans_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "session_packs" (
    "id" TEXT NOT NULL,
    "customer_id" TEXT NOT NULL,
    "plan_id" TEXT NOT NULL,
    "service_id" TEXT NOT NULL,
    "name_ar" TEXT NOT NULL,
    "sessions_total" INTEGER NOT NULL,
    "sessions_used" INTEGER NOT NULL DEFAULT 0,
    "price" DECIMAL(12,2) NOT NULL,
    "paid_method" "PaymentMethod" NOT NULL,
    "reference" TEXT,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "sold_by_user_id" TEXT NOT NULL,
    "cancelled_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "session_packs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "session_pack_uses" (
    "id" TEXT NOT NULL,
    "pack_id" TEXT NOT NULL,
    "booking_id" TEXT NOT NULL,
    "payment_id" TEXT NOT NULL,
    "reversed_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "session_pack_uses_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "session_packs_customer_id_idx" ON "session_packs"("customer_id");

-- CreateIndex
CREATE UNIQUE INDEX "session_pack_uses_payment_id_key" ON "session_pack_uses"("payment_id");

-- CreateIndex
CREATE INDEX "session_pack_uses_booking_id_idx" ON "session_pack_uses"("booking_id");

-- AddForeignKey
ALTER TABLE "session_plans" ADD CONSTRAINT "session_plans_service_id_fkey" FOREIGN KEY ("service_id") REFERENCES "services"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "session_packs" ADD CONSTRAINT "session_packs_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "session_packs" ADD CONSTRAINT "session_packs_plan_id_fkey" FOREIGN KEY ("plan_id") REFERENCES "session_plans"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "session_pack_uses" ADD CONSTRAINT "session_pack_uses_pack_id_fkey" FOREIGN KEY ("pack_id") REFERENCES "session_packs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
