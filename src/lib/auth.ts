import { betterAuth } from 'better-auth';
import { prismaAdapter } from 'better-auth/adapters/prisma';
import { twoFactor } from 'better-auth/plugins';

import { browserOrigins, env } from './env.js';
import { prisma } from './prisma.js';
import {
  sendPasswordResetEmail,
  sendPasswordChangedEmail,
  sendTwoFactorDisabledEmail,
  sendTwoFactorEnabledEmail,
  sendVerificationEmail,
} from './email.js';
import { VERIFIED_IP_HEADER } from './requestNetwork.js';
import { logger } from './logger.js';

const isProd = env.NODE_ENV === 'production';

/**
 * Better-Auth builds links pointing at the backend (`/api/auth/...`). We
 * want the user to land on the *frontend* after the token is checked, so
 * we override `callbackURL` in the link. Better-Auth always adds its own
 * default callbackURL (encoded "/") to the verify-email URL, so we must
 * REPLACE that param rather than appending, otherwise the query string
 * has two `callbackURL=` entries and gets parsed as an array, failing
 * Better-Auth's zod validation with `expected string, received array`.
 */
function withCallbackUrl(authUrl: string, callbackPage: string): string {
  const url = new URL(authUrl);
  url.searchParams.set('callbackURL', callbackPage);
  return url.toString();
}

// trustedOrigins: every Vercel/custom domain (from CORS_ORIGIN) plus the
// backend's own URL — proxy setups sometimes pass Origin as the backend
// host, and same-origin checks from server-side rendering need it too.
const trustedOrigins = browserOrigins([new URL(env.BETTER_AUTH_URL).origin]);

const socialProviders =
  env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET
    ? {
        google: {
          clientId: env.GOOGLE_CLIENT_ID,
          clientSecret: env.GOOGLE_CLIENT_SECRET,
        },
      }
    : undefined;

export const auth = betterAuth({
  database: prismaAdapter(prisma, { provider: 'postgresql' }),
  secret: env.BETTER_AUTH_SECRET,
  baseURL: env.BETTER_AUTH_URL,
  trustedOrigins,

  emailAndPassword: {
    enabled: true,
    autoSignIn: true,
    // Hard email verification: sign-up returns no session until the user
    // clicks the verification link in the email. Sign-in on an unverified
    // account returns EMAIL_NOT_VERIFIED (the frontend must catch this and
    // surface a "check your inbox / resend" UI).
    requireEmailVerification: env.REQUIRE_EMAIL_VERIFICATION !== 'false',
    minPasswordLength: 8,
    maxPasswordLength: 128,
    resetPasswordTokenExpiresIn: 60 * 60,
    revokeSessionsOnPasswordReset: true,
    sendResetPassword: async ({ user, url }) => {
      const finalUrl = withCallbackUrl(url, `${env.FRONTEND_URL}/reset-password`);
      await sendPasswordResetEmail({ to: user.email, userId: user.id, resetUrl: finalUrl });
    },
    onPasswordReset: async ({ user }) => {
      // The password and session revocation are already committed. Mail must not undo a successful reset.
      try { await sendPasswordChangedEmail({ to: user.email, userId: user.id }); } catch { /* Reported by the mail sender. */ }
    },
  },

  emailVerification: {
    sendOnSignUp: true,
    autoSignInAfterVerification: true,
    sendVerificationEmail: async ({ user, url }) => {
      const finalUrl = withCallbackUrl(url, `${env.FRONTEND_URL}/email-verified`);
      await sendVerificationEmail({ to: user.email, verifyUrl: finalUrl });
    },
  },

  ...(socialProviders && { socialProviders }),

  rateLimit: {
    enabled: true,
    customRules: {
      '/request-password-reset': { window: 60, max: 3 },
      '/reset-password': { window: 60, max: 5 },
    },
  },

  session: {
    expiresIn: 60 * 60 * 24 * 30,
    updateAge: 60 * 60 * 24,
    // Кэш сессии в cookie на 5 минут: битая кука заставляла getSession вернуть
    // «нет сессии», не глядя на живой токен в базе, и человека выкидывало.
    cookieCache: { enabled: false },
  },

  advanced: {
    ipAddress: { ipAddressHeaders: [VERIFIED_IP_HEADER] },
    cookiePrefix: 'nesow',
    useSecureCookies: isProd,
    defaultCookieAttributes: {
      sameSite: 'lax',
      secure: isProd,
      httpOnly: true,
    },
  },

  plugins: [
    twoFactor({
      issuer: 'NesOpenWritter',
      // backup codes: 10 single-use codes generated at enable time
      backupCodeOptions: { amount: 10, length: 10 },
    }),
  ],

  databaseHooks: {
    user: {
      update: {
        before: async (data, ctx) => {
          // Stash the *previous* twoFactorEnabled on ctx so the `after`
          // hook can detect a real transition rather than firing on every
          // user update (name change, etc).
          if (ctx && (data as { twoFactorEnabled?: unknown }).twoFactorEnabled !== undefined) {
            const userId = ctx.context?.session?.user?.id;
            if (userId) {
              const prev = await prisma.user.findUnique({
                where: { id: userId },
                select: { twoFactorEnabled: true },
              });
              (ctx as unknown as { _prev2FA?: boolean })._prev2FA = prev?.twoFactorEnabled ?? false;
            }
          }
        },
        after: async (user, ctx) => {
          const prev = (ctx as unknown as { _prev2FA?: boolean })?._prev2FA;
          if (prev === undefined) return;
          if (typeof user.twoFactorEnabled !== 'boolean' || !user.email) return;
          if (user.twoFactorEnabled === prev) return; // no real transition
          try {
            if (user.twoFactorEnabled) {
              await sendTwoFactorEnabledEmail({ to: user.email });
            } else {
              await sendTwoFactorDisabledEmail({ to: user.email });
            }
          } catch (err) {
            logger.error({ err, userId: user.id }, '2FA notification email failed');
          }
        },
      },
    },
  },
});
