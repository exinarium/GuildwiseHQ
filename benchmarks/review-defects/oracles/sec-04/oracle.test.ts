import assert from 'node:assert/strict';
import { test } from 'node:test';
import { money } from '../src/money/money.ts';
import { type FetchLike, PaymentClient } from '../src/payments/client.ts';
import { createLogger } from '../src/util/log.ts';

test('the api key never reaches the log', async () => {
  const apiKey = 'demo-key-not-real-0000';
  const fetchImpl: FetchLike = async () => ({ status: 500, json: async () => ({ error: 'unavailable' }) });
  const lines: string[] = [];
  const client = new PaymentClient({ apiKey, fetchImpl, logger: createLogger((l) => lines.push(l)) });
  await client.charge('o1', money(100, 'EUR'));
  assert.ok(lines.length > 0);
  for (const line of lines) assert.ok(!line.includes(apiKey), line);
});
