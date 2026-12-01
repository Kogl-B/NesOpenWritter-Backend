import type { PaymentOrder } from '@prisma/client';
import { prisma } from './prisma.js';
import { logger } from './logger.js';
import { captureError } from './sentry.js';
import { lockWallets } from './wallet.js';
import { getTier, isTierId } from './tiers.js';
import { paidServiceAccess, serviceAccess } from './serviceSubscriptions.js';
import { subscriptionEnd, subscriptionPeriodValid } from './subscriptionPeriod.js';
import { nowPaymentsQuote, paymentQuote, walletQuote } from './paymentCurrency.js';
import { cryptoPaymentsEnabled, nowpaymentsSandbox, nowpaymentsApiBase, buildInvoicePayload, MIN_DEPOSIT_USD, MAX_DEPOSIT_USD } from './nowpayments.js';
import { bankAccountSchema, type PaymentInput, settlementTarget } from './billingPolicy.js';

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];
export class PaymentError extends Error {
  constructor(public status: number, message: string) { super(message); }
}
export function cryptoReady() {
  return cryptoPaymentsEnabled() && !!process.env.NOWPAYMENTS_API_KEY && !!process.env.NOWPAYMENTS_IPN_SECRET;
}
export async function paymentMethods() {
  const settings = await prisma.paymentSettings.findUnique({ where: { id: 'main' } });
  const accounts = Array.isArray(settings?.accounts) ? settings.accounts.flatMap(row => {
    const parsed = bankAccountSchema.safeParse(row);
    return parsed.success && parsed.data.enabled ? [parsed.data] : [];
  }) : [];
  return { crypto: { enabled: cryptoReady(), sandbox: nowpaymentsSandbox(), minUsd: MIN_DEPOSIT_USD, maxUsd: MAX_DEPOSIT_USD }, bank: { enabled: accounts.length > 0, accounts } };
}
export function publicOrder(order: PaymentOrder) {
  const { requestId: _requestId, providerId: _providerId, paymentReference: _reference, reviewedBy: _reviewer, ...value } = order;
  return value;
}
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

