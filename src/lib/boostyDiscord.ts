import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { BoostyDiscordConfig } from '@prisma/client';
import { prisma } from './prisma.js';
import { env } from './env.js';
import { logger } from './logger.js';
import { openSecret, sealSecret } from './ai/secret.js';
import { lockWallets } from './wallet.js';
import { serviceAccess } from './serviceSubscriptions.js';
import { readDiscordWebhook } from './publish/discordClient.js';
import { activeExternal, DISCORD_API, DISCORD_CALLBACK, DISCORD_CHECK_MS, DISCORD_GRACE_MS, DISCORD_CACHE_PREFIX,
  DISCORD_SCOPE, discordRoles, roleMapSchema, rolePlan, readDiscordToken, snowflake, type DiscordToken } from './discordSubscriptionPolicy.js';

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];
export class DiscordSubscriptionError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}
class ProviderError extends Error {
  constructor(public code: string, public revoked = false, public retryMs = DISCORD_CHECK_MS) { super(code); }
}
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const json = (response: Response) => response.json().catch(() => ({})) as Promise<Record<string, unknown>>;
export const discordRedirectUri = () => new URL(DISCORD_CALLBACK, env.FRONTEND_URL).href;
const ready = (config: BoostyDiscordConfig | null) => Boolean(config?.enabled && config.clientId && config.clientSecretCipher && config.guildId && config.boostyUrl && roleMapSchema.safeParse(config.roles).success && (config.roles as unknown[]).length);

export async function discordSubscriptionIncident(code: string, subject: string, context: Record<string, unknown>, db: Pick<typeof prisma, 'user' | 'notification'> = prisma) {
  logger.fatal({ code, subject, ...context }, 'Проверка подписки Boosty через Discord требует внимания');
  const admins = await db.user.findMany({ where: { accountStatus: 'admin' }, select: { id: true } });
  await db.notification.createMany({ data: admins.map(({ id }) => ({ userId: id, kind: 'admin_message',
    title: 'Ошибка проверки подписки Boosty', body: `${code}. ${subject}`.slice(0, 400),
    href: '/admin1?section=payments', eventKey: `boosty-discord:${code}:${subject}` })), skipDuplicates: true });
}
export async function discordSettings() {
  const config = await prisma.boostyDiscordConfig.findUnique({ where: { id: 'main' } });
  return { enabled: config?.enabled ?? false, guildId: config?.guildId ?? '', clientId: config?.clientId ?? '',
    hasSecret: Boolean(config?.clientSecretCipher), roles: config?.roles ?? [], boostyUrl: config?.boostyUrl ?? '',
    webhookName: config?.webhookName ?? '', ready: ready(config), redirectUri: discordRedirectUri() };
}
export const discordSettingsSchema = z.object({ enabled: z.boolean(), guildId: z.union([snowflake, z.literal('')]),
  clientId: z.union([snowflake, z.literal('')]), clientSecret: z.string().trim().max(4000).optional(), clearSecret: z.boolean().optional(),
  roles: roleMapSchema, boostyUrl: z.string().trim().max(250).refine(value => !value || /^https:\/\/boosty\.to\/[a-zA-Z0-9_.-]+\/?$/.test(value), 'Нужен адрес блога Boosty'),
}).strict();

export async function mirrorDiscordAccess(tx: Tx, userId: string, now = new Date()) {
  const [link, config, effective] = await Promise.all([
    tx.boostyDiscordLink.findUnique({ where: { userId } }), tx.boostyDiscordConfig.findUnique({ where: { id: 'main' } }), serviceAccess(tx, userId, now),
  ]);
  const key = { userId_requestId: { userId, requestId: `${DISCORD_CACHE_PREFIX}access` } };
  if (activeExternal(link, config, now)) {
    // Совместимость с уже работающими узлами: одна квитанция доступа, без движения денег.
    const data = { plan: link!.plan, expiresAt: link!.validUntil,
      exchangeQuote: { source: 'boosty_discord', accessOnly: true, discordId: link!.discordId, revision: config!.revision } };
    await tx.walletOperation.upsert({ where: key, create: { ...key.userId_requestId, kind: 'service-plan', sourceCents: 0, receivedCents: 0, ...data }, update: data });
  } else {
    await tx.walletOperation.updateMany({ where: key.userId_requestId, data: { expiresAt: now } });
  }
  await tx.user.update({ where: { id: userId }, data: { plan: effective.plan } });
}

