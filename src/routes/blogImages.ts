import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AiHttpError } from '../lib/ai/aiError.js';
import { drawAccountImage } from '../lib/ai/imageWork.js';
import { ensureImageProvider, recordUsage } from '../lib/ai/meter.js';
import {
  DEFAULT_OPENAI_IMAGE_MODEL, MIN_IMAGE_BALANCE_CENTS, OPENAI_IMAGE_MODELS, OPENAI_IMAGE_MODEL_TITLES, isOpenAIImageModel,
} from '../lib/ai/openaiImage.js';
import { logger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { lockWallets } from '../lib/wallet.js';

const inputSchema = z.object({
  requestId: z.string().uuid(),
  prompt: z.string().trim().min(1).max(4000),
  mode: z.enum(OPENAI_IMAGE_MODELS).optional(),
});
const kind = 'blog-image';
const generating = 'blog-generating';
const expiryMs = 6 * 60_000;

export function registerBlogImages(app: FastifyInstance) {
  app.get('/api/me/blog/image', async (req) => {
    app.requireAuth(req);
    const provider = await ensureImageProvider();
    return {
      enabled: provider.enabled && Boolean(provider.keyCipher),
      defaultMode: isOpenAIImageModel(provider.model) ? provider.model : DEFAULT_OPENAI_IMAGE_MODEL,
      modes: OPENAI_IMAGE_MODELS.map((id) => ({ id, title: OPENAI_IMAGE_MODEL_TITLES[id] })),
      minBalanceCents: MIN_IMAGE_BALANCE_CENTS,
    };
  });

  app.post('/api/me/blog/image', async (req, reply) => {
    app.requireAuth(req);
    const { requestId, ...input } = inputSchema.parse(req.body);
    const userId = req.user!.id;
    const id = `blog-image:${userId}:${requestId}`;
    const now = new Date();
    const attempt = randomUUID();
    const recent = new Date(now.getTime() - expiryMs);

    const claimed = await prisma.$transaction(async (tx) => {
      await lockWallets(tx, [userId]);
      const previous = await tx.aiJob.findUnique({ where: { id } });
      const saved = previous?.request as { prompt?: string; mode?: string } | undefined;
      if (saved && (saved.prompt !== input.prompt || saved.mode !== input.mode)) return { error: 'Этот запрос уже использован для другого изображения.' };
      if (previous?.status === 'done' && previous.result) return { result: previous.result };
      const busy = await tx.aiJob.findFirst({ where: { userId, kind, status: generating, startedAt: { gt: recent } }, select: { id: true } });
      if (busy) return { error: 'Генерация ещё выполняется. Подождите и повторите запрос.' };
      const request = { ...input, attempt };
      await tx.aiJob.upsert({
        where: { id },
        create: { id, userId, kind, request, status: generating, startedAt: now },
        update: { request, status: generating, startedAt: now, finishedAt: null, error: '' },
      });
      return { claimed: true };
    });
    if ('result' in claimed) return claimed.result;
    if ('error' in claimed) return reply.status(409).send({ error: claimed.error });

    try {
      const { drawn, cents: costs, ...usage } = await drawAccountImage(userId, input, false);
      if (drawn.bytes.length === 0 || drawn.bytes.length > 8_000_000 || !['image/png', 'image/jpeg', 'image/webp'].includes(drawn.mediaType)) {
        throw new AiHttpError(502, 'Генератор вернул изображение неподходящего формата или размера.');
      }
      const src = `data:${drawn.mediaType};base64,${drawn.bytes.toString('base64')}`;
      return await prisma.$transaction(async (tx) => {
        await lockWallets(tx, [userId]);
        const current = await tx.aiJob.findUnique({ where: { id } });
        if (current?.status !== generating || (current.request as { attempt?: string }).attempt !== attempt) {
          throw new AiHttpError(409, 'Запрос изображения уже завершён или заменён.');
        }
        const debit = await tx.user.updateMany({ where: { id: userId, aiBalanceCents: { gte: costs } }, data: { aiBalanceCents: { decrement: costs } } });
        if (debit.count !== 1) throw new AiHttpError(402, 'На балансе ИИ недостаточно средств для результата.');
        const { aiBalanceCents } = await tx.user.findUniqueOrThrow({ where: { id: userId }, select: { aiBalanceCents: true } });
        await recordUsage({
          userId, projectId: null, provider: 'openai-image', model: usage.mode, purpose: 'blog-image',
          usage: { ...usage.tokens, cacheHitTokens: 0, cacheMissTokens: usage.tokens.promptTokens },
          prices: usage.provider, costUsdMicros: usage.costUsdMicros, peakMultiplier: 1,
        }, tx);
        const result = { src, chargedCents: costs, balanceCents: aiBalanceCents };
        await tx.aiJob.update({ where: { id }, data: { result, status: 'done', finishedAt: new Date() } });
        return result;
      });
    } catch (error) {
      const failure = error instanceof AiHttpError ? error : new AiHttpError(500, 'Не удалось завершить генерацию изображения.');
      if (!(error instanceof AiHttpError)) logger.error({ err: error, userId, requestId }, 'Ошибка расчёта за генерацию блога');
      await prisma.aiJob.updateMany({
        where: { id, status: generating, request: { path: ['attempt'], equals: attempt } },
        data: { status: 'failed', error: failure.message, finishedAt: new Date() },
      });
      return reply.status(failure.statusCode).send({ error: failure.message });
    }
  });
}
