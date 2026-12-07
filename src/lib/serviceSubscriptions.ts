import type { prisma } from './prisma.js';
import { DEFAULT_TIER, getTier, type TierId } from './tiers.js';
import { subscriptionEnd, subscriptionPeriodValid } from './subscriptionPeriod.js';
import { isSubscriptionMonths, subscriptionAmountCents } from './subscriptionPurchase.js';
import { paymentIncident } from './paymentIncident.js';
import { lockWallets, WALLET_DEBT_ERROR } from './wallet.js';
import { activeExternal, DISCORD_CACHE_PREFIX, tierRank } from './discordSubscriptionPolicy.js';

type PlanReader = Pick<typeof prisma, 'user' | 'walletOperation' | 'boostyDiscordConfig' | 'boostyDiscordLink'>;

export async function paidServiceAccess(db: Pick<PlanReader, 'walletOperation'>, userId: string, now = new Date()) {
  const receipts = await db.walletOperation.findMany({
    where: { userId, kind: 'service-plan', expiresAt: { gt: now }, NOT: { requestId: { startsWith: DISCORD_CACHE_PREFIX } } },
    orderBy: { expiresAt: 'desc' },
    select: { plan: true, expiresAt: true },
  });
  const receipt = receipts.filter(row => row.plan && tierRank(row.plan) > 0).sort((a, b) => tierRank(b.plan) - tierRank(a.plan))[0];
  return receipt?.expiresAt && receipt.plan
    ? { plan: getTier(receipt.plan).id, expiresAt: receipt.expiresAt }
    : { plan: DEFAULT_TIER, expiresAt: null };
}

export async function serviceAccess(db: PlanReader, userId: string, now = new Date()) {
  const [paid, link, config] = await Promise.all([
    paidServiceAccess(db, userId, now), db.boostyDiscordLink.findUnique({ where: { userId } }),
    db.boostyDiscordConfig.findUnique({ where: { id: 'main' }, select: { enabled: true, revision: true } }),
  ]);
  if (activeExternal(link, config, now) && tierRank(link!.plan) > tierRank(paid.plan)) {
    return { plan: getTier(link!.plan).id, expiresAt: null, source: 'boosty_discord' as const,
      verifiedUntil: link!.validUntil, paidPlan: paid.plan, paidExpiresAt: paid.expiresAt };
  }
  return { ...paid, source: paid.expiresAt ? 'payment' as const : 'free' as const,
    verifiedUntil: null, paidPlan: paid.plan, paidExpiresAt: paid.expiresAt };
}

type Confirmation = { requestId: string; amountCents: number };
type PlanWriter = Pick<typeof prisma, '$transaction'>;
type PlanResult = { status: number; error: string } | { paymentId: string | null };

export async function changeServicePlan(db: PlanWriter, userId: string, plan: TierId, payment?: Confirmation, months = 1): Promise<PlanResult> {
  const tier = getTier(plan);
  if (tier.priceByn == null) return { status: 400, error: 'Этот тариф подключается по договорённости.' };
  if (!isSubscriptionMonths(months)) return { status: 400, error: 'Выберите срок подписки: 1, 3, 6 или 12 месяцев.' };
  const amountCents = subscriptionAmountCents(tier.priceByn, months);
  if (amountCents && !payment) return { status: 402, error: 'Подтвердите оплату выбранного периода с кошелька OpenWritter.' };

  return db.$transaction<PlanResult>(async tx => {
    const [wallet] = await lockWallets(tx, [userId]);
    if (!wallet) return { status: 404, error: 'Кошелёк не найден.' };
    if (payment) {
      const previous = await tx.walletOperation.findUnique({
        where: { userId_requestId: { userId, requestId: payment.requestId } },
      });
      if (previous) {
        const stored = previous.exchangeQuote && typeof previous.exchangeQuote === 'object' && !Array.isArray(previous.exchangeQuote) ? previous.exchangeQuote : null;
        const previousMonths = stored?.months ?? (previous.exchangeQuote == null ? 1 : null);
        if (previous.kind !== 'service-plan' || previous.plan !== plan || previous.sourceCents !== payment.amountCents || previousMonths !== months) {
          return { status: 409, error: 'Этот идентификатор уже связан с другой операцией.' };
        }
        return { paymentId: previous.requestId };
      }
    }
    if ((!amountCents && payment) || (payment && payment.amountCents !== amountCents)) {
      return { status: 409, error: 'Цена или срок подписки изменились. Проверьте сумму и подтвердите оплату снова.' };
    }
    const now = new Date();
    const current = await paidServiceAccess(tx, userId, now);
    if (current.expiresAt && current.plan !== plan) {
      return { status: 409, error: 'Текущий тариф уже оплачен. Сменить тариф можно после окончания оплаченного периода.' };
    }
    if (payment) {
      if (wallet.aiBalanceCents < 0) return { status: 409, error: WALLET_DEBT_ERROR };
      if (wallet.walletBalanceCents < BigInt(amountCents)) {
        return { status: 402, error: 'На основном кошельке недостаточно BYN.' };
      }
      const startsAt = current.expiresAt ?? now;
      const expiresAt = subscriptionEnd(startsAt, months);
      if (!await verifyWalletSubscriptionPeriod(tx, userId, payment.requestId, startsAt, expiresAt, months, { amountCents, monthlyPriceCents: Math.round(tier.priceByn! * 100) })) {
        return { status: 503, error: 'Не удалось подтвердить срок подписки. Деньги не списаны; оператор уведомлён.' };
      }
      await tx.user.update({ where: { id: userId }, data: {
        plan, walletBalanceCents: { decrement: BigInt(amountCents) },
      } });
      await tx.walletOperation.create({ data: {
        userId, requestId: payment.requestId, kind: 'service-plan', sourceCents: amountCents,
        receivedCents: 0, plan, expiresAt,
        exchangeQuote: { kind: 'service-plan', months, startsAt: startsAt.toISOString(), monthlyPriceCents: Math.round(tier.priceByn! * 100), amountCents, currency: 'BYN' },
      } });
      await tx.user.update({ where: { id: userId }, data: { plan: (await serviceAccess(tx, userId, now)).plan } });
      return { paymentId: payment.requestId };
    }
    await tx.user.update({ where: { id: userId }, data: { plan: (await serviceAccess(tx, userId, now)).plan } });
    return { paymentId: null };
  });
}

/** Refuse an inconsistent paid period before debiting the wallet; retain an operator incident. */
export async function verifyWalletSubscriptionPeriod(
  tx: Parameters<Parameters<PlanWriter['$transaction']>[0]>[0],
  userId: string, requestId: string, startsAt: Date, expiresAt: Date, months: number,
  purchase?: { amountCents: number; monthlyPriceCents: number },
) {
  const periodValid = subscriptionPeriodValid(startsAt, expiresAt, months);
  const amountValid = !purchase || (isSubscriptionMonths(months) && Number.isSafeInteger(purchase.amountCents) && Number.isSafeInteger(purchase.monthlyPriceCents)
    && BigInt(purchase.amountCents) === BigInt(purchase.monthlyPriceCents) * BigInt(months));
  if (periodValid && amountValid) return true;
  await paymentIncident(tx, periodValid ? 'WALLET_SUBSCRIPTION_AMOUNT_MISMATCH' : 'WALLET_SUBSCRIPTION_PERIOD_MISMATCH',
    { id: `wallet:${requestId}`, userId, provider: 'wallet' },
    `Начало ${startsAt.toISOString()}, окончание ${expiresAt.toISOString()}, оплачено месяцев ${months}, расчёт ${JSON.stringify(purchase ?? null)}.`);
  return false;
}
