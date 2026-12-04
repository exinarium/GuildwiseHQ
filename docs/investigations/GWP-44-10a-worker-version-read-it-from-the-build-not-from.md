# Worker version: read it from the build, not from the CHANGELOG

## Question

`appVersion()` (`apps/server/src/app-version.ts`) is the newest dated release in the bundled `CHANGELOG.md`. The
server refuses a video worker older than itself (409 `worker_outdated`). In release 1.10.2 the video images were built
from the commit before the CHANGELOG commit, so they reported 1.10.1 and every render claim was refused for a day. How
should the version come from the build instead, without changing the comparison or the 409 contract?

## Findings

- `appVersion = (): string | null => loadReleases()[0]?.version ?? null`. No environment is read today.
- `loadReleases()` (`apps/server/src/blog/releases.ts`) reads `<dist>/release-notes/CHANGELOG.md` (bundled, cached for
  good) or the repository `CHANGELOG.md` (re-read every 5 s). Tests point it at a fixture with
  `useReleaseSource({ changelogPath, entriesDir })` and restore it with `useReleaseSource(null)` (see
  `apps/server/test/releases.test.ts`). The CHANGELOG parser only accepts `## [x.y.z] - YYYY-MM-DD` headings.
- Callers, all expecting `string | null`, none to change:
  - `commands/video-posts.ts`: `publishServerVersion` (default argument), `serverVersion` (fallback before any record),
    `beatHeartbeat` (default version of a beat).
  - `video/remote-worker.ts:196`: `RemoteWorker` constructor (`deps.version ?? appVersion()`).
  - `video/sweep.ts:260`: `workerVersionOf`.
  - `apps/server/test/video-roles.test.ts:484,490` compares against `appVersion()` itself, so it keeps passing whatever
    the source is.
- The contract side (`packages/shared/src/video/worker-version.ts`): `cleanWorkerVersion` trims and accepts 1-60 chars of
  `[0-9A-Za-z.+-]`; it does **not** strip a leading `v`. `compareSemver` (`packages/shared/src/repo/component-rules.ts`,
  `SEMVER = /^(v?)(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+…)?$/`) parses a pre-release such as `1.10.3-rc.1`, so a
  pre-release build version compares correctly (1.10.3-rc.1 < 1.10.3).
- `APP_VERSION_SHA` is not read anywhere in `apps/server`; only `apps/web/vite.config.ts` reads it at web build time. It
  is set in the Guildwise-Cloud `Dockerfile` as `ARG`/`ENV` **in the `build` stage only**. That matters for card 10b: the
  server reads `APP_VERSION` at run time (tsup inlines no env), so 10b must set `ENV APP_VERSION` in the runtime stage(s)
  of the video images, not only in the build stage.
- Start-up logging today:
  - `start.ts`: pino (`app.log.info/warn`), `publishServerVersion(app.ctx)` at line 78.
  - `video-worker.ts` `runLoop` (`--loop`, roles render / publish / all): `console.log('video worker started (role …)')`.
  - `--remote` (`runRemoteWorker` → `RemoteWorker.start`) already logs `render worker <version> claims renders from …`.
  - `--list-clips` prints JSON to stdout and `--render` prints a JSON result: no extra line there.

## Options

