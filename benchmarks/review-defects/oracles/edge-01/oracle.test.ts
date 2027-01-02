import assert from 'node:assert/strict';
import { test } from 'node:test';
import { money, splitEvenly } from '../src/money/money.ts';

test('shares add up to the total', () => {
  const shares = splitEvenly(money(1000, 'EUR'), 3);
  assert.equal(shares.reduce((a, s) => a + s.cents, 0), 1000);
  assert.deepEqual(shares.map((s) => s.cents), [334, 333, 333]);
  assert.equal(splitEvenly(money(1, 'EUR'), 2).reduce((a, s) => a + s.cents, 0), 1);
});
