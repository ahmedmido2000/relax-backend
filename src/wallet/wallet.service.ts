import { HttpStatus, Injectable } from '@nestjs/common';
import type { AuthUser } from '../auth/auth.decorators.js';
import { AuditService } from '../audit/audit.service.js';
import { AppException } from '../common/app.exception.js';
import { ErrorCode } from '../common/error-codes.js';
import { moneyFromApi, moneyToApi } from '../common/money.js';
import type { WalletTransaction } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { lockCustomer, walletBalance } from './ledgers.js';

export const WALLET_RECENT_ENTRIES = 20;

export interface WalletEntryDto {
  id: string;
  /** CREDIT_ADMIN (+, manual credit), DEBIT_PAYMENT (-, WALLET payment), CREDIT_GIFT_CARD (+, F7 redeemed card) or CREDIT_REFUND (+, cancelled booking). */
  type: 'CREDIT_ADMIN' | 'DEBIT_PAYMENT' | 'CREDIT_GIFT_CARD' | 'CREDIT_REFUND';
  /** SAR, signed. */
  amount: number;
  paymentId: string | null;
  reason: string | null;
  createdAt: string;
}
export interface WalletSummaryDto {
  /** Sum of the ledger (SAR); never a stored counter. */
  balance: number;
  /** Newest first, at most 20. */
  entries: WalletEntryDto[];
}

const toEntry = (r: WalletTransaction): WalletEntryDto => ({
  id: r.id,
  type: r.type,
  amount: moneyToApi(r.amount),
  paymentId: r.paymentId ?? null,
  reason: r.reason ?? null,
  createdAt: r.createdAt.toISOString(),
});

/** F6: wallet reads and admin manual credits. Debits happen only in WALLET payments (payments.service.ts). */
@Injectable()
export class WalletService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async summary(customerId: string): Promise<WalletSummaryDto> {
    const [balance, rows] = await Promise.all([
      walletBalance(this.prisma as never, customerId),
      this.prisma.walletTransaction.findMany({
        where: { customerId },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: WALLET_RECENT_ENTRIES,
      }),
    ]);
    return { balance: moneyToApi(balance), entries: rows.map(toEntry) };
  }

  async customerSummary(customerId: string): Promise<WalletSummaryDto> {
    await this.assertCustomer(customerId);
    return this.summary(customerId);
  }

  /**
   * ADMIN manual credit (the only wallet funding in the Beta): positive SAR amount and a mandatory reason, under the
   * customer row lock, audited in the same transaction.
   */
  async credit(actor: AuthUser, customerId: string, amount: number, reason: string): Promise<WalletSummaryDto> {
    await this.prisma.$transaction(async (tx) => {
      await this.assertCustomer(customerId, tx);
      await lockCustomer(tx, customerId);
      const row = await tx.walletTransaction.create({
        data: { customerId, type: 'CREDIT_ADMIN', amount: moneyFromApi(amount), reason: reason.trim(), createdByUserId: actor.id },
      });
      const balance = await walletBalance(tx, customerId);
      await this.audit.record(tx, {
        actorUserId: actor.id,
        action: 'WALLET_CREDITED',
        entityType: 'WALLET',
        entityId: customerId,
        after: { walletTransactionId: row.id, amount, reason: reason.trim(), balance: moneyToApi(balance) },
      });
    });
    return this.summary(customerId);
  }

  /** CLIENT accounts only; 404 for unknown ids and for admin/staff accounts. */
  private async assertCustomer(customerId: string, db: Pick<PrismaService, 'user'> = this.prisma): Promise<void> {
    const user = await db.user.findUnique({ where: { id: customerId }, select: { role: true } });
    if (!user || user.role !== 'CLIENT') throw new AppException(ErrorCode.CUSTOMER_NOT_FOUND, HttpStatus.NOT_FOUND);
  }
}
