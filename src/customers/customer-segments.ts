/** Customer segments: pure rules (no database), so they can be tested and explained. */

export const SEGMENTS = ['VIP', 'NEW', 'ACTIVE', 'AT_RISK', 'LOST', 'NEVER'] as const;
export type Segment = (typeof SEGMENTS)[number];

export interface SegmentSettings {
  atRiskDays: number;
  lostDays: number;
  newDays: number;
  vipTopPercent: number;
}
export const DEFAULT_SEGMENT_SETTINGS: SegmentSettings = { atRiskDays: 90, lostDays: 180, newDays: 30, vipTopPercent: 10 };

/** One customer's history: completed visits and what she paid (net of refunds). */
export interface CustomerStats {
  completedVisits: number;
  firstVisitAt: Date | null;
  lastVisitAt: Date | null;
  /** SAR, paid minus refunded. */
  spent: number;
}

const DAY = 86_400_000;

/**
 * Smallest total paid that makes a customer VIP: the top `percent` of paying customers (at least one customer when
 * anyone has paid). Infinity when nobody has paid.
 */
export function vipThreshold(spends: number[], percent: number): number {
  const paying = spends.filter((s) => s > 0).sort((a, b) => b - a);
  if (paying.length === 0 || percent <= 0) return Infinity;
  const n = Math.max(1, Math.floor((paying.length * percent) / 100));
  return paying[n - 1]!;
}

/**
 * One segment per customer, checked in this order:
 * NEVER (no completed visit) -> LOST (last visit older than lostDays) -> AT_RISK (older than atRiskDays)
 * -> VIP (top spenders, still visiting) -> NEW (first visit within newDays) -> ACTIVE.
 */
export function segmentOf(s: CustomerStats, settings: SegmentSettings, vipMin: number, now: Date): Segment {
  if (s.completedVisits === 0 || !s.lastVisitAt) return 'NEVER';
  const sinceLast = (now.getTime() - s.lastVisitAt.getTime()) / DAY;
  if (sinceLast > settings.lostDays) return 'LOST';
  if (sinceLast > settings.atRiskDays) return 'AT_RISK';
  if (s.spent > 0 && s.spent >= vipMin) return 'VIP';
  if (s.firstVisitAt && (now.getTime() - s.firstVisitAt.getTime()) / DAY <= settings.newDays) return 'NEW';
  return 'ACTIVE';
}
