export const blogServiceFeePercent = 5;

export function blogSettlement(amountCents: number) {
  const feeCents = Math.floor((amountCents * blogServiceFeePercent + 50) / 100);
  return { feeCents, netCents: amountCents - feeCents };
}
