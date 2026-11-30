export type PublishState =
  | "saved"
  | "valid"
  | "needs_login"
  | "needs_browser"
  | "error";
export interface PublishAccessState {
  state: PublishState;
  checkedAt: string;
  message: string;
  expiresAt: string;
}
const object = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
const states = new Set<PublishState>([
  "saved",
  "valid",
  "needs_login",
  "needs_browser",
  "error",
]);
export function connectionState(
  meta: unknown,
  now = Date.now(),
): PublishAccessState {
  const row = object(object(meta)._publishAccess);
  const state = states.has(row.state as PublishState)
    ? (row.state as PublishState)
    : "saved";
  const checkedAt = typeof row.checkedAt === "string" ? row.checkedAt : "";
  const expiresAt = typeof row.expiresAt === "string" ? row.expiresAt : "";
  if (
    state === "valid" &&
    expiresAt &&
    Number.isFinite(Date.parse(expiresAt)) &&
    Date.parse(expiresAt) <= now
  )
    return {
      state: "needs_login",
      checkedAt,
      expiresAt,
      message: "Срок сессии закончился. Войдите повторно.",
    };
  return {
    state,
    checkedAt,
    expiresAt,
    message:
      typeof row.message === "string"
        ? row.message
        : "Сохранено. Проверьте доступ.",
  };
}
export function accessFailure(error: unknown): PublishAccessState {
  const text = error instanceof Error ? error.message : "";
  const state: PublishState =
    /captcha|капч|не робот|браузер|cloudflare|проверку.*человек/i.test(text)
      ? "needs_browser"
      : /не (?:узнал|принял|выдал|обновил)|сессия.*(?:законч|поврежд)|сессию.*(?:заново|повторно)|ключ.*поврежд|неверн.*парол|не пустил/i.test(
            text,
          )
        ? "needs_login"
        : "error";
  return {
    state,
    checkedAt: new Date().toISOString(),
    expiresAt: "",
    message:
      state === "needs_browser"
        ? "Завершите проверку в обычном браузере."
        : state === "needs_login"
          ? "Требуется повторный вход на площадку."
          : "Площадка не подтвердила доступ. Повторите проверку.",
  };
}
export function verifiedMeta(meta: unknown, expiresAt = "") {
  return {
    ...object(meta),
    _publishAccess: {
      state: "valid",
      checkedAt: new Date().toISOString(),
      message: "Доступ проверен.",
      expiresAt,
    } satisfies PublishAccessState,
  };
}
export function failedMeta(meta: unknown, error: unknown) {
  return { ...object(meta), _publishAccess: accessFailure(error) };
}
export function canRetryPassword(error: unknown): boolean {
  return accessFailure(error).state === "needs_login";
}
