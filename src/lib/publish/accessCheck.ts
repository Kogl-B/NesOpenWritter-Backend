import { openSecret, sealSecret, secretHint } from "../ai/secret.js";
import { logger } from "../logger.js";
import { prisma } from "../prisma.js";
import { toJson } from "../access.js";
import {
  listAuthorTodayWorks,
  authorTodaySessionFromJson,
  authorTodaySessionJson,
  loginAuthorToday,
} from "./authorTodayClient.js";
import { identifyBoosty, loginBoosty } from "./boostyClient.js";
import {
  boostyExpiryIso,
  sessionFromJson,
  sessionJson,
} from "./boostySession.js";
import { readDiscordWebhook } from "./discordClient.js";
import { assertKitUrl, isKitPlatform } from "./kit.js";
import { connectLitnet, litnetSessionFromJson } from "./litnetClient.js";
import { identifySponsr } from "./sponsrAuth.js";
import { sponsrSessionFromJson, sponsrSessionJson } from "./sponsrSession.js";
import { checkTelegramChannel } from "./telegramBotClient.js";
import { isVaultPlatform, serverVault } from "./vault.js";
import { connectWattpad, loginWattpad } from "./wattpadClient.js";
import { wattpadSessionFromJson, wattpadSessionJson } from "./wattpad.js";
import {
  verifiedMeta,
  failedMeta,
  canRetryPassword,
} from "./connectionState.js";
type Account = NonNullable<
  Awaited<ReturnType<typeof prisma.publishAccount.findUnique>>
>;
const object = (v: unknown) =>
  v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
const metaString = (meta: unknown, key: string) =>
  typeof object(meta)[key] === "string" ? (object(meta)[key] as string) : "";
