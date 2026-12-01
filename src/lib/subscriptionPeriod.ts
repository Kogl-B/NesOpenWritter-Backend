export function nextSubscriptionMonth(start: Date) {
  return subscriptionEnd(start, 1);
}

export function subscriptionEnd(start: Date, months: number) {
  if (!Number.isInteger(months) || months < 1 || months > 120 || !Number.isFinite(start.getTime())) throw new RangeError('Invalid subscription period');
  const end = new Date(start);
  const day = end.getUTCDate();
  end.setUTCDate(1);
  end.setUTCMonth(end.getUTCMonth() + months);
  const last = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() + 1, 0)).getUTCDate();
  end.setUTCDate(Math.min(day, last));
  return end;
}

/** Независимый контроль календарного срока до записи платной квитанции. */
export function subscriptionPeriodValid(start: Date, end: Date, months: number) {
  const monthDelta = (end.getUTCFullYear() - start.getUTCFullYear()) * 12 + end.getUTCMonth() - start.getUTCMonth();
  const lastDay = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() + 1, 0)).getUTCDate();
  return Number.isFinite(start.getTime()) && Number.isFinite(end.getTime()) && end > start && monthDelta === months
    && end.getUTCDate() === Math.min(start.getUTCDate(), lastDay)
    && end.getUTCHours() === start.getUTCHours() && end.getUTCMinutes() === start.getUTCMinutes()
    && end.getUTCSeconds() === start.getUTCSeconds() && end.getUTCMilliseconds() === start.getUTCMilliseconds();
}
