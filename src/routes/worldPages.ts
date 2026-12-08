import { saveWorldRevision } from '../lib/worldCanvasHistory.js';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { getProjectAccess } from '../lib/access.js';
import { universeProjectId } from '../lib/universe.js';
import { prisma } from '../lib/prisma.js';
import { projectTransaction } from '../lib/projectTransaction.js';
import { env } from '../lib/env.js';
const box = z.object({
  x: z.number().finite().min(-100000).max(100000),
  y: z.number().finite().min(-100000).max(100000),
  w: z.number().min(80).max(10000),
  h: z.number().min(80).max(10000),
});
const canvas = {
  groups: z
    .array(
      z.object({
        id: z.string().max(80),
        name: z.string().trim().min(1).max(80),
        pageId: z.string().max(80),
        color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
        collapsed: z.boolean(),
        mode: z.enum(['frame','combined']).optional(),
        w: z.number().min(300).max(10000).optional(),
        h: z.number().min(160).max(10000).optional(),
        folded: z.array(z.string().max(100)).max(500).optional(),
        locked: z.boolean(),
        x: z.number().finite(),
        y: z.number().finite(),
      }),
    )
    .max(200)
    .optional(),
  layers: z
    .array(
      z.object({
        id: z.string().max(80),
        name: z.string().trim().min(1).max(80),
        hidden: z.boolean(),
        locked: z.boolean(),
      }),
    )
    .min(1)
    .max(50)
    .optional(),
  meta: z
    .record(
      z.string().max(100),
      z.object({
        groupId: z.string().max(80).optional(),
        layerId: z.string().max(80).optional(),
        locked: z.boolean().optional(),
        hidden: z.boolean().optional(),
      }),
    )
    .optional(),
  layouts: z
    .record(z.string().max(80), z.record(z.string().max(100), box))
    .optional(),
};
const pages = z
  .object({
    ...canvas,
    pages: z
      .array(
        z.object({
          id: z.string().min(1).max(80),
          name: z.string().trim().min(1).max(80),
          builtIns: z.boolean(),
        }),
      )
      .min(1)
      .max(100),
    blocks: z.record(z.string().max(100), z.string().max(80)),
  })
  .superRefine((v, c) => {
    const ids = new Set(v.pages.map((p) => p.id));
    if (
      ids.size !== v.pages.length ||
      !ids.has('main') ||
      Object.values(v.blocks).some((p) => !ids.has(p))
    )
      c.addIssue({ code: 'custom', message: 'Некорректные страницы' });
  });
const record = (x: unknown): Record<string, unknown> =>
  x && typeof x === 'object' && !Array.isArray(x)
    ? (x as Record<string, unknown>)
    : {};
export const worldPageRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Params: { projectId: string } }>(
    '/api/projects/:projectId/world-pages',
    async (req, reply) => {
      app.requireAuth(req);
      if (!(await getProjectAccess(req.params.projectId, req.user!.id)))
        return reply.code(404).send({ error: 'Проект не найден' });
      const project = await prisma.project.findUniqueOrThrow({
        where: { id: await universeProjectId(req.params.projectId) },
        select: { settings: true },
      });
      return { worldPages: record(project.settings).worldPages ?? null };
    },
  );
  app.patch<{ Params: { projectId: string } }>(
    '/api/projects/:projectId/world-pages',
    async (req, reply) => {
      app.requireAuth(req);
      const role = await getProjectAccess(req.params.projectId, req.user!.id);
      if (!role || role === 'viewer')
        return reply
          .code(403)
          .send({ error: 'Нет доступа к изменению страниц' });
      const input = pages.parse(req.body),
        id = await universeProjectId(req.params.projectId);
      return projectTransaction(async (tx) => {
        const [row] = await tx.$queryRaw<
          Array<{ settings: unknown; ownerId: string }>
        >`SELECT settings,"ownerId" FROM projects WHERE id=${id} FOR UPDATE`;
        if (!row) throw new Error('Проект не найден');
        const previous = record(record(row.settings).worldPages),
          merged = { ...previous, ...input };
        const baseline = !previous.layouts && input.layouts;
        await saveWorldRevision(
          tx,
          id,
          row.ownerId,
          req.user!.id,
          baseline
            ? { ...record(row.settings), worldPages: merged }
            : row.settings,
          baseline ? 'Исходное состояние холста' : 'Изменение холста',
        );
        await tx.project.update({
          where: { id },
          data: {
            settings: {
              ...record(row.settings),
              worldPages: merged,
            } as Prisma.InputJsonValue,
          },
        });
        return { worldPages: merged };
      });
    },
  );
  app.get<{ Params: { projectId: string } }>(
    '/api/projects/:projectId/world-archive/resource',
    async (req, reply) => {
      app.requireAuth(req);
      if (!(await getProjectAccess(req.params.projectId, req.user!.id)))
        return reply.code(404).send({ error: 'Проект не найден' });
      const { src } = z
          .object({ src: z.string().url().max(3000) })
          .parse(req.query),
        id = await universeProjectId(req.params.projectId),
        project = await prisma.project.findUniqueOrThrow({
          where: { id },
          select: { ownerId: true, settings: true },
        });
      const prefix = env.R2_PUBLIC_BASE_URL?.replace(/\/$/, '') + '/';
      if (
        !env.R2_PUBLIC_BASE_URL ||
        !src.startsWith(prefix) ||
        new URL(src).search
      )
        return reply
          .code(400)
          .send({
            error: 'Внешнее вложение сначала загрузите в хранилище проекта',
          });
      const key = decodeURIComponent(src.slice(prefix.length));
      const stored = await prisma.storedFile.findUnique({ where: { key } });
      if (
        !stored ||
        stored.userId !== project.ownerId ||
        (stored.projectId !== id &&
          !JSON.stringify(project.settings).includes(src))
      )
        return reply.code(404).send({ error: 'Вложение проекта не найдено' });
      if (stored.sizeBytes > 24 * 1024 * 1024)
        return reply.code(413).send({ error: 'Вложение превышает 24 МБ' });
      const upstream = await fetch(src, {
        signal: AbortSignal.timeout(20000),
        redirect: 'error',
      });
      if (!upstream.ok)
        return reply.code(502).send({ error: 'Хранилище не вернуло вложение' });
      const reader = upstream.body?.getReader();
      if (!reader)
        return reply.code(502).send({ error: 'Нет данных вложения' });
      let size = 0;
      const chunks: Uint8Array[] = [];
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > 24 * 1024 * 1024) {
          await reader.cancel();
          return reply.code(413).send({ error: 'Вложение превышает 24 МБ' });
        }
        chunks.push(value);
      }
      return reply
        .header('Cache-Control', 'private, no-store')
        .type(
          upstream.headers.get('content-type') || 'application/octet-stream',
        )
        .send(Buffer.concat(chunks));
    },
  );
};
