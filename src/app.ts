import { bookProcessingRoutes } from './routes/bookProcessing.js';
import { photoStudioRoutes } from './routes/photoStudio.js';
import {chapterToolsRoutes} from './routes/chapterTools.js';
import { installProductMode } from './lib/productMode.js';
import { universeArchiveRoutes } from './routes/universeArchive.js';
import { projectDeletionSecurityRoutes } from './routes/projectDeletionSecurity.js';
import { manuscriptImportRoutes } from './routes/manuscriptImport.js';
import {projectTrashRoutes}from'./routes/projectTrash.js';
import {systemPageRoutes,systemViewRoutes} from './routes/systemPages.js';
import { systemWorkbenchRoutes, installSystemJournal } from './routes/systemWorkbench.js';
import {worldCanvasHistoryRoutes} from './routes/worldCanvasHistory.js';
import {worldPageRoutes} from './routes/worldPages.js';
import {installDefaultSystemGuard} from './lib/defaultSystemGuard.js';
import { worldImageRoutes } from './routes/worldImages.js';
import { boostyDiscordRoutes } from './routes/boostyDiscord.js';
import { assertWalletApiContract } from './lib/apiContracts.js';
import { metricRoute } from './lib/metricRoute.js';
import { isUniverseSection, universeProjectId } from './lib/universe.js';
import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import sensible from '@fastify/sensible';
import compress from '@fastify/compress';
import rateLimit from '@fastify/rate-limit';
import { ZodError } from 'zod';

import { browserOrigins, env } from './lib/env.js';
import { isBrowserMutationAllowed, isReadMethod } from './lib/requestSecurity.js';
import { requestNetwork } from './lib/requestNetwork.js';
import { loggerConfig } from './lib/logger.js';
import authPlugin from './plugins/auth.js';
import { healthRoutes } from './routes/health.js';
import { profileAvatarRoutes } from './routes/profileAvatars.js';
import { meRoutes } from './routes/me.js';
import { accountRoutes } from './routes/account.js';
import { integrationRoutes } from './routes/integrations.js';
import { bookSettingsRoutes } from './routes/bookSettings.js';
import { projectRoutes } from './routes/projects.js';
import { characterRoutes } from './routes/characters.js';
import { itemRoutes } from './routes/items.js';
import { locationRoutes } from './routes/locations.js';
import { timelineAnalysisRoutes } from './routes/timelineAnalysis.js';
import { eventRoutes } from './routes/events.js';
import { chapterRoutes } from './routes/chapters.js';
import { tagRoutes } from './routes/tags.js';
import { mapRoutes } from './routes/maps.js';
import { uploadRoutes } from './routes/uploads.js';
import { searchRoutes } from './routes/search.js';
import { logRoutes } from './routes/logs.js';
import { adminRoutes } from './routes/admin.js';
import { aiRoutes } from './routes/ai.js';
import { snapshotRoutes } from './routes/snapshots.js';
import { automaticWikiRoutes } from './routes/automaticWiki.js';
import { wikiRoutes } from './routes/wiki.js';
import { economyRoutes } from './routes/economy.js';
import { rpgRoutes } from './routes/rpg.js';
import { featureRoutes } from './routes/features.js';
import { wikiBookRoutes } from './routes/wikiBook.js';
import { dictionaryRoutes } from './routes/dictionaries.js';
import { calculatorRoutes } from './routes/calculators.js';
import { cryptoRoutes } from './routes/crypto.js';
import { billingRoutes } from './routes/billing.js';
import { readerReportRoutes } from './routes/readerReports.js';
import { errorReportRoutes } from './routes/errorReports.js';
import { catalogRoutes } from './routes/catalog.js';
import { metricsRoutes } from './routes/metrics.js';
import { advertisingRoutes } from './routes/advertising.js';
import { blogRoutes } from './routes/blog.js';
import { publishRoutes } from './routes/publish.js';
import { notificationRoutes } from './routes/notifications.js';
import { geoAdminRoutes } from './routes/geo.js';
import { initSentry, captureError } from './lib/sentry.js';
import { blockedAutomation, ROBOTS_TAG } from './lib/botPolicy.js';
import { recordRequest, getDbStats, requestContext } from './lib/metrics.js';
import { getProjectAccess } from './lib/access.js';

