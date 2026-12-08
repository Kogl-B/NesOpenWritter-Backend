import { authorizeProjectDeletion } from '../lib/projectDeletionSecurity.js';
import type { FastifyPluginAsync } from 'fastify';
import { prisma } from '../lib/prisma.js';
import { expiresAt, purgeProject, restoreProject, TRASH_DAYS } from '../lib/projectTrash.js';

export const projectTrashRoutes: FastifyPluginAsync = async app => {
  app.addHook('onRequest', async req => { app.requireAuth(req); });
  app.get('/api/projects/trash', async req => {
    const projects = await prisma.project.findMany({ where: { ownerId: req.user!.id, deletedAt: { not: null } },
      select: { id: true, name: true, universeName: true, universeId: true, deletedAt: true,
        universe: { select: { name: true, universeName: true, deletedAt: true } }, _count: { select: { books: true } } }, orderBy: { deletedAt: 'desc' } });
    return { retentionDays: TRASH_DAYS, projects: projects.map(row => ({ ...row, expiresAt: expiresAt(row.deletedAt!), blockedByParent: !!row.universe?.deletedAt })) };
  });
  app.post<{ Params: { id: string } }>('/api/projects/:id/restore', async (req, reply) => {
    const result = await restoreProject(req.params.id, req.user!.id);
    if (result === 'expired') return reply.code(410).send({ error: 'Срок хранения в корзине истёк.' });
    if (result === 'parent') return reply.code(409).send({ error: 'Сначала восстановите вселенную этой книги.' });
    if (result === 'missing') return reply.code(404).send({ error: 'Запись не найдена в корзине.' });
    return reply.code(204).send();
  });
  app.delete<{ Params: { id: string } }>('/api/projects/:id/permanent', { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } }, async (req, reply) => {
    const proof = await authorizeProjectDeletion(req);
    if (!await purgeProject(req.params.id, req.user!.id, undefined, proof)) return reply.code(404).send({ error: 'Запись не найдена в корзине.' });
    return reply.code(204).send();
  });
  app.delete('/api/projects/trash', { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } }, async (req, reply) => {
    const proof = await authorizeProjectDeletion(req);
    const rows = await prisma.project.findMany({ where: { ownerId: req.user!.id, deletedAt: { not: null } }, select: { id: true } });
    for (const row of rows) await purgeProject(row.id, req.user!.id, undefined, proof);
    return reply.code(204).send();
  });
};
