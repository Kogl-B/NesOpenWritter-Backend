const authOperations = new Set([
  '/api/auth/sign-in/email', '/api/auth/sign-up/email', '/api/auth/sign-in/social',
  '/api/auth/sign-out', '/api/auth/get-session', '/api/auth/list-sessions',
  '/api/auth/revoke-session', '/api/auth/revoke-sessions', '/api/auth/revoke-other-sessions',
  '/api/auth/request-password-reset', '/api/auth/reset-password',
  '/api/auth/send-verification-email', '/api/auth/verify-email',
  '/api/auth/two-factor/enable', '/api/auth/two-factor/disable',
  '/api/auth/two-factor/verify-totp', '/api/auth/two-factor/verify-backup-code',
]);

/** Stable operation names; tokens, query parameters and arbitrary IDs never become metric labels. */
export function metricRoute(pattern: string | undefined, url: string): string {
  if (!pattern) return '[unmatched]';
  if (pattern !== '/api/auth/*') return pattern;
  const path = url.split('?', 1)[0] ?? '';
  if (authOperations.has(path)) return path;
  if (/^\/api\/auth\/reset-password\/[^/]+$/.test(path)) return '/api/auth/reset-password/:token';
  if (/^\/api\/auth\/callback\/[^/]+$/.test(path)) return '/api/auth/callback/:provider';
  return pattern;
}