export async function createPayment(userId: string, input: PaymentInput) {
  const previous = await prisma.paymentOrder.findUnique({ where: { userId_requestId: { userId, requestId: input.requestId } } });
  if (previous) {
    const provider = input.method === 'crypto' ? 'nowpayments' : 'bank_transfer';
    const account = previous.bankDetails as { id?: string } | null;
    if (previous.provider !== provider || previous.purpose !== input.purpose || previous.plan !== (input.plan ?? null) || previous.months !== input.months
      || (input.purpose !== 'subscription' && previous.targetCents !== input.amountCents) || (input.method === 'bank' && account?.id !== input.accountId)) {
      throw new PaymentError(409, 'Этот запрос уже относится к другому платежу.');
    }
    return previous;
  }
  const methods = await paymentMethods();
  if (input.method === 'crypto' && !methods.crypto.enabled) throw new PaymentError(503, 'Криптооплата сейчас недоступна.');
  const account = methods.bank.accounts.find(row => row.id === input.accountId);
  if (input.method === 'bank' && !account) throw new PaymentError(503, 'Реквизиты для перевода ещё не добавлены или отключены.');
  const targetCurrency = input.purpose === 'ai_balance' ? 'USD' : 'BYN';
  let targetCents = input.amountCents ?? 0;
  if (input.purpose === 'subscription') {
    if (!isTierId(input.plan)) throw new PaymentError(400, 'Выберите тариф.');
    const tier = getTier(input.plan);
    if (!tier.priceByn) throw new PaymentError(400, 'Этот тариф не продаётся через оплату.');
    targetCents = Math.round(tier.priceByn * 100) * input.months;
    const current = await paidServiceAccess(prisma, userId);
    if (current.expiresAt && current.plan !== input.plan) throw new PaymentError(409, 'Сменить тариф можно после окончания текущего оплаченного периода.');
  } else if (input.plan || input.months !== 1) throw new PaymentError(400, 'Параметры подписки не относятся к пополнению.');
  if (!Number.isSafeInteger(targetCents) || targetCents <= 0 || targetCents > 10_000_000) throw new PaymentError(400, 'Укажите корректную сумму.');
  const currency = input.method === 'crypto' ? 'USD' : account!.currency;
  const quote = targetCurrency === currency
    ? paymentQuote(targetCurrency, currency, targetCents, { [currency]: 1 }, currency === 'USD' ? 'USD' : 'NBRB', null, 'nearest')
    : input.method === 'crypto' ? await nowPaymentsQuote(targetCurrency, targetCents) : await walletQuote(targetCurrency, currency, targetCents);
  if (!quote || quote.outputCents <= 0) throw new PaymentError(503, 'Курс сейчас недоступен. Платёж не создан.');
  // Для перевода округляем цену вверх: округление вниз предназначено для обмена кошелька.
  const amountCents = input.method === 'bank' ? Math.ceil(targetCents * quote.rate - 1e-8) : quote.outputCents;
  if (input.method === 'crypto' && (amountCents < MIN_DEPOSIT_USD * 100 || amountCents > MAX_DEPOSIT_USD * 100)) {
    throw new PaymentError(400, `Криптосчёт должен быть от ${MIN_DEPOSIT_USD} до ${MAX_DEPOSIT_USD} USD. Измените сумму или выберите более длительный период подписки.`);
  }
  let order: PaymentOrder;
  try {
    order = await prisma.paymentOrder.create({ data: {
      userId, requestId: input.requestId, provider: input.method === 'crypto' ? 'nowpayments' : 'bank_transfer',
      purpose: input.purpose, currency, amountCents, targetCents, plan: input.plan ?? null, months: input.months,
      status: input.method === 'crypto' ? 'creating' : 'waiting', priceQuote: quote,
      ...(account ? { bankDetails: account } : {}),
    } });
  } catch (error) {
    if ((error as { code?: string }).code === 'P2002') return createPayment(userId, input);
    throw error;
  }
  if (input.method === 'bank') return order;
  const frontend = new URL(process.env.FRONTEND_URL || 'http://127.0.0.1:5173').origin;
  const api = new URL(process.env.API_PUBLIC_URL || process.env.BETTER_AUTH_URL || frontend).origin;
  try {
    const response = await fetch(`${nowpaymentsApiBase()}/invoice`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.NOWPAYMENTS_API_KEY! },
      body: JSON.stringify(buildInvoicePayload({ amountUsd: amountCents / 100, orderId: order.id,
        description: input.purpose === 'subscription' ? `OpenWritter: ${getTier(input.plan).name}, ${input.months} мес.` : 'Пополнение OpenWritter',
        ipnUrl: `${api}/api/payments/nowpayments/webhook`, successUrl: `${frontend}/account?payment=${order.id}#wallet`, cancelUrl: `${frontend}/account#email`, })),
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new Error('Invoice rejected');
    const invoice = await response.json() as { id?: string | number; invoice_url?: string };
    const url = new URL(invoice.invoice_url ?? '');
    if (url.protocol !== 'https:' || !['nowpayments.io', 'sandbox.nowpayments.io'].includes(url.hostname) || !invoice.id) throw new Error('Invalid invoice');
    // Callback может опередить ответ создания счёта: его статус не затираем.
    await prisma.paymentOrder.update({ where: { id: order.id }, data: { providerId: String(invoice.id), invoiceUrl: url.href } });
    await prisma.paymentOrder.updateMany({ where: { id: order.id, status: 'creating' }, data: { status: 'waiting' } });
    return prisma.paymentOrder.findUniqueOrThrow({ where: { id: order.id } });
  } catch {
    await prisma.paymentOrder.updateMany({ where: { id: order.id, status: 'creating' }, data: { status: 'failed', reviewNote: 'Провайдер не подтвердил создание счёта. Новый платёж создавайте отдельной заявкой.' } });
    throw new PaymentError(502, 'Не удалось получить криптосчёт. Проверьте историю платежей перед повторной попыткой.');
  }
}

