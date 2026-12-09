# run-queue.test.ts collides on a port in the full runner suite

## Question

`apps/runner/test/run-queue.test.ts` failed once with a port collision when the whole runner suite ran
(`pnpm --filter @aom/runner test`). It passes when it runs alone. Why does it collide, and how should it get its
ports so that it cannot collide with another test file or with anything else on the machine?

The failing test name from the 1.11.0 CI notes is outside the repository. The cause below comes from reading the code.

## Findings

### How the file gets its ports today

```ts
const rangeBase = 46000 + Math.floor(Math.random() * 1500);   // 46000..47499
let fixedPort = rangeBase + 600;                               // 46600..48099, then ++ per test
```

| Test | Port it relies on | Checked free? | What happens when the port is taken |
| --- | --- | --- | --- |
| `gives two environments ... different ports` | `wanted = rangeBase + 450` (46450..47949) must be the first environment's port | no | the allocator moves the first environment, so `expect(pa).toBe(wanted)` fails |
| `queues a second environment for a fixed port ...` | `++fixedPort`, plan default with no env var (cannot move) | no | the first environment is queued behind an "external" holder instead of starting; the wait for `healthy` times out |
| `names a process outside the environments ...` | `++fixedPort`, bound by a `net` holder server | no | `holder.listen(port)` emits `error` (EADDRINUSE) with no listener: an uncaught error, or a promise that never resolves and a timeout |
| RunManager `portRange` | `rangeBase..rangeBase+400` | yes, by `PortAllocator` (`isPortFree`) | safe, apart from a short check-then-bind window |

The range given to the RunManager is safe because `PortAllocator.pick` checks every port with `isPortFree`
(`apps/runner/src/runs/ports.ts`). The two "wanted/fixed" ports and the holder port are never checked.

### What else holds ports in 46000..48100 during a suite run

1. **The kernel's ephemeral range.** On Linux the default `ip_local_port_range` is 32768..60999. Every `listen(0)`
   in the other runner test files (many of them have a local `freePort()`, and `window-helpers.ts` exports one), every
   outgoing connection (`fetch`, git over a local remote, the child `node server.js` apps of other files) and every
   other process on the machine draws its port from that range. 46000..48100 is inside it, so another file running in
   parallel (vitest runs test files in parallel worker processes by default) can hold any of those numbers at the
   moment run-queue wants it.
2. **The Approvals window.** `apps/runner/src/window/server.ts` binds one port in 47600..47699
   (`APPROVALS_PORT_MIN/MAX` in `src/sandbox/test-services.ts`). On a workstation that runs the runner itself, the
   real Approvals window holds one of those ports all the time. `wanted` (up to 47949) and `fixedPort` (from 46601
   upward) both cross that block, so roughly one run in fifteen can land on a held port even with nothing else
   running.
3. Other runner test files only use numbers in this block as literal data (47613, 47650, 47700 in
   `approvals-local-steps`, `devops-ceiling-steps`, `readiness`, `runner-local-authority`, `test-services`). They do
   not bind them, so they are not the collision. `run-teardown.test.ts` uses its own random base in 43000..44499,
   which does not overlap. So the collision is with the ephemeral pool and the Approvals window, not with one named
   sibling file.

### Pure tests in the same file

`port allocator and text helpers` uses `PortAllocator({ from: 47000, to: 47010 }, async () => true)` (a stub that
says every port is free; nothing is bound) and literal strings for `rewriteLoopbackPorts` / `substitute`. These
tests never open a socket and never start a RunManager. Their numbers are input data. Changing them would change
the inputs of pure unit tests without any gain.

## Options

| Option | Collision-proof? | Notes |
| --- | --- | --- |
| A. Keep a random base, but move it out of the ephemeral range (for example below 32768) | No | Still unchecked; other processes and the Approvals window can still hold it; the card forbids fixed ranges |
| B. Check each `rangeBase + n` with `isPortFree` before use | Mostly | Still a fixed range; a private copy of a free-port function in the file |
| C. Port 0 with read-back, through one shared helper in `test/helpers.ts` | Yes (only a tiny window between closing the probe and the app binding remains) | What the card asks for; reusable by the other runner tests later |

## Recommendation

Option C.

### 1. `apps/runner/test/helpers.ts`: add a shared free-port helper

Model it on `freeLoopbackPort` in `src/ci/postgres.ts` (port 0 on 127.0.0.1, read back). Two changes from that model
matter here:

- **Distinct ports in one call.** Keep all probe listeners open until all `count` ports are known, then close them.
  Ports bound at the same time are always different. Two separate `freePort()` calls can return the same number,
  because the kernel can reuse a port that was just closed.
- **Check the port the way the RunManager will.** After closing, check each port with `isPortFree` from
  `src/runs/ports.ts`. It checks 127.0.0.1, 0.0.0.0, ::1 and ::, which is exactly what `PortAllocator` checks before
  it accepts a default. Retry a few times when a port is not free on every family, for example when something
  listens on `[::]:p`.

Sketch (the builder decides the final code):

