import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canReadBook, readBookRules, universePresentation } from './bookSettings.js';
import { bookCycle } from './bookCycles.js';

test('book permissions preserve legacy books and distinguish login from workspace-only visibility', () => {
  assert.equal(canReadBook({ catalog: { published: true } }), true);
  assert.equal(canReadBook({ catalog: { published: true, visibility: 'members' } }), false);
  assert.equal(canReadBook({ catalog: { published: true, visibility: 'members' } }, 'reader'), true);
  assert.equal(canReadBook({ catalog: { published: true, visibility: 'private' } }, 'reader'), false);
  assert.equal(canReadBook({ catalog: { published: false, visibility: 'public' } }, 'reader'), false);
  assert.equal(readBookRules({ readerAccess: { allowDownload: true } }).allowDownload, true);
  const settings = { readerAccess: { download: 'members', allowDownload: true, comments: 'none', protectCopy: true } };
  assert.deepEqual(readBookRules(settings), { allowDownload: false, commentsEnabled: false, protectCopy: true });
  assert.equal(readBookRules(settings, 'reader').allowDownload, true);
});

test('cycles reject duplicate titles and multiple positions for a book', () => {
  const cycle = (id: string, name: string, bookIds: string[]) => ({ id, name, bookIds });
  const parse = (...cycles: ReturnType<typeof cycle>[]) => universePresentation.safeParse({ avatar: '', cycles }).success;
  assert.equal(parse(cycle('one', 'Приливы', ['b','a']), cycle('two', 'Море', ['c'])), true);
  assert.equal(parse(cycle('one', 'Приливы', ['b']), cycle('two', 'Море', ['b'])), false);
  assert.equal(parse(cycle('one', 'Приливы', ['a','a'])), false);
  assert.equal(parse(cycle('one', 'Приливы', []), cycle('two', 'приливы', [])), false);
});

test('published cycle follows saved order and distinguishes equal names across universes', () => {
  const make = (id: string, cycleId: string, cycleOrder: number, cycleBranch: string) => ({
    id, authorId: 'owner', cycle: 'Приливы', cycleId, cycleOrder, cycleBranch, cycleEntry: false, createdAt: '2026-11-29',
  });
  const first = make('b','one:current',1,'Поздняя ветка');
  const second = make('a','one:current',2,'Другая ветка');
  const other = make('x','two:another',1,'');
  const catalog = bookCycle(first,[second, other, first]);
  assert.deepEqual(catalog?.books.map(book => book.id), ['b','a']);
  assert.equal(catalog?.nextId, 'a');
});
