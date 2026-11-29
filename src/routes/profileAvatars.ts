import type { FastifyPluginAsync } from 'fastify';
import { Prisma } from '@prisma/client';
import sharp from 'sharp';
import { z } from 'zod';
import { toJson } from '../lib/access.js';
import { prisma } from '../lib/prisma.js';
import { settingsRecord, settingsWithWallet } from '../lib/wallet.js';

const collection = '/api/me/avatars';
const ids = z.object({ id: z.string().min(1).max(96) });
const upload = z.object({
  source: z.string().max(220_000).regex(/^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]+={0,2}$/, 'Требуется изображение JPEG'),
}).strict();
const legacyId = 'current';
const orderBy = [{ createdAt: 'desc' }, { id: 'desc' }] satisfies Prisma.ProfileAvatarPhotoOrderByWithRelationInput[];
type Owner = { settings: unknown; image: string | null };
type Photo = { id: string; createdAt: Date | null };

function avatarSource(owner: Owner): string {
  const value = settingsRecord(owner.settings).avatar ?? owner.image;
  if (typeof value !== 'string') return '';
  if (/^data:image\/(?:jpeg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(value)) return value;
  if (!value.startsWith('https://')) return '';
  const url = URL.parse(value);
  return url && !url.username && !url.password ? url.href : '';
}

async function readAlbum(tx: Pick<typeof prisma, 'profileAvatarPhoto'>, userId: string, owner: Owner) {
  const photos: Photo[] = await tx.profileAvatarPhoto.findMany({
    where: { userId }, orderBy, select: { id: true, createdAt: true },
  });
  const source = avatarSource(owner);
  const savedId = settingsRecord(owner.settings).avatarPhotoId;
  const active = source && typeof savedId === 'string' && photos.some((photo) => photo.id === savedId)
    ? await tx.profileAvatarPhoto.findUnique({ where: { id: savedId }, select: { source: true } })
    : null;
  const activeId = active?.source === source ? savedId as string : source ? legacyId : null;
  if (activeId === legacyId) photos.unshift({ id: legacyId, createdAt: null });
  return { photos, activeId, source };
}

export const profileAvatarRoutes: FastifyPluginAsync = async (app) => {
  app.get(collection, async (req, reply) => {
    app.requireAuth(req);
    const userId = req.user!.id;
    const { photos, activeId } = await prisma.$transaction(async (tx) => {
      const owner = await tx.user.findUniqueOrThrow({ where: { id: userId }, select: { settings: true, image: true } });
      return readAlbum(tx, userId, owner);
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    reply.header('Cache-Control', 'private, no-store');
    return { photos, activeId };
  });

  app.get(collection + '/:id', async (req, reply) => {
    app.requireAuth(req);
    const userId = req.user!.id;
    const { id } = ids.parse(req.params);
    const photo = id === legacyId
      ? await prisma.$transaction(async (tx) => {
        const owner = await tx.user.findUniqueOrThrow({ where: { id: userId }, select: { settings: true, image: true } });
        const album = await readAlbum(tx, userId, owner);
        return album.activeId === legacyId ? { source: album.source } : null;
      }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead })
      : await prisma.profileAvatarPhoto.findFirst({ where: { id, userId }, select: { source: true } });
    if (!photo) return reply.code(404).send({ error: 'Фото не найдено' });
    reply.header('Cache-Control', 'private, no-store');
    return photo;
  });

  app.route({
    method: ['POST', 'PUT', 'PATCH', 'DELETE'],
    url: collection + '/:id?',
    handler: async (req, reply) => {
      app.requireAuth(req);
      const userId = req.user!.id;
      const { method } = req;
      const params = req.params as { id?: string };
      if (method === 'POST' && params.id) return reply.code(404).send({ error: 'Фото не найдено' });
      const id = method === 'POST' ? null : ids.parse(params).id;
      const source = method === 'POST' || method === 'PUT' ? upload.parse(req.body).source : null;
      if (source) {
        const bytes = Buffer.from(source.slice('data:image/jpeg;base64,'.length), 'base64');
        const metadata = await sharp(bytes, { limitInputPixels: 512 * 512 }).metadata().catch(() => null);
        if (metadata?.format !== 'jpeg' || !metadata.width || !metadata.height || metadata.width > 512 || metadata.height > 512) {
          return reply.code(400).send({ error: 'Аватар должен быть изображением JPEG до 512 × 512 пикселей' });
        }
      }
      const result = await prisma.$transaction(async (tx) => {
        const [owner] = await tx.$queryRaw<Owner[]>`
          SELECT settings, image FROM users WHERE id = ${userId} FOR UPDATE
        `;
        if (!owner) return null;
        const album = await readAlbum(tx, userId, owner);
        if (id && !album.photos.some((photo) => photo.id === id)) return null;

        let activeId = album.activeId;
        let activeSource = album.source;
        let selectedId = id;
        if (activeId === legacyId) {
          const legacy = await tx.profileAvatarPhoto.create({
            data: { userId, source: activeSource, createdAt: new Date(0) },
          });
          activeId = legacy.id;
          if (id === legacyId) selectedId = legacy.id;
        }

        if (method === 'POST' && source) {
          const added = await tx.profileAvatarPhoto.create({ data: { userId, source } });
          activeId = selectedId = added.id;
          activeSource = source;
        } else if (selectedId) {
          if (method === 'PUT' && source) {
            await tx.profileAvatarPhoto.update({ where: { id: selectedId }, data: { source } });
            if (selectedId === activeId) activeSource = source;
          } else if (method === 'PATCH') {
            const photo = await tx.profileAvatarPhoto.findUniqueOrThrow({ where: { id: selectedId } });
            activeId = photo.id;
            activeSource = photo.source;
          } else if (method === 'DELETE') {
            await tx.profileAvatarPhoto.delete({ where: { id: selectedId } });
            if (selectedId === activeId) {
              const next = await tx.profileAvatarPhoto.findFirst({ where: { userId }, orderBy });
              activeId = next?.id ?? null;
              activeSource = next?.source ?? '';
            }
            selectedId = activeId;
          }
        }
        const updated = await tx.user.update({
          where: { id: userId },
          data: { settings: toJson({ ...settingsRecord(owner.settings), avatar: activeSource, avatarPhotoId: activeId }) },
          select: { settings: true, walletBalanceCents: true },
        });
        const photos = await tx.profileAvatarPhoto.findMany({
          where: { userId }, orderBy, select: { id: true, createdAt: true },
        });
        return {
          photos, activeId, selectedId,
          settings: settingsWithWallet(updated.settings, updated.walletBalanceCents),
        };
      });
      if (!result) return reply.code(404).send({ error: 'Фото не найдено' });
      return result;
    },
  });
};
