import assert from 'node:assert/strict';
import { after, beforeEach, mock, test } from 'node:test';

Object.assign(process.env, { NODE_ENV: 'test', DATABASE_URL: process.env.DATABASE_URL ?? 'postgresql://unused:unused@127.0.0.1:5434/unused', BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET ?? 'metrics-test-secret-0000000000000000', BETTER_AUTH_URL: 'http://localhost:5173', LOG_LEVEL: 'fatal' });
mock.timers.enable({ apis: ['Date', 'setInterval'], now: 1_800_000_000_000 });
const { recordRequest, getMetrics, getDegradationAlerts, resetMetrics } = await import('./metrics.js');
const quiet = mock.method(console, 'warn', () => {});
const { logger } = await import('./logger.js');
const warnings = mock.method(logger, 'warn', () => {});
const notices = mock.method(logger, 'info', () => {});
after(() => { mock.timers.reset(); quiet.mock.restore(); });
beforeEach(() => { resetMetrics(); warnings.mock.resetCalls(); notices.mock.resetCalls(); });
const record = (durationMs = 900) => recordRequest({ route: '/api/projects', method: 'GET', statusCode: 200, durationMs, timestamp: Date.now(), dbQueries: 1, dbTimeMs: 3 });

test('one slow incident emits one alert until the route recovers', () => {
  for (let i = 0; i < 10; i++) record();
  mock.timers.tick(30_000);
  assert.equal(getDegradationAlerts().length, 1);
  mock.timers.tick(60_000);
  assert.equal(getDegradationAlerts().length, 1, 'unchanged samples must not produce repeated alerts');
  assert.equal(warnings.mock.callCount(), 1);
  assert.equal((warnings.mock.calls[0]?.arguments[0] as { code?: string }).code, 'METRICS_LATENCY_DEGRADED');
});

test('expired measurements cannot keep latency alarms or p95 alive', () => {
  for (let i = 0; i < 10; i++) record();
  mock.timers.tick(30_000);
  assert.equal(getDegradationAlerts().length, 1);
  mock.timers.tick(5 * 60_000 + 1);
  assert.equal(getDegradationAlerts().length, 0);
  assert.equal(getMetrics().topRoutes[0]?.p95Ms, 0);
  assert.equal(getMetrics().topRoutes[0]?.windowCount, 0);
  assert.equal((notices.mock.calls[0]?.arguments[0] as { code?: string }).code, 'METRICS_LATENCY_EXPIRED');
});

test('a genuine new slow incident is still detected after recovery', () => {
  for (let i = 0; i < 10; i++) record();
  mock.timers.tick(30_000);
  for (let i = 0; i < 128; i++) record(20);
  mock.timers.tick(30_000);
  assert.equal(getDegradationAlerts().length, 0);
  for (let i = 0; i < 128; i++) record(1100);
  mock.timers.tick(30_000);
  assert.equal(getDegradationAlerts().length, 1);
  assert.equal(getDegradationAlerts()[0]?.p95Ms, 1100);
});
