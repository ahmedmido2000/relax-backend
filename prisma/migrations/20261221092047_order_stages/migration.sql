-- AlterTable
ALTER TABLE "bookings" ADD COLUMN     "stage_id" TEXT;

-- CreateTable
CREATE TABLE "order_stages" (
    "id" TEXT NOT NULL,
    "name_ar" TEXT NOT NULL,
    "color" TEXT NOT NULL DEFAULT 'gray',
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "is_start" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "order_stages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "booking_stage_changes" (
    "id" TEXT NOT NULL,
    "booking_id" TEXT NOT NULL,
    "from_stage_id" TEXT,
    "from_name_ar" TEXT,
    "to_stage_id" TEXT,
    "to_name_ar" TEXT,
    "actor_user_id" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "booking_stage_changes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "booking_stage_changes_booking_id_created_at_idx" ON "booking_stage_changes"("booking_id", "created_at");

-- AddForeignKey
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_stage_id_fkey" FOREIGN KEY ("stage_id") REFERENCES "order_stages"("id") ON DELETE SET NULL ON UPDATE CASCADE;
