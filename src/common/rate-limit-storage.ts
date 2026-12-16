import { createHash } from 'node:crypto';
import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import { ThrottlerStorageService, type ThrottlerStorage } from '@nestjs/throttler';
import type { ThrottlerStorageRecord } from '@nestjs/throttler/dist/throttler-storage-record.interface.js';
import { PrismaService } from '../prisma/prisma.service.js';

/** Throttlers whose counters must be shared by every API instance (security limits). */
export const SHARED_THROTTLERS: ReadonlySet<string> = new Set(['login', 'giftCard', 'publicForm']);

interface Row {
  hits: number;
  expires_at: Date;
  blocked_until: Date | null;
}

/**
 * Rate-limit storage for serverless hosting, where each function instance has its own memory.
 * - The strict throttlers (sign-in / password attempts, gift card redemption) count in Postgres with one atomic
 *   upsert, so an attacker cannot spread attempts across instances. Keys are hashed (no raw email or IP stored).
 * - The general per-minute limiter stays in memory: it only dampens floods and must not add a database write to
 *   every request.
 */
@Injectable()
export class HybridThrottlerStorage implements ThrottlerStorage, OnModuleDestroy {
  private readonly memory = new ThrottlerStorageService();

  constructor(private readonly prisma: PrismaService) {}

  onModuleDestroy(): void {
    this.memory.onApplicationShutdown();
  }

  increment(key: string, ttl: number, limit: number, blockDuration: number, throttlerName: string): Promise<ThrottlerStorageRecord> {
    if (!SHARED_THROTTLERS.has(throttlerName)) return this.memory.increment(key, ttl, limit, blockDuration, throttlerName);
    return this.incrementShared(key, ttl, limit, blockDuration, throttlerName);
  }

  private async incrementShared(key: string, ttl: number, limit: number, blockDuration: number, throttlerName: string): Promise<ThrottlerStorageRecord> {
    const hashed = createHash('sha256').update(`${throttlerName}|${key}`).digest('hex');
    // One statement: a window that has expired restarts at 1; going over the limit starts a block, an active block
    // is kept until it ends.
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `INSERT INTO rate_limit_hits AS r (key, hits, expires_at, blocked_until)
       VALUES ($1, 1, now() + ($2 || ' milliseconds')::interval, CASE WHEN 1 > $3 THEN now() + ($4 || ' milliseconds')::interval END)
       ON CONFLICT (key) DO UPDATE SET
         hits = CASE WHEN r.expires_at <= now() THEN 1 ELSE r.hits + 1 END,
         expires_at = CASE WHEN r.expires_at <= now() THEN now() + ($2 || ' milliseconds')::interval ELSE r.expires_at END,
         blocked_until = CASE
           WHEN r.blocked_until > now() THEN r.blocked_until
           WHEN (CASE WHEN r.expires_at <= now() THEN 1 ELSE r.hits + 1 END) > $3 THEN now() + ($4 || ' milliseconds')::interval
           ELSE NULL END
       RETURNING hits, expires_at, blocked_until`,
      hashed,
      String(ttl),
      limit,
      String(blockDuration),
    );
    const row = rows[0]!;
    if (Math.random() < 0.01) void this.cleanup();
    const now = Date.now();
    const blockedMs = row.blocked_until ? row.blocked_until.getTime() - now : 0;
    return {
      totalHits: row.hits,
      timeToExpire: Math.max(0, Math.ceil((row.expires_at.getTime() - now) / 1000)),
      isBlocked: blockedMs > 0,
      timeToBlockExpire: Math.max(0, Math.ceil(blockedMs / 1000)),
    };
  }

  /** Occasional housekeeping: drop windows that ended over an hour ago and are not blocked. */
  private async cleanup(): Promise<void> {
    await this.prisma
      .$executeRawUnsafe(`DELETE FROM rate_limit_hits WHERE expires_at < now() - interval '1 hour' AND (blocked_until IS NULL OR blocked_until < now())`)
      .catch(() => undefined);
  }
}
