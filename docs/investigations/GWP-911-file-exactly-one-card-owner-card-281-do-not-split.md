# Security updates for ws and glob (dependency audit red since 30 December 2026)

## Question

The CI job **Dependency audit** (`pnpm audit --audit-level low`) has failed since eight advisories were published on 30 and 31 December 2026:

- **ws 8.23.1**: GHSA-rx28-c24h-x234 and GHSA-w7p6-25gg-jppr (fixed in 8.23.2), GHSA-8862-65x6-997w and GHSA-25qv-j4h4-x525 (fixed in 8.23.4). All four are high.
- **glob 14.0.7**: GHSA-c2rc-mfgr-7g6v, GHSA-hp5p-9wvv-f553, GHSA-ph72-6qx5-m2gq and GHSA-w4g8-mp59-hhc3. Three are moderate and one is low. All are fixed only in 15.0.14 and newer.

This report covers four things:

1. How to move every copy of ws and glob past those advisories without unrelated lockfile changes and without weakening the minimum release age.
2. Whether glob 15 breaks any of its consumers.
3. Which ws limit cuts off a peer that floods `/api/runner/ws` with tiny fragments before `hello`, and whether the server has to set it.
4. How each acceptance criterion is proved.

## Findings

### 1. Where ws and glob come from today (lockfile on 4559a31d1)

| Package | Locked | Pulled in by | Declared range |
|---|---|---|---|
| ws | 8.23.1 (one copy) | `apps/server` (`^8.23.0`), `apps/runner` (`^8.23.0`), `@fastify/websocket@11.3.7` (`^8.16.0`) | |
| glob | 14.0.7 (one copy) | `@fastify/static@10.1.10` (`^14.0.2`), `@electron/asar@4.3.4` (`^14.0.0`), `rimraf@2.6.3` (`^7.1.3`, already overridden by `rimraf@<3>glob`) | |

- No workspace source imports `glob` directly. A `git grep` over apps, packages and scripts finds nothing.
- `ws` 8.23.4 was published on 18 Dec 2026.
- `glob` 15.0.20, the newest 15.0.x, was published on 29 Dec 2026 at 18:55 UTC. There is no 15.1 or 16 yet.
- Both are older than the default one-day minimum release age, so the age rule does not need an exception.

### 2. What glob 15 changes, and whether the consumers survive it

Comparing glob 14.0.7 with 15.0.20 (both unpacked and read):

- **Removed:** the stream API (`globStream`, `globStreamSync`, `stream`, `streamSync`) and the `minipass` dependency.
- **Kept:** `glob`, `globSync`, `sync`, `hasMagic`, `globIterate*`, `iterate*`, `Glob`, `escape`, `unescape` and `Ignore`, each in a CommonJS and an ESM build with the same named exports.
- **Engines:** `node: 20 || >=22`. The repository uses Node 22.23 (`.nvmrc`), and Electron ships Node 22 or newer.
- **Dependencies:** `minimatch ^11.0.31` (today 11.0.30, from 29 Dec) and `path-scurry ^4.1.8` (today 3.0.0). path-scurry 4.1.8 has no dependencies of its own.

What each consumer uses:

- **`@fastify/static`:** `const { glob } = require('glob')`, then `await glob('**/**', { cwd, absolute: false, follow: true, nodir: true, dot, ignore })`. The server registers it with `wildcard: false` (`apps/server/src/app.ts:941`). In that mode the plugin walks the web dist with glob once at startup and registers one route per file. If glob broke, `/assets/<file>` would return 404.
- **`@electron/asar` 4.3.4:** `import { glob } from 'glob'` in `crawlfs.js`.
- **`rimraf` 2.6.3:** under the unused Squirrel target. It calls `glob.hasMagic`, and `glob()` only for magic patterns. This is the same situation the override already accepts with glob 14.

None of them uses the removed stream API, so glob 15 is a drop-in for all three.

### 3. Expected lockfile movement