export async function buildApp(onRoute?: (route: { method: string | string[]; url: string }) => void): Promise<FastifyInstance> {
  initSentry();

  const app = Fastify({
    logger: loggerConfig,
  });
  if (onRoute) app.addHook('onRoute', (route) => onRoute(route));

  if (env.NODE_ENV === 'production' && process.env.RAILWAY_PUBLIC_DOMAIN && !env.GEO_EDGE_TOKEN) {
    const error = new Error('GEO_EDGE_TOKEN is missing on the public Railway API');
    app.log.error({ code: 'EDGE_NETWORK_CONTEXT_UNAVAILABLE', err: error }, error.message);
    captureError(error, { code: 'EDGE_NETWORK_CONTEXT_UNAVAILABLE' });
  }

  app.addHook('onRequest', async (req, reply) => {
    reply.header('X-Robots-Tag', ROBOTS_TAG);
    const path = req.url.split('?', 1)[0];
    if (path !== '/health' && path !== '/api/health' && path !== '/api/payments/nowpayments/webhook' &&
        blockedAutomation(req.headers['user-agent'])) {
      return reply.status(403).send({ error: 'Автоматизированный доступ запрещён.' });
    }
  });

  installProductMode(app);
  installSystemJournal(app);

  // --- Performance metrics middleware ---
  app.addHook('onRequest', async (req) => {
    (req as unknown as { _metricsStart: number })._metricsStart = performance.now();
    const metricsId = `${req.id}-${Date.now()}`;
    (req as unknown as { _metricsId: string })._metricsId = metricsId;
    // Контекст «прилипает» к async-цепочке запроса: Prisma-расширение
    // атрибутирует время БД-запросов этому HTTP-запросу (dbQueries/dbTimeMs)
    requestContext.enterWith({ metricsId });
  });

  app.addHook('onResponse', async (req, reply) => {
    const start = (req as unknown as { _metricsStart?: number })._metricsStart;
    const metricsId = (req as unknown as { _metricsId?: string })._metricsId;
    if (start == null) return;

    const durationMs = Math.round((performance.now() - start) * 100) / 100;
    const dbStats = metricsId ? getDbStats(metricsId) : { queries: 0, timeMs: 0 };

    recordRequest({
      route: metricRoute(req.routeOptions?.url, req.url),
      method: req.method,
      statusCode: reply.statusCode,
      durationMs,
      timestamp: Date.now(),
      dbQueries: dbStats.queries,
      dbTimeMs: dbStats.timeMs,
    });
  });

  // DB query timing via Prisma $use middleware is in lib/prisma.ts

  // gzip для JSON-ответов: списки сущностей (главы/персонажи) уходят сотнями KB,
  // без сжатия это главный трафик на мобильных клиентах. Только gzip — brotli
  // на динамических ответах дороже по CPU при сопоставимом выигрыше.
  // level 1: динамические ответы сжимаются на лету, дефолтный уровень 6 стоит
  // ~2x CPU ради −5% размера — на событийном цикле под нагрузкой CPU дороже.
  await app.register(compress, {
    encodings: ['gzip', 'identity'],
    threshold: 512,
    zlibOptions: { level: 1 },
  });
  await app.register(helmet, { contentSecurityPolicy: false });
  await app.register(cors, {
    origin: browserOrigins(),
    credentials: true,
    // ETag нужен клиентскому 304-кэшу (api.ts) — без expose JS его не видит
    exposedHeaders: ['ETag'],
  });
  await app.register(cookie, { secret: env.BETTER_AUTH_SECRET });
  await app.register(sensible);

  app.setErrorHandler((err: Error & { statusCode?: number; incidentCode?: string }, req, reply) => {
    if (err instanceof ZodError) {
      return reply.status(400).send({
        error: 'ValidationError',
        details: err.flatten(),
      });
    }
    if (err.statusCode === 401) {
      return reply.status(401).send({ error: 'Unauthorized' });
    }
    if (err.statusCode && err.statusCode < 500) {
      return reply.status(err.statusCode).send({ error: err.message });
    }
    const context = { code: err.incidentCode ?? 'UNHANDLED_API_ERROR', route: req.routeOptions?.url ?? '[unmatched]', method: req.method, requestId: req.id };
    if (err.incidentCode) req.log.fatal({ ...context, err }, 'critical API error');
    else req.log.error({ ...context, err }, 'unhandled error');
    captureError(err, context);
    return reply.status(500).send({ error: 'Internal Server Error' });
  });

  const trustedOrigins = new Set(browserOrigins([new URL(env.BETTER_AUTH_URL).origin]));
  app.addHook('onRequest', async (req, reply) => {
    if (!isBrowserMutationAllowed(req.method, req.headers, trustedOrigins)) {
      req.log.warn({ code: 'UNTRUSTED_REQUEST_ORIGIN', route: req.routeOptions.url }, 'Browser mutation rejected');
      return reply.status(403).header('Cache-Control', 'private, no-store').send({ error: 'Forbidden origin' });
    }
  });
  app.addHook('onSend', async (req, reply, payload) => {
    if (req.headers.cookie || req.headers.authorization || req.user || reply.hasHeader('set-cookie')
        || req.routeOptions.url === '/api/auth/*' || req.routeOptions.url?.startsWith('/api/integrations/gdrive/')) {
      reply.header('Cache-Control', 'private, no-store');
    }
    return payload;
  });

  const rateLimitLoggedAt = new Map<string, number>();
  await app.register(rateLimit, {
    global: false,
    keyGenerator: (req) => requestNetwork(req).address ?? 'unknown',
    onExceeded: (req) => {
      const route = req.routeOptions.url ?? "[unmatched]";
      const now = Date.now();
      if (now - (rateLimitLoggedAt.get(route) ?? 0) < 60_000) return;
      rateLimitLoggedAt.set(route, now);
      req.log.warn({ code: 'PUBLIC_ROUTE_RATE_LIMIT', route }, 'Public API rate limit exceeded');
    },
  });

  await app.register(authPlugin);
  installDefaultSystemGuard(app);

  app.addHook('preHandler', async (req, reply) => {
    const m = /^\/api\/projects\/([^/?]+)(?:\/([^/?]+))?/.exec(req.url);
    if (!m) return;
    const shared = isUniverseSection(m[2] ?? '');
    const writing = !isReadMethod(req.method);
    if (!shared && !writing) return;
    const userId = req.user?.id;
    if (!userId) return; // requireAuth обработает 401
    const role = await getProjectAccess(m[1]!, userId);
    if (writing && role === 'viewer') {
      return reply.status(403).send({
        error: 'Роль «Читатель» даёт доступ только для просмотра. Попросите владельца проекта изменить вашу роль.',
      });
    }
    if (shared && role) {
      const params = req.params as { projectId?: string; id?: string };
      if (params.projectId) params.projectId = await universeProjectId(params.projectId);
      else if (params.id) params.id = await universeProjectId(params.id);
    }
  });

  await app.register(manuscriptImportRoutes);
  await app.register(healthRoutes);
  await app.register(meRoutes);
  await app.register(profileAvatarRoutes);
  await app.register(accountRoutes);
  await app.register(integrationRoutes);
  await app.register(projectRoutes);
  await app.register(universeArchiveRoutes);
  await app.register(projectTrashRoutes);
  await app.register(projectDeletionSecurityRoutes);
  await app.register(bookSettingsRoutes);
  await app.register(characterRoutes);
  await app.register(itemRoutes);
  await app.register(locationRoutes);
  await app.register(eventRoutes);
  await app.register(timelineAnalysisRoutes);
  await app.register(chapterRoutes);
  await app.register(tagRoutes);
  await app.register(mapRoutes);
  await app.register(uploadRoutes);
  await app.register(searchRoutes);
  await app.register(logRoutes);
  await app.register(adminRoutes);
  await app.register(geoAdminRoutes);
  await app.register(aiRoutes);
  await app.register(bookProcessingRoutes);
  await app.register(worldImageRoutes);
  await app.register(worldPageRoutes);
  await app.register(worldCanvasHistoryRoutes);
  await app.register(snapshotRoutes);
  await app.register(wikiRoutes);
  await app.register(automaticWikiRoutes);
  await app.register(economyRoutes);
  await app.register(rpgRoutes);
  await app.register(featureRoutes);
  await app.register(wikiBookRoutes);
  await app.register(dictionaryRoutes);
  await app.register(calculatorRoutes);
  await app.register(systemWorkbenchRoutes);
  await app.register(systemPageRoutes);
  await app.register(systemViewRoutes);
  await app.register(cryptoRoutes);
  await app.register(chapterToolsRoutes);
  await app.register(photoStudioRoutes);
  await app.register(billingRoutes);
  await app.register(boostyDiscordRoutes);
  await app.register(readerReportRoutes);
  await app.register(errorReportRoutes);
  await app.register(catalogRoutes);
  await app.register(metricsRoutes);
  await app.register(advertisingRoutes);
  await app.register(blogRoutes);
  await app.register(publishRoutes);
  await app.register(notificationRoutes);

  app.addHook('onReady', async () => assertWalletApiContract(app));

  return app;
}
