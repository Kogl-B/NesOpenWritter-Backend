import test from 'node:test';
import assert from 'node:assert/strict';
import { TIERS, getTier } from './tiers.js';
import { quotaViolation } from './bookQuota.js';

test('service tiers count projects with the requested six limits', () => {
  assert.deepEqual(TIERS.map(t => t.projectLimit), [2, 5, 10, 20, 40, 100, null]);
  assert.ok(TIERS.every(t => t.bookLimit === null));
});
test('books inside a project have no independent tariff cap', () => {
  for (const tier of TIERS) {
    assert.equal(quotaViolation(tier, { projects: tier.projectLimit ?? 20, books: 10000 }, { projects: 0, books: 100 }), null);
  }
});
test('each project quota boundary holds across generated usage and restore sizes', () => {
  for (const tier of TIERS) for (let used = 0; used < 1000; used++) for (const add of [1, 2, 7]) {
    const result = quotaViolation(tier, { projects: used, books: used * 3 }, { projects: add, books: add * 3 });
    assert.equal(result?.code ?? null, tier.projectLimit !== null && used + add > tier.projectLimit ? 'PROJECT_LIMIT_REACHED' : null);
  }
});
test('existing projects are retained after downgrade and only new projects are restricted', () => {
  const usage = { projects: 40, books: 200 };
  assert.equal(quotaViolation(getTier('test'), usage, { projects: 0, books: 0 }), null);
  assert.equal(quotaViolation(getTier('test'), usage, { projects: 0, books: 1 }), null);
  assert.equal(quotaViolation(getTier('test'), usage, { projects: 1, books: 1 })?.code, 'PROJECT_LIMIT_REACHED');
});
