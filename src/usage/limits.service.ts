import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { UsageService } from './usage.service';
import { BillingService } from '../billing/billing.service';
import { SETTLEMENT, billingPeriod, planById } from './plans';

/**
 * Grace-first enforcement (ADR 0011 amendment 3, ADR 0012):
 * - storage: publishes and sync pushes go through up to the soft limit; between
 *   the soft limit and HARD_FACTOR × plan they still go through (the app shows a
 *   warning from the usage meters); beyond that, new writes are refused with a
 *   402 that names the limit. Nothing is ever unpublished or deleted for limits.
 * - bandwidth and store requests: never block in v1.
 * - a suspended account (ADR 0083) is refused with 403 before any of this.
 */
export const HARD_FACTOR = 2;

export class OverLimitException extends HttpException {
  constructor(message: string, detail: Record<string, unknown>) {
    super(
      {
        statusCode: HttpStatus.PAYMENT_REQUIRED,
        message,
        error: 'Over plan limit',
        ...detail,
      },
      HttpStatus.PAYMENT_REQUIRED,
    );
  }
}

@Injectable()
export class LimitsService {
  constructor(
    private readonly usage: UsageService,
    private readonly billing: BillingService,
  ) {}

  /**
   * Suspension (ADR 0083): a suspended account may sign in, read and export,
   * but every write that publishes or consumes hosted resources is refused with
   * 403 "This account is suspended. Contact support." Fails closed.
   */
  assertNotSuspended(accountId: string | null | undefined): Promise<void> {
    return this.billing.assertNotSuspended(accountId);
  }

  /** The same check for routes that know only the owning author (Store, Functions). */
  assertAuthorNotSuspended(authorId: string | null | undefined): Promise<void> {
    return this.billing.assertAuthorNotSuspended(authorId);
  }

  /** Recovery remains available over the limit. A new account may have
   * no publishing author yet, but all of its sync storage still counts. */
  async storageUsage(
    authorId: string | null,
    accountId: string | null | undefined,
  ) {
    const planId = await this.billing.planIdFor(accountId);
    const now = new Date();
    const usage = authorId
      ? await this.usage.forAuthor(
          authorId,
          { plan: planId },
          now,
          accountId ?? undefined,
        )
      : await this.usage.syncForAccount(accountId, billingPeriod(now));
    const plan = planById(planId);
    return {
      planId,
      plan,
      storageBytes: usage.storageBytes,
      hardLimitBytes: plan.storageBytes * HARD_FACTOR,
      publishedBytes: 'publish' in usage ? usage.publish.storageBytes : 0,
      publishedTransferBytes:
        'publish' in usage ? usage.publish.bandwidthBytes : 0,
      transferBytes:
        'publish' in usage ? usage.bandwidthBytes : usage.transferBytes,
    };
  }

  /**
   * Would storing `incomingBytes` more (replacing `replacingBytes` already
   * counted) push the account past the hard line? Throws 402 if so.
   */
  async assertStorage(
    authorId: string | null,
    accountId: string | null | undefined,
    incomingBytes: number,
    replacingBytes = 0,
    what = 'publish',
  ): Promise<{
    used: number;
    limit: number;
    softLimit: number;
    warn: boolean;
  }> {
    await this.assertNotSuspended(accountId);
    const { plan, planId, storageBytes, hardLimitBytes } =
      await this.storageUsage(authorId, accountId);
    const used = storageBytes - replacingBytes + incomingBytes;
    const limit = plan.storageBytes;
    const softLimit = Math.round(limit * SETTLEMENT.softLimitFactor);
    if (limit > 0 && used > hardLimitBytes) {
      throw new OverLimitException(
        `This ${what} would put you at ${fmt(used)} of storage — more than twice the ${fmt(limit)} on the ${plan.name} plan. Free up space or upgrade your plan in Settings.`,
        { limit, used, planId, kind: 'storage' },
      );
    }
    return { used, limit, softLimit, warn: limit > 0 && used > softLimit };
  }
}

function fmt(bytes: number): string {
  const gb = bytes / 1024 ** 3;
  if (gb >= 1) return `${gb.toFixed(gb >= 10 ? 0 : 1)} GB`;
  return `${(bytes / 1024 ** 2).toFixed(0)} MB`;
}
