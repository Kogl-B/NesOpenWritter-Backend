import { z } from 'zod';
import { TIERS, type TierId } from './tiers.js';

export const DISCORD_API = 'https://discord.com/api/v10';
export const DISCORD_CALLBACK = '/api/subscriptions/boosty/discord/callback';
export const DISCORD_SCOPE = 'identify guilds.members.read';
export const DISCORD_CACHE_PREFIX = 'boosty-discord:';
export const DISCORD_CHECK_MS = 5 * 60_000;
export const DISCORD_GRACE_MS = 30 * 60_000;
export const snowflake = z.string().regex(/^\d{17,20}$/);
export const paidPlan = z.enum(['hobby', 'amateur', 'pro', 'proplus', 'promax']);
export const roleMapSchema = z.array(z.object({ roleId: snowflake, plan: paidPlan }).strict()).max(20)
  .refine(rows => new Set(rows.map(row => row.roleId)).size === rows.length, 'У роли должен быть один тариф');
export type RoleMap = z.infer<typeof roleMapSchema>;
export function tierRank(plan: string | null | undefined): number {
  return Math.max(0, TIERS.findIndex(tier => tier.id === plan && tier.priceByn !== null));
}
export function rolePlan(roles: string[], map: RoleMap): TierId | null {
  return map.filter(row => roles.includes(row.roleId)).sort((a, b) => tierRank(b.plan) - tierRank(a.plan))[0]?.plan ?? null;
}
export function discordRoles(value: unknown, userId: string): string[] | null {
  const parsed = z.object({ roles: z.array(snowflake), user: z.object({ id: snowflake }).optional() }).safeParse(value);
  if (!parsed.success || (parsed.data.user && parsed.data.user.id !== userId)) return null;
  return parsed.data.roles;
}
export function activeExternal(link: { status: string; plan: string | null; validUntil: Date | null; configRevision: number } | null,
  config: { enabled: boolean; revision: number } | null, now = new Date()) {
  return Boolean(config?.enabled && link?.plan && ['active', 'stale'].includes(link.status)
    && link.configRevision === config.revision && link.validUntil && link.validUntil > now && tierRank(link.plan) > 0);
}
export type DiscordToken = { accessToken: string; refreshToken: string; expiresAt: number };
export function readDiscordToken(value: unknown, now = Date.now(), previous?: DiscordToken): DiscordToken {
  const parsed = z.object({ access_token: z.string().min(1).max(4000), refresh_token: z.string().min(1).max(4000).optional(),
    expires_in: z.number().int().positive().max(2_147_483_647), token_type: z.string(), scope: z.string().optional() }).safeParse(value);
  if (!parsed.success || parsed.data.token_type.toLowerCase() !== 'bearer' || (!parsed.data.refresh_token && !previous)) throw new Error('DISCORD_TOKEN_INVALID');
  if (parsed.data.scope && !DISCORD_SCOPE.split(' ').every(scope => parsed.data.scope!.split(' ').includes(scope))) throw new Error('DISCORD_SCOPE_MISSING');
  if (!previous && !parsed.data.scope) throw new Error('DISCORD_SCOPE_MISSING');
  return { accessToken: parsed.data.access_token, refreshToken: parsed.data.refresh_token ?? previous!.refreshToken, expiresAt: now + parsed.data.expires_in * 1000 };
}