| Package | Before | After | Why |
|---|---|---|---|
| ws | 8.23.1 | 8.23.4 | the fix |
| glob | 14.0.7 | 15.0.20 (or the newest 15.0.x ≥ 15.0.14 that passes the age rule) | the fix |
| path-scurry | 3.0.0 | 4.1.8 | required by glob 15 |
| minipass | 7.1.3 | removed | its only dependents were glob 14 and path-scurry 3 |
| minimatch (11.x) | 11.0.30 | 11.0.31 | glob 15.0.20 asks for `^11.0.31`; asar and app-builder-lib may dedupe onto it as well |

These stay as they are:

- `lru-cache` 11.5.3 (jsdom still uses it).
- `@isaacs/nonrecursive-glob-match` 1.1.14. Version 1.1.15 was published on 31 Dec at 18:57 and is too young; `^1.1.14` is already satisfied.
- `minimatch` 5.1.9 under `filelist`.
- The override entries in the lockfile header.

The builder lists any other movement in the handoff. More movement than this means something ran a `pnpm update`.

### 4. The fragment limit on `/api/runner/ws`

How the socket is set up:

- `/api/runner/ws` is served by `@fastify/websocket` 11.3.7, registered once in `apps/server/src/app.ts:896`.
- The plugin builds the server as `new WebSocket.Server(Object.assign({ noServer: true }, opts.options))`.
- `opts.options` sets only `maxPayload` (8 MiB) and `handleProtocols`.
- The same `WebSocketServer` also serves the browser socket and the runner leave socket.

The ws limits (read in the 8.23.4 source):

- `lib/websocket-server.js` sets server-side defaults of `maxFragments: 16 * 1024` (16384) and `maxBufferedChunks: 256 * 1024`. User options are spread over these defaults, and this server does not override either one, so both defaults apply.
- `lib/receiver.js` `dataMessage()` increments `_numFragments` for every data frame of a message, including 0-byte continuations, because the check runs before the length test. Past 16384 it fails with `RangeError('Too many message fragments')`, status **1008**, code `WS_ERR_TOO_MANY_BUFFERED_PARTS`.
- `receiverOnError` then calls `websocket.close(1008)`, so the peer sees close code 1008 with an empty reason, and the server emits `error` on the socket.
- The gateway already has `socket.on('error', ...)` (debug log) in `onConnection`, so the error does not crash the process.

`maxPayload` (8 MiB) does not trigger here. 16384 one-byte fragments are only 16 KiB, and empty fragments never add to the length.

What the 8.23.2 to 8.23.4 fixes actually change:

- **maxFragments is not new.** ws 8.23.1 already has `maxFragments` with the same 16384 default and the same 1008 close.
- **The fixes cover what happens below that cap.** In 8.23.1, each non-final fragment's payload could be a view into a pooled socket read buffer. Up to 16384 fragments could therefore pin up to 16384 read chunks of memory. On top of that, `this._buffers.shift()` on a long chunk list costs O(n²) CPU.
- **8.23.4 changes three things:**
  - It copies non-final fragment payloads into unpooled buffers (`allocUnsafeSlow`).
  - It replaces `shift()` with a head index plus `flushConsumedBuffers()`.
  - It stops reading after a receiver error (`_errored`).

  It also hardens permessage-deflate negotiation and the inflate max-payload path. The server does not enable permessage-deflate (default `false`), but the runner client is not affected either way.

So the cap is the same in both versions, and only the ws upgrade removes the memory and CPU amplification beneath it. Consequences for the new test:

- It proves the cap, and it guards against a future ws or `@fastify/websocket` change that would drop or override it.
- It is **not** a red-before-green test for the upgrade: it would also pass on 8.23.1. The handoff must say so plainly.
- Memory pinning is not tested. A heap-size assertion would be flaky; the audit result and the version are the proof for that.

Does the server need an explicit `maxFragments`?

- **No.** The card allows a code change only if the default does not already apply, and it does.
- Legitimate traffic never comes near 16384 fragments. The runner and the browser send each message with a single `ws.send` (one frame); `git grep "fin: false"` over `apps/*/src` finds nothing.
- Lowering the cap, for example to 1024, would gain little once 8.23.4 stops pinning memory. It would also apply to the browser and leave sockets on the same server.

