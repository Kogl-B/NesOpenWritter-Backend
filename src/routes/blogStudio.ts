import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { blogJpeg, blogMediaColumns, readBlogGoals, readBlogStudio } from '../lib/blogStudio.js';
import { previousBlogDonation, transferBlogDonation } from '../lib/blogWalletDonation.js';
import { donationNotice } from '../lib/notify/drafts.js';
import { writeNotices } from '../lib/notify/deliver.js';
import { viewerBlocks } from '../lib/viewerBlocks.js';

const identifier = z.string().min(1).max(80);
const goalSchema = z.object({
  title: z.string().trim().min(1).max(100),
  description: z.string().trim().max(400).default(''),
  targetCents: z.number().int().min(100).max(100_000_000),
  active: z.boolean().default(true),
});
const chatQuery = z.object({ readerId: identifier.optional(), before: identifier.optional() });
const chatSelect = { id: true, body: true, senderId: true, createdAt: true } as const;
const chatOrder = [{ createdAt: 'desc' }, { id: 'desc' }] as const;

async function blocked(first: string, second: string) {
  const [from, to] = await Promise.all([viewerBlocks(first), viewerBlocks(second)]);
  return from.people.has(second) || to.people.has(first);
}

async function chatParticipants(viewerId: string, authorId: string, requestedReader?: string) {
  const own = viewerId === authorId;
  if (!own && requestedReader) return null;
  const readerId = own ? requestedReader : viewerId;
  if (!readerId || readerId === authorId) return null;
  const other = own ? readerId : authorId;
  const [target, denied] = await Promise.all([
    prisma.user.findUnique({ where: { id: other }, select: { id: true } }),
    blocked(viewerId, other),
  ]);
  if (!target || denied) return null;
  const pair = { authorId, readerId };
  if (own && !await prisma.blogDirectMessage.findFirst({ where: pair, select: { id: true } })) return null;
  return pair;
}

