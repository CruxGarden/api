import { BadRequestException } from '@nestjs/common';
import { BillingService, effectivePlanId } from './billing.service';
import { MockBillingProvider } from './provider';
import type { SubscriptionRow } from './billing.repository';

const logger = {
  createChildLogger: () => ({
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  }),
} as never;

function fakeRepo() {
  const rows = new Map<string, SubscriptionRow>();
  const events = new Set<string>();
  const attempts = new Map<
    string,
    import('./billing.repository').CheckoutAttempt
  >();
  const closing = new Set<string>();
  const suspended = new Set<string>();
  const ok = <T>(data: T) => Promise.resolve({ data, error: null });
  return {
    isClosing: jest.fn((id: string) => ok(closing.has(id))),
    markClosing: jest.fn((id: string) => {
      closing.add(id);
      return ok(undefined);
    }),
    checkoutAttempt: jest.fn((id: string) => ok(attempts.get(id) ?? null)),
    saveCheckoutAttempt: jest.fn(
      (attempt: import('./billing.repository').CheckoutAttempt) => {
        attempts.set(attempt.account_id, attempt);
        return ok(undefined);
      },
    ),
    forAccount: jest.fn(
      async (_accountId: string, work: () => Promise<unknown>) => {
        const beforeRows = new Map(rows);
        const beforeEvents = new Set(events);
        const beforeAttempts = new Map(attempts);
        try {
          return await work();
        } catch (error) {
          rows.clear();
          for (const [id, row] of beforeRows) rows.set(id, row);
          attempts.clear();
          for (const [id, attempt] of beforeAttempts) attempts.set(id, attempt);
          events.clear();
          for (const id of beforeEvents) events.add(id);
          throw error;
        }
      },
    ),
    rows,
    events,
    byAccount: jest.fn((a: string) => ok(rows.get(a) ?? null)),
    byCustomer: jest.fn((c: string) =>
      ok([...rows.values()].find((r) => r.customer_id === c) ?? null),
    ),
    bySubscription: jest.fn((s: string) =>
      ok([...rows.values()].find((r) => r.subscription_id === s) ?? null),
    ),
    upsert: jest.fn((row: Omit<SubscriptionRow, 'updated'>) => {
      const saved = { ...row, updated: new Date() } as SubscriptionRow;
      rows.set(row.account_id, saved);
      return ok(saved);
    }),
    setPendingSession: jest.fn(
      (accountId: string, sessionId: string | null) => {
        const row = rows.get(accountId) ?? {
          account_id: accountId,
          provider: 'mock',
          customer_id: null,
          subscription_id: null,
          plan_id: 'free',
          price_id: null,
          interval: null,
          status: 'none',
          current_period_start: null,
          current_period_end: null,
          cancel_at_period_end: false,
          trial_end: null,
          updated: new Date(),
        };
        rows.set(accountId, {
          ...(row as SubscriptionRow),
          pending_session_id: sessionId,
        });
        return ok(undefined);
      },
    ),
    accountEmail: jest.fn((a: string) =>
      ok(a === 'acct-1' ? 'd@example.com' : null),
    ),
    suspended,
    accountSuspension: jest.fn((a: string) =>
      ok({ suspended: suspended.has(a) ? new Date() : null, reason: null }),
    ),
    eventCompleted: jest.fn((id: string) => ok(events.has(id))),
    claimEvent: jest.fn((id: string) => {
      if (events.has(id)) return ok(false);
      events.add(id);
      return ok(true);
    }),
    recordEvent: jest.fn((id: string) => {
      events.add(id);
      return ok(undefined);
    }),
    list: jest.fn(() => ok([...rows.values()])),
  };
}

const email = { send: jest.fn(async () => null) };
beforeEach(() => email.send.mockClear());

const PRICES = {
  price_g_m: { planId: 'gardener' as const, interval: 'month' as const },
  price_g_y: { planId: 'gardener' as const, interval: 'year' as const },
};

