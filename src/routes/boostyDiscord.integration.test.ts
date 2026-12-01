import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
const database = new URL(process.env.DATABASE_URL ?? 'http://missing');
assert.ok(['127.0.0.1', 'localhost'].includes(database.hostname) && database.port === '5434' && database.searchParams.get('schema') === 'billing_qa_discord_tm7q5jk', 'Isolated Discord QA schema only');
const origin = 'http://127.0.0.1:5173';
Object.assign(process.env, { NODE_ENV: 'test', LOG_LEVEL: 'fatal', BETTER_AUTH_URL: origin, FRONTEND_URL: origin,
  CORS_ORIGIN: origin, REQUIRE_EMAIL_VERIFICATION: 'false', SENTRY_DSN: '', CRYPTO_PAYMENTS_ENABLED: 'false' });
const guild = '1352386284416667699', role = '1352386284986962044', discordId = '1352386284986962046';
let mode = 'active', tokenMode = 'ok', refreshes = 0, hold: (() => void) | undefined, entered: (() => void) | undefined;
const calls: Array<{ url: string; method: string }> = [];
globalThis.fetch = async (input, init) => {
  const url = String(input), method = init?.method ?? 'GET'; calls.push({ url, method });
  if (url.includes('api.nbrb.by')) return Response.json([{ Cur_Abbreviation: 'USD', Cur_OfficialRate: 3, Cur_Scale: 1, Date: new Date().toISOString() }, { Cur_Abbreviation: 'RUB', Cur_OfficialRate: 4, Cur_Scale: 100, Date: new Date().toISOString() }]);
  if (url === 'https://discord.com/api/oauth2/token') {
    if (tokenMode === 'revoked') return Response.json({ error: 'invalid_grant' }, { status: 400 });
    if (String(init?.body).includes('refresh_token')) refreshes++;
    return Response.json({ access_token: 'qa-access-' + refreshes, refresh_token: 'qa-refresh-' + refreshes, expires_in: 3600, token_type: 'Bearer', scope: 'identify guilds.members.read' });
  }
  if (url.endsWith('/users/@me')) return Response.json({ id: discordId, username: 'qa-subscriber', global_name: 'QA подписчик' });
  if (url.endsWith('/member')) {
    if (mode === 'held') { entered?.(); await new Promise<void>(resolve => { hold = resolve; }); }
    if (mode === 'failure') return Response.json({}, { status: 503 });
    if (mode === 'guild_missing') return Response.json({ code: 10004 }, { status: 404 });
    if (mode === 'absent') return Response.json({ code: 10007 }, { status: 404 });
    if (mode === 'malformed') return Response.json({ roles: [Number(role)] });
    return Response.json({ roles: mode === 'inactive' ? [] : [role], user: { id: discordId } });
  }
  if (url.includes('/api/webhooks/')) { assert.equal(method, 'GET'); return Response.json({ id: guild, type: 1, guild_id: guild, channel_id: role, name: 'QA Hook' }); }
  throw new Error('External network forbidden in Discord QA');
};
const { buildApp } = await import('../app.js');
const { prisma } = await import('../lib/prisma.js');
const { auth } = await import('../lib/auth.js');
const { sealSecret, openSecret } = await import('../lib/ai/secret.js');
const discord = await import('../lib/boostyDiscord.js');
const { serviceAccess, changeServicePlan } = await import('../lib/serviceSubscriptions.js');

