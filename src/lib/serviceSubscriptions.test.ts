import assert from 'node:assert/strict';
import { test } from 'node:test';
import { changeServicePlan, verifyWalletSubscriptionPeriod } from './serviceSubscriptions.js';
import { subscriptionAmountCents } from './subscriptionPurchase.js';
import { TIERS } from './tiers.js';

type Receipt = { requestId: string; kind: string; plan: string; sourceCents: number; expiresAt: Date; exchangeQuote: { months: number; startsAt: string } };
type Db = Parameters<typeof changeServicePlan>[0];
type Tx = Parameters<typeof verifyWalletSubscriptionPeriod>[0];
function fixture(initial = 200000n) {
  let balance = initial;
  const receipts: Receipt[] = [];
  const tx = {
    $queryRaw: async () => [{ id: 'qa', walletBalanceCents: balance, aiBalanceCents: 0 }],
    walletOperation: {
      findMany: async () => receipts,
      findUnique: async ({ where }: { where: { userId_requestId: { requestId: string } } }) => receipts.find(r => r.requestId === where.userId_requestId.requestId) ?? null,
      create: async ({ data }: { data: Receipt }) => { receipts.push(data); return data; },
    },
    boostyDiscordLink: { findUnique: async () => null }, boostyDiscordConfig: { findUnique: async () => null },
    user: { update: async ({ data }: { data: { walletBalanceCents?: { decrement: bigint } } }) => { if (data.walletBalanceCents) balance -= data.walletBalanceCents.decrement; } },
  };
  return { db: { $transaction: async (fn: (value: typeof tx) => unknown) => fn(tx) } as unknown as Db, receipts, balance: () => balance };
}
for (const months of [1, 3, 6, 12]) test(`${months} wallet months charge the full period and grant matching calendar time`, async () => {
  const f = fixture(), amountCents = months * 10000;
  const result = await changeServicePlan(f.db, 'qa', 'promax', { requestId: 'purchase', amountCents }, months);
  assert.equal('error' in result, false, JSON.stringify(result));
  assert.equal(f.balance(), 200000n - BigInt(amountCents));
  const r = f.receipts[0]!;
  assert.equal(r.sourceCents, amountCents);
  assert.equal(r.exchangeQuote.months, months);
  const start = new Date(r.exchangeQuote.startsAt), end = r.expiresAt;
  assert.equal((end.getUTCFullYear() - start.getUTCFullYear()) * 12 + end.getUTCMonth() - start.getUTCMonth(), months);
});
test('retry is idempotent and a reused key cannot change its duration', async () => {
  const f = fixture(), payment = { requestId: 'same', amountCents: 120000 };
  await changeServicePlan(f.db, 'qa', 'promax', payment, 12);
  const saved = f.receipts[0]!.expiresAt.toISOString();
  await changeServicePlan(f.db, 'qa', 'promax', payment, 12);
  assert.equal(f.balance(), 80000n); assert.equal(f.receipts.length, 1);
  const conflict = await changeServicePlan(f.db, 'qa', 'promax', payment, 1);
  assert.equal('status' in conflict && conflict.status, 409);
  assert.equal(f.receipts[0]!.expiresAt.toISOString(), saved);
});
test('monthly payment cannot purchase twelve months, insufficient funds leave no receipt', async () => {
  for (const [balance, amountCents, status] of [[200000n, 10000, 409], [10000n, 120000, 402]] as const) {
    const f = fixture(balance), result = await changeServicePlan(f.db, 'qa', 'promax', { requestId: 'underpay', amountCents }, 12);
    assert.equal('status' in result && result.status, status);
    assert.equal(f.balance(), balance); assert.equal(f.receipts.length, 0);
  }
});
test('renewal starts at the end of the already paid period', async () => {
  const f = fixture(500000n);
  await changeServicePlan(f.db, 'qa', 'promax', { requestId: 'first', amountCents: 120000 }, 12);
  await changeServicePlan(f.db, 'qa', 'promax', { requestId: 'renew', amountCents: 30000 }, 3);
  assert.equal(f.receipts[1]!.exchangeQuote.startsAt, f.receipts[0]!.expiresAt.toISOString());
});
test('price multiplication is exact for every tariff and allowed period', () => {
  for (const tier of TIERS) if (tier.priceByn !== null) for (const months of [1, 3, 6, 12]) {
    assert.equal(subscriptionAmountCents(tier.priceByn, months), Math.round(tier.priceByn * 100) * months);
  }
  for (const months of [0, -1, 2, 13, 1.5, NaN]) assert.throws(() => subscriptionAmountCents(100, months));
});
test('the calendar guard rejects a shortened paid period and notifies the operator exactly once', async () => {
  const notifications: Array<{ userId: string; body: string; eventKey: string }> = [];
  const tx = { user: { findMany: async () => [{ id: 'qa-operator' }] }, notification: { createMany: async ({ data }: { data: typeof notifications }) => { notifications.push(...data); } } } as unknown as Tx;
  const start = new Date('2026-12-30T15:24:55.226Z');
  assert.equal(await verifyWalletSubscriptionPeriod(tx, 'qa', 'bad', start, new Date('2027-01-30T15:24:55.226Z'), 12), false);
  assert.equal(notifications.length, 1);
  assert.match(notifications[0]!.body, /WALLET_SUBSCRIPTION_PERIOD_MISMATCH/);
  assert.equal(await verifyWalletSubscriptionPeriod(tx, 'qa', 'good', start, new Date('2027-12-30T15:24:55.226Z'), 12), true);
  assert.equal(notifications.length, 1);
  assert.equal(await verifyWalletSubscriptionPeriod(tx, 'qa', 'undercharged', start, new Date('2027-12-30T15:24:55.226Z'), 12, { amountCents: 10000, monthlyPriceCents: 10000 }), false);
  assert.equal(notifications.length, 2);
  assert.match(notifications[1]!.body, /WALLET_SUBSCRIPTION_AMOUNT_MISMATCH/);
});
