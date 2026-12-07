import type { PaymentOrder } from '@prisma/client';
import type { prisma } from './prisma.js';
import { logger } from './logger.js';
import { captureError } from './sentry.js';
type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];
export async function paymentIncident(tx: Tx, code: string, order: Pick<PaymentOrder, 'id' | 'userId' | 'provider'>, note: string) {
  const context = { code, orderId: order.id, userId: order.userId, provider: order.provider, note };
  logger.fatal(context, 'Платёж требует проверки оператора');
  captureError(new Error(code), context);
  const admins = await tx.user.findMany({ where: { accountStatus: 'admin' }, select: { id: true } });
  await tx.notification.createMany({ data: admins.map(user => ({
    userId: user.id, kind: 'admin_message', title: 'Критическая ошибка платежа',
    body: `${code}: ${order.id}. ${note}`.slice(0, 500), href: '/admin1?section=payments', eventKey: `payment:${code}:${order.id}`,
  })), skipDuplicates: true });
}

