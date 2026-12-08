import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { PROJECT_DELETE_GUARD, verifyDeletionTotp } from '../lib/projectDeletionSecurity.js';
import { settingsRecord } from '../lib/wallet.js';

export const projectDeletionSecurityRoutes: FastifyPluginAsync = async app => {
  app.get('/api/me/project-deletion-security', async req => {
    app.requireAuth(req);
    const user = await prisma.user.findUniqueOrThrow({ where: { id: req.user!.id }, select: { settings: true, twoFactorEnabled: true } });
    return { enabled: settingsRecord(user.settings)[PROJECT_DELETE_GUARD] === true, authenticatorEnabled: user.twoFactorEnabled };
  });
  app.patch('/api/me/project-deletion-security', { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } }, async (req, reply) => {
    app.requireAuth(req);
    const input = z.object({ enabled: z.boolean(), code: z.string().regex(/^\d{6}$/).optional() }).strict().parse(req.body);
    const current = await prisma.user.findUniqueOrThrow({ where: { id: req.user!.id } });
    if (!current.twoFactorEnabled) return reply.code(409).send({ error: 'Сначала подключите аутентификатор.' });
    if (!input.enabled) await verifyDeletionTotp(req, input.code);
    await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM users WHERE id=${req.user!.id} FOR UPDATE`;
      const user = await tx.user.findUniqueOrThrow({ where: { id: req.user!.id } });
      if (!user.twoFactorEnabled) throw Object.assign(new Error('Аутентификатор отключён.'), { statusCode: 409 });
      await tx.user.update({ where: { id: user.id }, data: { settings: { ...settingsRecord(user.settings), [PROJECT_DELETE_GUARD]: input.enabled } } });
    });
    return { enabled: input.enabled, authenticatorEnabled: true };
  });
};
