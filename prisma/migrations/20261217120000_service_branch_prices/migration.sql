-- Management (2026-12-17): a service may cost differently per branch. No row = the service's own price.
CREATE TABLE "service_branch_prices" (
  "service_id" TEXT NOT NULL,
  "branch_id" TEXT NOT NULL,
  "price" DECIMAL(12,2) NOT NULL,
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "service_branch_prices_pkey" PRIMARY KEY ("service_id", "branch_id"),
  CONSTRAINT "service_branch_prices_price_check" CHECK ("price" >= 0)
);
CREATE INDEX "service_branch_prices_branch_id_idx" ON "service_branch_prices"("branch_id");
ALTER TABLE "service_branch_prices" ADD CONSTRAINT "service_branch_prices_service_id_fkey" FOREIGN KEY ("service_id") REFERENCES "services"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "service_branch_prices" ADD CONSTRAINT "service_branch_prices_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;
