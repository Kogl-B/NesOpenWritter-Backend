import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mock, test } from 'node:test';

const database = new URL(process.env.DATABASE_URL ?? 'http://missing');
assert.ok(['127.0.0.1', 'localhost'].includes(database.hostname) && database.port === '5434', 'Local QA database only');
const origin = 'http://127.0.0.1:5615';
Object.assign(process.env, { NODE_ENV: 'test', LOG_LEVEL: 'fatal', BETTER_AUTH_URL: origin, FRONTEND_URL: origin, CORS_ORIGIN: origin, REQUIRE_EMAIL_VERIFICATION: 'false', TELEGRAM_BOT_TOKEN: '123456789:qa-fake-token', SENTRY_DSN: '' });
const realFetch = globalThis.fetch;
let banksAvailable = true;
let telegramAvailable = false;
let telegramCalls = 0;
globalThis.fetch = async input => {
  const url = String(input);
  if (url.includes('api.telegram.org')) { telegramCalls++; if (!telegramAvailable) throw new Error('QA Telegram offline'); return Response.json({ ok: true, result: { id: 123, username: 'qa_bot' } }); }
  if (!banksAvailable) throw new Error('QA banks unavailable');
  if (url.includes('api.nbrb.by')) return Response.json([
    { Cur_Abbreviation: 'USD', Cur_OfficialRate: 3, Cur_Scale: 1, Date: new Date().toISOString() },
    { Cur_Abbreviation: 'RUB', Cur_OfficialRate: 4, Cur_Scale: 100, Date: new Date().toISOString() },
  ]);
  if (url.includes('cbr.ru')) return new Response('<ValCurs Date="'+new Date().toISOString().slice(0,10).split('-').reverse().join('.')+'"><Valute><CharCode>BYN</CharCode><Nominal>1</Nominal><Value>25,00</Value></Valute><Valute><CharCode>USD</CharCode><Nominal>1</Nominal><Value>80,00</Value></Valute></ValCurs>');
  throw new Error('Unexpected external URL in wallet QA');
};
const { buildApp } = await import('../app.js');
const { prisma } = await import('../lib/prisma.js');
const { auth } = await import('../lib/auth.js');

