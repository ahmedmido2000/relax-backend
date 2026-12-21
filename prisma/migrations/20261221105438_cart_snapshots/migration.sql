-- CreateTable
CREATE TABLE "cart_snapshots" (
    "user_id" TEXT NOT NULL,
    "items" JSONB NOT NULL,
    "item_count" INTEGER NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    "contacted_at" TIMESTAMPTZ(3),

    CONSTRAINT "cart_snapshots_pkey" PRIMARY KEY ("user_id")
);

-- CreateIndex
CREATE INDEX "cart_snapshots_updated_at_idx" ON "cart_snapshots"("updated_at");

-- AddForeignKey
ALTER TABLE "cart_snapshots" ADD CONSTRAINT "cart_snapshots_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
