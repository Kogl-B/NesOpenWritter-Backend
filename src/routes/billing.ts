import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { requireAdmin } from '../lib/accountStatus.js';
import { createPayment, paymentMethods, publicOrder, reviewBankPayment, PaymentError } from '../lib/billing.js';
import { paymentInputSchema, paymentSettingsSchema } from '../lib/billingPolicy.js';

const pageSchema = z.object({ page: z.coerce.number().int().min(1).max(10000).default(1) });
const reviewSchema = z.object({ action: z.enum(['approve', 'reject']),
  reference: z.string().trim().min(3).max(180).optional(), amountCents: z.number().int().positive().optional(),
  currency: z.enum(['BYN', 'RUB', 'USD']).optional(), note: z.string().trim().max(1000).default(''),
}).strict();
export const billingRoutes: FastifyPluginAsync = async app => {
  app.addHook('onRequest', async (_req, reply) => { reply.header('Cache-Control', 'private, no-store'); });
  app.setErrorHandler((error, _req, reply) => {
    if (error instanceof PaymentError) return reply.status(error.status).send({ error: error.message });
    if (error instanceof z.ZodError) return reply.status(400).send({ error: 'Проверьте параметры платежа.', details: error.flatten() });
    throw error;
  });
  app.get('/api/payments/methods', async req => {
    app.requireAuth(req);
    return paymentMethods();
  });
  app.get('/api/payments/orders', async req => {
    app.requireAuth(req);
    const { page } = pageSchema.parse(req.query);
    const where = { userId: req.user!.id };
    const [orders, total] = await Promise.all([prisma.paymentOrder.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (page - 1) * 30, take: 30 }), prisma.paymentOrder.count({ where })]);
    return { orders: orders.map(publicOrder), page, pages: Math.max(1, Math.ceil(total / 30)) };
  });
  app.post('/api/payments/orders', async (req, reply) => {
    app.requireAuth(req);
    const order = await createPayment(req.user!.id, paymentInputSchema.parse(req.body));
    return reply.status(201).send({ order: publicOrder(order) });
  });
  app.get<{ Params: { id: string } }>('/api/payments/orders/:id', async (req, reply) => {
    app.requireAuth(req);
    const order = await prisma.paymentOrder.findFirst({ where: { id: req.params.id, userId: req.user!.id } });
    if (!order) return reply.status(404).send({ error: 'Платёж не найден.' });
    return { order: publicOrder(order) };
  });
  app.post<{ Params: { id: string } }>('/api/payments/orders/:id/claim', async (req, reply) => {
    app.requireAuth(req);
    const input = z.object({ note: z.string().trim().max(500).default('') }).strict().parse(req.body ?? {});
    const marked = await prisma.paymentOrder.updateMany({ where: { id: req.params.id, userId: req.user!.id, provider: 'bank_transfer', status: 'waiting' }, data: { status: 'claimed', reviewNote: input.note } });
    const order = await prisma.paymentOrder.findFirst({ where: { id: req.params.id, userId: req.user!.id } });
    if (!order) return reply.status(404).send({ error: 'Платёж не найден.' });
    if (!marked.count && order.status !== 'claimed') return reply.status(409).send({ error: 'Эта заявка уже обработана.' });
    return { order: publicOrder(order) };
  });
  app.get('/api/admin/payments/settings', async (req, reply) => {
    if (!await requireAdmin(app, req, reply)) return;
    const settings = await prisma.paymentSettings.findUnique({ where: { id: 'main' } });
    return { accounts: settings?.accounts ?? [] };
  });
  app.put('/api/admin/payments/settings', async (req, reply) => {
    if (!await requireAdmin(app, req, reply)) return;
    const input = paymentSettingsSchema.parse(req.body);
    await prisma.paymentSettings.upsert({ where: { id: 'main' }, create: { accounts: input.accounts }, update: { accounts: input.accounts } });
    return input;
  });
  app.get('/api/admin/payments/orders', async (req, reply) => {
    if (!await requireAdmin(app, req, reply)) return;
    const { page, status } = pageSchema.extend({ status: z.enum(['waiting', 'claimed', 'paid', 'partial', 'review', 'refunded', 'canceled', 'failed']).optional() }).parse(req.query);
    const where = status ? { status } : {};
    const [orders, total] = await Promise.all([prisma.paymentOrder.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (page - 1) * 30, take: 30,
      include: { user: { select: { email: true, name: true } } } }), prisma.paymentOrder.count({ where })]);
    return { orders, page, pages: Math.max(1, Math.ceil(total / 30)) };
  });
  app.post<{ Params: { id: string } }>('/api/admin/payments/orders/:id/review', async (req, reply) => {
    if (!await requireAdmin(app, req, reply)) return;
    const input = reviewSchema.parse(req.body);
    if (input.action === 'reject' && !input.note) return reply.status(400).send({ error: 'Укажите причину отклонения.' });
    const result = await reviewBankPayment(req.params.id, req.user!.id, input);
    if ('error' in result) return reply.status(409).send(result);
    return { order: result };
  });
};
