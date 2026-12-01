import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { requireAdmin } from '../lib/accountStatus.js';
import { env } from '../lib/env.js';
import { DISCORD_CALLBACK } from '../lib/discordSubscriptionPolicy.js';
import { DiscordSubscriptionError, discordSettings, discordSettingsSchema, saveDiscordSettings, importDiscordWebhook,
  discordSubscriptionStatus, startDiscordLink, finishDiscordLink, syncDiscordSubscription, unlinkDiscordSubscription, discordSubscriptionIncident } from '../lib/boostyDiscord.js';

const base = '/api/subscriptions/boosty/discord';
const admin = '/api/admin/subscriptions/boosty/discord';
export const boostyDiscordRoutes: FastifyPluginAsync = async app => {
  app.addHook('onRequest', async (_req, reply) => { reply.header('Cache-Control', 'private, no-store'); });
  app.setErrorHandler((error, _req, reply) => {
    if (error instanceof DiscordSubscriptionError) return reply.status(error.status).send({ error: error.message, code: error.code });
    if (error instanceof z.ZodError) return reply.status(400).send({ error: 'Проверьте настройки Discord.', details: error.flatten() });
    throw error;
  });
  app.get(admin, async (req, reply) => {
    if (!await requireAdmin(app, req, reply)) return;
    return discordSettings();
  });
  app.put(admin, async (req, reply) => {
    if (!await requireAdmin(app, req, reply)) return;
    await saveDiscordSettings(discordSettingsSchema.parse(req.body));
    return discordSettings();
  });
  app.post(admin + '/import-hook', async (req, reply) => {
    if (!await requireAdmin(app, req, reply)) return;
    return importDiscordWebhook(req.user!.id);
  });
  app.get(base + '/status', async req => { app.requireAuth(req); return discordSubscriptionStatus(req.user!.id); });
  app.post(base + '/start', async req => { app.requireAuth(req); return { url: await startDiscordLink(req.user!.id, req.session!.id) }; });
  app.post(base + '/sync', async req => { app.requireAuth(req); return syncDiscordSubscription(req.user!.id, true); });
  app.delete(base, async req => { app.requireAuth(req); await unlinkDiscordSubscription(req.user!.id); return discordSubscriptionStatus(req.user!.id); });
  app.get(DISCORD_CALLBACK, { logLevel: 'silent' }, async (req, reply) => {
    const target = new URL('/account', env.FRONTEND_URL);
    target.searchParams.set('section', 'profile');
    let result = 'failed';
    if (!req.user || !req.session) result = 'sign_in';
    else {
      const query = z.object({ state: z.string().max(200), code: z.string().min(1).max(4000).optional(), error: z.string().max(200).optional() }).safeParse(req.query);
      if (query.success && query.data.error) result = 'canceled';
      else if (query.success && query.data.code) {
        try { await finishDiscordLink(req.user.id, req.session.id, query.data.state, query.data.code); result = 'connected'; }
        catch (error) {
          result = error instanceof DiscordSubscriptionError && error.code === 'DISCORD_ALREADY_LINKED' ? 'already_linked' : 'failed';
          if (!(error instanceof DiscordSubscriptionError)) await discordSubscriptionIncident('DISCORD_OAUTH_FAILED', req.user.id, { userId: req.user.id }).catch(() => {});
        }
      }
    }
    target.searchParams.set('discord_boosty', result);
    return reply.redirect(target.href);
  });
};
