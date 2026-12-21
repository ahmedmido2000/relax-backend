-- AlterTable
ALTER TABLE "automatic_discounts" ADD COLUMN     "from_time" VARCHAR(5),
ADD COLUMN     "service_ids" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "to_time" VARCHAR(5),
ADD COLUMN     "weekdays" INTEGER[] DEFAULT ARRAY[]::INTEGER[];
