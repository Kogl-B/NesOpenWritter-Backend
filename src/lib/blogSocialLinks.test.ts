import assert from 'node:assert/strict';
import { test } from 'node:test';
import { blogSocialLinksSchema, normalizeBlogSocial } from './blogSocialLinks.js';

test('normalizes all supported contact formats', () => {
  assert.deepEqual(blogSocialLinksSchema.parse({
    telegram: '@openwritter',
    instagram: '@author.notes',
    vk: 'https://vk.ru/author',
    email: 'mailto:reader@example.org',
    boosty: 'boosty.to/author',
    patreon: 'https://patreon.com/c/author',
    site: 'example.org/blog',
    discord: 'https://discord.com/invite/authors',
  }), {
    telegram: 'https://t.me/openwritter',
    instagram: 'https://www.instagram.com/author.notes/',
    vk: 'https://vk.com/author',
    email: 'reader@example.org',
    boosty: 'https://boosty.to/author',
    patreon: 'https://www.patreon.com/c/author',
    site: 'https://example.org/blog',
    discord: 'https://discord.gg/authors',
  });
  assert.equal(normalizeBlogSocial('discord', 'discord.com/users/123456789012345678'), 'https://discord.com/users/123456789012345678');
  assert.deepEqual(blogSocialLinksSchema.parse({ email: ' ', vk: '' }), {});
});

test('rejects unsafe links and incomplete or mismatched profiles', () => {
  for (const input of [
    { site: 'javascript:alert(1)' },
    { site: 'https://me:secret@example.org' },
    { telegram: 'https://t.me.example.org/author' },
    { instagram: 'instagram.com' },
    { instagram: 'https://instagram.com/p/id' },
    { boosty: 'boosty.to' },
    { discord: '@author' },
    { email: 'reader@example.org?subject=Hi' },
  ]) assert.equal(blogSocialLinksSchema.safeParse(input).success, false, JSON.stringify(input));
});
