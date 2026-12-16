-- English versions of the specialist profile and automatic offer names (optional; Arabic is the fallback).
ALTER TABLE "staff" ADD COLUMN "specialty_en" TEXT;
ALTER TABLE "staff" ADD COLUMN "bio_en" TEXT;
ALTER TABLE "automatic_discounts" ADD COLUMN "name_en" TEXT;
