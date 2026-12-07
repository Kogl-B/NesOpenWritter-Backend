import { z } from 'zod';

export const bookForms = ['novel', 'story', 'novella', 'collection'] as const;
const image = z.string().max(200_000).refine((value) => !value
  || /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(value)
  || /^https:\/\/[^\s]+$/.test(value), 'Укажите изображение или HTTPS-адрес.');

export const bookCycleSelection = z.discriminatedUnion('mode', [z.object({mode:z.literal('none')}),z.object({mode:z.literal('existing'),id:z.string().min(1).max(100)}),z.object({mode:z.literal('new'),name:z.string().trim().min(1).max(100)})]);
export const editorialBookSettings = z.object({
  name: z.string().trim().min(1).max(200),
  cycleSelection: bookCycleSelection.optional(),
  description: z.string().max(2000),
  cover: image,
  form: z.enum(bookForms).nullable(),
  coauthors: z.array(z.string().trim().max(120)).max(2),
  genres: z.array(z.string().trim().max(100)).max(3).refine((values) => {
    const selected = values.filter(Boolean);
    return new Set(selected).size === selected.length;
  }, 'Выберите разные жанры.'),
  tags: z.array(z.string().trim().min(1).max(80)).max(20),
  authorNote: z.string().max(4000),
  status: z.enum(['writing', 'complete', 'frozen']),
  adult: z.boolean(),
  cycleBranch: z.string().trim().max(80).optional(),
  cycleEntry: z.boolean().optional(),
  visibility: z.enum(['public', 'members', 'private']),
  download: z.enum(['everyone', 'members', 'none']),
  comments: z.enum(['members', 'none']),
  protectCopy: z.boolean(),
});

const appearanceZone = z.object({ color: z.string().regex(/^(?:#[0-9a-fA-F]{6})?$/), image: z.string().max(1500000).refine(v => !v || v.startsWith('https://') || /^data:image\/(?:jpeg|png|webp);base64,/.test(v), 'Выберите изображение JPEG, PNG или WebP.') });
export const universePresentation = z.object({
  appearance: z.object({ page: appearanceZone, left: appearanceZone, right: appearanceZone }).optional(),
  avatar: image,
  cover: image.optional(),
  cycles: z.array(z.object({
    id: z.string().min(1).max(100),
    name: z.string().trim().min(1).max(100),
    cover: image.optional(),
    bookIds: z.array(z.string().min(1).max(100)).max(500),
  })).max(100),
}).superRefine(({ cycles }, ctx) => {
  const ids = new Set<string>();
  const names = new Set<string>();
  const books = new Set<string>();
  for (const cycle of cycles) {
    const name = cycle.name.normalize('NFKC').toLocaleLowerCase('ru');
    if (ids.has(cycle.id) || names.has(name) || cycle.bookIds.some((id) => {
      if (books.has(id)) return true;
      books.add(id);
      return false;
    })) {
      ctx.addIssue({ code: 'custom', message: 'Названия циклов и порядок книг в них должны быть уникальными.', path: ['cycles'] });
      return;
    }
    ids.add(cycle.id);
    names.add(name);
  }
});

export function bookSettingsRecord(settings: unknown) {
  return settings && typeof settings === 'object' && !Array.isArray(settings) ? settings as Record<string, unknown> : {};
}

export function bookVisibility(settings: unknown) {
  const catalog = bookSettingsRecord(bookSettingsRecord(settings).catalog);
  if (catalog.visibility === 'members') return 'members';
  return catalog.published === true && catalog.visibility !== 'private' ? 'public' : 'private';
}

export function canReadBook(settings: unknown, userId?: string | null) {
  const visibility = bookVisibility(settings);
  return visibility === 'public' || (visibility === 'members' && Boolean(userId));
}

export function readBookRules(settings: unknown, userId?: string | null) {
  const access = bookSettingsRecord(bookSettingsRecord(settings).readerAccess);
  const download = access.download;
  return {
    protectCopy: access.protectCopy === true,
    allowDownload: download === 'everyone' || (download === 'members' && Boolean(userId))
      || (download === undefined && access.allowDownload === true),
    commentsEnabled: access.comments !== 'none',
  };
}
