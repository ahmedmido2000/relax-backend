import { Injectable } from '@nestjs/common';
import type { Interval } from '../availability/availability-engine.js';
import type { StaffBusySource } from '../availability/availability.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { addDays, endMinutes, fromDbDate, toDbDate, toMinutes } from '../staff/staff-rules.js';
import { ACTIVE_BOOKING_STATUSES } from './booking-rules.js';

/** P4: staff busy time from active (PENDING/CONFIRMED) bookings, consumed by P3 availability. */
@Injectable()
export class PrismaBookingsBusySource implements StaffBusySource {
  constructor(private readonly prisma: PrismaService) {}

  async busyIntervals(staffIds: string[], date: string, excludeBookingId?: string): Promise<Map<string, Interval[]>> {
    const rows = await this.prisma.booking.findMany({
      where: {
        staffId: { in: staffIds }, date: { in: [-1, 0, 1].map((d) => toDbDate(addDays(date, d))) }, status: { in: [...ACTIVE_BOOKING_STATUSES] },
        ...(excludeBookingId ? { id: { not: excludeBookingId } } : {}),
      },
      select: { staffId: true, date: true, startTime: true, endTime: true },
    });
    const map = new Map<string, Interval[]>();
    for (const r of rows) {
      const by = Math.round((r.date.getTime() - toDbDate(date).getTime()) / 60_000);
      const interval = { start: by + toMinutes(r.startTime), end: by + endMinutes(r.startTime, r.endTime) };
      // The day before only matters when the visit runs past midnight.
      if (interval.end > 0) map.set(r.staffId, [...(map.get(r.staffId) ?? []), interval]);
    }
    return map;
  }
}
