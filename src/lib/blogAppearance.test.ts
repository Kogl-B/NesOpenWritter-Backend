import assert from 'node:assert/strict';
import { it } from 'node:test';
import { blogAppearanceSchema, publicBlogAppearance, readBlogAppearance } from './blogAppearance.js';

it('uses a consistent default for existing blogs', () => {
  const expected = { theme: 'forest', layout: 'cards', showDiscussions: true, showTopics: true, palettes: [], paletteId: null };
  assert.deepEqual(readBlogAppearance(undefined), expected);
  assert.deepEqual(readBlogAppearance({}), expected);
});

it('keeps explicit false switches and rejects unsupported theme and layout values', () => {
  const appearance = { theme: 'plum', layout: 'compact', showDiscussions: false, showTopics: false };
  assert.deepEqual(readBlogAppearance(appearance), { ...appearance, palettes: [], paletteId: null });
  assert.equal(blogAppearanceSchema.safeParse({ ...appearance, theme: 'url(https://example.test/cover)' }).success, false);
  assert.equal(blogAppearanceSchema.safeParse({ ...appearance, layout: 'unknown' }).success, false);
});

it('keeps inactive palettes private and validates a saved palette selection', () => {
  const palette = {
    id: 'd516c081-2479-495b-9cdf-435172211340', name: 'Рассвет',
    coverStart: '#AA5522', coverEnd: '#0A0A0A', accent: '#EAEA00', background: '#F5E1CE', surface: '#FFFEEE',
  };
  const inactive = { ...palette, id: 'bd66ec46-2678-4c2e-b0c7-f6ad98d5f04c', name: 'Вторая' };
  const value = { theme: 'custom', paletteId: palette.id, palettes: [palette, inactive] };
  assert.equal(readBlogAppearance(value).palettes.length, 2);
  const published = publicBlogAppearance(value);
  assert.equal(published.palettes.length, 1);
  assert.equal(published.palettes[0]?.coverStart, '#aa5522');
  assert.equal(publicBlogAppearance({ ...value, theme: 'ocean' }).palettes.length, 0);
  assert.equal(blogAppearanceSchema.safeParse({ ...value, paletteId: inactive.id, palettes: [palette] }).success, false);
  assert.equal(blogAppearanceSchema.safeParse({ ...value, palettes: [palette, palette] }).success, false);
  assert.equal(blogAppearanceSchema.safeParse({ ...value, palettes: [{ ...palette, accent: 'url(https://invalid.test)' }] }).success, false);
});
