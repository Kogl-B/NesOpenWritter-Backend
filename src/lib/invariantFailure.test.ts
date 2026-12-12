import assert from 'node:assert/strict';
import test from 'node:test';
import { CLIENT_INVARIANT_CODES, alertInvariantOperators } from './invariantFailure.js';

test('system write failures use the existing critical operator notification channel', async () => {
  assert(CLIENT_INVARIANT_CODES.has('SYSTEM_LAYOUT_SAVE_FAILED'));
  const sent: any[] = [];
  const db = {
    user: { findMany: async () => [{ id: 'qa-operator' }] },
    notification: { createMany: async (input: unknown) => { sent.push(input); } },
  };
  await alertInvariantOperators('SYSTEM_LAYOUT_SAVE_FAILED', 'tm-0rb2g:qa-run:module', db as never);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].data[0].userId, 'qa-operator');
  assert.match(sent[0].data[0].body, /SYSTEM_LAYOUT_SAVE_FAILED.*tm-0rb2g:qa-run:module/);
  assert.equal(sent[0].skipDuplicates, true);
});
