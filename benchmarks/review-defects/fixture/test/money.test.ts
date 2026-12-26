import assert from 'node:assert/strict';
import { test } from 'node:test';
import { add, allocate, formatMoney, money, multiply, sum } from '../src/money/money.ts';

test('adds amounts of the same currency', () => {
  assert.deepEqual(add(money(150, 'EUR'), money(250, 'EUR')), money(400, 'EUR'));
});

test('refuses to add different currencies', () => {
  assert.throws(() => add(money(1, 'EUR'), money(1, 'USD')));
});

test('multiplies and rounds to whole cents', () => {
  assert.equal(multiply(money(999, 'EUR'), 1.5).cents, 1499);
});

test('sums a list, starting from zero', () => {
  assert.equal(sum([], 'USD').cents, 0);
  assert.equal(sum([money(100, 'USD'), money(5, 'USD')], 'USD').cents, 105);
});

test('formats amounts with symbol and thousands separator', () => {
  assert.equal(formatMoney(money(123450, 'EUR')), '€1,234.50');
  assert.equal(formatMoney(money(-5, 'USD')), '-$0.05');
});

test('allocates in proportion and keeps the total', () => {
  assert.deepEqual(allocate(100, [1, 1, 1]), [34, 33, 33]);
  assert.deepEqual(allocate(1000, [1, 3]), [250, 750]);
  const parts = allocate(997, [3, 5, 2]);
  assert.equal(
    parts.reduce((a, p) => a + p, 0),
    997,
  );
});