**The limit that applies:** ws `WebSocketServer` option `maxFragments`, default 16384, close code 1008. It is not set in the repository. It takes effect through the `@fastify/websocket` registration in `apps/server/src/app.ts:896`, which passes only `maxPayload` and `handleProtocols`.

### 5. Minimum release age

- `pnpm-workspace.yaml` does not set `minimumReleaseAge`. The pnpm built-in default applies, and `minimumReleaseAgeExclude` lists only the `@ai-sdk/*` and `ai` pins.
- "Unchanged" here means: do not add `minimumReleaseAge`, and do not add ws, glob, minimatch or path-scurry to `minimumReleaseAgeExclude`.
- All target versions are older than one day as of 31 Dec 2026.

### 6. Tooling note (from the ledger, GWP-894)

- The builder sandbox has pnpm 12.8.1, while the repository pins 12.30.1. The sandbox also cannot write `pnpm-lock.yaml` or `node_modules/.bin`.
- `aom devops install pnpm` refuses this workspace because of `patchedDependencies`.
- For GWP-894 the lockfile was renewed by the manager, through a blocking `aom question`. They ran, with pnpm 12.30.1 from the worktree root:
  - `pnpm install --lockfile-only --ignore-scripts`
  - `pnpm install --frozen-lockfile`
- A lockfile written by pnpm 12.8.1 would also change the lockfile's package manager document. Do not commit one.
- After the lockfile changes, the hand-off lint and typecheck checks need a clean install outside the sandbox (ledger, GWP-303).

## Options compared

| Option | What | Pros | Cons |
|---|---|---|---|
| A (recommended) | Raise both direct ws ranges to `^8.23.4`; add the override `ws@>=8 <8.23.4`; change the glob override to `glob@>=14 <15.0.14` → `^15.0.14`; set `rimraf@<3>glob` → `^15.0.14`; renew the lockfile; rely on the ws default `maxFragments`; add one test | Minimal, matches the trial on 0569c0495, no protocol or code change | Lockfile renewal needs the pinned pnpm outside the sandbox |
| B | A, plus an explicit `maxFragments` (for example 1024) in `app.ts` | Documents the limit in the code | Outside the card's constraint (the default already applies); also affects the browser and leave sockets; little gain after 8.23.4 |
| C | Override glob to `^15` without the `>=14` bound | Simpler | Would also move any future glob 7–13 user (rimraf excepted) to 15 and break CJS callback users; this violates "glob stays 15.0.x, no major jumps elsewhere" |

## Recommendation and design (option A)

### Files to change

**1. `apps/server/package.json:51` and `apps/runner/package.json:30`:** change `"ws": "^8.23.0"` to `"ws": "^8.23.4"`.

**2. `pnpm-workspace.yaml`, `overrides`:**

```yaml
  # glob has no fix before 15.0.14 (GHSA-c2rc-mfgr-7g6v, GHSA-hp5p-9wvv-f553, GHSA-ph72-6qx5-m2gq,
  # GHSA-w4g8-mp59-hhc3); @fastify/static (^14.0.2) and @electron/asar 4 (^14.0.0) only ask for 14. 15 drops the
  # stream API, which neither uses.
  'glob@>=14 <15.0.14': '^15.0.14'
  ...
  # ws has no fix before 8.23.4 (GHSA-rx28-c24h-x234, GHSA-w7p6-25gg-jppr, GHSA-8862-65x6-997w, GHSA-25qv-j4h4-x525:
  # a peer can stall or exhaust the process); @fastify/websocket asks for ^8.16.0.
  'ws@>=8 <8.23.4': '^8.23.4'
  ...
  # asar 3 cannot use glob 14 or newer; app-builder-lib loads asar 4 and universal 3 with
  # dynamic import, through the same functions.
  '@electron/asar@<4': '^4.3.4'
  ...
  # rimraf 2 (temp, under the unused Squirrel target) only calls glob.hasMagic and glob for magic patterns;
  # it gets the fixed glob 15 (see above).
  'rimraf@<3>glob': '^15.0.14'
```

