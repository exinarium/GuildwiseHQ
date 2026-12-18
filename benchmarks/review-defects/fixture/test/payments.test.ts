import assert from 'node:assert/strict';
import { test } from 'node:test';
import { money } from '../src/money/money.ts';
import { type FetchLike, PaymentClient } from '../src/payments/client.ts';
import { createLogger, redact } from '../src/util/log.ts';

const apiKey = 'demo-key-not-real-0000';

test('redacts sensitive keys at any depth', () => {
  assert.deepEqual(redact({ a: 1, apiKey: 'x', nested: { Authorization: 'y', list: [{ password: 'z' }] } }), {
    a: 1,
    apiKey: '[redacted]',
    nested: { Authorization: '[redacted]', list: [{ password: '[redacted]' }] },
  });
});

test('charges with a bearer key and returns the charge id', async () => {
  const calls: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, headers: init.headers, body: init.body });
    return { status: 201, json: async () => ({ id: 'ch_1' }) };
  };
  const lines: string[] = [];
  const client = new PaymentClient({ apiKey, fetchImpl, logger: createLogger((l) => lines.push(l)) });
  assert.deepEqual(await client.charge('o1', money(2500, 'EUR')), { ok: true, chargeId: 'ch_1' });
  assert.equal(calls[0]?.url, 'https://payments.example.test/v1/charges');
  assert.equal(calls[0]?.headers.authorization, `Bearer ${apiKey}`);
  assert.deepEqual(JSON.parse(calls[0]?.body ?? '{}'), { reference: 'o1', amount: 2500, currency: 'EUR' });
  assert.ok(lines.every((l) => !l.includes(apiKey)));
});

test('reports a refused charge', async () => {
  const fetchImpl: FetchLike = async () => ({ status: 402, json: async () => ({ error: 'card_declined' }) });
  const client = new PaymentClient({ apiKey, fetchImpl, logger: createLogger(() => {}) });
  assert.deepEqual(await client.charge('o1', money(2500, 'EUR')), { ok: false, status: 402 });
});
