import { z } from 'zod';

const hexColor = z.string().regex(/^#[0-9a-f]{6}$/i, 'Цвет должен быть в формате #RRGGBB.').transform((color) => color.toLowerCase());

const blogPaletteSchema = z.object({
  id: z.string().uuid(),
  name: z.string().trim().min(1).max(48),
  coverStart: hexColor,
  coverEnd: hexColor,
  accent: hexColor,
  background: hexColor,
  surface: hexColor,
});

export const blogAppearanceSchema = z.object({
  theme: z.enum(['forest', 'ocean', 'plum', 'amber', 'custom']).default('forest'),
  layout: z.enum(['cards', 'compact']).default('cards'),
  showDiscussions: z.boolean().default(true),
  showTopics: z.boolean().default(true),
  paletteId: z.string().uuid().nullish(),
  palettes: z.array(blogPaletteSchema).max(32).optional(),
}).superRefine((appearance, ctx) => {
  const ids = new Set(appearance.palettes?.map(({ id }) => id));
  if (ids.size !== (appearance.palettes?.length ?? 0)) {
    ctx.addIssue({ code: 'custom', path: ['palettes'], message: 'Идентификаторы палитр должны различаться.' });
  }
  if (appearance.theme === 'custom' && (!appearance.paletteId || !ids.has(appearance.paletteId))) {
    ctx.addIssue({ code: 'custom', path: ['paletteId'], message: 'Выберите существующую палитру.' });
  }
});

export function readBlogAppearance(value: unknown) {
  const parsed = blogAppearanceSchema.safeParse(value ?? {});
  const result = parsed.success ? parsed.data : blogAppearanceSchema.parse({});
  return { ...result, palettes: result.palettes ?? [], paletteId: result.theme === 'custom' ? result.paletteId ?? null : null };
}

export function publicBlogAppearance(value: unknown) {
  const result = readBlogAppearance(value);
  return { ...result, palettes: result.palettes.filter(({ id }) => id === result.paletteId) };
}