- The existing comment on line 59 ("glob has no fix before 14.0.6, and asar 3 cannot use glob 14; ...") must lose its "no fix before 14.0.6" part. The reason for the asar override itself stays.
- Keep the `minimatch` overrides as they are.
- Place the ws override wherever it reads best (for example after `fast-uri`), and keep the YAML style: single-quoted keys and values.

**3. `pnpm-lock.yaml`:** renew it with pnpm 12.30.1, never `pnpm update`. Expected movement is in Finding 3. Check the diff against that table before committing.

**4. New server test: `apps/server/test/runner-ws-fragments.test.ts`.** Use a separate file so it gets its own world and does not depend on the shared state in `runner-gateway.test.ts`.

```ts
import WebSocket from 'ws';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeAdminPool } from './helpers/db.ts';
import { createWorld, type World } from './helpers/world.ts';

let w: World;
beforeAll(async () => { w = await createWorld(); });
afterAll(async () => { await w.t.close(); await closeAdminPool(); });

describe('/api/runner/ws before hello', () => {
  it('closes a peer that sends more than 16384 fragments of one message (ws maxFragments default), and a new runner still says hello', async () => {
    const flood = await w.connectRunner({ hello: false });       // paired token, no hello: nothing is proven yet
    // The first send opens a text message (FIN=0); every later one is a 1-byte continuation frame (FIN=0).
    for (let i = 0; i < 20_000 && flood.ws.readyState === WebSocket.OPEN; i++) flood.ws.send('x', { fin: false });
    const closed = await flood.waitClosed(10_000);
    expect(closed.code).toBe(1008);                               // ws: 'Too many message fragments'
    // The server keeps serving: health answers and a fresh connection completes hello -> welcome.
    expect((await w.t.app.inject({ method: 'GET', url: '/api/health' })).json()).toMatchObject({ ok: true });
    const r = await w.connectRunner();                             // sends hello and waits for welcome
    expect(r.of('welcome')).toHaveLength(1);
    r.close();
  });
});
```

- The test uses the existing helpers as they are: `createWorld`, `World.connectRunner({ hello: false })`, `FakeRunner.ws` (public), `FakeRunner.waitClosed()` and `FakeRunner.of()`. No helper change is needed. `FakeRunner` already swallows client `error` events.
- It uses a paired token on purpose. A connection without a token is closed by `authenticate()` (`lookupRunner`) after a DB lookup, with its own close code. That would race with the fragment limit and prove nothing about it. "Before the peer has signed in" means before `hello` and its signed-release proof, which is exactly this connection.
- **Do not lower the fragment count below 16385.** Assert the code (1008), not just that the socket closed.
- Do not assert any timing beyond `waitClosed`. Note that `waitClosed` waits at least 30 s internally.
- Follow the file layout and the helper names of the neighbouring tests, and run `npx biome check --write` on the new file.

**5. `apps/server/test/serve-web.test.ts`:** add one line to the first test so the index's content type is asserted too. The asset's `javascript` content type is already asserted in the second test (`/assets/app-abc123.js`).

```ts
expect(String(root.headers['content-type'])).toContain('text/html');
```

The nested `/assets/...` route exists only because `@fastify/static` (`wildcard: false`) walked the dist tree with glob at startup. A pass on glob 15 is therefore the proof that the server still serves the web app's static files.

**6. `CHANGELOG.md`, `## [Unreleased]` → `### Security`** (the section already exists; follow the pnpm 12.30.1 entry):

```
- ws is raised to 8.23.4 (was 8.23.1) for the server, the runner and @fastify/websocket, which fixes GHSA-rx28-c24h-x234, GHSA-w7p6-25gg-jppr, GHSA-8862-65x6-997w and GHSA-25qv-j4h4-x525 (a peer could stall the process or make it hold memory with many small message fragments). glob is raised to 15.0.x (was 14.0.7) through overrides, which fixes GHSA-c2rc-mfgr-7g6v, GHSA-hp5p-9wvv-f553, GHSA-ph72-6qx5-m2gq and GHSA-w4g8-mp59-hhc3.
```

### Not changed

