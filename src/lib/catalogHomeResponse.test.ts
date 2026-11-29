import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compactCatalogHome } from './catalogHomeResponse.js';

test('deduplicates cards without changing list order or widgets', () => {
  const a = { id: 'a', title: 'Книга А' };
  const b = { id: 'b', title: 'Книга Б' };
  const widgets = { continueReading: [], offers: [], comments: [{ id: 'comment' }] };
  assert.deepEqual(compactCatalogHome({
    recommended: [b, a],
    shelves: { hot: [a, b], arrivals: [], updates: [b] },
    widgets,
  }), {
    cards: [b, a],
    recommended: ['b', 'a'],
    shelves: { hot: ['a', 'b'], arrivals: [], updates: ['b'] },
    widgets,
  });
});

test('keeps shelves available with an empty catalog and no widgets', () => {
  assert.deepEqual(compactCatalogHome({ recommended: [], shelves: { hot: [] } }), {
    cards: [],
    recommended: [],
    shelves: { hot: [] },
  });
});
