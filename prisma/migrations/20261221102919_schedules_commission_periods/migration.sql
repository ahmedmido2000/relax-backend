-- AlterTable
ALTER TABLE "commissions" ADD COLUMN     "period_id" TEXT,
ADD COLUMN     "rate_source" VARCHAR(10) NOT NULL DEFAULT 'STAFF';

-- AlterTable
ALTER TABLE "services" ADD COLUMN     "commission_rate" DECIMAL(5,2);

-- AlterTable
ALTER TABLE "staff" ADD COLUMN     "work_schedule_id" TEXT;

-- CreateTable
CREATE TABLE "work_schedules" (
    "id" TEXT NOT NULL,
    "name_ar" TEXT NOT NULL,
    "shifts" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "work_schedules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "commission_periods" (
    "id" TEXT NOT NULL,
    "start_date" DATE NOT NULL,
    "end_date" DATE NOT NULL,
    "totals" JSONB NOT NULL,
    "closed_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closed_by_user_id" TEXT NOT NULL,

    CONSTRAINT "commission_periods_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "commission_adjustments" (
    "id" TEXT NOT NULL,
    "staff_id" TEXT NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "reason" TEXT NOT NULL,
    "booking_id" TEXT,
    "period_id" TEXT,
    "created_by_user_id" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "commission_adjustments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "commission_periods_start_date_end_date_idx" ON "commission_periods"("start_date", "end_date");

-- CreateIndex
CREATE INDEX "commission_adjustments_staff_id_created_at_idx" ON "commission_adjustments"("staff_id", "created_at");

-- AddForeignKey
ALTER TABLE "staff" ADD CONSTRAINT "staff_work_schedule_id_fkey" FOREIGN KEY ("work_schedule_id") REFERENCES "work_schedules"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "commissions" ADD CONSTRAINT "commissions_period_id_fkey" FOREIGN KEY ("period_id") REFERENCES "commission_periods"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "commission_adjustments" ADD CONSTRAINT "commission_adjustments_staff_id_fkey" FOREIGN KEY ("staff_id") REFERENCES "staff"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "commission_adjustments" ADD CONSTRAINT "commission_adjustments_period_id_fkey" FOREIGN KEY ("period_id") REFERENCES "commission_periods"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
