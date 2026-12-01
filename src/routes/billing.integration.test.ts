import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

const database = new URL(process.env.DATABASE_URL ?? 'http://missing');
assert.ok(['127.0.0.1', 'localhost'].includes(database.hostname) && database.port === '5434'
  && database.searchParams.get('schema')?.startsWith('billing_qa_'), 'Isolated local billing QA schema only');
const origin = 'http://127.0.0.1:5173';
Object.assign(process.env, { NODE_ENV: 'test', LOG_LEVEL: 'fatal', BETTER_AUTH_URL: origin, FRONTEND_URL: origin,
  CORS_ORIGIN: origin, REQUIRE_EMAIL_VERIFICATION: 'false', SENTRY_DSN: '', CRYPTO_PAYMENTS_ENABLED: 'true',
  NOWPAYMENTS_API_KEY: 'qa-invoice-only', NOWPAYMENTS_IPN_SECRET: 'qa-not-a-real-secret' });
const invoices: Array<Record<string, unknown>> = [];
globalThis.fetch = async (input, init) => {
  const url = String(input);
  if (url.includes('api.nbrb.by')) return Response.json([
    { Cur_Abbreviation: 'USD', Cur_OfficialRate: 3, Cur_Scale: 1, Date: new Date().toISOString() },
    { Cur_Abbreviation: 'RUB', Cur_OfficialRate: 4, Cur_Scale: 100, Date: new Date().toISOString() },
  ]);
  if (url.includes('api.nowpayments.io/v1/invoice')) {
    const body = JSON.parse(String(init?.body)); invoices.push(body);
    return Response.json({ id: `invoice-${invoices.length}`, invoice_url: 'https://nowpayments.io/payment/?iid=qa-'+invoices.length });
  }
  throw new Error('External network forbidden in billing QA');
};
const { buildApp } = await import('../app.js');
const { prisma } = await import('../lib/prisma.js');
const { auth } = await import('../lib/auth.js');
const { nowpaymentsSignature } = await import('../lib/nowpayments.js');
const { settlementTarget } = await import('../lib/billingPolicy.js');
const { verifyPaidPeriod } = await import('../lib/billing.js');

