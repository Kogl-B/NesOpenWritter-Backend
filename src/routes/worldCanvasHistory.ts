import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { getProjectAccess } from '../lib/access.js';
import { universeProjectId } from '../lib/universe.js';
import { projectTransaction } from '../lib/projectTransaction.js';
import {
  saveWorldRevision,
  paidWorldHistory,
  decodeWorldSnapshot,
} from '../lib/worldCanvasHistory.js';
export const worldCanvasHistoryRoutes: FastifyPluginAsync = async (app) => {
  async function scope(projectId: string, userId: string) {
    const role = await getProjectAccess(projectId, userId);
    if (!role) return null;
    const id = await universeProjectId(projectId);
    const project = await prisma.project.findUniqueOrThrow({
      where: { id },
      select: { id: true, ownerId: true },
    });
    return {
      ...project,
      role,
      paid: await paidWorldHistory(prisma, project.ownerId),
    };
  }
  app.get<{ Params: { projectId: string } }>(
    '/api/projects/:projectId/world-history',
    async (req, reply) => {
      app.requireAuth(req);
      const s = await scope(req.params.projectId, req.user!.id);
      if (!s) return reply.code(404).send({ error: 'Проект не найден' });
      if (!s.paid)
        return reply
          .code(402)
          .send({
            error:
              'История холста доступна при действующей платной сервисной подписке владельца проекта',
          });
      const revisions = await prisma.worldCanvasRevision.findMany({
        where: { projectId: s.id },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 50,
        select: {
          id: true,
          label: true,
          createdAt: true,
          actor: { select: { id: true, name: true } },
        },
      });
      return { revisions, canRestore: s.role !== 'viewer' };
    },
  );
  app.post<{ Params: { projectId: string } }>(
    '/api/projects/:projectId/world-history/checkpoint',
    async (req, reply) => {
      app.requireAuth(req);
      const s = await scope(req.params.projectId, req.user!.id);
      if (!s) return reply.code(404).send({ error: 'Проект не найден' });
      if (s.role === 'viewer')
        return reply
          .code(403)
          .send({ error: 'Нет доступа к изменению холста' });
      if (!s.paid) return { enabled: false };
      const { label } = z
        .object({ label: z.string().trim().max(120).default('Снимок холста') })
        .parse(req.body || {});
      return projectTransaction(async (tx) => {
        const [row] = await tx.$queryRaw<
          Array<{ settings: unknown }>
        >`SELECT settings FROM projects WHERE id=${s.id} FOR UPDATE`;
        if (!row) throw new Error('Проект не найден');
        const id = await saveWorldRevision(
          tx,
          s.id,
          s.ownerId,
          req.user!.id,
          row.settings,
          label,
        );
        return { enabled: true, id };
      });
    },
  );
  app.post<{ Params: { projectId: string; id: string } }>(
    '/api/projects/:projectId/world-history/:id/restore',
    async (req, reply) => {
      app.requireAuth(req);
      const s = await scope(req.params.projectId, req.user!.id);
      if (!s) return reply.code(404).send({ error: 'Проект не найден' });
      if (s.role === 'viewer')
        return reply.code(403).send({ error: 'Нет доступа к восстановлению' });
      if (!s.paid)
        return reply
          .code(402)
          .send({
            error:
              'Для восстановления нужна действующая платная сервисная подписка владельца проекта',
          });
      return projectTransaction(async (tx) => {
        const [row] = await tx.$queryRaw<
          Array<{ settings: unknown }>
        >`SELECT settings FROM projects WHERE id=${s.id} FOR UPDATE`;
        if (!row) throw new Error('Проект не найден');
        if (!(await paidWorldHistory(tx, s.ownerId)))
          return reply
            .code(402)
            .send({ error: 'Сервисная подписка закончилась' });
        const revision = await tx.worldCanvasRevision.findFirst({
          where: { id: req.params.id, projectId: s.id },
        });
        if (!revision)
          return reply.code(404).send({ error: 'Версия не найдена' });
        const snapshot = decodeWorldSnapshot(revision.data, revision.hash);
        await saveWorldRevision(
          tx,
          s.id,
          s.ownerId,
          req.user!.id,
          row.settings,
          'Перед восстановлением',
        );
        await tx.project.update({
          where: { id: s.id },
          data: {
            settings: {
              ...(row.settings as object),
              ...snapshot,
            } as Prisma.InputJsonValue,
          },
        });
        return { restored: true };
      });
    },
  );
};
