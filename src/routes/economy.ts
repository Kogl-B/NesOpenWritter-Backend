import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { assertProjectOwnership, getProjectAccess } from '../lib/access.js';
import { economyCoinsRoutes, factionNameSelect } from './economyCoins.js';

import { economyCurrencySystemsRoutes } from './economyCurrencySystems.js';

const currencySchema = z.object({
  name: z.string().trim().min(1).max(100),
  code: z.string().trim().min(1).max(10).toUpperCase(),
  symbol: z.string().max(10).optional().nullable(),
  exchangeRate: z.record(z.string(), z.number()).optional(),
});

const resourceFields = z.object({
  name: z.string().trim().min(1).max(200),
  category: z.enum(['mineral', 'food', 'magic', 'technology', 'material', 'other']),
  rarity: z.enum(['common', 'uncommon', 'rare', 'legendary']),
  description: z.string().max(2000).optional().nullable(),
  unit: z.string().max(20),
  basePrice: z.number().positive().optional().nullable(),
  currencyId: z.string().optional().nullable(),
  imageUrl: z.string().trim().max(2048)
    .refine((href) => /^https?:\/\/[^\s]+$|^\/(?!\/)[^\s\\]+$/.test(href), 'Некорректный адрес изображения')
    .optional().nullable(),
});
const resourceSchema = resourceFields.extend({
  rarity: resourceFields.shape.rarity.default('common'),
  unit: resourceFields.shape.unit.default('unit'),
});

const tradeRouteFields = z.object({
  name: z.string().trim().min(1).max(200),
  fromLocationId: z.string().optional().nullable(),
  toLocationId: z.string().optional().nullable(),
  distanceKm: z.number().positive().optional().nullable(),
  travelDays: z.number().int().positive().optional().nullable(),
  danger: z.enum(['low', 'medium', 'high', 'extreme']),
  description: z.string().max(2000).optional().nullable(),
  resourceIds: z.array(z.string().min(1)).max(1000).optional(),
});

const routeDetails = {
  fromLocation: { select: { id: true, name: true } },
  toLocation: { select: { id: true, name: true } },
  resources: {
    select: { resource: { select: { id: true, name: true } } },
    orderBy: { resource: { name: 'asc' } },
  },
} as const;

const eventDetails = { select: { id: true, name: true, at: true, projectId: true } } as const;
const chapterDetails = { id: true, projectId: true, title: true, event: eventDetails } as const;

async function resourcesInProject(projectId: string, ids: string[]) {
  return !ids.length || await prisma.resource.count({ where: { projectId, id: { in: ids } } }) === ids.length;
}

async function locationsInProject(projectId: string, ids: Array<string | null | undefined>) {
  const locationIds = [...new Set(ids.filter((id): id is string => id != null))];
  return !locationIds.length || await prisma.location.count({ where: { projectId, id: { in: locationIds } } }) === locationIds.length;
}

/**
 * v1.3 — Экономика: валюты, ресурсы, торговые пути.
 */
