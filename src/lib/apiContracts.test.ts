import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { assertWalletApiContract } from './apiContracts.js';

test('missing wallet API is a critical startup failure rather than runtime 404', async () => {
  const messages: Array<{ level: number; code?: string }> = [];
  const app = Fastify({ logger: { stream: { write(line: string) { messages.push(JSON.parse(line)); } } } });
  app.get('/api/me/wallet/balances', async () => ({}));
  app.post('/api/me/wallet/transfer', async () => ({}));
  app.addHook('onReady', async () => assertWalletApiContract(app));
  try {
    await assert.rejects(async () => { await app.ready(); }, (error: unknown) => (error as { code?: string }).code === 'WALLET_API_CONTRACT_MISSING');
    assert.equal(messages.filter(row => row.level === 60 && row.code === 'WALLET_API_CONTRACT_MISSING').length, 1);
  } finally { await app.close(); }
});
test('complete financial API starts without a false critical alert', async () => {
  const app = Fastify();
  app.get('/api/me/wallet/balances', async () => ({}));
  app.get('/api/me/wallet/quote', async () => ({}));
  app.post('/api/me/wallet/transfer', async () => ({}));
  app.addHook('onReady', async () => assertWalletApiContract(app));
  try { await app.ready(); assert.equal((await app.inject('/api/me/wallet/balances')).statusCode, 200); }
  finally { await app.close(); }
});
