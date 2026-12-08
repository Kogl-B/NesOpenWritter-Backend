export function isUniverseOnly(settings: unknown): boolean {
  return !!settings && typeof settings === 'object' && !Array.isArray(settings)
    && (settings as Record<string, unknown>).universeOnly === true;
}

/** Old releases used the universe row as a virtual first book. Keep real legacy manuscripts. */
export function rootHasBook(settings: unknown, chapters: number): boolean {
  if (chapters > 0) return true;
  if (isUniverseOnly(settings)) return false;
  const s = settings && typeof settings === 'object' && !Array.isArray(settings) ? settings as Record<string, unknown> : {};
  const catalog = s.catalog && typeof s.catalog === 'object' && !Array.isArray(s.catalog) ? s.catalog as Record<string, unknown> : {};
  return s.bookConfigured === true || ['annotation','summary','notes','authorNotes'].some(key => typeof catalog[key] === 'string' && String(catalog[key]).trim().length > 0);
}