export async function saveDiscordSettings(input: z.infer<typeof discordSettingsSchema>) {
  return prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(764113021)::text`;
    const previous = await tx.boostyDiscordConfig.findUnique({ where: { id: 'main' } });
    const secret = input.clearSecret ? '' : input.clientSecret ? sealSecret(input.clientSecret) : previous?.clientSecretCipher ?? '';
    if (input.enabled && (!input.clientId || !input.guildId || !secret || !input.roles.length || !input.boostyUrl)) throw new DiscordSubscriptionError(400, 'DISCORD_SETUP_INCOMPLETE', 'Заполните сервер, роли, страницу Boosty, Client ID и Client Secret перед включением.');
    const changed = previous?.enabled !== input.enabled || previous?.guildId !== input.guildId || previous?.clientId !== input.clientId
      || JSON.stringify(previous?.roles ?? []) !== JSON.stringify(input.roles);
    const data = { enabled: input.enabled, guildId: input.guildId, clientId: input.clientId, clientSecretCipher: secret,
      roles: input.roles, boostyUrl: input.boostyUrl, revision: (previous?.revision ?? 0) + (changed || !previous ? 1 : 0) };
    const config = await tx.boostyDiscordConfig.upsert({ where: { id: 'main' }, create: data, update: data });
    if (changed || input.clearSecret) {
      const links = await tx.boostyDiscordLink.findMany({ select: { userId: true } });
      for (const { userId } of links) {
        await lockWallets(tx, [userId]);
        await tx.boostyDiscordLink.update({ where: { userId }, data: { configRevision: 0, validUntil: new Date(), nextCheckAt: new Date(), lastAttemptAt: null,
          syncId: null, syncUntil: null, ...(previous?.clientId !== input.clientId || input.clearSecret ? { tokenCipher: '', status: 'revoked' } : { status: 'stale' }) } });
        await mirrorDiscordAccess(tx, userId);
      }
    }
    return config;
  }, { timeout: 20_000 });
}

export async function importDiscordWebhook(userId: string) {
  const account = await prisma.publishAccount.findUnique({ where: { userId_platform: { userId, platform: 'discord' } } });
  if (!account?.secretCipher) throw new DiscordSubscriptionError(400, 'DISCORD_WEBHOOK_MISSING', 'Сначала подключите свой Discord в разделе автопоста.');
  let metadata: Awaited<ReturnType<typeof readDiscordWebhook>>;
  try { metadata = await readDiscordWebhook(openSecret(account.secretCipher)); }
  catch { throw new DiscordSubscriptionError(502, 'DISCORD_WEBHOOK_UNAVAILABLE', 'Не удалось проверить существующий хук Discord.'); }
  const previous = await discordSettings();
  await saveDiscordSettings({ enabled: previous.guildId === metadata.guildId && previous.enabled, guildId: metadata.guildId,
    clientId: previous.clientId, roles: previous.roles as z.infer<typeof roleMapSchema>, boostyUrl: previous.boostyUrl });
  await prisma.boostyDiscordConfig.update({ where: { id: 'main' }, data: { sourceWebhookId: account.id, webhookName: metadata.name } });
  return { guildId: metadata.guildId, channelId: metadata.channelId, name: metadata.name, canReadRoles: false };
}

export async function discordSubscriptionStatus(userId: string) {
  const [config, link] = await Promise.all([prisma.boostyDiscordConfig.findUnique({ where: { id: 'main' } }), prisma.boostyDiscordLink.findUnique({ where: { userId } })]);
  const active = activeExternal(link, config);
  return { configured: ready(config), enabled: config?.enabled ?? false, boostyUrl: config?.boostyUrl ?? '', connected: Boolean(link),
    displayName: link?.displayName ?? null, discordId: link?.discordId ?? null,
    status: !ready(config) ? 'not_configured' : !link ? 'not_linked' : active ? link.status : link.status === 'active' || link.status === 'stale' ? 'expired' : link.status,
    active, plan: active ? link!.plan : null, verifiedAt: link?.verifiedAt ?? null, validUntil: link?.validUntil ?? null,
    lastError: link?.lastError ?? '', nextCheckAt: link?.nextCheckAt ?? null };
}

export async function startDiscordLink(userId: string, sessionId: string) {
  const config = await prisma.boostyDiscordConfig.findUnique({ where: { id: 'main' } });
  if (!ready(config)) throw new DiscordSubscriptionError(503, 'DISCORD_SETUP_INCOMPLETE', 'Подписки Boosty ещё настраиваются администратором.');
  const state = randomBytes(32).toString('base64url');
  const redirectUri = discordRedirectUri();
  await prisma.$transaction(async tx => {
    await lockWallets(tx, [userId]);
    await tx.boostyDiscordFlow.deleteMany({ where: { userId } });
    await tx.boostyDiscordFlow.create({ data: { stateHash: hash(state), userId, sessionId, configRevision: config!.revision, redirectUri, expiresAt: new Date(Date.now() + 10 * 60_000) } });
  });
  const url = new URL('https://discord.com/oauth2/authorize');
  url.search = new URLSearchParams({ client_id: config!.clientId, redirect_uri: redirectUri, response_type: 'code', scope: DISCORD_SCOPE, state, prompt: 'consent' }).toString();
  return url.href;
}
async function tokenRequest(config: BoostyDiscordConfig, fields: Record<string, string>, previous?: DiscordToken) {
  let response: Response;
  try { response = await fetch('https://discord.com/api/oauth2/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ...fields, client_id: config.clientId, client_secret: openSecret(config.clientSecretCipher) }), signal: AbortSignal.timeout(10_000) }); }
  catch { throw new ProviderError('DISCORD_UNAVAILABLE'); }
  const body = await json(response);
  if (!response.ok) throw new ProviderError(body.error === 'invalid_grant' ? 'DISCORD_AUTH_REVOKED' : 'DISCORD_TOKEN_EXCHANGE_FAILED', body.error === 'invalid_grant');
  try { return readDiscordToken(body, Date.now(), previous); } catch { throw new ProviderError('DISCORD_TOKEN_INVALID'); }
}
async function readDiscord(path: string, accessToken: string) {
  let response: Response;
  try { response = await fetch(`${DISCORD_API}${path}`, { headers: { authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(10_000) }); }
  catch { throw new ProviderError('DISCORD_UNAVAILABLE'); }
  const body = await json(response);
  if (response.status === 401) throw new ProviderError('DISCORD_AUTH_REVOKED', true);
  if (response.status === 429) throw new ProviderError('DISCORD_RATE_LIMITED', false, Math.min(15 * 60_000, Math.max(5000, Number(body.retry_after) * 1000 || 60_000)));
  if (response.status === 404 && body.code === 10007) return { absent: true, body };
  if (!response.ok) throw new ProviderError('DISCORD_MEMBERSHIP_UNAVAILABLE');
  return { absent: false, body };
}

export async function finishDiscordLink(userId: string, sessionId: string, state: string, code: string) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(state)) throw new DiscordSubscriptionError(400, 'DISCORD_STATE_REJECTED', 'Привязка Discord устарела. Начните заново.');
  const stateHash = hash(state);
  const config = await prisma.boostyDiscordConfig.findUnique({ where: { id: 'main' } });
  if (!ready(config)) throw new DiscordSubscriptionError(503, 'DISCORD_SETUP_INCOMPLETE', 'Настройка Discord изменилась.');
  const claimed = await prisma.boostyDiscordFlow.updateMany({ where: { stateHash, userId, sessionId, claimedAt: null, expiresAt: { gt: new Date() }, configRevision: config!.revision }, data: { claimedAt: new Date() } });
  if (claimed.count !== 1) throw new DiscordSubscriptionError(400, 'DISCORD_STATE_REJECTED', 'Привязка Discord устарела. Начните заново.');
  const flow = await prisma.boostyDiscordFlow.findUniqueOrThrow({ where: { stateHash } });
  const token = await tokenRequest(config!, { grant_type: 'authorization_code', code, redirect_uri: flow.redirectUri });
  const identity = await readDiscord('/users/@me', token.accessToken);
  const parsed = z.object({ id: snowflake, username: z.string().max(100), global_name: z.string().max(100).nullable().optional(), bot: z.boolean().optional() }).safeParse(identity.body);
  if (!parsed.success || parsed.data.bot) throw new ProviderError('DISCORD_IDENTITY_INVALID');
  try {
    await prisma.$transaction(async tx => {
      await lockWallets(tx, [userId]);
      const current = await tx.boostyDiscordConfig.findUnique({ where: { id: 'main' } });
      const exists = await tx.boostyDiscordFlow.findUnique({ where: { stateHash } });
      if (!exists || !ready(current) || current!.revision !== config!.revision) throw new DiscordSubscriptionError(409, 'DISCORD_STATE_REJECTED', 'Начните привязку заново.');
      const owner = await tx.boostyDiscordLink.findUnique({ where: { discordId: parsed.data.id } });
      if (owner && owner.userId !== userId) throw new DiscordSubscriptionError(409, 'DISCORD_ALREADY_LINKED', 'Этот Discord уже привязан к другому аккаунту сайта.');
      const data = { discordId: parsed.data.id, displayName: parsed.data.global_name || parsed.data.username,
        tokenCipher: sealSecret(JSON.stringify(token)), clientId: config!.clientId, status: 'pending', configRevision: 0,
        plan: null, validUntil: null, syncId: null, syncUntil: null, lastAttemptAt: null, lastError: '', nextCheckAt: new Date() };
      await tx.boostyDiscordLink.upsert({ where: { userId }, create: { userId, ...data }, update: data });
      await tx.boostyDiscordFlow.delete({ where: { stateHash } });
      await mirrorDiscordAccess(tx, userId);
    });
  } catch (error) {
    if ((error as { code?: string }).code === 'P2002') throw new DiscordSubscriptionError(409, 'DISCORD_ALREADY_LINKED', 'Этот Discord уже привязан к другому аккаунту сайта.');
    throw error;
  }
  return syncDiscordSubscription(userId, true);
}

export async function syncDiscordSubscription(userId: string, force = false) {
  const config = await prisma.boostyDiscordConfig.findUnique({ where: { id: 'main' } });
  if (!ready(config)) return discordSubscriptionStatus(userId);
  const syncId = randomUUID(), now = new Date();
  const claimed = await prisma.boostyDiscordLink.updateMany({ where: { userId, tokenCipher: { not: '' }, clientId: config!.clientId,
    OR: [{ syncUntil: null }, { syncUntil: { lt: now } }],
    ...(force ? { AND: [{ OR: [{ lastAttemptAt: null }, { lastAttemptAt: { lt: new Date(now.getTime() - 5000) } }] }] } : { nextCheckAt: { lte: now } }),
  }, data: { syncId, syncUntil: new Date(now.getTime() + 60_000), lastAttemptAt: now } });
  if (!claimed.count) return discordSubscriptionStatus(userId);
  const link = await prisma.boostyDiscordLink.findUnique({ where: { userId } });
  if (!link || link.syncId !== syncId) return discordSubscriptionStatus(userId);
  try {
    let token: DiscordToken;
    try { token = z.object({ accessToken: z.string(), refreshToken: z.string(), expiresAt: z.number() }).parse(JSON.parse(openSecret(link.tokenCipher))); }
    catch { throw new ProviderError('DISCORD_TOKEN_INVALID', true); }
    if (token.expiresAt <= Date.now() + 60_000) {
      token = await tokenRequest(config!, { grant_type: 'refresh_token', refresh_token: token.refreshToken }, token);
      const saved = await prisma.boostyDiscordLink.updateMany({ where: { userId, syncId }, data: { tokenCipher: sealSecret(JSON.stringify(token)) } });
      if (!saved.count) return discordSubscriptionStatus(userId);
    }
    const member = await readDiscord(`/users/@me/guilds/${config!.guildId}/member`, token.accessToken);
    const roles = member.absent ? [] : discordRoles(member.body, link.discordId);
    if (!roles) throw new ProviderError('DISCORD_MEMBER_INVALID');
    const plan = rolePlan(roles, roleMapSchema.parse(config!.roles));
    await prisma.$transaction(async tx => {
      await lockWallets(tx, [userId]);
      const current = await tx.boostyDiscordConfig.findUnique({ where: { id: 'main' } });
      if (!current?.enabled || current.revision !== config!.revision) return;
      const kept = await tx.boostyDiscordLink.updateMany({ where: { userId, syncId, discordId: link.discordId }, data: {
        status: plan ? 'active' : 'inactive', plan, configRevision: config!.revision, verifiedAt: new Date(),
        validUntil: new Date(Date.now() + (plan ? DISCORD_GRACE_MS : 0)), nextCheckAt: new Date(Date.now() + DISCORD_CHECK_MS), lastError: '', syncId: null, syncUntil: null,
      } });
      if (kept.count) await mirrorDiscordAccess(tx, userId);
    });
  } catch (error) {
    const failure = error instanceof ProviderError ? error : new ProviderError('DISCORD_SYNC_FAILED');
    await prisma.$transaction(async tx => {
      await lockWallets(tx, [userId]);
      const kept = await tx.boostyDiscordLink.updateMany({ where: { userId, syncId }, data: {
        status: failure.revoked ? 'revoked' : 'stale', ...(failure.revoked ? { validUntil: new Date(), tokenCipher: '' } : {}),
        nextCheckAt: new Date(Date.now() + failure.retryMs), lastError: failure.code, syncId: null, syncUntil: null,
      } });
      if (!kept.count) return;
      await mirrorDiscordAccess(tx, userId);
      await discordSubscriptionIncident(failure.code, `${userId}:${link.verifiedAt?.getTime() ?? link.createdAt.getTime()}`, { userId, guildId: config!.guildId, revision: config!.revision }, tx);
    });
  }
  return discordSubscriptionStatus(userId);
}
export async function unlinkDiscordSubscription(userId: string) {
  await prisma.$transaction(async tx => {
    await lockWallets(tx, [userId]);
    await tx.boostyDiscordFlow.deleteMany({ where: { userId } });
    await tx.boostyDiscordLink.deleteMany({ where: { userId } });
    await mirrorDiscordAccess(tx, userId);
  });
}
export async function syncDueDiscordSubscriptions() {
  const now = new Date();
  await prisma.boostyDiscordFlow.deleteMany({ where: { expiresAt: { lt: now } } });
  const config = await prisma.boostyDiscordConfig.findUnique({ where: { id: 'main' } });
  if (!ready(config)) return;
  const links = await prisma.boostyDiscordLink.findMany({ where: { tokenCipher: { not: '' }, nextCheckAt: { lte: now } }, orderBy: { nextCheckAt: 'asc' }, take: 10, select: { userId: true } });
  for (const link of links) await syncDiscordSubscription(link.userId);
}
export function startBoostyDiscordSync() {
  let running = false;
  const run = async () => { if (running) return; running = true; try { await syncDueDiscordSubscriptions(); } catch { logger.error({ code: 'BOOSTY_DISCORD_WORKER_FAILED' }, 'Не удалось проверить подписки Discord'); } finally { running = false; } };
  const timer = setInterval(() => { void run(); }, 60_000); timer.unref();
  void run();
  return { stop: () => clearInterval(timer) };
}
