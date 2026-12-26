-- Bookings with nothing to pay count as paid (new ones are created that way).
UPDATE "bookings" SET "payment_status" = 'PAID'
WHERE "total_payable" <= 0 AND "payment_status" = 'UNPAID' AND "status" NOT IN ('CANCELLED', 'NO_SHOW');
