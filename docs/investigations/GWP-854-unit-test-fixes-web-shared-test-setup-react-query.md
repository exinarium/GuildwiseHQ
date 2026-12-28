# Unit test fixes: web shared test setup (late react-query work) and runner scan-approval-filter race

Two flaky unit test jobs. Only the test setup and test files change; no product code.

## Item 9: `apps/runner/test/scan-approval-filter.test.ts`

### Question

Why do `postApproval()` and its tests fail now and then (core CI run 52339678227)?

### Findings

- `postApproval()` sets `answer` inside the scripted agent (`answer = await ctl.post('/v1/report', approval(action))`) and returns as soon as `h.server.waitFor('shift.report', ...)` finds a report for the shift.
- In the supervisor (`apps/runner/src/shifts/supervisor.ts:9704-9717`) the IPC answer is sent only **after** the report has gone to the server (`transport.send('shift.report', ...)`) **and** the server's verdict (`shift.report.result`) has come back. The fake server (`apps/runner/test/fake-server.ts:202-206`) sends the verdict as soon as it gets the report. Then the runner answers the HTTP post, and only then does `ctl.post` set `answer`.
- `FakeServer.waitFor` polls every 25 ms (`fake-server.ts:239-255`). On an idle machine the verdict round trip and the HTTP answer usually finish inside one poll, so the test passes. Under load the poll sees the report first and the test reads `answer === undefined`: `expect(r.answer?.json.accepted).toBe(true)` fails.
- Only the two **accepted** cases can hit this ("a question from a scan goes through", "the same approval from a DevOps shift that is not a scan"). In the two refused cases, the report the test waits for is the later `devops_done`, which the agent only posts after `answer` is set, so the order is already fixed.
- This is not a product fault. Sending the report before answering the agent is how it is meant to work: the agent hears the server's verdict.

### Design

Change only `apps/runner/test/scan-approval-filter.test.ts`. The harness, `ScriptedAdapter` and `fake-server.ts` stay as they are.

```ts
type Answer = { status: number; json: Record<string, any> };

async function postApproval(action: string, scanKind?: string) {
  const warn: string[] = [];
  const log: Logger = { info() {}, warn: (m: string) => void warn.push(m), error() {} };
  let answered!: (a: Answer) => void;
  let failed!: (e: unknown) => void;
  // The agent's post returns only after the server's verdict: the test waits for it, not for the report alone.
  const answer = new Promise<Answer>((resolve, reject) => {
    answered = resolve;
    failed = reject;
  });
  const adapter = new ScriptedAdapter(async (_i, ctl) => {
    try {
      const a = await ctl.post('/v1/report', approval(action));
      answered(a);
      if (!a.json.accepted)
        await ctl.post('/v1/report', { report: { kind: 'outcome', outcomeId: 'devops_done', note: 'done',
          data: { summary: 'done', commands: [] } } });
    } catch (e) {
      failed(e);
      throw e;
    }
  });
  // ... start the harness and the shift exactly as today ...
  await h.server.waitFor('shift.report', (m) => m.shiftId === msg.shiftId, 30_000);
  const posted = await answer;
  const approvalsSent = /* same filter as today, evaluated after the answer */;
  return { answer: posted, approvalsSent, warn, msg };
}
```

Notes for the builder:
- Keep the `waitFor` on `shift.report`. In the refused cases it is what shows that nothing but `devops_done` reached the server. Work out `approvalsSent` after `await answer`, so in every case the snapshot is taken once the agent has its answer.
- Reject the promise if the post throws, so a real failure shows up as that error and not as a 30 s hang.
- Leave all four tests' assertions exactly as they are (`r.answer?.json...` still type-checks). Do not change the 30 s limit and do not add sleeps.
- Use the plain `new Promise` pattern. The runner tests do not use `Promise.withResolvers`.

## Item 8: apps/web unit tests, "window is not defined" after teardown

### Question

Why does the apps/web vitest job sometimes report an unhandled `ReferenceError: window is not defined` attributed to `hygiene.test.tsx`, and how do we fix it once for every web test?

### Findings

