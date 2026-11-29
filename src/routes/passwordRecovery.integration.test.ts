import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import Fastify from 'fastify';
import nodemailer from 'nodemailer';

test('recovery account validation, mail outcome and rate limit', async (t) => {
  const database = new URL(process.env.DATABASE_URL ?? 'http://not-configured');
  assert.ok(['localhost', '127.0.0.1'].includes(database.hostname), 'Use a local QA database');
  assert.match(database.pathname, /^\/(nesopenwritter|ow_recovery_qa_[a-z0-9_]+)$/);
  const origin = 'http://127.0.0.1:5603';
  Object.assign(process.env, {
    NODE_ENV: 'test', LOG_LEVEL: 'fatal', FRONTEND_URL: origin, BETTER_AUTH_URL: origin,
    CORS_ORIGIN: origin, SMTP_HOST: 'smtp.qa.invalid', SMTP_USER: 'qa', SMTP_PASSWORD: 'qa',
    EMAIL_TRANSPORT: 'smtp', RESEND_API_KEY: '', EMAIL_FROM: 'QA <qa@example.invalid>', SENTRY_DSN: '',
  });
  const calls: string[] = [];
  const originalTransport = nodemailer.createTransport;
  nodemailer.createTransport = (() => ({ sendMail: async ({ to }: { to: string }) => {
    calls.push(to);
    if (to.startsWith('failed-')) throw new Error('QA SMTP rejection');
    return { accepted: [to], rejected: [], messageId: 'qa-message' };
  } })) as typeof nodemailer.createTransport;
  const { prisma } = await import('../lib/prisma.js');
  const { default: authPlugin } = await import('../plugins/auth.js');
  const app = Fastify();
  const marker = randomUUID();
  const known = { id: `recovery-qa-${marker}`, email: `recovery-${marker}@example.invalid` };
  const failed = { id: `recovery-fail-${marker}`, email: `failed-${marker}@example.invalid` };
  const ids = [known.id, failed.id];
  const post = (email: string, ip: string, includeOrigin = true) => app.inject({
    method: 'POST', url: '/api/auth/request-password-reset', remoteAddress: ip,
    headers: { host: '127.0.0.1:5603', ...(includeOrigin ? { origin } : {}) },
    payload: { email, redirectTo: '/reset-password' },
  });
  try {
    await prisma.user.createMany({ data: [known, failed].map(user => ({ ...user, name: 'Recovery QA', emailVerified: true })) });
    await app.register(authPlugin);
    await t.test('unknown account gets 404 without token or mail', async () => {
      const before = await prisma.verification.count({ where: { value: { in: ids } } });
      const response = await post(`missing-${marker}@example.invalid`, '127.0.1.1');
      assert.equal(response.statusCode, 404);
      assert.equal(response.json().code, 'ACCOUNT_NOT_FOUND');
      assert.equal(calls.length, 0);
      assert.equal(await prisma.verification.count({ where: { value: { in: ids } } }), before);
    });
    await t.test('known email is normalized and produces one expiring token', async () => {
      const response = await post(`  ${known.email.toUpperCase()}  `, '127.0.1.2');
      assert.equal(response.statusCode, 200);
      assert.deepEqual(calls, [known.email]);
      const tokens = await prisma.verification.findMany({ where: { value: known.id } });
      assert.equal(tokens.length, 1);
      const token = tokens[0];
      assert.ok(token);
      assert.match(token.identifier, /^reset-password:/);
      assert.ok(token.expiresAt.getTime() > Date.now() + 59 * 60_000);
    });
    await t.test('mail rejection returns 503 and creates an operator report', async () => {
      const response = await post(failed.email, '127.0.1.3');
      assert.equal(response.statusCode, 503);
      assert.equal(response.json().code, 'EMAIL_DELIVERY_UNAVAILABLE');
      assert.equal(await prisma.appErrorReport.count({ where: { userId: failed.id, message: { contains: 'AUTH_EMAIL_DELIVERY_FAILED' } } }), 1);
    });
    await t.test('unknown addresses cannot bypass the existing request limit', async () => {
      for (let i = 0; i < 3; i++) assert.equal((await post(`missing-${i}-${marker}@example.invalid`, '127.0.1.4')).statusCode, 404);
      assert.equal((await post(`missing-last-${marker}@example.invalid`, '127.0.1.4')).statusCode, 429);
      assert.equal(calls.length, 2);
    });
    await t.test('invalid email and missing origin are rejected before delivery', async () => {
      assert.equal((await post('invalid-address', '127.0.1.5')).statusCode, 400);
      assert.equal((await post(known.email, '127.0.1.6', false)).statusCode, 403);
      assert.equal(calls.length, 2);
    });
  } finally {
    await app.close();
    await prisma.verification.deleteMany({ where: { value: { in: ids } } });
    await prisma.appErrorReport.deleteMany({ where: { userId: { in: ids } } });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
    await prisma.$disconnect();
    nodemailer.createTransport = originalTransport;
  }
});
