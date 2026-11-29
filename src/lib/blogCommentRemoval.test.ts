import assert from 'node:assert/strict';
import { test } from 'node:test';
import { blogCommentRemover } from './blogCommentRemoval.js';

test('attributes removals to the applicable role', () => {
  const roles = { writer: false, author: false, admin: false, moderator: false };
  assert.equal(blogCommentRemover(roles), null);
  assert.equal(blogCommentRemover({ ...roles, moderator: true }), 'moderator');
  assert.equal(blogCommentRemover({ ...roles, moderator: true, admin: true }), 'admin');
  assert.equal(blogCommentRemover({ ...roles, admin: true, author: true }), 'author');
  assert.equal(blogCommentRemover({ ...roles, author: true, writer: true }), 'user');
});