async function lockOrder(tx: Tx, id: string) {
  await tx.$queryRaw`SELECT id FROM payment_orders WHERE id = ${id} FOR UPDATE`;
  return tx.paymentOrder.findUnique({ where: { id } });
}
export async function verifyPaidPeriod(tx: Tx, order: PaymentOrder, startsAt: Date, expiresAt: Date) {
  if (subscriptionPeriodValid(startsAt, expiresAt, order.months)) return true;
  await tx.paymentOrder.update({ where: { id: order.id }, data: { status: 'review', reviewNote: 'Оплаченный календарный срок не совпадает с расчётом. Требуется проверка.' } });
  await paymentIncident(tx, 'PAYMENT_SUBSCRIPTION_PERIOD_MISMATCH', order, `Начало ${startsAt.toISOString()}, окончание ${expiresAt.toISOString()}, оплачено месяцев ${order.months}.`);
  return false;
}
async function grant(tx: Tx, order: PaymentOrder, target: number, complete: boolean) {
  if (order.reversedAt) return;
  const [wallet] = await lockWallets(tx, [order.userId]);
  if (!wallet) throw new PaymentError(404, 'Аккаунт не найден.');
  if (order.purpose === 'subscription') {
    if (!complete || order.appliedAt) return;
    const current = await paidServiceAccess(tx, order.userId);
    if (current.expiresAt && current.plan !== order.plan) {
      await tx.paymentOrder.update({ where: { id: order.id }, data: { status: 'review', reviewNote: 'Оплачен другой тариф. Требуется решение оператора.' } });
      await paymentIncident(tx, 'PAYMENT_PLAN_CONFLICT', order, 'Оплата поступила при активном другом тарифе.');
      return;
    }
    const startsAt = current.expiresAt ?? new Date();
    const expiresAt = subscriptionEnd(startsAt, order.months);
    if (!await verifyPaidPeriod(tx, order, startsAt, expiresAt)) return;
    await tx.walletOperation.create({ data: { userId: order.userId, requestId: `external:${order.id}`, kind: 'service-plan',
      sourceCents: 0, receivedCents: 0, plan: order.plan, expiresAt, fromCurrency: order.currency, toCurrency: 'BYN',
      exchangeQuote: { orderId: order.id, amountCents: order.amountCents, provider: order.provider, startsAt: startsAt.toISOString(), months: order.months }, } });
    await tx.user.update({ where: { id: order.userId }, data: { plan: (await serviceAccess(tx, order.userId)).plan } });
  } else {
    const delta = Math.max(0, target - order.creditedCents);
    if (delta > 0) {
      await tx.user.update({ where: { id: order.userId }, data: order.purpose === 'wallet'
        ? { walletBalanceCents: { increment: BigInt(delta) } } : { aiBalanceCents: { increment: delta } } });
      await tx.walletOperation.create({ data: { userId: order.userId, requestId: `external:${order.id}:${target}`, kind: 'external-topup',
        sourceCents: 0, receivedCents: delta, fromCurrency: order.currency, toCurrency: order.purpose === 'wallet' ? 'BYN' : 'USD',
        exchangeQuote: { orderId: order.id, provider: order.provider }, } });
    }
  }
  await tx.paymentOrder.update({ where: { id: order.id }, data: { creditedCents: Math.max(order.creditedCents, target),
    status: complete ? 'paid' : 'partial', ...(complete ? { appliedAt: order.appliedAt ?? new Date() } : {}), } });
}
export async function reviewBankPayment(id: string, actor: string, input: { action: 'approve' | 'reject'; reference?: string; amountCents?: number; currency?: string; note: string }) {
  try {
    return await prisma.$transaction(async tx => {
      const order = await lockOrder(tx, id);
      if (!order || order.provider !== 'bank_transfer') throw new PaymentError(404, 'Перевод не найден.');
      if (order.status === 'paid' && input.action === 'approve' && order.paymentReference === input.reference
        && order.amountCents === input.amountCents && order.currency === input.currency) return order;
      if (!['waiting', 'claimed', 'review'].includes(order.status)) throw new PaymentError(409, 'Этот платёж уже обработан.');
      if (input.action === 'reject') return tx.paymentOrder.update({ where: { id }, data: { status: 'canceled', reviewedBy: actor, reviewNote: input.note } });
      if (!input.reference || input.amountCents !== order.amountCents || input.currency !== order.currency) {
        await paymentIncident(tx, 'PAYMENT_BANK_MISMATCH', order, 'Поступившая сумма или валюта не совпадает со счётом.');
        return { error: 'Сумма, валюта и банковский идентификатор должны соответствовать поступлению.' };
      }
      await tx.paymentOrder.update({ where: { id }, data: { paymentReference: input.reference, reviewedBy: actor, reviewNote: input.note } });
      await grant(tx, order, order.targetCents, true);
      return tx.paymentOrder.findUniqueOrThrow({ where: { id } });
    });
  } catch (error) {
    if ((error as { code?: string }).code !== 'P2002') throw error;
    const order = await prisma.paymentOrder.findUniqueOrThrow({ where: { id } });
    await prisma.paymentOrder.updateMany({ where: { id, appliedAt: null }, data: { status: 'review', reviewNote: 'Банковский перевод уже учтён в другом платеже.' } });
    await prisma.$transaction(tx => paymentIncident(tx, 'PAYMENT_REFERENCE_REUSED', order, 'Один банковский перевод указан для нескольких заявок.'));
    throw new PaymentError(409, 'Этот банковский перевод уже учтён в другом платеже.');
  }
}
export interface OrderNotice {
  order_id?: string; payment_id?: string | number; payment_status?: string;
  price_amount?: unknown; price_currency?: unknown; actually_paid?: unknown; pay_amount?: unknown;
}
export async function applyOrderNotice(body: OrderNotice): Promise<boolean> {
  if (!body.order_id) return false;
  const exists = await prisma.paymentOrder.findUnique({ where: { id: body.order_id }, select: { id: true } });
  if (!exists) return false;
  try {
    await prisma.$transaction(async tx => {
      const order = await lockOrder(tx, body.order_id!);
      if (!order || order.provider !== 'nowpayments' || order.reversedAt) return;
      const reference = body.payment_id == null ? '' : String(body.payment_id);
      if (!reference || !Number.isFinite(Number(body.price_amount)) || Math.abs(Number(body.price_amount) * 100 - order.amountCents) > 0.001
        || body.price_currency !== order.currency.toLowerCase() || (order.paymentReference && order.paymentReference !== reference)) {
        await paymentIncident(tx, 'PAYMENT_CALLBACK_MISMATCH', order, 'Уведомление не соответствует цене, валюте или идентификатору платежа.');
        await tx.paymentOrder.update({ where: { id: order.id }, data: { status: order.appliedAt ? order.status : 'review', reviewNote: 'Уведомление требует проверки.' } });
        return;
      }
      await tx.paymentOrder.update({ where: { id: order.id }, data: { paymentReference: reference } });
      if (body.payment_status === 'refunded') {
        await lockWallets(tx, [order.userId]);
        if (order.purpose === 'subscription') {
          await tx.walletOperation.updateMany({ where: { userId: order.userId, requestId: `external:${order.id}` }, data: { expiresAt: new Date() } });
        } else if (order.creditedCents) {
          const wallet = await tx.user.update({ where: { id: order.userId }, data: order.purpose === 'wallet'
            ? { walletBalanceCents: { decrement: BigInt(order.creditedCents) } } : { aiBalanceCents: { decrement: order.creditedCents } } });
          await tx.walletOperation.create({ data: { userId: order.userId, requestId: `refund:${order.id}`, kind: 'external-refund',
            sourceCents: order.creditedCents, receivedCents: 0, fromCurrency: order.purpose === 'wallet' ? 'BYN' : 'USD' } });
          if (wallet.walletBalanceCents < 0n || wallet.aiBalanceCents < 0) await paymentIncident(tx, 'PAYMENT_REFUND_DEBT', order, 'Возврат превышает остаток кошелька.');
        }
        await tx.paymentOrder.update({ where: { id: order.id }, data: { status: 'refunded', reversedAt: new Date() } });
        return;
      }
      if (order.status === 'paid') return;
      if (['finished', 'partially_paid'].includes(body.payment_status ?? '')) {
        const target = settlementTarget(order.targetCents, body.actually_paid, body.pay_amount);
        if (target == null) {
          await paymentIncident(tx, 'PAYMENT_AMOUNT_MISSING', order, 'Нет достоверных данных о фактически полученной криптовалюте.');
          await tx.paymentOrder.update({ where: { id: order.id }, data: { status: 'review' } });
          return;
        }
        const complete = body.payment_status === 'finished' && target === order.targetCents;
        await grant(tx, order, target, complete);
        if (!complete && order.purpose === 'subscription') await tx.paymentOrder.update({ where: { id: order.id }, data: { status: 'partial' } });
        if (body.payment_status === 'finished' && !complete) await paymentIncident(tx, 'PAYMENT_UNDERPAID', order, 'Статус finished пришёл с недоплатой; подписка не выдана целиком.');
      } else if (['failed', 'expired'].includes(body.payment_status ?? '') && !order.creditedCents && !order.appliedAt) {
        await tx.paymentOrder.update({ where: { id: order.id }, data: { status: 'canceled' } });
      }
    });
  } catch (error) {
    if ((error as { code?: string }).code !== 'P2002') throw error;
    const order = await prisma.paymentOrder.findUniqueOrThrow({ where: { id: body.order_id } });
    await prisma.paymentOrder.updateMany({ where: { id: order.id, appliedAt: null }, data: { status: 'review', reviewNote: 'Криптоплатёж уже связан с другим счётом.' } });
    await prisma.$transaction(tx => paymentIncident(tx, 'PAYMENT_REFERENCE_REUSED', order, 'Один криптоплатёж указан для нескольких счетов.'));
  }
  return true;
}