describe('BillingService', () => {
  const env = { ...process.env };
  afterEach(() => {
    process.env = { ...env };
  });

  it('does not present an unavailable subscription as a free account', async () => {
    const repo = fakeRepo();
    repo.byAccount.mockResolvedValue({
      data: null,
      error: new Error('database unavailable'),
    } as never);
    const svc = new BillingService(repo as never, logger, email as never);
    await expect(svc.planIdFor('acct-1')).rejects.toMatchObject({
      status: 503,
    });
    await expect(svc.me('acct-1')).rejects.toMatchObject({ status: 503 });
  });

  it('retries a webhook after event claiming fails instead of acknowledging a duplicate', async () => {
    const repo = fakeRepo();
    const svc = new BillingService(repo as never, logger, email as never);
    const provider = new MockBillingProvider();
    svc.useProvider(provider, PRICES);
    await svc.checkout('acct-1', 'gardener', 'month');
    const row = repo.rows.get('acct-1')!;
    provider.subscriptions.set(row.subscription_id!, {
      ...provider.subscriptions.get(row.subscription_id!)!,
      status: 'past_due',
    });
    const event = {
      id: 'evt_claim_retry',
      type: 'payment.failed' as const,
      customerId: row.customer_id!,
      subscriptionId: row.subscription_id!,
    };
    repo.claimEvent.mockResolvedValueOnce({
      data: null,
      error: new Error('database unavailable'),
    } as never);
    provider.emit(event);
    await expect(
      svc.handleWebhook(Buffer.from('{}'), 'sig'),
    ).rejects.toMatchObject({ status: 503 });
    expect((await svc.me('acct-1')).status).toBe('active');
    expect(repo.recordEvent).not.toHaveBeenCalled();
    provider.emit(event);
    await expect(svc.handleWebhook(Buffer.from('{}'), 'sig')).resolves.toEqual({
      handled: 'payment.failed',
    });
    expect((await svc.me('acct-1')).status).toBe('past_due');
  });

  it('free by default; catalog lists paid plans with prices', async () => {
    const repo = fakeRepo();
    const svc = new BillingService(repo as never, logger, email as never);
    const provider = new MockBillingProvider();
    svc.useProvider(provider, PRICES);
    expect(await svc.planIdFor('acct-1')).toBe('free');
    expect(await svc.planIdFor(null)).toBe('free');
    const me = await svc.me('acct-1');
    expect(me.plan.id).toBe('free');
    expect(me.canManage).toBe(false);
    const cat = await svc.catalog();
    expect(cat.plans.map((p) => p.plan.id)).toEqual([
      'free',
      'gardener',
      'gardener_plus',
    ]);
    expect(cat.plans[1].prices.map((p) => p.interval)).toEqual([
      'month',
      'year',
    ]);
    expect(cat.instant).toBe(true);
  });

  it('checkout → (mock pays instantly) → plan is live; portal works; second checkout refused', async () => {
    const repo = fakeRepo();
    const svc = new BillingService(repo as never, logger, email as never);
    svc.useProvider(new MockBillingProvider(), PRICES);
    const { url } = await svc.checkout('acct-1', 'gardener', 'month');
    expect(url).toContain('/billing/success');
    expect(await svc.planIdFor('acct-1')).toBe('gardener');
    const me = await svc.me('acct-1');
    expect(me).toMatchObject({
      status: 'active',
      interval: 'month',
      canManage: true,
    });
    expect(me.renewsAt).toBeTruthy();
    expect((await svc.portal('acct-1')).url).toContain('/portal/');
    await expect(svc.checkout('acct-1', 'gardener', 'year')).rejects.toThrow(
      BadRequestException,
    );
    await expect(
      svc.checkout('acct-1', 'gardener', 'week' as never),
    ).rejects.toThrow(BadRequestException);
  });

  it('webhooks drive state: created → switched to yearly → payment failed → deleted; duplicates ignored', async () => {
    const repo = fakeRepo();
    const svc = new BillingService(repo as never, logger, email as never);
    const provider = new MockBillingProvider();
    svc.useProvider(provider, PRICES);
    const base = {
      customerId: 'cus_1',
      subscriptionId: 'sub_1',
      priceId: 'price_g_m',
      status: 'active' as const,
      currentPeriodStart: new Date('2026-09-01T00:00:00Z'),
      currentPeriodEnd: new Date('2026-10-01T00:00:00Z'),
      cancelAtPeriodEnd: false,
      trialEnd: null,
      accountId: 'acct-1',
    };
    provider.subscriptions.set(base.subscriptionId, base);
    provider.emit({
      id: 'evt_1',
      type: 'subscription.changed',
      subscription: base,
    });
    expect(await svc.handleWebhook(Buffer.from('{}'), 'sig')).toEqual({
      handled: 'subscription.changed',
    });
    expect(await svc.planIdFor('acct-1')).toBe('gardener');
    expect(email.send).toHaveBeenCalledWith(
      expect.objectContaining({
        email: 'd@example.com',
        subject: "You're on Crux Garden Gardener",
      }),
    );

    // replay of the same event id is a no-op
    provider.emit({
      id: 'evt_1',
      type: 'subscription.changed',
      subscription: { ...base, priceId: 'price_g_y' },
    });
    expect(await svc.handleWebhook(Buffer.from('{}'), 'sig')).toEqual({
      handled: 'duplicate',
    });
    expect(await svc.planIdFor('acct-1')).toBe('gardener');

    provider.subscriptions.set(base.subscriptionId, {
      ...base,
      priceId: 'price_g_y',
    });
    // upgrade arrives with no accountId on the payload → resolved via customer
    provider.emit({
      id: 'evt_2',
      type: 'subscription.changed',
      subscription: { ...base, priceId: 'price_g_y', accountId: null },
    });
    await svc.handleWebhook(Buffer.from('{}'), 'sig');
    expect(await svc.planIdFor('acct-1')).toBe('gardener');

    provider.subscriptions.set('sub_1', {
      ...base,
      priceId: 'price_g_y',
      status: 'past_due',
    });
    // payment failed → past_due keeps the plan for a week, then free
    provider.emit({
      id: 'evt_3',
      type: 'payment.failed',
      customerId: 'cus_1',
      subscriptionId: 'sub_1',
    });
    await svc.handleWebhook(Buffer.from('{}'), 'sig');
    expect((await svc.me('acct-1')).status).toBe('past_due');
    expect(email.send).toHaveBeenCalledWith(
      expect.objectContaining({
        subject: expect.stringMatching(/didn.t go through/),
      }),
    );
    expect(await svc.planIdFor('acct-1')).toBe('gardener');
    const row = repo.rows.get('acct-1')!;
    expect(
      effectivePlanId(
        row,
        new Date(new Date(row.updated).getTime() + 8 * 86_400_000),
      ),
    ).toBe('free');

    // deleted → free immediately, still manageable (customer remains)
    provider.emit({
      id: 'evt_4',
      type: 'subscription.deleted',
      subscription: base,
    });
    await svc.handleWebhook(Buffer.from('{}'), 'sig');
    expect(await svc.planIdFor('acct-1')).toBe('free');
    expect((await svc.me('acct-1')).canManage).toBe(true);
    expect(email.send).toHaveBeenCalledWith(
      expect.objectContaining({ subject: 'Your Crux Garden plan is now Free' }),
    );

    // bad signature → 400
    svc.useProvider(
      {
        ...provider,
        name: 'mock',
        parseWebhook: async () => {
          throw new Error('bad sig');
        },
      } as never,
      PRICES,
    );
    await expect(svc.handleWebhook(Buffer.from('{}'), 'nope')).rejects.toThrow(
      /Webhook rejected/,
    );
  });

  it('a webhook that throws rolls back its claim so the retry is processed; stale payloads defer to the provider', async () => {
    const repo = fakeRepo();
    const svc = new BillingService(repo as never, logger, email as never);
    const provider = new MockBillingProvider();
    svc.useProvider(provider, PRICES);
    const snap = {
      customerId: 'cus_1',
      subscriptionId: 'sub_1',
      priceId: 'price_g_m',
      status: 'active' as const,
      currentPeriodStart: new Date('2026-09-01T00:00:00Z'),
      currentPeriodEnd: new Date('2026-10-01T00:00:00Z'),
      cancelAtPeriodEnd: false,
      trialEnd: null,
      accountId: 'acct-1',
    };
    // the provider already knows this subscription is yearly; the
    // delivery in flight is an older "gardener" payload
    provider.subscriptions.set('sub_1', { ...snap, priceId: 'price_g_y' });
    provider.emit({
      id: 'evt_1',
      type: 'subscription.changed',
      subscription: snap,
    });
    repo.upsert.mockImplementationOnce(() => {
      throw new Error('db down');
    });
    await expect(svc.handleWebhook(Buffer.from('{}'), 'sig')).rejects.toThrow(
      'db down',
    );
    expect(repo.events.has('evt_1')).toBe(false);
    // Stripe retries with the same id → processed this time, from live state
    provider.emit({
      id: 'evt_1',
      type: 'subscription.changed',
      subscription: snap,
    });
    expect(await svc.handleWebhook(Buffer.from('{}'), 'sig')).toEqual({
      handled: 'subscription.changed',
    });
    expect(await svc.planIdFor('acct-1')).toBe('gardener');
  });

  it('the past-due grace clock starts at the first failure and is not reset by retries', async () => {
    const repo = fakeRepo();
    const svc = new BillingService(repo as never, logger, email as never);
    const provider = new MockBillingProvider();
    svc.useProvider(provider, PRICES);
    await svc.checkout('acct-1', 'gardener', 'month');
    const subId = repo.rows.get('acct-1')!.subscription_id!;
    const custId = repo.rows.get('acct-1')!.customer_id!;
    provider.subscriptions.set(subId, {
      ...provider.subscriptions.get(subId)!,
      status: 'past_due',
    });
    const fail = (id: string) =>
      provider.emit({
        id,
        type: 'payment.failed',
        customerId: custId,
        subscriptionId: subId,
      });
    fail('evt_f1');
    await svc.handleWebhook(Buffer.from('{}'), 'sig');
    const since = repo.rows.get('acct-1')!.past_due_since;
    expect(since).toBeTruthy();
    const mails = email.send.mock.calls.length;
    fail('evt_f2');
    await svc.handleWebhook(Buffer.from('{}'), 'sig');
    // a second dunning attempt neither restarts the clock nor re-mails
    expect(repo.rows.get('acct-1')!.past_due_since).toEqual(since);
    expect(email.send.mock.calls.length).toBe(mails);
    const row = repo.rows.get('acct-1')!;
    const t = new Date(since as Date).getTime();
    expect(effectivePlanId(row, new Date(t + 6 * 86_400_000))).toBe('gardener');
    expect(effectivePlanId(row, new Date(t + 8 * 86_400_000))).toBe('free');
  });

  it('sync saves cancellation when there is no replacement subscription', async () => {
    const repo = fakeRepo();
    const svc = new BillingService(repo as never, logger, email as never);
    const provider = new MockBillingProvider();
    svc.useProvider(provider, PRICES);
    await svc.checkout('acct-1', 'gardener', 'month');
    const id = repo.rows.get('acct-1')!.subscription_id!;
    provider.subscriptions.set(id, {
      ...provider.subscriptions.get(id)!,
      status: 'canceled',
    });
    expect(await svc.sync('acct-1')).toMatchObject({
      status: 'canceled',
      plan: { id: 'free' },
    });
  });

  it.each(['subscription.deleted', 'subscription.changed'] as const)(
    'a delayed %s for an old subscription preserves the replacement',
    async (type) => {
      const repo = fakeRepo();
      const svc = new BillingService(repo as never, logger, email as never);
      const provider = new MockBillingProvider();
      svc.useProvider(provider, PRICES);
      await svc.checkout('acct-1', 'gardener', 'month');
      const current = repo.rows.get('acct-1')!;
      const old = {
        ...provider.subscriptions.get(current.subscription_id!)!,
        subscriptionId: 'sub_old',
        status: 'canceled' as const,
      };
      provider.subscriptions.set(old.subscriptionId, old);
      provider.emit({ id: 'evt_old', type, subscription: old });
      await svc.handleWebhook(Buffer.from('{}'), 'sig');
      expect(repo.rows.get('acct-1')).toMatchObject({
        subscription_id: current.subscription_id,
        status: 'active',
        plan_id: 'gardener',
      });
    },
  );

  it('an invoice from an obsolete subscription cannot mark its replacement past due', async () => {
    const repo = fakeRepo();
    const svc = new BillingService(repo as never, logger, email as never);
    const provider = new MockBillingProvider();
    svc.useProvider(provider, PRICES);
    await svc.checkout('acct-1', 'gardener', 'month');
    const current = repo.rows.get('acct-1')!;
    provider.emit({
      id: 'evt_old_invoice',
      type: 'payment.failed',
      subscriptionId: 'sub_old',
      customerId: current.customer_id!,
    });
    await svc.handleWebhook(Buffer.from('{}'), 'sig');
    expect(repo.rows.get('acct-1')).toMatchObject({
      status: 'active',
      subscription_id: current.subscription_id,
    });
  });

  it('a failed payment projection is not acknowledged and the same event can retry', async () => {
    const repo = fakeRepo();
    const svc = new BillingService(repo as never, logger, email as never);
    const provider = new MockBillingProvider();
    svc.useProvider(provider, PRICES);
    await svc.checkout('acct-1', 'gardener', 'month');
    const current = repo.rows.get('acct-1')!;
    provider.subscriptions.set(current.subscription_id!, {
      ...provider.subscriptions.get(current.subscription_id!)!,
      status: 'past_due',
    });
    const event = {
      id: 'evt_write_retry',
      type: 'payment.failed' as const,
      subscriptionId: current.subscription_id!,
      customerId: current.customer_id!,
    };
    repo.upsert.mockResolvedValueOnce({
      data: null,
      error: new Error('write unavailable'),
    } as never);
    provider.emit(event);
    await expect(svc.handleWebhook(Buffer.from('{}'), 'sig')).rejects.toThrow();
    expect(repo.recordEvent).not.toHaveBeenCalled();
    expect((await svc.me('acct-1')).status).toBe('active');
    provider.emit(event);
    await expect(svc.handleWebhook(Buffer.from('{}'), 'sig')).resolves.toEqual({
      handled: 'payment.failed',
    });
    expect((await svc.me('acct-1')).status).toBe('past_due');
  });

  it('provider unavailability cannot apply an old webhook payload', async () => {
    const repo = fakeRepo();
    const svc = new BillingService(repo as never, logger, email as never);
    const provider = new MockBillingProvider();
    svc.useProvider(provider, PRICES);
    await svc.checkout('acct-1', 'gardener', 'year');
    const current = repo.rows.get('acct-1')!;
    const snap = provider.subscriptions.get(current.subscription_id!)!;
    jest
      .spyOn(provider, 'fetchSubscription')
      .mockRejectedValue(new Error('provider unavailable'));
    provider.emit({
      id: 'evt_outage',
      type: 'subscription.changed',
      subscription: { ...snap, priceId: 'price_g_m' },
    });
    await expect(svc.handleWebhook(Buffer.from('{}'), 'sig')).rejects.toThrow(
      'provider unavailable',
    );
    expect((await svc.me('acct-1')).interval).toBe('year');
    expect(repo.recordEvent).not.toHaveBeenCalled();
  });

  it('sync sees a new subscription after the stored one was canceled', async () => {
    const repo = fakeRepo();
    const svc = new BillingService(repo as never, logger, email as never);
    const provider = new MockBillingProvider();
    svc.useProvider(provider, PRICES);
    await svc.checkout('acct-1', 'gardener', 'month');
    const old = repo.rows.get('acct-1')!;
    // canceled at the provider, then re-subscribed on the same customer (webhooks missed)
    provider.subscriptions.set(old.subscription_id!, {
      ...provider.subscriptions.get(old.subscription_id!)!,
      status: 'canceled',
    });
    await provider.createCheckout({
      accountId: 'acct-1',
      email: 'd@example.com',
      customerId: old.customer_id!,
      priceId: 'price_g_y',
      trialDays: 0,
      successUrl: 'https://x/ok',
      cancelUrl: 'https://x/no',
    });
    await svc.sync('acct-1');
    expect(await svc.planIdFor('acct-1')).toBe('gardener');
  });

  it('sync recovers from the checkout session when no webhook ever arrived', async () => {
    const repo = fakeRepo();
    const svc = new BillingService(repo as never, logger, email as never);
    const provider = new MockBillingProvider();
    svc.useProvider(provider, PRICES);
    Object.defineProperty(provider, 'instantCheckout', { value: false });
    // checkout opened; the mock completes it at the provider, but pretend the
    // webhook never reached us and nothing else remembers the customer
    await svc.checkout('acct-1', 'gardener', 'month');
    const row = repo.rows.get('acct-1')!;
    expect(row.pending_session_id).toMatch(/^cs_mock_/);
    repo.rows.set('acct-1', {
      ...row,
      customer_id: null,
      subscription_id: null,
      plan_id: 'free',
      status: 'none',
    });
    provider.customersByAccount.clear();
    expect(await svc.planIdFor('acct-1')).toBe('free');
    await svc.sync('acct-1');
    expect(await svc.planIdFor('acct-1')).toBe('gardener');
    expect(repo.rows.get('acct-1')!.pending_session_id).toBeNull();
  });

  it('sync re-pulls from the provider when a webhook was missed', async () => {
    const repo = fakeRepo();
    const svc = new BillingService(repo as never, logger, email as never);
    const provider = new MockBillingProvider();
    svc.useProvider(provider, PRICES);
    // a checkout happened at the provider but no webhook arrived
    await provider.createCheckout({
      accountId: 'acct-1',
      email: 'd@example.com',
      customerId: null,
      priceId: 'price_g_y',
      successUrl: 'x',
      cancelUrl: 'y',
      trialDays: 14,
    });
    expect(await svc.planIdFor('acct-1')).toBe('free');
    const me = await svc.sync('acct-1');
    expect(me).toMatchObject({ status: 'trialing', interval: 'year' });
    expect(me.plan.id).toBe('gardener');
    expect(me.trialEndsAt).toBeTruthy();
  });
});

