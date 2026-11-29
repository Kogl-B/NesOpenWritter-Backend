import assert from 'node:assert/strict';
import { test } from 'node:test';
import { metricRoute } from './metricRoute.js';

test('authentication operations have independent metric labels', () => {
  assert.equal(metricRoute('/api/auth/*', '/api/auth/sign-in/email'), '/api/auth/sign-in/email');
  assert.equal(metricRoute('/api/auth/*', '/api/auth/request-password-reset'), '/api/auth/request-password-reset');
});
test('tokens, OAuth providers and unmatched IDs cannot leak into metrics', () => {
  assert.equal(metricRoute('/api/auth/*', '/api/auth/reset-password/secret?callbackURL=private'), '/api/auth/reset-password/:token');
  assert.equal(metricRoute('/api/auth/*', '/api/auth/callback/google?code=private'), '/api/auth/callback/:provider');
  assert.equal(metricRoute(undefined, '/missing/private-value?token=secret'), '[unmatched]');
  assert.equal(metricRoute('/api/auth/*', '/api/auth/arbitrary-secret'), '/api/auth/*');
  assert.equal(metricRoute('/api/projects/:id', '/api/projects/private-id'), '/api/projects/:id');
});
