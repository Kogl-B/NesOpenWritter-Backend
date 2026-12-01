import { z } from 'zod';

export const bankAccountSchema = z.object({
  id: z.string().uuid(), label: z.string().trim().min(1).max(100),
  currency: z.enum(['BYN', 'RUB', 'USD']), recipient: z.string().trim().min(1).max(200),
  details: z.string().trim().min(5).max(2000), instructions: z.string().trim().max(2000).default(''),
  enabled: z.boolean(),
}).strict();
export const paymentSettingsSchema = z.object({ accounts: z.array(bankAccountSchema).max(20) }).strict()
  .refine(value => new Set(value.accounts.map(row => row.id)).size === value.accounts.length, 'Реквизиты должны иметь разные идентификаторы');
export type BankAccount = z.infer<typeof bankAccountSchema>;
export const paymentInputSchema = z.object({
  requestId: z.string().uuid(), method: z.enum(['crypto', 'bank']),
  purpose: z.enum(['wallet', 'ai_balance', 'subscription']),
  amountCents: z.number().int().min(1).max(10_000_000).optional(),
  plan: z.string().max(32).optional(), months: z.union([z.literal(1), z.literal(3), z.literal(6), z.literal(12)]).default(1),
  accountId: z.string().uuid().optional(),
}).strict();
export type PaymentInput = z.infer<typeof paymentInputSchema>;

/** Даже finished может означать недоплату при настройках автоприёма чужих активов. */
export function settlementTarget(target: number, actuallyPaid: unknown, payAmount: unknown): number | null {
  if (actuallyPaid == null || payAmount == null || actuallyPaid === '' || payAmount === '') return null;
  const paid = Number(actuallyPaid), due = Number(payAmount);
  if (!Number.isFinite(paid) || !Number.isFinite(due) || paid < 0 || due <= 0) return null;
  if (paid >= due) return target;
  return Math.min(target, Math.floor(target * paid / due));
}
