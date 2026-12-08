export const SUBSCRIPTION_MONTHS = [1, 3, 6, 12] as const;
export type SubscriptionMonths = (typeof SUBSCRIPTION_MONTHS)[number];

export function isSubscriptionMonths(value: unknown): value is SubscriptionMonths {
  return typeof value === 'number' && SUBSCRIPTION_MONTHS.some(months => months === value);
}

export function subscriptionAmountCents(monthlyByn: number, months: number): number {
  if (!isSubscriptionMonths(months) || !Number.isFinite(monthlyByn) || monthlyByn < 0) {
    throw new RangeError('Invalid subscription purchase');
  }
  const amount = Math.round(monthlyByn * 100) * months;
  if (!Number.isSafeInteger(amount)) throw new RangeError('Invalid subscription amount');
  return amount;
}