export async function markPublishVerified(
  row: Account,
  patch: Record<string, unknown> = {},
  serialized?: string,
  hint?: string,
  expiresAt = "",
) {
  const saved = await prisma.publishAccount.update({
    where: { id: row.id },
    data: {
      meta: toJson(verifiedMeta({ ...object(row.meta), ...patch }, expiresAt)),
      ...(serialized && {
        secretCipher: sealSecret(serialized),
        secretHint: secretHint(hint ?? serialized),
      }),
    },
  });
  let matches = true;
  if (serialized) {
    try {
      matches = openSecret(saved.secretCipher) === serialized;
    } catch {
      matches = false;
    }
  }
  if (!matches) {
    const event = "PUBLISH_SESSION_PERSISTENCE_INVARIANT";
    logger.fatal(
      { event, userId: row.userId, platform: row.platform, accountId: row.id },
      "Критическая ошибка сохранения сессии",
    );
    await prisma.appErrorReport
      .create({
        data: {
          userId: row.userId,
          page: "/account/autopost",
          message: `${event}: platform=${row.platform}; accountId=${row.id}; session update readback mismatch.`,
        },
      })
      .catch(() => {
        logger.fatal(
          {
            event: "PUBLISH_OPERATOR_ALERT_FAILED",
            userId: row.userId,
            platform: row.platform,
          },
          "Не удалось записать критическую ошибку в панель оператора",
        );
      });
    throw new Error(
      "Обновлённая сессия не сохранилась. Подключение остановлено.",
    );
  }
  return saved;
}
export async function markPublishFailure(
  userId: string,
  platform: string,
  error: unknown,
) {
  const row = await prisma.publishAccount.findUnique({
    where: { userId_platform: { userId, platform } },
  });
  if (row)
    await prisma.publishAccount.update({
      where: { id: row.id },
      data: { meta: toJson(failedMeta(row.meta, error)) },
    });
}
async function verify(row: Account): Promise<string> {
  const platform = row.platform;
  if (platform === "telegram") {
    const message = await checkTelegramChannel(row.userId);
    await markPublishVerified(row);
    return message;
  }
  if (
    platform === "patreon" ||
    platform === "ficbook" ||
    platform === "rulate"
  ) {
    if (!isKitPlatform(platform)) throw new Error("Неизвестная площадка");
    const url = assertKitUrl(platform, metaString(row.meta, "bookUrl"));
    const res = await fetch(url, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(15000),
    });
    if (res.status >= 400) throw new Error("Страница площадки не открылась");
    // An available public page does not prove a signed-in publishing session.
    return "Страница книги отвечает. Авторизация для публикации не проверялась.";
  }
  if (!row.secretCipher) throw new Error("Сначала подключите площадку");
  const secret = openSecret(row.secretCipher);
  if (platform === "vk") {
    const ownerId = metaString(row.meta, "ownerId");
    if (!/^-?\d{1,20}$/.test(ownerId))
      throw new Error("Сначала укажите id стены");
    const res = await fetch("https://api.vk.com/method/wall.get", {
      method: "POST",
      body: new URLSearchParams({
        access_token: secret,
        v: "5.199",
        owner_id: ownerId,
        count: "1",
      }),
      signal: AbortSignal.timeout(15000),
    });
    const json = (await res.json().catch(() => null)) as {
      error?: unknown;
    } | null;
    if (!res.ok || json?.error)
      throw new Error("ВК не подтвердил доступ к стене");
    await markPublishVerified(row);
    return "Стена ВК доступна";
  }
  if (platform === "discord") {
    const channel = await readDiscordWebhook(secret);
    await markPublishVerified(row);
    return channel.name
      ? `Вебхук «${channel.name}» отвечает`
      : "Вебхук Discord отвечает";
  }
  if (platform === "boosty") {
    const before = sessionFromJson(secret),
      identity = await identifyBoosty(before),
      next = identity.session;
    await markPublishVerified(
      row,
      { bookUrl: identity.blogUrl || metaString(row.meta, "bookUrl") },
      sessionJson(next),
      next.accessToken,
      boostyExpiryIso(next),
    );
    return identity.name
      ? `Boosty узнал ${identity.name}`
      : "Boosty подтвердил доступ";
  }
  if (platform === "author_today") {
    const listed = await listAuthorTodayWorks(
      authorTodaySessionFromJson(secret),
    );
    await markPublishVerified(
      row,
      { projects: listed.works },
      authorTodaySessionJson(listed.session),
      listed.session.token,
      listed.session.expires,
    );
    return `Author.Today открыл произведения: ${listed.works.length}`;
  }
  if (platform === "sponsr") {
    const identity = await identifySponsr(sponsrSessionFromJson(secret).sess);
    await markPublishVerified(
      row,
      { projects: identity.projects },
      sponsrSessionJson(identity.session),
      identity.session.accessToken,
    );
    return identity.name
      ? `Sponsr узнал ${identity.name}`
      : "Sponsr подтвердил доступ";
  }
  if (platform === "litnet") {
    const identity = await connectLitnet(litnetSessionFromJson(secret));
    await markPublishVerified(row, { projects: identity.books });
    return identity.user.name
      ? `Литнет узнал ${identity.user.name}`
      : "Литнет подтвердил доступ";
  }
  if (platform === "wattpad") {
    const identity = await connectWattpad(wattpadSessionFromJson(secret));
    await markPublishVerified(
      row,
      { projects: identity.stories },
      wattpadSessionJson(identity.token),
      identity.token,
    );
    return identity.user.name
      ? `Wattpad узнал ${identity.user.name}`
      : "Wattpad подтвердил доступ";
  }
  throw new Error("Неизвестная площадка");
}
async function retryPassword(
  row: Account,
  error: unknown,
): Promise<string | null> {
  if (
    !["boosty", "author_today", "wattpad"].includes(row.platform) ||
    !canRetryPassword(error)
  )
    return null;
  const saved = await prisma.publishVault.findUnique({
    where: { userId_platform: { userId: row.userId, platform: row.platform } },
  });
  const creds = saved && serverVault(saved.loginSeal, saved.passwordSeal);
  if (!creds) return null;
  if (row.platform === "boosty") {
    const identity = await loginBoosty(creds);
    await markPublishVerified(
      row,
      { bookUrl: identity.blogUrl || metaString(row.meta, "bookUrl") },
      sessionJson(identity.session),
      identity.session.accessToken,
      boostyExpiryIso(identity.session),
    );
  }
  if (row.platform === "author_today") {
    const identity = await loginAuthorToday(creds);
    await markPublishVerified(
      row,
      { projects: identity.works },
      authorTodaySessionJson(identity.session),
      identity.session.token,
      identity.session.expires,
    );
  }
  if (row.platform === "wattpad") {
    const identity = await loginWattpad(creds);
    await markPublishVerified(
      row,
      { projects: identity.stories },
      wattpadSessionJson(identity.token),
      identity.token,
    );
  }
  return "Вход восстановлен. Новая сессия сохранена.";
}
// Serialize renewal for one account within this API process, including explicit checks and sending.
const checks = new Map<string, Promise<string>>();
export function checkPublishAccess(
  userId: string,
  platform: string,
): Promise<string> {
  const key = userId + ":" + platform,
    existing = checks.get(key);
  if (existing) return existing;
  const promise = (async () => {
    if (!isVaultPlatform(platform)) throw new Error("Неизвестная площадка");
    const row = await prisma.publishAccount.findUnique({
      where: { userId_platform: { userId, platform } },
    });
    if (!row && platform === "telegram") return checkTelegramChannel(userId);
    if (!row) throw new Error("Сначала подключите площадку");
    try {
      return await verify(row);
    } catch (error) {
      try {
        const recovered = await retryPassword(row, error);
        if (recovered) return recovered;
      } catch (loginError) {
        await markPublishFailure(userId, platform, loginError);
        throw loginError;
      }
      await markPublishFailure(userId, platform, error);
      throw error;
    }
  })();
  checks.set(key, promise);
  void promise
    .finally(() => {
      if (checks.get(key) === promise) checks.delete(key);
    })
    .catch(() => {});
  return promise;
}
export async function requirePublishSession(userId: string, platform: string) {
  await checkPublishAccess(userId, platform);
  const row = await prisma.publishAccount.findUnique({
    where: { userId_platform: { userId, platform } },
  });
  if (!row) throw new Error("Подключение удалено");
  return row;
}