```ts
import { createServer, type Server } from 'node:net';
import { isPortFree } from '../src/runs/ports.ts';

/** A server listening on 127.0.0.1 on a port the system chose (port 0, read back). The caller closes it. */
export function listenLoopback(): Promise<{ server: Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const a = server.address();
      if (typeof a === 'object' && a) resolve({ server, port: a.port });
      else server.close(() => reject(new Error('no port')));
    });
  });
}

export const closeServer = (s: Server): Promise<void> => new Promise((r) => s.close(() => r()));

/** `count` different loopback ports that were free on IPv4 and IPv6 a moment ago. */
export async function freePorts(count: number): Promise<number[]> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const open: Array<{ server: Server; port: number }> = [];
    try {
      for (let i = 0; i < count; i++) open.push(await listenLoopback());
    } finally {
      await Promise.all(open.map((o) => closeServer(o.server)));
    }
    const ports = open.map((o) => o.port);
    let ok = true;
    for (const p of ports) if (!(await isPortFree(p))) ok = false;
    if (ok) return ports;
  }
  throw new Error(`no ${count} free loopback ports`);
}

export const freePort = async (): Promise<number> => (await freePorts(1))[0] as number;
```

Loopback only, no external network. Do not replace the local `freePort` copies in other files, or the one in
`window-helpers.ts`, under this card.

### 2. `apps/runner/test/run-queue.test.ts`

- Delete `rangeBase` and `fixedPort`.
- `setup()` becomes `async` and takes two different ports with one `freePorts(2)` call:
  - `rangePort`: the RunManager's port range is that one port, `{ from: rangePort, to: rangePort }`. Use it for both
    `portRange: () => range` in the deps and `portRange: range` in `startEnv`. A one-port range is valid:
    `PortAllocator` sets its cursor to `from + floor(random * max(1, 0)) = from`. `RESERVED_RUN_PORTS` (3128, 1080)
    are never ephemeral ports.
  - `port`: the plan default for the test. Return it as `t.port`.
  Callers change to `const t = await setup(...)`.
- Test 1 (`two environments ... different ports`): `const wanted = t.port;`. The first environment gets `wanted`
  (it was free). The second has to move and gets `rangePort`. The assertions stay as they are (`pa === wanted`,
  `pb !== pa`, the variables and URLs of both).
- Test 2 (`queues a second environment for a fixed port`): `t.planWith({ default: t.port })`, and use `t.port`
  wherever the test uses `fixedPort` now (the `waitingFor.ports` match and the final `portOf` check). The assertions
  stay as they are.
- Test 3 (`names a process outside the environments`): the test binds the busy port itself:
  `const { server: holder, port } = await listenLoopback(); holders.push(holder);`. Push it straight after the listen
  resolves, before anything that can fail. Then `t.planWith({ default: port })` as today. `isPortFree(port)` is false
  because 127.0.0.1 is taken, so the "external holder" path runs exactly as before. Port 0 never gets EADDRINUSE, so
  the unhandled `error` risk is gone too.
- `afterEach`: wait for the holders to close, then stop the managers:
  `await Promise.all(holders.splice(0).map(closeServer));`. Today `h.close()` is not awaited. vitest runs `afterEach`
  even when a test fails, so a failed test cannot leak its holder. The `node server.js` children are already stopped
  by `m.stop` and `m.shutdown()`.
- Leave the `port allocator and text helpers` describe block as it is (see Findings: nothing is bound there; the
  numbers are pure input data).

### 3. Nothing else

No change under `apps/runner/src`: the RunManager already takes the range from the caller. No change to
`vitest.config.ts`: no serial runs, retries or skips.

### Remaining risk

A port that was free when the helper closed it can be taken by another process before the RunManager's app binds it.
That window is milliseconds (versus a fixed, unchecked number today), and the kernel hands out ephemeral ports in a
spread pattern that rarely returns a port just released. This is the same accepted pattern as `freeLoopbackPort` in
production and the free-port helpers in the other runner tests.

## Acceptance criteria → design

| Acceptance criterion | Where it is met |
| --- | --- |
| No hard-coded port numbers or fixed ranges for anything the file binds or hands to the runner | `rangeBase`/`fixedPort` removed; range, plan defaults and holder come from `freePorts`/`listenLoopback` in `helpers.ts`. The literals left are in the pure allocator/text tests, which bind nothing and start no RunManager |
| Every server/socket closed in teardown, also on failure | Holders are pushed straight after binding and closed (and awaited) in `afterEach`; the probe listeners in `freePorts` are closed in `finally`; managers are stopped as today |
| Full suite 5× without a run-queue failure, pass counts recorded | Builder runs `pnpm --filter @aom/runner test` five times and posts the summaries on the card |
| Passes alone; same number of tests and assertions | Six tests before and after; only port sources change (`pnpm --filter @aom/runner test -- run-queue`) |
| No behaviour change in `apps/runner/src` | No src change needed |

Optional proof (test plan step 4): hold a port in the old 46000..48100 block, or keep the Approvals window running,
and run the file. It cannot pick those ports any more except through the kernel's free-port check.
