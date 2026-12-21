-- AlterEnum
ALTER TYPE "LoyaltyTransactionType" ADD VALUE 'EXPIRED';

-- AlterTable
ALTER TABLE "loyalty_settings" ADD COLUMN     "expiry_months" INTEGER,
ADD COLUMN     "max_redeem_percent" INTEGER;
