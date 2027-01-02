import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pollWhileProgress } from './db.ts';

function clock() {
  let t = 0;
  const sleep = async (ms: number) => {
    t += ms;
  };
  return { now: () => t, sleep, at: () => t };
}

const describe = () => 'TOY-6 "B" in review';

test('returns at once when the condition already holds', async () => {
  const c = clock();
  const r = await pollWhileProgress(
    'x',
    async () => 1,
    (v) => v === 1,
    async () => 0,
    {
      stallMs: 1000,
      capMs: 5000,
      describe,
      now: c.now,
      sleep: c.sleep,
    },
  );
  assert.equal(r.elapsedMs, 0);
});

test('keeps waiting past the stall limit while there is progress', async () => {
  const c = clock();
  const r = await pollWhileProgress(
    'x',
    async () => c.at(),
    (v) => v >= 5000,
    async () => Math.floor(c.at() / 500),
    {
      stallMs: 1000,
      capMs: 60_000,
      describe,
      intervalMs: 100,
      now: c.now,
      sleep: c.sleep,
    },
  );
  assert.ok(r.elapsedMs >= 5000);
  assert.ok(r.longestQuietMs <= 600, `longest quiet ${r.longestQuietMs}`);
});

test('gives up at the stall limit when nothing moves, and names the card', async () => {
  const c = clock();
  await assert.rejects(
    pollWhileProgress(
      'both cards',
      async () => 0,
      () => false,
      async () => 'same',
      {
        stallMs: 1000,
        capMs: 60_000,
        describe,
        intervalMs: 100,
        now: c.now,
        sleep: c.sleep,
      },
    ),
    (e: Error) =>
      /nothing moved/.test(e.message) &&
      e.message.includes('TOY-6 "B" in review') &&
      c.at() >= 1000 &&
      c.at() < 1200,
  );
});

test('gives up at the cap while the cards still move, and names the card', async () => {
  const c = clock();
  await assert.rejects(
    pollWhileProgress(
      'both cards',
      async () => 0,
      () => false,
      async () => c.at(),
      {
        stallMs: 1000,
        capMs: 3000,
        describe,
        intervalMs: 100,
        now: c.now,
        sleep: c.sleep,
      },
    ),
    (e: Error) => /limit/.test(e.message) && e.message.includes('TOY-6 "B" in review') && c.at() >= 3000,
  );
});
