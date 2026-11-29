import assert from 'node:assert/strict';
import { it } from 'node:test';
import { blogImagesSchema, blogJpeg, blogMediaLinks, readBlogStudio } from './blogStudio.js';

it('gives old profiles studio defaults and preserves explicit settings', () => {
  assert.equal(readBlogStudio(undefined).coverPosition, 50);
  assert.deepEqual(readBlogStudio({ status: ' Пишу ', allowChat: false, pageBackground: 'slate' }), {
    status: 'Пишу', motto: '', coverPosition: 50, pageBackground: 'slate', allowChat: false, allowDonations: true, socialLinks: {},
  });
});
it('accepts an explicit removal and rejects external URLs and masquerading data', () => {
  assert.equal(blogImagesSchema.safeParse({ cover: null }).success, true);
  assert.equal(blogImagesSchema.safeParse({ cover: 'https://example.test/cover.jpg' }).success, false);
  assert.equal(blogJpeg('data:image/jpeg;base64,PHN2Zz4='), null);
  assert.deepEqual(blogMediaLinks('test',{}), {});
  assert.match(String(blogMediaLinks('author/id',{coverImage:'fixture'}).cover), /^\/api\/blog\/authors\/author%2Fid\/imagery\/cover\?v=[a-f0-9]{16}$/);
});
