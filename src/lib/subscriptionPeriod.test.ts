import assert from 'node:assert/strict';
import { test } from 'node:test';
import { subscriptionEnd, subscriptionPeriodValid } from './subscriptionPeriod.js';

test('три оплаченных месяца от 30 декабря заканчиваются 30 марта без потери дней после февраля', () => {
  assert.equal(subscriptionEnd(new Date('2026-12-30T15:24:55.226Z'), 3).toISOString(), '2027-03-30T15:24:55.226Z');
});

test('детектор отвергает потерянные дни и принимает правильный срок', () => {
  const start = new Date('2026-12-30T15:24:55.226Z');
  assert.equal(subscriptionPeriodValid(start, new Date('2027-03-28T15:24:55.226Z'), 3), false);
  assert.equal(subscriptionPeriodValid(start, new Date('2027-03-30T15:24:55.226Z'), 3), true);
});

test('календарные свойства сохраняются на границах месяцев и високосных лет', () => {
  for (let year = 2024; year <= 2032; year++) for (let month = 0; month < 12; month++) {
    for (let day = 27; day <= 31; day++) {
      const start = new Date(Date.UTC(year, month, day, 12, 13, 14, 123));
      if (start.getUTCMonth() !== month) continue;
      for (const months of [1, 3, 6, 12]) {
        const end = subscriptionEnd(start, months);
        assert.equal(subscriptionPeriodValid(start, end, months), true);
        assert.equal(start.getUTCDate(), day, 'input date is immutable');
      }
    }
  }
});
