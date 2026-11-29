import assert from 'node:assert/strict';
import { test } from 'node:test';
import { blogSettlement } from './blogSettlement.js';

test('удерживает пять процентов, округляя до ближайшей копейки', () => {
  assert.deepEqual(blogSettlement(100), { feeCents: 5, netCents: 95 });
  assert.deepEqual(blogSettlement(109), { feeCents: 5, netCents: 104 });
  assert.deepEqual(blogSettlement(110), { feeCents: 6, netCents: 104 });
  assert.deepEqual(blogSettlement(9), { feeCents: 0, netCents: 9 });
  for (const amount of [0, 10, 1234, 999_999, 100_000_000]) {
    const { feeCents, netCents } = blogSettlement(amount);
    assert.equal(feeCents + netCents, amount);
    assert.ok(feeCents >= 0 && netCents >= 0);
  }
});
