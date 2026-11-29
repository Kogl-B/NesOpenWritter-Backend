import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.NODE_ENV = 'test';
process.env.DATABASE_URL ??= 'postgresql://unused:unused@127.0.0.1:5434/unused';
process.env.BETTER_AUTH_SECRET ??= 'email-regression-test-secret-0000000000';
process.env.BETTER_AUTH_URL ??= 'http://localhost:5173';
delete process.env.RESEND_API_KEY;
delete process.env.SMTP_HOST;
const { sendPasswordResetEmail } = await import('./email.js');

test('password recovery must not claim delivery when no mail service is configured', async () => {
  await assert.rejects(sendPasswordResetEmail({
    to: 'qa@example.invalid', resetUrl: 'https://example.invalid/reset-password?token=not-a-real-token',
  }), /почт|email|mail/i);
});
