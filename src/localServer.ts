/** Локальный runtime: единое приложение, единый пул БД и один набор фоновых работ. */
export {};
const database = new URL(process.env.DATABASE_URL ?? '');
if (!['localhost', '127.0.0.1'].includes(database.hostname)
    || database.port !== '5434' || database.pathname !== '/nesopenwritter') {
  throw new Error('LOCAL_RUNTIME_DATABASE_TARGET_INVALID');
}
database.searchParams.set('connection_limit', '8');
database.searchParams.set('pool_timeout', '10');
process.env.DATABASE_URL = database.href;
Object.assign(process.env, {
  NODE_ENV: 'test', HOST: '127.0.0.1',
  PORT: process.env.OW_LOCAL_API_PORT ?? '8188',
  FRONTEND_URL: 'http://127.0.0.1:5173', BETTER_AUTH_URL: 'http://127.0.0.1:5173',
  CORS_ORIGIN: 'http://127.0.0.1:5173,http://localhost:5173',
  LOG_LEVEL: 'warn', SENTRY_DSN: '', PUBLIC_SITE_ENABLED: 'false',
  CRYPTO_PAYMENTS_ENABLED: 'false',
});

const { buildApp } = await import('./app.js');
const routes: Array<{ method: string | string[]; url: string }> = [];
const app = await buildApp((route) => routes.push({ method: route.method, url: route.url }));
app.addHook('onSend', async (_request, reply, payload) => {
  reply.header('X-OpenWritter-Runtime', 'unified');
  return payload;
});
app.get('/api/local-runtime', async () => ({
  service: 'openwritter-unified-backend', version: 1,
  source: process.env.OW_RUNTIME_SOURCE ?? 'unpublished', pid: process.pid,
  routes,
}));
await app.listen({ host: '127.0.0.1', port: Number(process.env.PORT) });

const background: Array<{ stop(): void }> = [];
if (process.env.OW_LOCAL_BACKGROUND === 'true') {
  const { startAiJobs } = await import('./lib/ai/jobs.js');
  const { startBoostyDiscordSync } = await import('./lib/boostyDiscord.js');
  const { startTelegramPolling } = await import('./lib/publish/telegramBotClient.js');
  await startAiJobs();
  background.push(startBoostyDiscordSync(), startTelegramPolling());
}
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    void (async () => {
      for (const worker of background) worker.stop();
      await app.close();
      process.exit(0);
    })();
  });
}
