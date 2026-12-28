import { randomUUID } from 'node:crypto';
import {
  MockBillingProvider,
  type CheckoutRequest,
} from '../../src/billing/provider';

/** Models external side effects that survive the API transaction rolling back. */
export class HostedCheckoutFixture extends MockBillingProvider {
  readonly created = new Map<string, { url: string; sessionId: string }>();
  readonly requests = new Map<string, CheckoutRequest>();
  loseNextResponse = false;
  constructor() {
    super();
    Object.defineProperty(this, 'instantCheckout', { value: false });
  }
  async createCheckout(request: CheckoutRequest) {
    if (!request.idempotencyKey) throw new Error('Missing durable key');
    const previous = this.created.get(request.idempotencyKey);
    if (previous) {
      expect(request).toEqual(this.requests.get(request.idempotencyKey));
      return previous;
    }
    const sessionId = `cs_fixture_${randomUUID()}`;
    const result = {
      sessionId,
      url: `https://checkout.stripe.com/${sessionId}`,
    };
    this.created.set(request.idempotencyKey, result);
    this.requests.set(request.idempotencyKey, structuredClone(request));
    this.sessions.set(sessionId, {
      status: 'open',
      accountId: request.accountId,
      attemptId: request.idempotencyKey,
      url: result.url,
      customerId: null,
      subscriptionId: null,
    });
    if (this.loseNextResponse) {
      this.loseNextResponse = false;
      throw new Error('Provider response lost');
    }
    return result;
  }
  complete(sessionId: string) {
    const session = this.sessions.get(sessionId)!;
    const request = [...this.requests.values()].find(
      (r) => this.created.get(r.idempotencyKey!)?.sessionId === sessionId,
    )!;
    const customerId = `cus_${session.accountId}`,
      subscriptionId = `sub_${sessionId}`;
    this.subscriptions.set(subscriptionId, {
      accountId: session.accountId,
      customerId,
      subscriptionId,
      priceId: request.priceId,
      status: 'active',
      currentPeriodStart: new Date(),
      currentPeriodEnd: new Date(Date.now() + 30 * 86400000),
      cancelAtPeriodEnd: false,
      trialEnd: null,
    });
    this.sessions.set(sessionId, {
      ...session,
      customerId,
      subscriptionId,
      status: 'complete',
      url: null,
    });
  }
}