1. **Environment first, CHANGELOG fallback, inside `app-version.ts`** (the card's requirement). One small module; callers
   untouched; dev runs and tests unchanged because `APP_VERSION` is unset there.
2. Bake the version into the bundle at build time (tsup `define`). Rejected: needs a build change in core, couples the
   version to the bundler, and cannot be overridden at run time; the card asks for an environment value.
3. Write a `version.json` beside the bundle in the image build. Rejected: a new file and build step; the card forbids a new
   config file.

## Recommendation and design

Option 1.

### `apps/server/src/app-version.ts`

```ts
import { loadReleases } from './blog/releases.ts';

export type AppVersionSource = 'build' | 'changelog';
export interface AppVersionInfo { version: string | null; source: AppVersionSource }

/** x.y.z with an optional pre-release (1.10.3-rc.1). No leading v, no build metadata: cleanWorkerVersion keeps a v as is. */
const BUILD_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

let warnedInvalid = false;
/** Test hook: lets the "invalid APP_VERSION" warning fire again. */
export const resetAppVersionWarnings = (): void => { warnedInvalid = false; };

export function appVersionInfo(env: Readonly<Record<string, string | undefined>> = process.env): AppVersionInfo {
  const raw = (env.APP_VERSION ?? '').trim();
  if (raw) {
    if (raw.length <= 60 && BUILD_VERSION.test(raw)) return { version: raw, source: 'build' };
    if (!warnedInvalid) {
      warnedInvalid = true;
      console.warn(`WARN: APP_VERSION "${raw}" is not a version (x.y.z or x.y.z-pre); using the CHANGELOG`);
    }
  }
  return { version: loadReleases()[0]?.version ?? null, source: 'changelog' };
}

export const appVersion = (): string | null => appVersionInfo().version;

/** The start-up line: `app version 1.10.2 (from build)` / `app version 1.10.1 (from CHANGELOG)`. */
export const describeAppVersion = (i: AppVersionInfo = appVersionInfo()): string =>
  `app version ${i.version ?? '(none)'} (from ${i.source === 'build' ? 'build' : 'CHANGELOG'})`;
```

Decisions:
- Read `process.env` on every call (no memo). It is cheap, `appVersion()` already runs per heartbeat, and the tests can set
  and restore the variable per test. The warning is guarded by a module flag, so it is still logged once per process.
- `appVersion()` keeps its exact signature and, with `APP_VERSION` unset or blank, its exact behaviour.
- The `≤ 60` length check keeps every accepted value inside `cleanWorkerVersion`, so a server never records or receives
  a build version that the contract would turn into "no version".
- Leading `v` is rejected (Card Brief decision: `cleanWorkerVersion` does not strip it). `+build` metadata is rejected
  (the card allows only `-pre`).
- Update the doc comment of the module (and the `video-worker.ts` header comment that says "the newest release in its
  bundled CHANGELOG") to say: the build's `APP_VERSION`, else the CHANGELOG.

### Start-up lines

- `apps/server/src/start.ts`: next to `await publishServerVersion(app.ctx)`, add
  `app.log.info(describeAppVersion())`. One line per server boot.
- `apps/server/src/video-worker.ts`:
  - `runLoop`: `console.log(describeAppVersion())` just before (or merged into) the `video worker started (role …)` line.
    This covers the render, publish and all roles.
  - `--remote`: `RemoteWorker.start` already logs its version; log `describeAppVersion()` in `main()` right before
    `return runRemoteWorker()` so the source is visible too (the devbox render worker is this path). Do not add it to
    `--render` or `--list-clips` (their stdout is JSON).
  - Call it once per process start; never inside the tick loop.

### Tests: new `apps/server/test/app-version.test.ts` (vitest)

Setup per test: a temp dir with a fixture `CHANGELOG.md` whose top release is `## [1.10.1] - 2026-12-01` (and an older
one), `useReleaseSource({ changelogPath, entriesDir })`; `afterEach`: `useReleaseSource(null)`, restore
`process.env.APP_VERSION` (delete it if it was unset), `resetAppVersionWarnings()`, `vi.restoreAllMocks()`.

| Case | Expect |
| --- | --- |
| `APP_VERSION=1.10.2` | `appVersion() === '1.10.2'`, `appVersionInfo().source === 'build'` |
| unset; and `''`; and `'   '` | `'1.10.1'`, source `changelog`, no warning |
| `' 1.10.2 '` | `'1.10.2'` (trimmed), `build` |
| `latest`, `1.10`, `abc`, `v1.10.2` (each, `it.each`) | `'1.10.1'`, `changelog`; `console.warn` spy called exactly once with a message containing the value, across 3 calls of `appVersion()` |
| `1.10.3-rc.1` | returned unchanged, `build` |
| `describeAppVersion` | `app version 1.10.2 (from build)` / `app version 1.10.1 (from CHANGELOG)` |

Passing `env` explicitly to `appVersionInfo({ APP_VERSION: … })` is fine too, but at least one test must go through
`process.env` and `appVersion()` (that is what callers use).

Run unchanged: `packages/shared/test/video-worker-version.test.ts`, `apps/server/test/video-roles.test.ts`,
`remote-worker.test.ts`, `remote-worker-heartbeat.test.ts`, `render-jobs.test.ts`, plus `releases.test.ts`. Some of the
server suites need a database; if they cannot run in the build sandbox, name them in the handoff for the tester.

## Files

| File | Change |
| --- | --- |
| `apps/server/src/app-version.ts` | `appVersionInfo`, `describeAppVersion`, `resetAppVersionWarnings`, `AppVersionSource`; `appVersion` delegates |
| `apps/server/src/start.ts` | one `app.log.info(describeAppVersion())` |
| `apps/server/src/video-worker.ts` | one line in `runLoop`, one before `runRemoteWorker()`; header comment |
| `apps/server/test/app-version.test.ts` | new |

Not touched: `packages/shared/src/video/worker-version.ts`, `component-rules.ts`, `apps/web/vite.config.ts`, every caller
of `appVersion()`, the Guildwise-Cloud images (card 10b).

## Risks

- A test environment or CI that happens to set `APP_VERSION` would change `appVersion()` in tests. None does today
  (searched the repository and `.github`); tests that compare with `appVersion()` itself stay correct either way.
- An image that sets `APP_VERSION` lower than the CHANGELOG would now report the lower value. That is intended: the build
  is the authority.
- 10b must put `ENV APP_VERSION` in the runtime stage (see Findings); otherwise this card is a no-op in production and
  the CHANGELOG fallback still applies, which is today's behaviour.

## Acceptance criteria mapping

| Criterion | Design |
| --- | --- |
| 1.10.2 from env beats 1.10.1 CHANGELOG, source build | `appVersionInfo` env branch; test row 1 |
| unset / empty falls back, source changelog | blank check after trim; test row 2 |
| invalid falls back, one warning naming the value across calls | `BUILD_VERSION` + `warnedInvalid`; `it.each` row |
| `1.10.3-rc.1` accepted unchanged | regex pre-release group; test row |
| server and video worker log version and source once | `describeAppVersion()` in `start.ts`, `runLoop`, before `runRemoteWorker` |
| worker-outdated suites pass unchanged | no change to `worker-version.ts`, `compareSemver` or callers |