test('wallet read contract, currency rates and immutable balances through HTTP', async (t) => {
  const app = await buildApp();
  const marker = randomUUID(); const ids = [`wallet-api-qa-${marker}`, `wallet-other-qa-${marker}`];
  const email = `${ids[0]}@example.invalid`, password = 'Wallet-QA-'+marker+'!';
  try {
    await prisma.user.createMany({ data: ids.map((id, i) => ({ id, email: `${id}@example.invalid`, name: 'Wallet API QA', emailVerified: true, walletBalanceCents: i ? 999n : 123n, aiBalanceCents: i ? 999 : 321, rubBalanceCents: i ? 999n : 456n })) });
    await prisma.account.create({ data: { userId: ids[0]!, accountId: ids[0]!, providerId: 'credential', password: await (await auth.$context).password.hash(password) } });
    const signIn = await app.inject({ method: 'POST', url: '/api/auth/sign-in/email', headers: { origin }, payload: { email, password } });
    assert.equal(signIn.statusCode, 200);
    const cookie = signIn.cookies.map(row => `${row.name}=${row.value}`).join('; ');
    const get = (path: string, signed = true) => app.inject({ method: 'GET', url: path, headers: signed ? { cookie, origin } : {} });
    await t.test('anonymous balances and quotes require authentication', async () => {
      assert.equal((await get('/api/me/wallet/balances', false)).statusCode, 401);
      assert.equal((await get('/api/me/wallet/quote?from=BYN&to=USD&amountCents=100', false)).statusCode, 401);
    });
    await t.test('all currencies come from the current account, never a requested user ID', async () => {
      const response = await get('/api/me/wallet/balances?userId='+ids[1]);
      assert.equal(response.statusCode, 200);
      assert.deepEqual(response.json(), { balances: { BYN: 123, USD: 321, RUB: 456 } });
    });
    await t.test('quote uses the official rates and makes no transfer', async () => {
      const response = await get('/api/me/wallet/quote?from=BYN&to=USD&amountCents=100');
      assert.equal(response.statusCode, 200);
      const quote = response.json().quote;
      assert.equal(quote.from, 'BYN'); assert.equal(quote.to, 'USD');
      assert.equal(quote.inputCents, 100); assert.equal(quote.outputCents, 33); assert.equal(quote.source, 'NBRB');
      assert.deepEqual((await get('/api/me/wallet/balances')).json().balances, { BYN: 123, USD: 321, RUB: 456 });
    });
    await t.test('invalid currencies and amounts are rejected', async () => {
      for (const query of ['from=BYN&to=BYN&amountCents=100','from=XYZ&to=USD&amountCents=100','from=BYN&to=USD&amountCents=0']) assert.equal((await get('/api/me/wallet/quote?'+query)).statusCode, 400);
    });
    await t.test('both bank sources are available through the same public API', async () => {
      const response = await get('/api/currency/rates'); assert.equal(response.statusCode, 200);
      assert.equal(response.json().banks.NBRB.available, true); assert.equal(response.json().banks.CBR.available, true);
    });
    await t.test('Telegram outage preserves the connection and recovers without HTTP 500', async () => {
      await prisma.publishAccount.create({ data: { userId: ids[0]!, platform: 'telegram', meta: { via: 'bot', telegramUserId: 'qa', chatId: '-1001', chatTitle: 'QA channel' } } });
      const responses = await Promise.all([get('/api/publish/telegram'), get('/api/publish/telegram'), get('/api/publish/telegram')]);
      for (const response of responses) {
        assert.equal(response.statusCode, 200);
        assert.equal(response.json().configured, true); assert.equal(response.json().available, false);
        assert.equal(response.json().linked, true); assert.equal(response.json().chatId, '-1001');
        assert.ok(response.json().error);
      }
      assert.equal(telegramCalls, 1, 'status retries must not flood the external API');
      mock.timers.enable({ apis: ['Date'], now: Date.now() }); mock.timers.tick(31_000); telegramAvailable = true;
      const restored = await get('/api/publish/telegram');
      assert.equal(restored.statusCode, 200); assert.equal(restored.json().available, true); assert.equal(restored.json().username, 'qa_bot');
      assert.equal(telegramCalls, 2); mock.timers.reset();
    });
    await t.test('autosave survives another short project edit without losing either change', async () => {
      const project = await prisma.project.create({ data: { ownerId: ids[0]!, name: 'QA concurrent autosave', settings: {} } });
      let locked!: () => void;
      const ready = new Promise<void>(resolve => { locked = resolve; });
      const blocker = prisma.$transaction(async tx => {
        await tx.$queryRaw`SELECT id FROM projects WHERE id = ${project.id} FOR UPDATE`;
        locked();
        await new Promise(resolve => setTimeout(resolve, 6100));
        await tx.project.update({ where: { id: project.id }, data: { settings: { preserved: 'first writer' } } });
      }, { timeout: 15_000 });
      await ready;
      const response = await app.inject({ method: 'PATCH', url: '/api/projects/'+project.id, headers: { cookie, origin }, payload: { settings: { afterLock: 'second writer' } } });
      await blocker;
      assert.equal(response.statusCode, 200, 'autosave must not fail after the default 5-second transaction budget');
      const saved = await prisma.project.findUniqueOrThrow({ where: { id: project.id } });
      assert.deepEqual(saved.settings, { preserved: 'first writer', afterLock: 'second writer' });
    });
    await t.test('transaction expiry keeps the Prisma code and carries a critical incident identifier', async () => {
      const { projectTransaction } = await import('../lib/projectTransaction.js');
      await assert.rejects(projectTransaction(async () => { throw Object.assign(new Error('QA transaction expiry'), { code: 'P2028' }); }),
        (error: unknown) => (error as { code?: string }).code === 'P2028' && (error as { incidentCode?: string }).incidentCode === 'PROJECT_WRITE_TRANSACTION_EXPIRED');
      assert.equal(await projectTransaction(async () => 'healthy'), 'healthy');
    });
    await t.test('unavailable official rates fail explicitly', async () => {
      mock.timers.enable({ apis: ['Date'], now: Date.now() }); mock.timers.tick(6 * 3600_000); banksAvailable = false;
      assert.equal((await get('/api/me/wallet/quote?from=BYN&to=USD&amountCents=100')).statusCode, 503);
      mock.timers.reset();
    });
  } finally {
    mock.timers.reset(); globalThis.fetch = realFetch;
    await app.close();
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
    await prisma.$disconnect();
  }
});
