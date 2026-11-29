import type { FastifyInstance } from 'fastify';
import { captureError } from './sentry.js';

const walletRoutes = [
  { method: 'GET', url: '/api/me/wallet/balances' },
  { method: 'GET', url: '/api/me/wallet/quote' },
  { method: 'POST', url: '/api/me/wallet/transfer' },
] as const;

/** Refuse an incomplete release before traffic reaches its financial API. */
export function assertWalletApiContract(app: FastifyInstance): void {
  const missing = walletRoutes.filter(route => !app.hasRoute(route));
  if (!missing.length) return;
  const error = Object.assign(new Error('Не зарегистрированы обязательные маршруты кошелька'), { code: 'WALLET_API_CONTRACT_MISSING' });
  const context = { code: error.code, missing, source: 'apiContracts.ts' };
  app.log.fatal(context, error.message);
  captureError(error, context);
  throw error;
}
