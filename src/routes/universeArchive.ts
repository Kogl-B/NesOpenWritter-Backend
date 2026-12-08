import { assertArchiveStorage } from '../lib/archiveStorageQuota.js';
import sharp from 'sharp';
import { prisma } from '../lib/prisma.js';
import { getProjectAccess } from '../lib/access.js';
import { putPublicObject, removePublicObject } from '../lib/r2.js';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { createReadStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import { exportUniverseArchive, importUniverseArchive, ARCHIVE_LIMIT } from '../lib/universeArchive.js';

export const universeArchiveRoutes: FastifyPluginAsync = async app => {
  app.addContentTypeParser(['image/png','image/jpeg','image/webp'], { parseAs: 'buffer', bodyLimit: 8 * 1024 * 1024 }, (_, body, done) => done(null, body));
  app.post<{ Params: { id: string } }>('/api/projects/:id/appearance-image', { bodyLimit: 8 * 1024 * 1024 }, async (req, reply) => {
    app.requireAuth(req);
    if (await getProjectAccess(req.params.id, req.user!.id) !== 'owner') return reply.code(404).send({ error: 'Вселенная не найдена.' });
    if (!Buffer.isBuffer(req.body)) return reply.code(400).send({ error: 'Выберите изображение.' });
    let bytes: Buffer;
    try { bytes = await sharp(req.body, { limitInputPixels: 25000000 }).rotate().resize({ width: 1920, height: 1080, fit: 'inside', withoutEnlargement: true }).webp({ quality: 80 }).toBuffer(); } catch { return reply.code(400).send({ error: 'Файл не является подходящим изображением PNG, JPEG или WebP.' }); }
    const file = await putPublicObject({ userId: req.user!.id, projectId: req.params.id, kind: 'background', filename: 'background.webp', contentType: 'image/webp', body: bytes });
    try { await prisma.$transaction(async tx => { await tx.$queryRaw`SELECT id FROM users WHERE id=${req.user!.id} FOR UPDATE`; await assertArchiveStorage(tx, req.user!.id, bytes.length); await tx.storedFile.create({ data: { userId: req.user!.id, projectId: req.params.id, key: file.key, kind: 'project-background', sizeBytes: bytes.length } }); }); }
    catch (error) { await removePublicObject(file.key); throw error; }
    return { url: file.publicUrl };
  });
  app.addContentTypeParser('application/zip', { parseAs: 'buffer', bodyLimit: ARCHIVE_LIMIT }, (_, body, done) => done(null, body));
  app.get<{ Params: { id: string } }>('/api/projects/:id/archive', async (req, reply) => {
    app.requireAuth(req);
    const { cycleId } = z.object({ cycleId: z.string().min(1).max(100).optional() }).parse(req.query);
    const result = await exportUniverseArchive(req.params.id, req.user!.id, cycleId);
    reply.raw.once('close', () => { void rm(result.dir, { recursive: true, force: true }); });
    return reply.type('application/zip').header('Content-Disposition', `attachment; filename="openwritter.zip"; filename*=UTF-8''${encodeURIComponent(result.filename)}`)
      .header('X-Archive-Books', result.manifest.includedBooks.length).send(createReadStream(result.path));
  });
  app.post('/api/projects/import-archive', { bodyLimit: ARCHIVE_LIMIT, config: { rateLimit: { max: 5, timeWindow: '1 minute' } } }, async (req, reply) => {
    app.requireAuth(req);
    const requestId = z.string().uuid().parse(req.headers['x-archive-request-id']);
    if (!Buffer.isBuffer(req.body)) return reply.code(400).send({ error: 'Выберите ZIP-архив OpenWritter.' });
    const result = await importUniverseArchive(req.user!.id, req.body, requestId);
    return reply.code(result.reused ? 200 : 201).send(result);
  });
};