export async function economyRoutes(app: FastifyInstance) {
  app.addHook('preHandler', async (req, reply) => {
    if (req.method === 'GET') return;
    const { projectId } = req.params as { projectId: string };
    app.requireAuth(req);
    if (await getProjectAccess(projectId, req.user!.id) === 'viewer') {
      return reply.status(403).send({ error: 'Недостаточно прав' });
    }
  });
  economyCoinsRoutes(app);
  economyCurrencySystemsRoutes(app);

  // === Currencies ===
  app.get<{ Params: { projectId: string } }>(
    '/api/projects/:projectId/economy/currencies',
    async (req, reply) => {
      app.requireAuth(req);
      if (!(await assertProjectOwnership(req.params.projectId, req.user!.id))) {
        return reply.status(404).send({ error: 'Project not found' });
      }
      const currencies = await prisma.currency.findMany({
        where: { projectId: req.params.projectId },
        include: { ...factionNameSelect, _count: { select: { resources: true } } },
      });
      return { currencies };
    },
  );

  app.post<{ Params: { projectId: string } }>(
    '/api/projects/:projectId/economy/currencies',
    async (req, reply) => {
      app.requireAuth(req);
      if (!(await assertProjectOwnership(req.params.projectId, req.user!.id))) {
        return reply.status(404).send({ error: 'Project not found' });
      }
      const input = currencySchema.parse(req.body);
      let currency;
      try {
        currency = await prisma.currency.create({
          data: { ...input, projectId: req.params.projectId },
        });
      } catch (err) {
        if ((err as { code?: string }).code === 'P2002') {
          return reply.status(409).send({ error: 'Валюта с таким кодом уже существует' });
        }
        throw err;
      }
      return reply.status(201).send({ currency });
    },
  );

  app.patch<{ Params: { projectId: string; currencyId: string } }>(
    '/api/projects/:projectId/economy/currencies/:currencyId',
    async (req, reply) => {
      app.requireAuth(req);
      if (!(await assertProjectOwnership(req.params.projectId, req.user!.id))) {
        return reply.status(404).send({ error: 'Project not found' });
      }
      const input = currencySchema.omit({ code: true }).partial().parse(req.body);
      if (Object.keys(input).length === 0) {
        return reply.status(400).send({ error: 'Нечего сохранять' });
      }
      const result = await prisma.currency.updateMany({
        where: { id: req.params.currencyId, projectId: req.params.projectId },
        data: input,
      });
      if (result.count === 0) return reply.status(404).send({ error: 'Валюта не найдена' });
      const currency = await prisma.currency.findFirst({
        where: { id: req.params.currencyId, projectId: req.params.projectId },
        include: { ...factionNameSelect, _count: { select: { resources: true } } },
      });
      return { currency };
    },
  );

  app.delete<{ Params: { projectId: string; currencyId: string } }>(
    '/api/projects/:projectId/economy/currencies/:currencyId',
    async (req, reply) => {
      app.requireAuth(req);
      if (!(await assertProjectOwnership(req.params.projectId, req.user!.id))) {
        return reply.status(404).send({ error: 'Project not found' });
      }
      const result = await prisma.currency.deleteMany({
        where: { id: req.params.currencyId, projectId: req.params.projectId },
      });
      if (!result.count) return reply.status(404).send({ error: 'Currency not found' });
      return reply.status(204).send();
    },
  );

  // === Resources ===
  app.get<{ Params: { projectId: string } }>(
    '/api/projects/:projectId/economy/resources',
    async (req, reply) => {
      app.requireAuth(req);
      if (!(await assertProjectOwnership(req.params.projectId, req.user!.id))) {
        return reply.status(404).send({ error: 'Project not found' });
      }
      const resources = await prisma.resource.findMany({
        where: { projectId: req.params.projectId },
        include: { currency: { select: { id: true, code: true, symbol: true, name: true } } },
        orderBy: [{ category: 'asc' }, { name: 'asc' }],
      });
      return { resources };
    },
  );

  app.post<{ Params: { projectId: string } }>(
    '/api/projects/:projectId/economy/resources',
    async (req, reply) => {
      app.requireAuth(req);
      if (!(await assertProjectOwnership(req.params.projectId, req.user!.id))) {
        return reply.status(404).send({ error: 'Project not found' });
      }
      const input = resourceSchema.parse(req.body);
      if (input.currencyId && !await prisma.currency.count({ where: { id: input.currencyId, projectId: req.params.projectId } })) {
        return reply.status(400).send({ error: 'Валюта не найдена' });
      }
      let resource;
      try {
        resource = await prisma.resource.create({
          data: { ...input, projectId: req.params.projectId },
          include: { currency: { select: { id: true, code: true, symbol: true, name: true } } },
        });
      } catch (err) {
        if ((err as { code?: string }).code === 'P2002') {
          return reply.status(409).send({ error: 'Ресурс с таким названием уже существует' });
        }
        throw err;
      }
      return reply.status(201).send({ resource });
    },
  );

  app.patch<{ Params: { projectId: string; resourceId: string } }>(
    '/api/projects/:projectId/economy/resources/:resourceId',
    async (req, reply) => {
      app.requireAuth(req);
      if (!(await assertProjectOwnership(req.params.projectId, req.user!.id))) {
        return reply.status(404).send({ error: 'Project not found' });
      }
      const input = resourceFields.partial().parse(req.body);
      if (Object.keys(input).length === 0) {
        return reply.status(400).send({ error: 'Нечего сохранять' });
      }
      if (input.currencyId) {
        const currency = await prisma.currency.findFirst({
          where: { id: input.currencyId, projectId: req.params.projectId },
        });
        if (!currency) return reply.status(400).send({ error: 'Валюта не найдена' });
      }
      let resource;
      try {
        const result = await prisma.resource.updateMany({
          where: { id: req.params.resourceId, projectId: req.params.projectId },
          data: input,
        });
        if (result.count === 0) return reply.status(404).send({ error: 'Ресурс не найден' });
        resource = await prisma.resource.findFirst({
          where: { id: req.params.resourceId, projectId: req.params.projectId },
          include: { currency: { select: { id: true, code: true, symbol: true, name: true } } },
        });
      } catch (err) {
        if ((err as { code?: string }).code === 'P2002') {
          return reply.status(409).send({ error: 'Ресурс с таким названием уже существует' });
        }
        throw err;
      }
      return { resource };
    },
  );

  app.delete<{ Params: { projectId: string; resourceId: string } }>(
    '/api/projects/:projectId/economy/resources/:resourceId',
    async (req, reply) => {
      app.requireAuth(req);
      if (!(await assertProjectOwnership(req.params.projectId, req.user!.id))) {
        return reply.status(404).send({ error: 'Project not found' });
      }
      const result = await prisma.resource.deleteMany({
        where: { id: req.params.resourceId, projectId: req.params.projectId },
      });
      if (!result.count) return reply.status(404).send({ error: 'Resource not found' });
      return reply.status(204).send();
    },
  );

  // === Trade Routes ===
  app.get<{ Params: { projectId: string } }>(
    '/api/projects/:projectId/economy/trade-routes',
    async (req, reply) => {
      app.requireAuth(req);
      if (!(await assertProjectOwnership(req.params.projectId, req.user!.id))) {
        return reply.status(404).send({ error: 'Project not found' });
      }
      const routes = await prisma.tradeRoute.findMany({
        where: {
          projectId: req.params.projectId,
          AND: [
            { OR: [{ fromLocationId: null }, { fromLocation: { projectId: req.params.projectId } }] },
            { OR: [{ toLocationId: null }, { toLocation: { projectId: req.params.projectId } }] },
          ],
        },
        include: routeDetails,
      });
      return { tradeRoutes: routes };
    },
  );

  app.post<{ Params: { projectId: string } }>(
    '/api/projects/:projectId/economy/trade-routes',
    async (req, reply) => {
      app.requireAuth(req);
      if (!(await assertProjectOwnership(req.params.projectId, req.user!.id))) {
        return reply.status(404).send({ error: 'Project not found' });
      }
      const { projectId } = req.params;
      const { resourceIds = [], ...input } = tradeRouteFields.extend({ danger: tradeRouteFields.shape.danger.default('low') }).parse(req.body);
      const ids = [...new Set(resourceIds)];
      if (input.fromLocationId && input.fromLocationId === input.toLocationId) {
        return reply.status(400).send({ error: 'Откуда и куда должны различаться' });
      }
      if (!await locationsInProject(projectId, [input.fromLocationId, input.toLocationId])) {
        return reply.status(404).send({ error: 'Локация не найдена' });
      }
      if (!await resourcesInProject(projectId, ids)) {
        return reply.status(400).send({ error: 'Ресурс не найден' });
      }
      const route = await prisma.tradeRoute.create({
        data: { ...input, projectId, resources: { createMany: { data: ids.map((resourceId) => ({ resourceId })) } } },
        include: routeDetails,
      });
      return reply.status(201).send({ tradeRoute: route });
    },
  );

  app.patch<{ Params: { projectId: string; routeId: string } }>(
    '/api/projects/:projectId/economy/trade-routes/:routeId',
    async (req, reply) => {
      app.requireAuth(req);
      if (!(await assertProjectOwnership(req.params.projectId, req.user!.id))) {
        return reply.status(404).send({ error: 'Project not found' });
      }
      const { projectId, routeId } = req.params;
      const { resourceIds, ...input } = tradeRouteFields.partial().parse(req.body);
      const ids = resourceIds ? [...new Set(resourceIds)] : undefined;
      if (!ids && Object.keys(input).length === 0) {
        return reply.status(400).send({ error: 'Нечего сохранять' });
      }
      if (!await locationsInProject(projectId, [input.fromLocationId, input.toLocationId])) {
        return reply.status(404).send({ error: 'Локация не найдена' });
      }
      if (ids && !await resourcesInProject(projectId, ids)) {
        return reply.status(400).send({ error: 'Ресурс не найден' });
      }
      const result = await prisma.$transaction(async (tx) => {
        const [current] = await tx.$queryRaw<Array<{ fromLocationId: string | null; toLocationId: string | null }>>`
          SELECT "fromLocationId", "toLocationId" FROM trade_routes
          WHERE id = ${routeId} AND "projectId" = ${projectId} FOR UPDATE
        `;
        if (!current) return { error: 'Торговый путь не найден', status: 404 } as const;
        const from = input.fromLocationId === undefined ? current.fromLocationId : input.fromLocationId;
        const to = input.toLocationId === undefined ? current.toLocationId : input.toLocationId;
        if (from && from === to) return { error: 'Откуда и куда должны различаться', status: 400 } as const;
        const tradeRoute = await tx.tradeRoute.update({
          where: { id: routeId },
          data: {
            ...input,
            resources: ids ? {
              deleteMany: { resourceId: { notIn: ids } },
              upsert: ids.map((resourceId) => ({
                where: { routeId_resourceId: { routeId, resourceId } },
                create: { resourceId },
                update: {},
              })),
            } : undefined,
          },
          include: routeDetails,
        });
        return { tradeRoute };
      });
      if ('error' in result) return reply.status(result.status!).send({ error: result.error });
      return result;
    },
  );

  app.delete<{ Params: { projectId: string; routeId: string } }>(
    '/api/projects/:projectId/economy/trade-routes/:routeId',
    async (req, reply) => {
      app.requireAuth(req);
      if (!(await assertProjectOwnership(req.params.projectId, req.user!.id))) {
        return reply.status(404).send({ error: 'Project not found' });
      }
      const result = await prisma.tradeRoute.deleteMany({
        where: { id: req.params.routeId, projectId: req.params.projectId },
      });
      if (!result.count) return reply.status(404).send({ error: 'Trade route not found' });
      return reply.status(204).send();
    },
  );

  app.get<{ Params: { projectId: string; characterId: string } }>(
    '/api/projects/:projectId/economy/wallets/:characterId/history',
    async (req, reply) => {
      app.requireAuth(req);
      const { projectId, characterId } = req.params;
      if (!(await assertProjectOwnership(projectId, req.user!.id))) {
        return reply.status(404).send({ error: 'Проект не найден' });
      }
      if (!await prisma.character.count({ where: { id: characterId, projectId } })) {
        return reply.status(404).send({ error: 'Персонаж не найден' });
      }
      const { before, beforeId } = z.object({
        before: z.iso.datetime().optional(),
        beforeId: z.string().min(1).optional(),
      }).parse(req.query);
      const count = 25;
      const rows = await prisma.characterLedger.findMany({
        where: {
          projectId,
          characterId,
          calculator: { projectId, kind: 'money' },
          OR: before && beforeId ? [
            { createdAt: { lt: before } },
            { createdAt: before, id: { lt: beforeId } },
          ] : undefined,
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: count + 1,
        select: {
          id: true, delta: true, note: true, createdAt: true,
          calculator: { select: { name: true, key: true, unit: true } },
          chapter: { select: { ...chapterDetails, parent: { select: chapterDetails } } },
        },
      });
      const history = rows.slice(0, count);
      const chapterIds = [...new Set(history.flatMap((row) => row.chapter ? [row.chapter.id] : []))];
      const sources = chapterIds.length ? await prisma.timelineReview.findMany({
        where: { disposition: 'accepted', job: { timelineChapterId: { in: chapterIds } }, event: { projectId } },
        select: { event: eventDetails, job: { select: { timelineChapterId: true } } },
        orderBy: [{ jobId: 'asc' }, { proposalIndex: 'asc' }],
      }) : [];
      const last = history.at(-1);
      return {
        entries: history.map(({ chapter, ...row }) => {
          const linked = [
            chapter?.event,
            chapter?.parent?.event,
            ...sources.filter((source) => source.job.timelineChapterId === chapter?.id).map((source) => source.event),
          ];
          return {
            ...row,
            chapter: chapter && {
              id: chapter.id, projectId: chapter.projectId, title: chapter.title, parentTitle: chapter.parent?.title,
            },
            events: [...new Map(linked.flatMap((event) => event?.projectId === projectId
              ? [[event.id, { id: event.id, name: event.name, at: event.at }] as const] : [])).values()],
          };
        }),
        next: rows.length > count && last ? { before: last.createdAt, beforeId: last.id } : null,
      };
    },
  );
}
