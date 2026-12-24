-- A shift may end after midnight (16:00-01:00): an end at or before the start means the next day.
ALTER TABLE "staff_weekly_shifts" DROP CONSTRAINT "staff_weekly_shifts_time_order";
ALTER TABLE "staff_weekly_shifts" ADD CONSTRAINT "staff_weekly_shifts_time_order" CHECK ("start_time" <> "end_time");
ALTER TABLE "branch_hours" DROP CONSTRAINT "branch_hours_time_order";
ALTER TABLE "branch_hours" ADD CONSTRAINT "branch_hours_time_order" CHECK ("start_time" <> "end_time");

-- Hours entered as two parts because of the old rule (16:00-24:00, then 00:00-01:00 on the next weekday) become one shift.
WITH pairs AS (
  SELECT a."id" AS evening_id, b."id" AS tail_id, b."end_time" AS end_time
  FROM "staff_weekly_shifts" a
  JOIN "staff_weekly_shifts" b ON b."staff_id" = a."staff_id" AND b."weekday" = (a."weekday" + 1) % 7
  WHERE a."end_time" = '24:00' AND b."start_time" = '00:00' AND b."end_time" <= '06:00' AND a."start_time" > b."end_time"
), merged AS (
  UPDATE "staff_weekly_shifts" s SET "end_time" = p.end_time FROM pairs p WHERE s."id" = p.evening_id RETURNING s."id"
)
DELETE FROM "staff_weekly_shifts" s USING pairs p WHERE s."id" = p.tail_id;