export function registerBlogStudioRoutes(app: FastifyInstance) {
  app.get<{ Params: { authorId: string; kind: keyof typeof blogMediaColumns } }>('/api/blog/authors/:authorId/imagery/:kind', async (req, reply) => {
    const kind = z.enum(['cover', 'avatar', 'background']).safeParse(req.params.kind);
    if (!kind.success) return reply.status(404).send();
    const field = blogMediaColumns[kind.data];
    const profile = await prisma.blogProfile.findUnique({ where: { authorId: req.params.authorId }, select: { [field]: true } });
    const image = profile?.[field];
    const data = image && blogJpeg(image);
    if (!data) return reply.status(404).send();
    return reply.header('Cache-Control', 'public, max-age=300').header('X-Content-Type-Options', 'nosniff').type('image/jpeg').send(data);
  });

  app.get('/api/me/blog/goals', async (req, reply) => {
    app.requireAuth(req);
    return reply.header('Cache-Control', 'private, no-store').send({ goals: await readBlogGoals(req.user!.id, false) });
  });

  app.post('/api/me/blog/goals', async (req, reply) => {
    app.requireAuth(req);
    const goal = await prisma.blogGoal.create({ data: { authorId: req.user!.id, ...goalSchema.parse(req.body) } });
    return reply.status(201).send({ goal: { ...goal, raisedCents: 0 } });
  });

  app.put<{ Params: { goalId: string } }>('/api/me/blog/goals/:goalId', async (req, reply) => {
    app.requireAuth(req);
    const { count } = await prisma.blogGoal.updateMany({
      where: { id: req.params.goalId, authorId: req.user!.id },
      data: goalSchema.parse(req.body),
    });
    if (!count) return reply.status(404).send({ error: 'Цель не найдена.' });
    return reply.status(204).send();
  });

  app.post<{ Params: { authorId: string } }>('/api/blog/authors/:authorId/donate', async (req, reply) => {
    app.requireAuth(req);
    const senderId = req.user!.id;
    const { goalId, ...input } = z.object({
      requestId: z.string().uuid(),
      amountCents: z.number().int().min(100).max(10_000_000),
      note: z.string().trim().max(200).default(''),
      goalId: identifier.optional(),
    }).parse(req.body);
    const { authorId } = req.params;
    const target = { authorId, goalId };
    let result = await previousBlogDonation(senderId, target, input);
    if (!result) {
      if (await blocked(senderId, authorId)) return reply.status(404).send({ error: 'Получатель не найден.' });
      result = await transferBlogDonation(senderId, authorId, target, input);
    }
    if (!result.receipt) return reply.status(result.status).send({ error: result.error });
    const donation = result.receipt;
    await writeNotices(donationNotice({
      authorId, actorId: senderId, actorName: req.user!.name || 'Читатель',
      amountCents: donation.amountCents - donation.feeCents, postId: donation.postId, postTitle: donation.postTitle,
      donationId: donation.id, note: input.note,
    }));
    return reply.status(201).send({ donationId: donation.id, amountCents: donation.amountCents, feeCents: donation.feeCents, netCents: donation.amountCents - donation.feeCents });
  });

  app.get('/api/me/blog/chats', async (req, reply) => {
    app.requireAuth(req);
    const chats = await prisma.$queryRaw<Array<{ readerId: string; name: string | null; body: string; createdAt: Date }>>`
      SELECT latest."readerId", u.name, latest.body, latest."createdAt"
        FROM (
          SELECT DISTINCT ON ("readerId") "readerId", body, "createdAt", id
            FROM blog_direct_messages WHERE "authorId" = ${req.user!.id}
            ORDER BY "readerId", "createdAt" DESC, id DESC
        ) latest JOIN users u ON u.id = latest."readerId"
        ORDER BY latest."createdAt" DESC, latest.id DESC LIMIT 100
    `;
    const hidden = await viewerBlocks(req.user!.id);
    return reply.header('Cache-Control', 'private, no-store').send({ chats: chats.filter((chat) => !hidden.people.has(chat.readerId)) });
  });

  app.get<{ Params: { authorId: string } }>('/api/blog/authors/:authorId/chat', async (req, reply) => {
    app.requireAuth(req);
    const { readerId, before } = chatQuery.parse(req.query);
    const pair = await chatParticipants(req.user!.id, req.params.authorId, readerId);
    if (!pair) return reply.status(404).send({ error: 'Чат недоступен.' });
    if (before && !await prisma.blogDirectMessage.findFirst({ where: { ...pair, id: before }, select: { id: true } })) {
      return reply.status(404).send({ error: 'Сообщение не найдено.' });
    }
    const [rows, profile] = await Promise.all([
      prisma.blogDirectMessage.findMany({
        where: pair, orderBy: [...chatOrder], take: 51, select: chatSelect,
        ...(before ? { cursor: { id: before }, skip: 1 } : {}),
      }),
      prisma.blogProfile.findUnique({ where: { authorId: pair.authorId }, select: { studio: true } }),
    ]);
    const messages = rows.slice(0, 50);
    const next = rows.length > 50 ? messages.at(-1)?.id : undefined;
    return reply.header('Cache-Control', 'private, no-store').send({
      messages: messages.reverse(), next: next ?? null,
      canSend: req.user!.id === pair.authorId || readBlogStudio(profile?.studio).allowChat,
    });
  });

  app.post<{ Params: { authorId: string } }>('/api/blog/authors/:authorId/chat', async (req, reply) => {
    app.requireAuth(req);
    const senderId = req.user!.id;
    const { body, clientId, readerId } = z.object({
      body: z.string().trim().min(1).max(2000), clientId: z.string().uuid(), readerId: identifier.optional(),
    }).parse(req.body);
    const pair = await chatParticipants(senderId, req.params.authorId, readerId);
    if (!pair) return reply.status(404).send({ error: 'Чат недоступен.' });
    if (senderId !== pair.authorId) {
      const profile = await prisma.blogProfile.findUnique({ where: { authorId: pair.authorId }, select: { studio: true } });
      if (!readBlogStudio(profile?.studio).allowChat) return reply.status(403).send({ error: 'Автор отключил личные сообщения.' });
    }
    await prisma.blogDirectMessage.createMany({ data: { ...pair, senderId, body, clientId }, skipDuplicates: true });
    const message = await prisma.blogDirectMessage.findUniqueOrThrow({
      where: { senderId_clientId: { senderId, clientId } }, select: { ...chatSelect, authorId: true, readerId: true },
    });
    if (message.authorId !== pair.authorId || message.readerId !== pair.readerId || message.body !== body) {
      return reply.status(409).send({ error: 'Это сообщение уже использовано.' });
    }
    return reply.status(201).send({ message: {
      id: message.id, body: message.body, senderId: message.senderId, createdAt: message.createdAt,
    } });
  });
}
