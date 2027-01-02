import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pollUntil, waitFor } from './db.ts';
import { createWaitBudget, TEST_TIMEOUT_CAP_MS, type TimeoutTarget } from './wait-budget.ts';

interface FakeInfo extends TimeoutTarget {
  timeout: number;
  setCalls: number;
}

const fakeInfo = (timeout: number): FakeInfo => ({
  timeout,
  setCalls: 0,
  setTimeout(ms: number) {
    this.timeout = ms;
    this.setCalls += 1;
  },
});

/** A fake clock and a fake test that times out like Playwright's timer: it started at 0 and may run `timeout` ms. */
function rig(timeout: number, options: { capMs?: number; graceMs?: number } = {}) {
  let t = 0;
  const info = fakeInfo(timeout);
  const budget = createWaitBudget({ target: () => info, now: () => t, graceMs: 50, ...options });
  const timedOut = () => info.timeout !== 0 && t > info.timeout;
  return {
    info,
    budget,
    advance: (ms: number) => {
      t += ms;
    },
    timedOut,
    /** A wait that takes `ms` of fake time and checks that the test is still alive at its end. */
    wait: (ms: number) => async () => {
      t += ms;
      assert.equal(timedOut(), false, 'the test timed out inside a wait');
      return ms;
    },
  };
}

test('AC1: two waits of 1000 ms pass in a test with a limit of 1200 ms', async () => {
  const r = rig(1200);
  await r.budget(1000, r.wait(1000));
  assert.equal(r.timedOut(), false);
  await r.budget(1000, r.wait(1000));
  assert.equal(r.timedOut(), false);
  assert.equal(r.info.timeout, 1200 + 2000);
});

test('AC1 negative control: without the budget the same timeline is timed out at 2000 ms', () => {
  const r = rig(1200);
  r.advance(2000);
  assert.equal(r.timedOut(), true);
});

test('a wait that starts late and crosses the old deadline is covered from its start', async () => {
  const r = rig(1200);
  r.advance(1000); // test code used most of the limit
  await r.budget(1000, r.wait(1000)); // crosses 1200 while still inside its own limit
  assert.equal(r.timedOut(), false);
});

test('AC2: a wait that never finishes fails with its own message while the test is not timed out', async () => {
  const info = fakeInfo(400);
  const started = Date.now();
  const budget = createWaitBudget({ target: () => info, graceMs: 100 });
  let limitAtFailure = 0;
  await assert.rejects(
    budget(300, async () => {
      try {
        return await pollUntil(
          'the never thing',
          async () => 0,
          (v) => v === 1,
          300,
        );
      } catch (e) {
        limitAtFailure = info.timeout;
        throw e;
      }
    }),
    /^Error: timed out waiting for the never thing; last: 0$/,
  );
  const took = Date.now() - started;
  assert.ok(took >= 300 && took < 400 + 300, `failed at the wait's own limit (${took} ms)`);
  assert.ok(limitAtFailure >= 300 + 100, `the test limit covered the wait while it ran (${limitAtFailure})`);
  assert.ok(
    info.timeout >= 400 && info.timeout < 400 + 300 + 200,
    `settled to the waited time (${info.timeout})`,
  );
});

test('AC3: extensions stop at the cap and the test fails at the cap', async () => {
  const r = rig(1200, { capMs: 3000 });
  await r.budget(1000, r.wait(1000));
  await r.budget(1000, r.wait(1000));
  await r.budget(1000, r.wait(1000));
  assert.equal(r.info.timeout, 3000);
  assert.equal(r.timedOut(), false);
  r.advance(1);
  assert.equal(r.timedOut(), true);
});

test('AC3: a test whose own limit is above the cap is never lowered', async () => {
  const r = rig(5000, { capMs: 3000 });
  await r.budget(1000, r.wait(1000));
  assert.equal(r.info.timeout, 5000);
});

test('AC3: the cap is 15 minutes', () => {
  assert.equal(TEST_TIMEOUT_CAP_MS, 900_000);
});

test('AC4: time outside a wait is not added to the limit', async () => {
  const r = rig(1200);
  await r.budget(300, r.wait(300));
  const afterFirst = r.info.timeout;
  assert.equal(afterFirst, 1200 + 300);
  r.advance(500); // test code, page actions, assertions
  assert.equal(r.info.timeout, afterFirst, 'nothing changes while no wait runs');
  await r.budget(300, r.wait(300));
  assert.equal(r.info.timeout, 1200 + 600, 'only the waited time is added, not the 500 ms between the waits');
});

test('AC5: with no running test the wait runs unchanged and its error is rethrown', async () => {
  const budget = createWaitBudget({ target: () => undefined });
  assert.equal(await budget(1000, async () => 'value'), 'value');
  const boom = new Error('own message');
  await assert.rejects(
    budget(1000, async () => {
      throw boom;
    }),
    (e) => e === boom,
  );
});

test('AC5: the default target does not throw outside a Playwright test, and the real waitFor works', async () => {
  let n = 0;
  assert.equal(
    await waitFor(
      'a counter',
      async () => ++n,
      (v) => v >= 2,
      2000,
    ),
    2,
  );
  await assert.rejects(
    waitFor(
      'nothing',
      async () => 0,
      (v) => v === 1,
      300,
    ),
    /^Error: timed out waiting for nothing; last: 0$/,
  );
});

test('nested waits and Promise.all count the union once', async () => {
  const r = rig(1200);
  await r.budget(1000, async () => {
    await r.budget(500, r.wait(400));
    await Promise.all([r.budget(300, r.wait(300)), r.budget(300, r.wait(300))]);
  });
  // the window lasted 1000 ms (400 + 300 + 300 on the fake clock), counted once
  assert.equal(r.info.timeout, 1200 + 1000);
});

test('a test with no limit (timeout 0) is never touched', async () => {
  const r = rig(0);
  await r.budget(1000, r.wait(10));
  assert.equal(r.info.setCalls, 0);
});

test('a wait without a finite limit is not budgeted', async () => {
  const r = rig(1200);
  await r.budget(Number.POSITIVE_INFINITY, r.wait(10));
  assert.equal(r.info.setCalls, 0);
});

test('a wait left running after its test ended never changes the next test', async () => {
  let t = 0;
  const a = fakeInfo(1200);
  const b = fakeInfo(1200);
  let current = a;
  const budget = createWaitBudget({ target: () => current, now: () => t, graceMs: 50 });
  let release!: () => void;
  const stale = budget(1000, () => new Promise<void>((r) => (release = r)));
  current = b;
  await budget(100, async () => {
    t += 100;
  });
  assert.equal(b.timeout, 1200 + 100);
  release();
  await stale;
  assert.equal(b.timeout, 1200 + 100);
});