describe('BillingService edge states (ADR 0083)', () => {
  const env = { ...process.env };
  afterEach(() => {
    process.env = { ...env };
  });
  const setup = (operations?: { enqueue: jest.Mock }) => {
    const repo = fakeRepo();
    const svc = new BillingService(
      repo as never,
      logger,
      email as never,
      undefined,
      operations as never,
    );
    const provider = new MockBillingProvider();
    svc.useProvider(provider, PRICES);
    const setStatus = (status: string) => {
      const id = repo.rows.get('acct-1')!.subscription_id!;
      provider.subscriptions.set(id, {
        ...provider.subscriptions.get(id)!,
        status: status as never,
      });
    };
    return { repo, svc, provider, setStatus };
  };

  it('the catalog says what each tier includes, from the inference policy', async () => {
    const { svc } = setup();
    const cat = await svc.catalog();
    const byId = Object.fromEntries(cat.plans.map((p) => [p.plan.id, p]));
    expect(byId.free.includedCollaboration).toBeNull();
    expect(byId.gardener.includedCollaboration).toEqual({
      fiveHourMicrodollars: 750_000,
      thirtyDayMicrodollars: 4_000_000,
      effort: 'medium',
    });
    expect(byId.gardener_plus.includedCollaboration).toEqual({
      fiveHourMicrodollars: 2_000_000,
      thirtyDayMicrodollars: 8_000_000,
      effort: 'high',
    });
    // Plus differs by allowance and effort, not by model; no "AI" in copy.
    for (const plan of cat.plans) {
      expect(plan.plan.blurb).not.toMatch(/\bAI\b|Sonnet|Haiku/);
    }
    expect(cat.taxBehavior).toBeNull();
  });

  it('describes tax only when the provider collects it', async () => {
    const { svc, provider } = setup();
    Object.assign(provider, { automaticTax: true });
    expect((await svc.catalog()).taxBehavior).toBe('automatic');
    provider.mockPrices = Object.fromEntries(
      Object.keys(PRICES).map((id) => [
        id,
        {
          priceId: id,
          amount: 1000,
          currency: 'usd',
          interval: id.endsWith('_y') ? ('year' as const) : ('month' as const),
          taxBehavior: 'exclusive' as const,
        },
      ]),
    );
    svc.useProvider(provider, PRICES);
    expect((await svc.catalog()).taxBehavior).toBe('exclusive');
    process.env.STRIPE_TAX_BEHAVIOR = 'inclusive';
    svc.useProvider(provider, PRICES);
    expect((await svc.catalog()).taxBehavior).toBe('inclusive');
  });

  it('resolves portal actions against the current account and rejects stale cancellation', async () => {
    const { svc, repo, provider } = setup();
    const portal = jest.spyOn(provider, 'portalUrl');
    await svc.checkout('acct-1', 'gardener', 'month');
    const row = repo.rows.get('acct-1')!;
    for (const action of ['update', 'cancel'] as const) {
      await svc.portal('acct-1', action);
      expect(portal).toHaveBeenLastCalledWith(
        row.customer_id,
        expect.any(String),
        { action, subscription: row.subscription_id },
      );
    }
    await svc.portal('acct-1', 'payment');
    expect(portal).toHaveBeenLastCalledWith(
      row.customer_id,
      expect.any(String),
      { action: 'payment' },
    );
    row.cancel_at = new Date(Date.now() + 60000);
    await expect(svc.portal('acct-1', 'cancel')).rejects.toThrow(/Refresh/);
    await expect(svc.portal('acct-2', 'update')).rejects.toThrow(
      /billing account/,
    );
    expect(portal).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['past_due', { kind: 'payment_failed', action: 'portal' }],
    ['unpaid', { kind: 'unpaid', action: 'portal' }],
    ['incomplete', { kind: 'payment_incomplete', action: 'portal' }],
    ['incomplete_expired', { kind: 'payment_incomplete', action: 'checkout' }],
    ['active', null],
    ['canceled', null],
  ])('status %s → attention %j', async (status, attention) => {
    const { svc, setStatus } = setup();
    await svc.checkout('acct-1', 'gardener', 'month');
    setStatus(status);
    const me = await svc.sync('acct-1');
    expect(me.status).toBe(status);
    if (attention) expect(me.attention).toMatchObject(attention);
    else expect(me.attention).toBeNull();
    if (status === 'unpaid' || status === 'incomplete') {
      expect(me.attention!.message).toBe(
        'Pay the outstanding invoice in Manage billing to restore your plan.',
      );
      expect(me.canManage).toBe(true);
      expect((await svc.portal('acct-1')).url).toContain('/portal/');
    }
  });

  it.each([
    ['canceled', 'allowed'],
    ['incomplete_expired', 'allowed'],
    ['unpaid', 409],
    ['incomplete', 409],
    ['active', 400],
    ['trialing', 400],
    ['past_due', 400],
  ] as const)('checkout after %s: %s', async (status, outcome) => {
    const { svc, setStatus } = setup();
    await svc.checkout('acct-1', 'gardener', 'month');
    setStatus(status);
    const attempt = svc.checkout('acct-1', 'gardener', 'year');
    if (outcome === 'allowed') {
      await expect(attempt).resolves.toMatchObject({
        url: expect.stringContaining('/billing/success'),
      });
      expect(await svc.planIdFor('acct-1')).toBe('gardener');
    } else {
      await expect(attempt).rejects.toMatchObject({ status: outcome });
      if (outcome === 409)
        await expect(
          svc.checkout('acct-1', 'gardener', 'year'),
        ).rejects.toThrow('Manage billing');
    }
  });

  it('grants the trial only to an account that never had a subscription start', async () => {
    process.env.STRIPE_TRIAL_DAYS = '14';
    const { svc, repo, setStatus, provider } = setup();
    const create = jest.spyOn(provider, 'createCheckout');
    expect((await svc.me('acct-1')).trialEligible).toBe(true);
    await svc.checkout('acct-1', 'gardener', 'month');
    expect(create.mock.calls[0][0].trialDays).toBe(14);
    expect((await svc.me('acct-1')).status).toBe('trialing');
    expect(repo.rows.get('acct-1')!.subscription_started_at).toBeTruthy();
    expect((await svc.me('acct-1')).trialEligible).toBe(false);
    setStatus('canceled');
    await svc.sync('acct-1');
    expect((await svc.me('acct-1')).trialEligible).toBe(false);
    await svc.checkout('acct-1', 'gardener', 'month');
    expect(create.mock.calls[1][0].trialDays).toBe(0);
    expect((await svc.me('acct-1')).status).toBe('active');
  });

  it('asks the provider when local history was lost', async () => {
    process.env.STRIPE_TRIAL_DAYS = '14';
    const { svc, repo, setStatus, provider } = setup();
    await svc.checkout('acct-1', 'gardener', 'month');
    setStatus('canceled');
    await svc.sync('acct-1');
    repo.rows.set('acct-1', {
      ...repo.rows.get('acct-1')!,
      subscription_started_at: null,
    });
    const create = jest.spyOn(provider, 'createCheckout');
    await svc.checkout('acct-1', 'gardener', 'month');
    expect(create.mock.calls[0][0].trialDays).toBe(0);
  });

  it('no trial is offered when none is configured', async () => {
    process.env.STRIPE_TRIAL_DAYS = '0';
    const { svc } = setup();
    expect((await svc.me('acct-1')).trialEligible).toBe(false);
  });

  it('closure captures invoices before the provider removes the customer and queues one email', async () => {
    const enqueue = jest.fn(async () => ({ data: undefined, error: null }));
    const { svc, repo, provider } = setup({ enqueue });
    await svc.checkout('acct-1', 'gardener', 'month');
    enqueue.mockClear(); // the plan-change notice from checkout
    const customer = repo.rows.get('acct-1')!.customer_id!;
    provider.mockInvoices.set(customer, [
      {
        id: 'in_1',
        number: 'CG-0001',
        date: '2026-09-01T00:00:00.000Z',
        totalCents: 1000,
        currency: 'usd',
        status: 'paid',
        hostedUrl: 'https://invoice.example/1',
        pdfUrl: 'https://invoice.example/1.pdf',
      },
    ]);
    const invoices = jest.spyOn(provider, 'invoices');
    const close = jest.spyOn(provider, 'closeAccount');
    expect(await svc.invoices('acct-1')).toHaveLength(1);
    invoices.mockClear();
    await svc.closeAccount('acct-1');
    expect(invoices).toHaveBeenCalledWith(customer, 24);
    expect(invoices.mock.invocationCallOrder[0]).toBeLessThan(
      close.mock.invocationCallOrder[0],
    );
    expect(repo.rows.get('acct-1')).toMatchObject({
      status: 'canceled',
      plan_id: 'free',
    });
    expect(enqueue).toHaveBeenCalledTimes(1);
    const [accountId, message, dedupeKey, condition, recipient] = enqueue.mock
      .calls[0] as unknown as [
      string,
      { subject: string; body: string },
      string,
      unknown,
      string,
    ];
    expect(accountId).toBe('acct-1');
    expect(dedupeKey).toBe('account-closed:acct-1');
    expect(condition).toBeUndefined();
    expect(recipient).toBe('d@example.com');
    expect(message.body).toContain('Gardener subscription was canceled');
    expect(message.body).toContain('not refunded');
    expect(message.body).toContain('https://invoice.example/1.pdf');
    expect(message.body).toContain('CG-0001');
    expect(message.body).not.toMatch(/\bAI\b/);
  });

  it('closure stops before cancelling when invoices cannot be read', async () => {
    const enqueue = jest.fn(async () => ({ data: undefined, error: null }));
    const { svc, provider } = setup({ enqueue });
    await svc.checkout('acct-1', 'gardener', 'month');
    enqueue.mockClear();
    jest
      .spyOn(provider, 'invoices')
      .mockRejectedValueOnce(new Error('provider down'));
    const close = jest.spyOn(provider, 'closeAccount');
    await expect(svc.closeAccount('acct-1')).rejects.toThrow('provider down');
    expect(close).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(await svc.planIdFor('acct-1')).toBe('gardener');
  });

  it('an account without a billing customer has no invoices and gets no billing email', async () => {
    const enqueue = jest.fn();
    const { svc } = setup({ enqueue });
    expect(await svc.invoices('acct-1')).toEqual([]);
    await svc.closeAccount('acct-1');
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('a suspended account cannot start or resume checkout', async () => {
    const { svc, repo, provider } = setup();
    repo.suspended.add('acct-1');
    const create = jest.spyOn(provider, 'createCheckout');
    await expect(
      svc.checkout('acct-1', 'gardener', 'month'),
    ).rejects.toMatchObject({
      status: 403,
      message: 'This account is suspended. Contact support.',
    });
    await expect(svc.resumeCheckout('acct-1')).rejects.toMatchObject({
      status: 403,
    });
    expect(create).not.toHaveBeenCalled();
    // Reading the plan still works.
    expect((await svc.me('acct-1')).plan.id).toBe('free');
  });
});
