export class AiHoldSummaryError extends Error {
  readonly code = "AI_HOLD_SUMMARY_MISMATCH";
  constructor() {
    super("Не удалось проверить резерв средств ИИ");
  }
}
export function assertAiHoldSummary(actual: number, holds: unknown[]) {
  let expected = 0;
  for (const value of holds) {
    const h = (value as Record<string, any> | null)?._continuityHold;
    if (!h || h.version !== 1) continue;
    if (
      !Number.isSafeInteger(h.cents) ||
      h.cents < 0 ||
      typeof h.wallet !== "boolean" ||
      (!h.wallet && h.cents !== 0)
    )
      throw new AiHoldSummaryError();
    if (h.wallet) expected += h.cents;
  }
  if (!Number.isSafeInteger(actual) || actual < 0 || expected !== actual)
    throw new AiHoldSummaryError();
}