test('billing HTTP, real PostgreSQL transactions and adversarial callbacks', async t => {
  const app = await buildApp();
  const previousSettings = await prisma.paymentSettings.findUnique({ where: { id: 'main' } });
  const marker = randomUUID(), ids = [`billing-user-${marker}`, `billing-admin-${marker}`, `billing-other-${marker}`];
  const bank = { id: randomUUID(), label: 'QA ONLY', currency: 'BYN', recipient: 'QA fictional recipient', details: 'QA-NOT-A-BANK-ACCOUNT', instructions: 'НЕ ПЕРЕВОДИТЬ ДЕНЬГИ', enabled: true };
  const password = 'Billing-QA-'+marker+'!';
  let userCookie = '', adminCookie = '';
  const headers = (admin = false) => ({ cookie: admin ? adminCookie : userCookie, origin });
  const post = (url: string, payload: unknown, admin = false) => app.inject({ method: 'POST', url, headers: headers(admin), payload: payload as Record<string, unknown> });
  const create = async (input: Record<string, unknown>) => {
    const response = await post('/api/payments/orders', { requestId: randomUUID(), ...input });
    assert.equal(response.statusCode, 201, response.body); return response.json().order;
  };
  const notice = async (id: string, patch: Record<string, unknown> = {}) => {
    const order = await prisma.paymentOrder.findUniqueOrThrow({ where: { id } });
    const body = { order_id: id, payment_id: `crypto-${id}`, payment_status: 'finished', price_amount: order.amountCents / 100,
      price_currency: 'usd', actually_paid: 10, pay_amount: 10, ...patch };
    const response = await app.inject({ method: 'POST', url: '/api/payments/nowpayments/webhook',
      headers: { 'x-nowpayments-sig': nowpaymentsSignature(body, process.env.NOWPAYMENTS_IPN_SECRET!) }, payload: body });
    assert.equal(response.statusCode, 200, response.body);
  };
  const balance = async () => (await prisma.user.findUniqueOrThrow({ where: { id: ids[0]! } })).walletBalanceCents;
  const approve = (id: string, reference: string, amountCents = 3000) => post(`/api/admin/payments/orders/${id}/review`, { action: 'approve', reference: `${reference}:${marker}`, amountCents, currency: 'BYN', note: 'QA verified' }, true);
  try {
    await prisma.paymentSettings.upsert({ where: { id: 'main' }, create: { accounts: [] }, update: { accounts: [] } });
    await prisma.user.createMany({ data: ids.map((id, i) => ({ id, email: `${id}@example.invalid`, emailVerified: true, name: 'Billing QA', accountStatus: i === 1 ? 'admin' : 'test' })) });
    for (let i = 0; i < 2; i++) {
      await prisma.account.create({ data: { userId: ids[i]!, accountId: ids[i]!, providerId: 'credential', password: await (await auth.$context).password.hash(password) } });
      const login = await post('/api/auth/sign-in/email', { email: `${ids[i]}@example.invalid`, password });
      assert.equal(login.statusCode, 200, login.body);
      const cookie = login.cookies.map(row => `${row.name}=${row.value}`).join('; ');
      if (i) adminCookie = cookie; else userCookie = cookie;
    }
    await t.test('closed by default, authenticated and isolated from another account', async () => {
      assert.equal((await app.inject({ url: '/api/payments/methods' })).statusCode, 401);
      assert.equal((await app.inject({ url: '/api/admin/payments/settings', headers: headers() })).statusCode, 403);
      assert.equal((await post('/api/payments/orders', { requestId: randomUUID(), method: 'bank', purpose: 'wallet', amountCents: 3000, accountId: bank.id })).statusCode, 503);
      assert.equal(await balance(), 0n);
      const before = process.env.NOWPAYMENTS_IPN_SECRET; process.env.NOWPAYMENTS_IPN_SECRET = '';
      assert.equal((await app.inject({ url: '/api/payments/methods', headers: headers() })).json().crypto.enabled, false);
      process.env.NOWPAYMENTS_IPN_SECRET = before;
      const settings = await app.inject({ method: 'PUT', url: '/api/admin/payments/settings', headers: headers(true), payload: { accounts: [bank] } });
      assert.equal(settings.statusCode, 200, settings.body);
    });
    let transferId = '';
    await t.test('server order, immutable details, claim and no unverified credit', async () => {
      const input = { requestId: randomUUID(), method: 'bank', purpose: 'wallet', amountCents: 3000, accountId: bank.id };
      const first = await post('/api/payments/orders', input); assert.equal(first.statusCode, 201, first.body);
      transferId = first.json().order.id;
      const replay = await post('/api/payments/orders', input); assert.equal(replay.json().order.id, transferId);
      assert.equal((await post('/api/payments/orders', { ...input, amountCents: 3001 })).statusCode, 409);
      const other = await prisma.paymentOrder.create({ data: { userId: ids[2]!, requestId: randomUUID(), provider: 'bank_transfer', purpose: 'wallet', currency: 'BYN', amountCents: 1000, targetCents: 1000, status: 'waiting' } });
      assert.equal((await post(`/api/payments/orders/${other.id}/claim`, {})).statusCode, 404);
      assert.equal((await app.inject({ url: `/api/payments/orders/${other.id}`, headers: headers() })).statusCode, 404);
      assert.equal((await app.inject({ url: `/api/payments/orders/${transferId}`, headers: headers() })).json().order.id, transferId);
      const list = await app.inject({ url: '/api/payments/orders?userId='+ids[2], headers: headers() });
      assert.ok(list.json().orders.every((row: { userId: string }) => row.userId === ids[0]));
      assert.equal((await post(`/api/payments/orders/${transferId}/claim`, {})).statusCode, 200);
      assert.equal(await balance(), 0n);
    });
    await t.test('mismatch trips the operator detector; healthy concurrent approval credits once', async () => {
      const mismatch = await approve(transferId, 'qa-bank-001', 2999); assert.equal(mismatch.statusCode, 409);
      assert.equal(await balance(), 0n);
      assert.equal(await prisma.notification.count({ where: { userId: ids[1], eventKey: `payment:PAYMENT_BANK_MISMATCH:${transferId}` } }), 1);
      const results = await Promise.all(Array.from({ length: 5 }, () => approve(transferId, 'qa-bank-001')));
      assert.ok(results.every(response => response.statusCode === 200), results.map(row => row.body).join('\n'));
      assert.equal(await balance(), 3000n);
      assert.equal(await prisma.walletOperation.count({ where: { userId: ids[0], kind: 'external-topup' } }), 1);
      const duplicate = await create({ method: 'bank', purpose: 'wallet', amountCents: 3000, accountId: bank.id });
      assert.equal((await approve(duplicate.id, 'qa-bank-001')).statusCode, 409);
      assert.equal(await balance(), 3000n);
      assert.equal(await prisma.notification.count({ where: { userId: ids[1], eventKey: `payment:PAYMENT_REFERENCE_REUSED:${duplicate.id}` } }), 1);
      assert.equal(await prisma.notification.count({ where: { userId: ids[1], eventKey: `payment:PAYMENT_REFERENCE_REUSED:${transferId}` } }), 0);
    });
    await t.test('calendar detector withholds invalid access and persists one critical operator notice', async () => {
      const bad = await create({ method: 'bank', purpose: 'subscription', plan: 'pro', months: 3, accountId: bank.id });
      const good = await create({ method: 'bank', purpose: 'subscription', plan: 'pro', months: 3, accountId: bank.id });
      const badOrder = await prisma.paymentOrder.findUniqueOrThrow({ where: { id: bad.id } });
      const goodOrder = await prisma.paymentOrder.findUniqueOrThrow({ where: { id: good.id } });
      const start = new Date('2026-12-30T15:24:55.226Z');
      assert.equal(await prisma.$transaction(tx => verifyPaidPeriod(tx, badOrder, start, new Date('2027-03-28T15:24:55.226Z'))), false);
      assert.equal((await prisma.paymentOrder.findUniqueOrThrow({ where: { id: bad.id } })).status, 'review');
      assert.equal(await prisma.notification.count({ where: { userId: ids[1], eventKey: `payment:PAYMENT_SUBSCRIPTION_PERIOD_MISMATCH:${bad.id}` } }), 1);
      assert.equal(await prisma.$transaction(tx => verifyPaidPeriod(tx, goodOrder, start, new Date('2027-03-30T15:24:55.226Z'))), true);
      assert.equal(await prisma.notification.count({ where: { userId: ids[1], eventKey: `payment:PAYMENT_SUBSCRIPTION_PERIOD_MISMATCH:${good.id}` } }), 0);
      assert.equal(await prisma.walletOperation.count({ where: { userId: ids[0], kind: 'service-plan' } }), 0);
    });
    await t.test('subscription amount is derived on server, paid time is issued once', async () => {
      assert.equal((await app.inject({ method: 'PATCH', url: '/api/account/plan', headers: headers(), payload: { plan: 'pro' } })).statusCode, 402);
      const order = await create({ method: 'bank', purpose: 'subscription', plan: 'pro', amountCents: 1, accountId: bank.id });
      assert.equal(order.amountCents, 3000); assert.equal(order.targetCents, 3000);
      assert.equal((await approve(order.id, 'qa-bank-plan')).statusCode, 200);
      assert.equal((await approve(order.id, 'qa-bank-plan')).statusCode, 200);
      const usage = await app.inject({ url: '/api/account/usage', headers: headers() });
      assert.equal(usage.statusCode, 200, usage.body); assert.equal(usage.json().plan, 'pro'); assert.ok(usage.json().expiresAt);
      assert.equal(await balance(), 3000n);
      assert.equal(await prisma.walletOperation.count({ where: { userId: ids[0], kind: 'service-plan' } }), 1);
    });
    await t.test('crypto signed callbacks validate frozen price and bind unique payment identity', async () => {
      const order = await create({ method: 'crypto', purpose: 'wallet', amountCents: 3000 });
      assert.equal(order.amountCents, 1000); assert.equal(order.currency, 'USD');
      assert.ok(invoices.some(row => row.order_id === order.id && row.price_amount === 10));
      assert.equal((await app.inject({ method: 'POST', url: '/api/payments/nowpayments/webhook', headers: { 'x-nowpayments-sig': 'bad' }, payload: { order_id: order.id } })).statusCode, 403);
      await notice(order.id, { price_amount: 1 }); assert.equal(await balance(), 3000n);
      assert.equal(await prisma.notification.count({ where: { userId: ids[1], eventKey: `payment:PAYMENT_CALLBACK_MISMATCH:${order.id}` } }), 1);
      await Promise.all([notice(order.id, { payment_status: 'partially_paid', actually_paid: 5 }), notice(order.id, { payment_status: 'partially_paid', actually_paid: 7 }), notice(order.id)]);
      await notice(order.id, { payment_status: 'partially_paid', actually_paid: 2 });
      assert.equal(await balance(), 6000n);
      assert.equal((await prisma.paymentOrder.findUniqueOrThrow({ where: { id: order.id } })).creditedCents, 3000);
      const duplicate = await create({ method: 'crypto', purpose: 'wallet', amountCents: 3000 });
      await notice(duplicate.id, { payment_id: `crypto-${order.id}` });
      assert.equal(await balance(), 6000n);
      assert.equal(await prisma.notification.count({ where: { userId: ids[1], eventKey: `payment:PAYMENT_REFERENCE_REUSED:${duplicate.id}` } }), 1);
    });
    await t.test('underpayment never issues subscription; renewal extends paid period', async () => {
      const before = (await app.inject({ url: '/api/account/usage', headers: headers() })).json().expiresAt;
      const order = await create({ method: 'crypto', purpose: 'subscription', plan: 'pro', months: 3 });
      await notice(order.id, { actually_paid: 5 });
      assert.equal((await app.inject({ url: '/api/account/usage', headers: headers() })).json().expiresAt, before);
      assert.equal(await prisma.notification.count({ where: { userId: ids[1], eventKey: `payment:PAYMENT_UNDERPAID:${order.id}` } }), 1);
      await Promise.all(Array.from({ length: 4 }, () => notice(order.id)));
      const receipt = await prisma.walletOperation.findUniqueOrThrow({ where: { userId_requestId: { userId: ids[0]!, requestId: `external:${order.id}` } } });
      const months = (receipt.expiresAt!.getUTCFullYear() - new Date(before).getUTCFullYear()) * 12 + receipt.expiresAt!.getUTCMonth() - new Date(before).getUTCMonth();
      assert.equal(months, 3);
      const conflict = await post('/api/payments/orders', { requestId: randomUUID(), method: 'crypto', purpose: 'subscription', plan: 'hobby' });
      assert.equal(conflict.statusCode, 409);
    });
    await t.test('AI deposit and refund are separate from main wallet; late delivery cannot restore refund', async () => {
      const order = await create({ method: 'crypto', purpose: 'ai_balance', amountCents: 1000 });
      await notice(order.id);
      assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: ids[0]! } })).aiBalanceCents, 1000);
      await prisma.user.update({ where: { id: ids[0]! }, data: { aiBalanceCents: 100 } });
      await Promise.all([notice(order.id, { payment_status: 'refunded' }), notice(order.id, { payment_status: 'refunded' })]);
      await notice(order.id);
      assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: ids[0]! } })).aiBalanceCents, -900);
      assert.equal(await balance(), 6000n);
      assert.equal(await prisma.notification.count({ where: { userId: ids[1], eventKey: `payment:PAYMENT_REFUND_DEBT:${order.id}` } }), 1);
    });
    await t.test('settlement caps overpayment and rejects missing values', () => {
      assert.equal(settlementTarget(1000, 15, 10), 1000);
      assert.equal(settlementTarget(1000, 5, 10), 500);
      assert.equal(settlementTarget(1000, undefined, 10), null);
      assert.equal(settlementTarget(1000, null, 10), null);
      assert.equal(settlementTarget(1000, 1, 0), null);
    });
    await t.test('bank-funded AI deposit uses the frozen exchange quote and clears refund debt', async () => {
      const order = await create({ method: 'bank', purpose: 'ai_balance', amountCents: 1000, accountId: bank.id });
      assert.equal(order.currency, 'BYN'); assert.equal(order.amountCents, 3000);
      assert.equal((await approve(order.id, 'qa-bank-ai')).statusCode, 200);
      assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: ids[0]! } })).aiBalanceCents, 100);
      assert.equal(await balance(), 6000n);
    });
    await t.test('legacy crypto endpoint creates new orders and existing invoices cannot overcredit finished underpayment', async () => {
      const forwarded = await post('/api/payments/crypto/invoices', { amountUsd: 10 });
      assert.equal(forwarded.statusCode, 201, forwarded.body);
      assert.ok(await prisma.paymentOrder.findUnique({ where: { id: forwarded.json().orderId } }));
      const legacy = await prisma.cryptoPayment.create({ data: { userId: ids[0]!, amountUsdCents: 1000 } });
      const send = async (paid: number, status = 'finished') => {
        const body = { order_id: legacy.id, payment_id: `legacy-${legacy.id}`, payment_status: status,
          price_amount: 10, price_currency: 'usd', actually_paid: paid, pay_amount: 10 };
        const response = await app.inject({ method: 'POST', url: '/api/payments/nowpayments/webhook',
          headers: { 'x-nowpayments-sig': nowpaymentsSignature(body, process.env.NOWPAYMENTS_IPN_SECRET!) }, payload: body });
        assert.equal(response.statusCode, 200, response.body);
      };
      await send(5);
      assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: ids[0]! } })).aiBalanceCents, 600);
      await send(10); await send(10);
      assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: ids[0]! } })).aiBalanceCents, 1100);
      await send(10, 'refunded');
      assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: ids[0]! } })).aiBalanceCents, 100);
      assert.equal(await balance(), 6000n);
    });
    await t.test('main wallet refund reverses once without a false debt alert; rejection never credits', async () => {
      const order = await prisma.paymentOrder.findFirstOrThrow({ where: { userId: ids[0], provider: 'nowpayments', purpose: 'wallet', status: 'paid' } });
      await notice(order.id, { payment_status: 'refunded' }); await notice(order.id, { payment_status: 'refunded' });
      assert.equal(await balance(), 3000n);
      assert.equal(await prisma.notification.count({ where: { userId: ids[1], eventKey: `payment:PAYMENT_REFUND_DEBT:${order.id}` } }), 0);
      const rejected = await create({ method: 'bank', purpose: 'wallet', amountCents: 3000, accountId: bank.id });
      assert.equal((await post(`/api/admin/payments/orders/${rejected.id}/review`, { action: 'reject', note: 'No incoming bank transaction' }, true)).statusCode, 200);
      assert.equal((await approve(rejected.id, 'qa-rejected')).statusCode, 409);
      assert.equal(await balance(), 3000n);
    });
    await t.test('expired access falls back to free without deleting projects', async () => {
      const project = await prisma.project.create({ data: { ownerId: ids[0]!, name: 'Billing expiry retention QA' } });
      await prisma.walletOperation.updateMany({ where: { userId: ids[0], kind: 'service-plan' }, data: { expiresAt: new Date(Date.now() - 1000) } });
      assert.equal((await app.inject({ url: '/api/account/usage', headers: headers() })).json().plan, 'test');
      assert.ok(await prisma.project.findUnique({ where: { id: project.id } }));
    });
    await t.test('simultaneous payments for different plans preserve the second payment for operator review', async () => {
      const first = await create({ method: 'crypto', purpose: 'subscription', plan: 'pro' });
      const second = await create({ method: 'crypto', purpose: 'subscription', plan: 'hobby', months: 3 });
      await Promise.all([notice(first.id), notice(second.id)]);
      const orders = await prisma.paymentOrder.findMany({ where: { id: { in: [first.id, second.id] } } });
      assert.deepEqual(orders.map(order => order.status).sort(), ['paid', 'review']);
      assert.equal(await prisma.walletOperation.count({ where: { userId: ids[0], kind: 'service-plan', expiresAt: { gt: new Date() } } }), 1);
      const review = orders.find(order => order.status === 'review')!;
      assert.equal(await prisma.notification.count({ where: { userId: ids[1], eventKey: `payment:PAYMENT_PLAN_CONFLICT:${review.id}` } }), 1);
    });
  } finally {
    await app.close();
    await prisma.paymentSettings.upsert({ where: { id: 'main' }, create: { accounts: [] }, update: { accounts: Array.isArray(previousSettings?.accounts) ? previousSettings.accounts : [] } });
    await prisma.walletOperation.deleteMany({ where: { userId: { in: ids } } });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
    await prisma.$disconnect();
  }
});
