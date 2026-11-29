import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL ??= 'postgresql://unused:unused@127.0.0.1:5434/unused';
process.env.BETTER_AUTH_SECRET ??= 'auth-log-test-secret-00000000000000000';
process.env.BETTER_AUTH_URL ??= 'http://localhost:5173';
const { logger, logAuthEvent } = await import('./logger.js');
test('expected auth warnings retain warning severity without secret details', () => {
  const warn = mock.method(logger, 'warn', () => {});
  const error = mock.method(logger, 'error', () => {});
  try {
    logAuthEvent('warn', 'User not found', { token: 'private-token', password: 'private-password' });
    assert.equal(warn.mock.callCount(), 1); assert.equal(error.mock.callCount(), 0);
    assert.deepEqual(warn.mock.calls[0]?.arguments, [{ source: 'better-auth' }, 'User not found']);
    logAuthEvent('error', 'Mail failed', { token: 'private-token' });
    assert.equal(error.mock.callCount(), 1);
    assert.deepEqual(error.mock.calls[0]?.arguments, [{ source: 'better-auth' }, 'Mail failed']);
  } finally { warn.mock.restore(); error.mock.restore(); }
});