- `apps/server/src/app.ts`, `apps/server/src/runner-gateway/*` (no protocol or `hello` change, no explicit `maxFragments`).
- `apps/runner/src/*`, `apps/desktop/electron-builder.yml` (avoid conflicts with GWP-907 and GWP-912).
- `minimumReleaseAge*`.
- Guildwise-Cloud.

### Order of work for the builder

1. Edit both `package.json` files and `pnpm-workspace.yaml`, then commit (message, for example: `Raise ws to 8.23.4 and glob to 15.0.x for the December advisories`).
2. Renew the lockfile with pnpm 12.30.1 outside the sandbox. Ask through `aom question`, the same way as GWP-894: from the worktree root, `pnpm install --lockfile-only --ignore-scripts` then `pnpm install --frozen-lockfile`; no `pnpm update`; reply with `git diff --stat` and `sha256sum pnpm-lock.yaml`. Check the diff against Finding 3, then commit.
3. Add the test and the serve-web assertion, then run them.
4. Run the suites and gather the evidence listed below.

## Acceptance criteria → design

| # | Criterion | Met by | Evidence in the handoff |
|---|---|---|---|
| 1 | `pnpm audit --audit-level low` clean; CI Dependency audit green | Changes 1 to 3 | Audit output; the PR's CI job |
| 2 | No ws < 8.23.4, no glob 14.x or 15 < 15.0.14 | Overrides and ranges, renewed lockfile | Output of `pnpm why ws` and `pnpm why glob`, plus `grep -nE "^  (ws\|glob)@" pnpm-lock.yaml` |
| 3 | Both `package.json` files at `^8.23.4`; overrides present; comments no longer cite glob 14 as the fix | Changes 1 and 2 | Diff |
| 4 | Minimum release age unchanged; `--frozen-lockfile` succeeds | No `minimumReleaseAge*` edit | `git diff` shows no `minimumReleaseAge` line; frozen-install output |
| 5 | Fragment flood before hello closed; a new connection completes hello; limit named | Change 4 | Test pass; the handoff names `maxFragments`, default 16384, close 1008, not set in the repo, in effect through `app.ts:896` |
| 6 | Server and runner suites pass, including the runner connection tests | No code change; ws 8.x is API-compatible | `apps/server` vitest (own DB per CLAUDE.md); `apps/runner` vitest |
| 7 | Static files: index and one asset return 200 with the right type | Change 5 and the existing test | `serve-web.test.ts` passes |
| 8 | Full build; desktop packages with asar on glob 15; desktop unit tests pass | No code change | `pnpm build`; `pnpm -C apps/desktop test`; `pnpm -C apps/desktop exec electron-builder --linux dir --publish never`, then check that `apps/desktop/release/linux-unpacked/resources/app.asar` exists (the `dir` target runs the same asar step without needing deb or rpm tools); CI for macOS and Windows if it runs |

## Risks

- **Lockfile renewal tooling (high likelihood, low impact).** The sandbox pnpm is 12.8.1 and cannot write the lockfile; use the GWP-894 route. The hand-off checks need a clean install outside the sandbox afterwards (GWP-303).
- **Extra lockfile movement (medium).** `minimatch` 11.0.31 and `path-scurry` 4.1.8 are expected, and `minipass` disappears. Anything else must be explained, or reverted by renewing again without updates.
- **Release age (low).** If pnpm refuses 15.0.20, it takes the newest passing 15.0.x ≥ 15.0.14. Never add an exclusion.
- **glob 15 at runtime (low).** No consumer uses the removed stream API. `serve-web.test.ts` and the Linux `dir` package exercise both real call sites.
- **The new test proves the cap, not the memory fix (accepted).** The cap is also present in 8.23.1, so the test is a guard against future changes, not a red-before-green test. Say this plainly in the handoff.
- **Overlap with other cards.** GWP-907 and GWP-912 touch `apps/desktop/electron-builder.yml` and the desktop release workflow; this card does not edit them. GWP-907 is not needed: run the desktop tests and the Linux package on this branch alone.
- **Out of scope.** Guildwise-Cloud's audit and image scans clear only after a later core bump (`scripts/bump-core.sh`) once this is merged.
