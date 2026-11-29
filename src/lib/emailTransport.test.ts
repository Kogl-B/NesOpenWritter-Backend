import assert from 'node:assert/strict';
import { test } from 'node:test';
import nodemailer from 'nodemailer';
import { createMailSender, emailProvider, EmailDeliveryError } from './emailTransport.js';

const message = { to: 'qa@example.invalid', subject: 'Reset', html: '<p>Reset</p>', text: 'Reset' };
const smtp = { EMAIL_FROM: 'OpenWritter <sender@example.invalid>', SMTP_HOST: 'smtp.example.invalid', SMTP_USER: 'sender', SMTP_PASSWORD: 'private-password' };

test('missing and incomplete mail configuration are not deliverable', async () => {
  assert.equal(emailProvider({ EMAIL_FROM: 'sender@example.invalid' }), null);
  assert.equal(emailProvider({ ...smtp, SMTP_PASSWORD: '' }), null);
  await assert.rejects(createMailSender({ EMAIL_FROM: smtp.EMAIL_FROM }).send(message), { code: 'EMAIL_NOT_CONFIGURED' });
});

test('explicit provider selection does not silently fall back', () => {
  assert.equal(emailProvider({ ...smtp, RESEND_API_KEY: 're_fake', EMAIL_TRANSPORT: 'smtp' }), 'smtp');
  assert.equal(emailProvider({ ...smtp, RESEND_API_KEY: 're_fake', EMAIL_TRANSPORT: 'resend' }), 'resend');
  assert.equal(emailProvider({ ...smtp, EMAIL_TRANSPORT: 'resend' }), null);
});

test('SMTP sends through TLS and requires recipient acceptance', async t => {
  let config: Record<string, unknown> | undefined;
  const sent: unknown[] = [];
  t.mock.method(nodemailer, 'createTransport', ((options: unknown) => {
    config = options as Record<string, unknown>;
    return { sendMail: async (data: unknown) => { sent.push(data); return { accepted: [message.to], rejected: [], messageId: 'smtp-id' }; } };
  }) as unknown as typeof nodemailer.createTransport);
  const sender = createMailSender(smtp);
  assert.deepEqual(await sender.send(message), { provider: 'smtp', id: 'smtp-id' });
  assert.equal(config?.secure, true);
  assert.equal(config?.port, 465);
  assert.deepEqual(config?.tls, { minVersion: 'TLSv1.2' });
  assert.equal(config?.disableFileAccess, true);
  assert.equal(config?.disableUrlAccess, true);
  assert.deepEqual(sent, [{ from: smtp.EMAIL_FROM, ...message }]);
});

test('submission on port 587 requires STARTTLS', async t => {
  let config: Record<string, unknown> | undefined;
  t.mock.method(nodemailer, 'createTransport', ((options: unknown) => {
    config = options as Record<string, unknown>;
    return { sendMail: async () => ({ accepted: [message.to], rejected: [], messageId: 'id' }) };
  }) as unknown as typeof nodemailer.createTransport);
  await createMailSender({ ...smtp, SMTP_PORT: 587 }).send(message);
  assert.equal(config?.secure, false);
  assert.equal(config?.requireTLS, true);
});

test('rejected recipients fail instead of being reported as sent', async t => {
  t.mock.method(nodemailer, 'createTransport', (() => ({
    sendMail: async () => ({ accepted: [], rejected: [message.to], messageId: 'rejected' }),
  })) as unknown as typeof nodemailer.createTransport);
  await assert.rejects(createMailSender(smtp).send(message), { code: 'EMAIL_DELIVERY_FAILED' });
});

test('SMTP failures never expose credentials or message links and do not retry another provider', async t => {
  t.mock.method(nodemailer, 'createTransport', (() => ({
    sendMail: async () => { throw new Error('private-password token=secret'); },
  })) as unknown as typeof nodemailer.createTransport);
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Must not use fallback'); });
  await assert.rejects(createMailSender({ ...smtp, RESEND_API_KEY: 're_fake' }).send(message), error => {
    assert.ok(error instanceof EmailDeliveryError);
    assert.equal(error.code, 'EMAIL_DELIVERY_FAILED');
    assert.doesNotMatch(error.message, /private-password|secret/);
    return true;
  });
  assert.equal(fetch.mock.callCount(), 0);
});

test('Resend acceptance includes a provider message id', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ id: 'resend-id' }), {
    status: 200, headers: { 'content-type': 'application/json' },
  }));
  assert.deepEqual(await createMailSender({ EMAIL_FROM: smtp.EMAIL_FROM, RESEND_API_KEY: 're_fake' }).send(message),
    { provider: 'resend', id: 'resend-id' });
});

test('Resend provider rejection is a delivery error', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ name: 'validation_error', message: 'rejected' }), {
    status: 403, headers: { 'content-type': 'application/json' },
  }));
  await assert.rejects(createMailSender({ EMAIL_FROM: smtp.EMAIL_FROM, RESEND_API_KEY: 're_fake' }).send(message), { code: 'EMAIL_DELIVERY_FAILED' });
});
