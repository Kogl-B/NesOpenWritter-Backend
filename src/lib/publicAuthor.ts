export function publicAuthorAbout(settings: unknown): string {
  if (!settings || typeof settings !== 'object') return '';
  const root = settings as { about?: unknown; bio?: unknown };
  const value = typeof root.about === 'string' ? root.about : typeof root.bio === 'string' ? root.bio : '';
  return value.trim().slice(0, 2000);
}