test('Discord OAuth, role lifecycle and independent paid access in real PostgreSQL', async t => {
  const app = await buildApp(), marker = randomUUID();
  const ids = ['user', 'admin', 'other'].map(label => 'discord-qa-' + label + '-' + marker);
  const cookies: string[] = [];
  const config = { enabled: true, guildId: guild, clientId: '1352386284986962047', clientSecret: 'QA-SECRET-NEVER-RETURN', roles: [{ roleId: role, plan: 'pro' as const }], boostyUrl: 'https://boosty.to/qa' };
  const headers = (i = 0) => ({ cookie: cookies[i] ?? '', origin });
  const sync = async () => { await prisma.boostyDiscordLink.updateMany({ where: { userId: ids[0]! }, data: { lastAttemptAt: null, nextCheckAt: new Date(0) } }); return discord.syncDiscordSubscription(ids[0]!, true); };
  const begin = async (i = 0) => {
    const start = await app.inject({ method: 'POST', url: '/api/subscriptions/boosty/discord/start', headers: headers(i) });
    assert.equal(start.statusCode, 200, start.body);
    const url = new URL(start.json().url);
    assert.equal(url.origin, 'https://discord.com'); assert.equal(url.searchParams.get('scope'), 'identify guilds.members.read');
    return url.searchParams.get('state')!;
  };
  const callback = async (state: string, i = 0) => app.inject({ url: '/api/subscriptions/boosty/discord/callback?' + new URLSearchParams({ state, code: 'qa-code' }), headers: headers(i) });
  try {
    await prisma.boostyDiscordConfig.deleteMany();
    await prisma.user.createMany({ data: ids.map((id, i) => ({ id, email: id + '@example.invalid', name: 'Discord QA', emailVerified: true, accountStatus: i === 1 ? 'admin' : 'test', walletBalanceCents: 10000n })) });
    for (const id of ids) {
      const password = 'QA-' + marker + '!';
      await prisma.account.create({ data: { userId: id, accountId: id, providerId: 'credential', password: await (await auth.$context).password.hash(password) } });
      const login = await app.inject({ method: 'POST', url: '/api/auth/sign-in/email', headers: { origin }, payload: { email: id + '@example.invalid', password } });
      assert.equal(login.statusCode, 200, login.body); cookies.push(login.cookies.map(row => row.name + '=' + row.value).join('; '));
    }
    await t.test('administrator-only, disabled until complete, secrets stay encrypted', async () => {
      assert.equal((await app.inject({ url: '/api/admin/subscriptions/boosty/discord' })).statusCode, 401);
      assert.equal((await app.inject({ url: '/api/admin/subscriptions/boosty/discord', headers: headers() })).statusCode, 403);
      assert.equal((await app.inject({ method: 'POST', url: '/api/subscriptions/boosty/discord/start', headers: headers() })).statusCode, 503);
      const incomplete = await app.inject({ method: 'PUT', url: '/api/admin/subscriptions/boosty/discord', headers: headers(1), payload: { ...config, clientSecret: '' } });
      assert.equal(incomplete.statusCode, 400);
      assert.equal((await app.inject({ method: 'PUT', url: '/api/admin/subscriptions/boosty/discord', headers: headers(1), payload: { ...config, boostyUrl: '' } })).statusCode, 400);
      const saved = await app.inject({ method: 'PUT', url: '/api/admin/subscriptions/boosty/discord', headers: headers(1), payload: config });
      assert.equal(saved.statusCode, 200, saved.body); assert.equal(saved.json().hasSecret, true);
      assert.ok(!saved.body.includes(config.clientSecret) && !saved.body.includes('clientSecretCipher'));
      assert.notEqual((await prisma.boostyDiscordConfig.findUniqueOrThrow({ where: { id: 'main' } })).clientSecretCipher, config.clientSecret);
    });
    await t.test('existing hook supplies guild via GET and preserves OAuth settings', async () => {
      await prisma.publishAccount.create({ data: { userId: ids[1]!, platform: 'discord', label: 'QA', secretCipher: sealSecret('https://discord.com/api/webhooks/' + guild + '/QA-token-long-enough-for-Discord-parser-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx'), meta: {} } });
      const result = await app.inject({ method: 'POST', url: '/api/admin/subscriptions/boosty/discord/import-hook', headers: headers(1) });
      assert.equal(result.statusCode, 200, result.body); assert.equal(result.json().guildId, guild); assert.equal(result.json().canReadRoles, false);
      const saved = await discord.discordSettings(); assert.equal(saved.hasSecret, true); assert.equal(saved.ready, true);
    });
    await t.test('single-use state is bound to website user and session, newer start replaces old', async () => {
      const old = await begin(); const current = await begin();
      const flow = await prisma.boostyDiscordFlow.findFirstOrThrow({ where: { userId: ids[0]! } });
      await assert.rejects(discord.finishDiscordLink(ids[0]!, 'wrong-session', current, 'qa'), /устарела/);
      assert.equal(new URL((await callback(old)).headers.location!).searchParams.get('discord_boosty'), 'failed');
      assert.equal(new URL((await callback(current, 2)).headers.location!).searchParams.get('discord_boosty'), 'failed');
      assert.equal(flow.claimedAt, null);
      const done = await callback(current); assert.equal(done.statusCode, 302);
      assert.equal(new URL(done.headers.location!).searchParams.get('discord_boosty'), 'connected');
      assert.equal(new URL((await callback(current)).headers.location!).searchParams.get('discord_boosty'), 'failed');
    });
    await t.test('verified role grants access only, one zero-value receipt, no fabricated paid date', async () => {
      const access = await serviceAccess(prisma, ids[0]!); assert.equal(access.plan, 'pro'); assert.equal(access.source, 'boosty_discord'); assert.equal(access.expiresAt, null);
      assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: ids[0]! } })).walletBalanceCents, 10000n);
      await sync(); await sync();
      const receipts = await prisma.walletOperation.findMany({ where: { userId: ids[0]! } });
      assert.equal(receipts.length, 1); assert.equal(receipts[0]!.sourceCents, 0); assert.equal(receipts[0]!.receivedCents, 0);
      assert.equal(await prisma.paymentOrder.count({ where: { userId: ids[0]! } }), 0);
      assert.equal(await prisma.notification.count({ where: { userId: ids[1]!, eventKey: { startsWith: 'boosty-discord:' } } }), 0);
    });
    await t.test('one Discord identity cannot grant access to two website accounts', async () => {
      const result = await callback(await begin(2), 2);
      assert.equal(new URL(result.headers.location!).searchParams.get('discord_boosty'), 'already_linked');
      assert.equal((await serviceAccess(prisma, ids[2]!)).plan, 'test');
    });
    await t.test('wallet purchase starts now despite external lease; paid source survives role loss', async () => {
      const before = Date.now();
      const paid = await changeServicePlan(prisma, ids[0]!, 'hobby', { requestId: randomUUID(), amountCents: 500 });
      assert.ok('paymentId' in paid);
      const access = await serviceAccess(prisma, ids[0]!); assert.equal(access.plan, 'pro'); assert.equal(access.paidPlan, 'hobby');
      assert.ok(+access.paidExpiresAt! > before + 27 * 86400000);
      assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: ids[0]! } })).plan, 'pro');
      mode = 'inactive'; await sync();
      const fallback = await serviceAccess(prisma, ids[0]!); assert.equal(fallback.plan, 'hobby'); assert.equal(fallback.source, 'payment');
      assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: ids[0]! } })).plan, 'hobby');
      mode = 'active'; await sync();
    });
    await t.test('provider outages and unknown guild retain bounded grace; malformed data alerts once', async () => {
      mode = 'guild_missing'; assert.equal((await sync()).status, 'stale'); assert.equal((await serviceAccess(prisma, ids[0]!)).plan, 'pro');
      mode = 'malformed'; await sync(); await sync();
      assert.equal(await prisma.notification.count({ where: { userId: ids[1]!, eventKey: { startsWith: 'boosty-discord:DISCORD_MEMBER_INVALID:' } } }), 1);
      const expired = new Date(Date.now() - 1000);
      await prisma.boostyDiscordLink.update({ where: { userId: ids[0]! }, data: { validUntil: expired } });
      mode = 'failure'; assert.equal((await sync()).status, 'expired');
      assert.equal((await serviceAccess(prisma, ids[0]!)).plan, 'hobby');
      mode = 'active'; await sync();
    });
    await t.test('unknown member revokes external access immediately, paid receipt unchanged', async () => {
      const before = (await serviceAccess(prisma, ids[0]!)).paidExpiresAt;
      mode = 'absent'; assert.equal((await sync()).status, 'inactive'); assert.equal((await serviceAccess(prisma, ids[0]!)).plan, 'hobby');
      assert.equal(+(await serviceAccess(prisma, ids[0]!)).paidExpiresAt!, +before!);
      mode = 'active'; await sync();
    });
    await t.test('rotated refresh token persists even when membership request fails', async () => {
      const link = await prisma.boostyDiscordLink.findUniqueOrThrow({ where: { userId: ids[0]! } });
      const token = JSON.parse(openSecret(link.tokenCipher)); token.expiresAt = 0;
      await prisma.boostyDiscordLink.update({ where: { userId: ids[0]! }, data: { tokenCipher: sealSecret(JSON.stringify(token)) } });
      mode = 'failure'; const before = refreshes; await sync(); assert.equal(refreshes, before + 1);
      assert.equal(JSON.parse(openSecret((await prisma.boostyDiscordLink.findUniqueOrThrow({ where: { userId: ids[0]! } })).tokenCipher)).refreshToken, 'qa-refresh-' + refreshes);
      mode = 'active'; await sync();
    });
    await t.test('unlink during in-flight role read cannot resurrect access', async () => {
      mode = 'held'; const started = new Promise<void>(resolve => { entered = resolve; });
      const pending = sync(); await Promise.race([started, pending.then(() => { throw new Error('Sync finished before held membership read'); })]);
      await discord.unlinkDiscordSubscription(ids[0]!); hold!(); await pending;
      assert.equal(await prisma.boostyDiscordLink.count({ where: { userId: ids[0]! } }), 0);
      assert.equal((await serviceAccess(prisma, ids[0]!)).plan, 'hobby');
      mode = 'active'; await callback(await begin());
    });
    await t.test('configuration revision rejects late roles and never restores old grant', async () => {
      mode = 'held'; const started = new Promise<void>(resolve => { entered = resolve; });
      const pending = sync(); await Promise.race([started, pending.then(() => { throw new Error('Sync finished before held membership read'); })]);
      await discord.saveDiscordSettings({ ...config, roles: [{ roleId: role, plan: 'amateur' }] }); hold!(); await pending;
      assert.equal((await serviceAccess(prisma, ids[0]!)).plan, 'hobby');
      mode = 'active'; await sync(); assert.equal((await serviceAccess(prisma, ids[0]!)).plan, 'amateur');
    });
    await t.test('revoked OAuth removes only external access', async () => {
      const link = await prisma.boostyDiscordLink.findUniqueOrThrow({ where: { userId: ids[0]! } });
      const token = JSON.parse(openSecret(link.tokenCipher)); token.expiresAt = 0;
      await prisma.boostyDiscordLink.update({ where: { userId: ids[0]! }, data: { tokenCipher: sealSecret(JSON.stringify(token)) } });
      tokenMode = 'revoked'; const result = await sync(); assert.equal(result.status, 'revoked'); assert.equal(result.active, false);
      assert.equal((await serviceAccess(prisma, ids[0]!)).plan, 'hobby');
      assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: ids[0]! } })).walletBalanceCents, 9500n);
      assert.ok(calls.filter(call => call.url.includes('/api/webhooks/')).every(call => call.method === 'GET'));
    });
  } finally {
    hold?.(); await app.close();
    await prisma.walletOperation.deleteMany({ where: { userId: { in: ids } } });
    await prisma.notification.deleteMany({ where: { userId: { in: ids } } });
    await prisma.user.deleteMany({ where: { id: { in: ids } } }); await prisma.boostyDiscordConfig.deleteMany(); await prisma.$disconnect();
  }
});