- The shared setup `apps/web/src/test/setup.ts` (the only `setupFiles` entry of `apps/web/vite.config.ts`) runs `cleanup()` and `vi.useRealTimers()` after each test. It does nothing about React Query. About 300 test files each create their own `QueryClient`s (`grep -rl "new QueryClient" apps/web/src/test`). None are ever cleared.
- Many tests end while React Query work is still running:
  - hygiene.test.tsx ends several tests on `await waitFor(() => expect(fetchMock).toHaveBeenCalled())`, which is the moment the mutation's fetch **starts**. Its `res.text()`, the hook-level `onSuccess` (`invalidateQueries`, `apps/web/src/api/queries/projects.ts:535`, `devops.ts:131,151`) and the mutate-level `onSuccess` (`setEditing(false)`) all run later.
  - Synchronous tests that render `DevOpsPanel` leave the `useDevOpsRequests` fetch running (`refetchInterval: 5000`, `devops.ts:30`).
- React Query sends its notifications through `notifyManager` with `setTimeout(cb, 0)` (query-core 5.107.1 `notifyManager.js`). Its timeouts (gc 5 min, stale and refetch-interval timers) go through `timeoutManager.setTimeout`.
- The `window` read comes from React DOM, not from React Query. Any `setState`, even on an unmounted component, calls `requestUpdateLane → resolveUpdatePriority`, which reads `window.event` directly (`react-dom-client.development.js:1498`). If a late React Query callback (a mutation settling, `mutateAsync().then(setX)`, a queued notify batch) calls `setState` after vitest has torn down the jsdom environment of the file, that read throws `window is not defined`. vitest reports it as an unhandled error "originated in hygiene.test.tsx", the last file the worker ran, and fails the job even though every test passed.
- I could not reproduce it locally: 6 runs of `hygiene.test.tsx` + `desk.test.tsx` were all clean. It only happens when the worker is slow enough that the work outlives the file. I had no access to the CI log (no `gh` login), so the exact stack is inferred from the code above. The fix covers every late path React Query starts.

### Options

| Option | Covers every test file | Risk |
| --- | --- | --- |
| A. Fix `hygiene.test.tsx` only (clear its clients) | No: the same hazard is in every file that ends with a request still running | Breaks the card's "fix once in the shared setup" requirement |
| B. `vi.mock('@tanstack/react-query')` in setup with a `QueryClient` subclass that registers itself | Yes | Mocks a whole library for every file. A different class identity, and harder to read |
| C. **In setup, register every `QueryClient` that a `QueryClientProvider` mounts (wrap `QueryClient.prototype.mount`). After each test: unmount, let in-flight queries and mutations settle (bounded), flush the notify queue, `clear()` the clients** | Yes: every client given to a provider | Small. Prototype patch, done once and guarded |
| D. `notifyManager.setScheduler(queueMicrotask)` globally | Partly: only the notify batches, not late mutation callbacks | Changes timing for every test |

**Recommendation: C.**

### Design (option C), `apps/web/src/test/setup.ts` only

```ts
import { QueryClient } from '@tanstack/react-query';

// Every QueryClient a QueryClientProvider mounts during a test, so the work it still has running can finish (or be
// dropped) while jsdom is still there. A late setState after the environment is torn down reads `window.event` and
// fails the run as an unhandled "window is not defined".
const OPEN = Symbol.for('test.openQueryClients');
const g = globalThis as { [OPEN]?: Set<QueryClient> };
if (!g[OPEN]) {
  const open = new Set<QueryClient>();
  g[OPEN] = open;
  const mount = QueryClient.prototype.mount;
  QueryClient.prototype.mount = function (this: QueryClient) {
    open.add(this);
    return mount.call(this);
  };
}

afterEach(async () => {
  cleanup();                // unmounts: observers stop, refetch-interval and stale timers are cleared
  vi.useRealTimers();
  const open = g[OPEN]!;
  const clients = [...open];
  open.clear();
  if (clients.length) {
    // Requests a test left running (a mutation whose fetch was only just called, a first query fetch) finish here,
    // in jsdom. Bounded: a request a test never answers cannot call back later either.
    await vi
      .waitFor(() => {
        if (clients.some((c) => c.isFetching() + c.isMutating() > 0)) throw new Error('react-query work running');
      }, { timeout: 2_000, interval: 10 })
      .catch(() => undefined);
    // React Query notifies with setTimeout(0): let that batch run now, not after teardown.
    await new Promise((r) => setTimeout(r, 0));
    for (const c of clients) c.clear(); // removes queries (cancels their fetch silently, clears gc timers) and mutations
  }
});
```

