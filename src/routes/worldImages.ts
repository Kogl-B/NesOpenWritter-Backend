import { collectAccountPhotos } from '../lib/accountPhotos.js';
import { env } from '../lib/env.js';
import { getUserPlan, getStorageUsedBytes } from './account.js';
import { getTier, MB } from '../lib/tiers.js';
import { putPublicObject } from '../lib/r2.js';
import { rememberStoredFile } from '../lib/storedFileSync.js';
import { worldImageBytes } from '../lib/worldImageFile.js';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { projectTransaction } from '../lib/projectTransaction.js';
import { prisma } from '../lib/prisma.js';
import { getProjectAccess } from '../lib/access.js';
import { universeProjectId } from '../lib/universe.js';
const image = z.object({ id: z.string().uuid(), title: z.string().max(160), src: z.string().url().max(3000).refine(src => /^https?:\/\//.test(src)),
  x: z.number().finite().min(-100000).max(100000), y: z.number().finite().min(-100000).max(100000), w: z.number().min(80).max(10000), h: z.number().min(80).max(10000) });
const patch = z.object({ upserts: z.array(image).max(100), removeIds: z.array(z.string().uuid()).max(100) });
const record = (raw: unknown): Record<string, unknown> => raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
export const worldImageRoutes: FastifyPluginAsync = async app => {
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: 24 * 1024 * 1024 }, (_req, body, done) => done(null, body));
  app.post<{ Params: { projectId: string } }>('/api/projects/:projectId/world-images/file', { bodyLimit: 24 * 1024 * 1024 }, async (req, reply) => {
    app.requireAuth(req); const role = await getProjectAccess(req.params.projectId, req.user!.id);
    if (!role || role === 'viewer') return reply.code(403).send({ error: 'Нет доступа к изменению холста' });
    const query = z.object({ filename: z.string().min(1).max(160), contentType: z.enum(['image/webp','image/png','image/jpeg','image/gif']) }).parse(req.query);
    const body = req.body;
    if (!Buffer.isBuffer(body) || !worldImageBytes(body, query.contentType)) return reply.code(400).send({ error: 'Файл не является поддерживаемым изображением' });
    const projectId = await universeProjectId(req.params.projectId);
    const { ownerId } = await prisma.project.findUniqueOrThrow({ where: { id: projectId }, select: { ownerId: true } });
    const tier = getTier(await getUserPlan(ownerId));
    if (tier.storageLimitMb != null && await getStorageUsedBytes(ownerId) + body.length > tier.storageLimitMb * MB)
      return reply.code(403).send({ error: 'В хранилище проекта недостаточно места' });
    const stored = await putPublicObject({ userId: ownerId, projectId, kind: 'other', filename: query.filename, contentType: query.contentType, body });
    await rememberStoredFile({ userId: ownerId, projectId, key: stored.key, kind: 'other', sizeBytes: body.length });
    return { src: stored.publicUrl };
  });

  app.get<{ Params: { projectId: string; photoId: string } }>('/api/projects/:projectId/world-images/photo/:photoId', async (req, reply) => {
    app.requireAuth(req);
    if (!await getProjectAccess(req.params.projectId, req.user!.id)) return reply.code(404).send({ error: 'Проект не найден' });
    const { photos } = await collectAccountPhotos(req.user!.id);
    const photo = photos.find(row => row.id === req.params.photoId);
    if (!photo) return reply.code(404).send({ error: 'Фотография не найдена в вашем хранилище' });
    let body: Buffer;
    if (/^data:image\/(?:png|jpeg|webp|gif);base64,/.test(photo.href)) {
      body = Buffer.from(photo.href.slice(photo.href.indexOf(',') + 1), 'base64');
    } else {
      const prefix = env.R2_PUBLIC_BASE_URL?.replace(/\/$/, '') + '/users/' + req.user!.id + '/';
      if (!env.R2_PUBLIC_BASE_URL || !photo.href.startsWith(prefix)) return reply.code(400).send({ error: 'Скачайте это внешнее фото и загрузите его файлом' });
      const response = await fetch(photo.href, { signal: AbortSignal.timeout(20_000), redirect: 'error' });
      if (!response.ok) return reply.code(502).send({ error: 'Хранилище не вернуло фотографию' });
      if (Number(response.headers.get('content-length')) > 24 * 1024 * 1024) return reply.code(413).send({ error: 'Размер фотографии — до 24 МБ' });
      body = Buffer.from(await response.arrayBuffer());
    }
    if (body.length > 24 * 1024 * 1024) return reply.code(413).send({ error: 'Размер фотографии — до 24 МБ' });
    const type = ['image/png','image/jpeg','image/webp','image/gif'].find(kind => worldImageBytes(body, kind));
    if (!type) return reply.code(400).send({ error: 'Файл не является поддерживаемым изображением' });
    return reply.header('Cache-Control', 'private, no-store').type(type).send(body);
  });
  app.get<{ Params: { projectId: string } }>('/api/projects/:projectId/world-images', async (req, reply) => {
    app.requireAuth(req); if (!await getProjectAccess(req.params.projectId, req.user!.id)) return reply.code(404).send({ error: 'Проект не найден' });
    const project = await prisma.project.findUniqueOrThrow({ where: { id: await universeProjectId(req.params.projectId) }, select: { settings: true } });
    return { images: record(project.settings).worldImages ?? [] };
  });
  app.patch<{ Params: { projectId: string } }>('/api/projects/:projectId/world-images', async (req, reply) => {
    app.requireAuth(req); const role = await getProjectAccess(req.params.projectId, req.user!.id);
    if (!role || role === 'viewer') return reply.code(403).send({ error: 'Нет доступа к изменению холста' });
    const input = patch.parse(req.body), projectId = await universeProjectId(req.params.projectId);
    return projectTransaction(async tx => {
      const [row] = await tx.$queryRaw<Array<{ settings: unknown }>>`SELECT settings FROM projects WHERE id = ${projectId} FOR UPDATE`;
      if (!row) throw new Error('Проект не найден');
      const settings = record(row.settings), raw = settings.worldImages;
      const images = new Map<string, z.infer<typeof image>>();
      if (Array.isArray(raw)) for (const value of raw) { const parsed = image.safeParse(value); if (parsed.success) images.set(parsed.data.id, parsed.data); }
      for (const id of input.removeIds) images.delete(id);
      for (const value of input.upserts) images.set(value.id, value);
      if (images.size > 100) throw Object.assign(new Error('На холсте может быть до 100 изображений'), { statusCode: 400 });
      const next = [...images.values()];
      await tx.project.update({ where: { id: projectId }, data: { settings: { ...settings, worldImages: next } as Prisma.InputJsonValue } });
      return { images: next };
    });
  });
};