Points the builder must keep:
1. **Order:** `cleanup()` first, then `vi.useRealTimers()`, then the drain, then `clear()`.
   - Unmounting first stops observers, so no new refetches start while we wait.
   - Real timers must be back before `vi.waitFor` and the 0 ms flush. A timer queued under fake timers never fires after `useRealTimers`, so it cannot fire late either.
   - `clear()` must come after the drain: it empties the mutation cache, so `isMutating()` would read 0 while a mutation's `mutateAsync` continuation is still pending.
2. **Idempotent patch:** register on `globalThis` with a `Symbol.for` key. If the dependency is shared between files in one worker, the wrapper is then installed once. Restore nothing: the wrapper only adds to a set.
3. **Bounded wait, swallowed timeout.** This is teardown, not an assertion. A request a test never answers (2 files use `new Promise(() => {})`) cannot call back later. The 2 s bound costs those tests 2 s each. Do not use the bound as a fix and do not raise any test time limit.
4. **The 0 ms flush is not a fixed sleep.** It is exactly React Query's own scheduler tick. Say so in the comment.
5. Clients a test creates without a provider (`socket-disconnect.test.ts`) are not registered. They render nothing, so they cannot call `setState` late. That is fine.
6. Do **not** edit `hygiene.test.tsx`: its `client()` goes through `QueryClientProvider`, so the shared fix reaches it.

### Regression test (new file, e.g. `apps/web/src/test/query-teardown.test.tsx`)

This test proves the setup lets late React Query work finish before the next test (and so before teardown). It relies on vitest running the tests of one file in order, which is the default.

- Test 1 renders, under `QueryClientProvider`, a small component that uses `useMutation` with a mutation function returning a promise the test controls. The component calls `mutateAsync().then(() => { settled.value = true; setDone(true) })`. Trigger it, resolve the promise right before the test returns, and do **not** await the result. Keep a handle on the client.
- Test 2 asserts `settled.value === true`, `client.isMutating() === 0`, `client.getQueryCache().getAll()` is empty and `client.getMutationCache().getAll()` is empty.

Without the setup change the mutation stays in the client's mutation cache (nothing clears it), so the empty-cache assertions fail. Check that by running the new test once against the old `setup.ts`, then restore the new one.

### Risks

- A test that relied on React Query cache carried over from an earlier test, because it shares one client across tests. `grep` found none at module level: clients are created per render. The full suite run will show it if one exists. Report it, do not rewrite that test.
- Suite time: one extra macrotask per test, plus up to 2 s for the few tests that leave a request unanswered. Compare the suite duration before and after and state it in the handoff.

## Acceptance criteria → design

| Criterion | Covered by |
| --- | --- |
| apps/web unit job passes 3× with no unhandled error | Option C in `setup.ts`: late React Query work runs or is dropped while jsdom is alive. Builder runs the full `pnpm --dir apps/web test` 3× and `hygiene.test.tsx` alone several times, and checks that the output shows no "Unhandled" / "Errors" line |
| Fix for item 8 is in the shared setup | All of it is in `apps/web/src/test/setup.ts`; `hygiene.test.tsx` is untouched |
| scan-approval-filter.test.ts passes 3× and waits for the agent's post | `postApproval` awaits the promise resolved by the post. Run the file 3× alone and once with the full runner suite |
| Nothing skipped, removed or weakened; no time limit only raised | No assertion or test changes; the 30 s runner limit and the web `testTimeout`/`hookTimeout` stay |
| Only test files, setup and helpers change | Changed files: `apps/web/src/test/setup.ts`, `apps/runner/test/scan-approval-filter.test.ts`, the new regression test |

## Test plan for the builder

1. `timeout 900 pnpm --dir apps/web test`, 3× in a row (not in parallel), with no unhandled errors. Run `hygiene.test.tsx` alone 5×.
2. `apps/runner`: run `scan-approval-filter.test.ts` 3× alone, then once as part of the full runner unit suite, with the hang limit from the project rules.
3. Diff check: no `.skip`/`.only`, no removed tests, no timeout changes.
