# Two unstable tests: a half-written fake log line, and a two-factor code that expires during sign-in

Base commit: `da9ab6daa` (development). Test code only: nothing under `apps/*/src` changes.

## The question

Two tests failed in core CI run 51979464323 (commit c7ea52b9a). Every other test passed.

1. `apps/runner/test/opencode-adapter.test.ts`, "GWP-719: each opencode session has its own config folder …". It failed with
   `SyntaxError: Unterminated string in JSON at position 1912` in the helper `calls()`, called from `waitUntil` in `twoAtOnce`.
2. `apps/server/test/session-audit.test.ts`, "ends a super-admin session after 8 h however busy, and after 30 min idle". It failed with
   `2fa login failed: 401 … that code is not right, or the sign-in expired`, thrown by `login()` in `apps/server/test/helpers/app.ts`.

What causes each failure, what is the fix (in test code only), and where else does the same pattern appear?

## Findings

### 1. Runner: JSON-lines files are read while the fake program is still writing

The fake opencode program is a Node script that the test writes from a template string (`opencode-adapter.test.ts:340-360`). It appends one
record per run:

```js
fs.appendFileSync(path.join(dir, 'calls.jsonl'), JSON.stringify({ argv, env: process.env, … }) + '\n');
```

In the TypeScript source this reads `'\\n'`, but that is inside a template literal, so the generated script contains `'\n'`. The line really
does end in a newline character. The planning note asked for this to be checked, and it holds for all four fakes listed below.

The test side (`opencode-adapter.test.ts:366-384`) parses the whole file:

```ts
readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
```

The record holds the whole `process.env`, so it runs to about 2 KB (the error was at position 1912). `waitUntil` polls every 20 ms, and the
fake runs in a separate process. A read can therefore land while the append is half done. Two things can go wrong:

- **The file exists but is still empty.** `appendFileSync` has created it but not written yet. `''.trim().split('\n')` gives `['']`, and
  `JSON.parse('')` throws "Unexpected end of JSON input".
- **The last line is only partly written.** `JSON.parse` throws "Unterminated string …", which is the CI failure.

`waitUntil` does not catch errors from its predicate, so the throw fails the test. The poll is not retried.

#### Same pattern elsewhere (fake program appends, test polls or reads while it may still run)

| File | Helper | Written by | Action |
|---|---|---|---|
| `apps/runner/test/opencode-adapter.test.ts:366` | `ends()` (`ends.jsonl`) | fake opencode | **change** |
| `apps/runner/test/opencode-adapter.test.ts:375` | `calls()` (`calls.jsonl`) | fake opencode | **change** |
| `apps/runner/test/codex-adapter.test.ts:155` | `ends()` | fake codex | **change** |
| `apps/runner/test/codex-adapter.test.ts:162` | `calls()` | fake codex | **change** |
| `apps/runner/test/gemini-adapter.test.ts:493` | `ends()` | fake gemini | **change** |
| `apps/runner/test/gemini-adapter.test.ts:502` | `calls()` | fake gemini | **change** |
| `apps/runner/test/provider-accounts-login.test.ts:276` | `calls()` | fake codex (login) | **change** |

I checked these and they stay as they are, because their files are written by runner code in the test's own process (or by a real CLI
that has already exited) and are read after the awaited call. No other process is appending while they read:

- `fetch-pinned-supervisor.test.ts:78` `logLines()` (`fetch-pinned.jsonl`, written by the supervisor in-process).
- `maintenance-verbs.test.ts:41` `local()` (`devops-audit.jsonl`, in-process; it already catches errors).
- `codex-real.test.ts:214` and `codex-harness-real.test.ts:240` (`shift.jsonl`). These are real-binary tests, read after the run ends.
- `graph-determinism`, `graph-update`, `maintenance-benchmark`, `box-config-reset` and `claude-session-settings`. These compare whole file
  contents and do not parse lines.

The builder should re-run the search to confirm before the PR: `grep -rn "appendFileSync(.*jsonl" apps/runner/test` and
`grep -rn "jsonl'), 'utf8')" apps/runner/test`.

### 2. Server: the login helper picks the oldest step the server accepts

`verifyTotp` (`apps/server/src/auth/totp.ts:69`) accepts the steps `now`, `now-1` and `now+1` of the server clock. It refuses any step at or
below `last_used_step` (replay protection, stored per user in `user_totp`).

The helper (`apps/server/test/helpers/app.ts:272-285`):

```ts
let now = totpStep(clock.now());
const used = lastStep.get(userId) ?? -1;
if (used >= now + 1) { clock.advance(31_000); now = totpStep(clock.now()); }
const step = Math.max(now - 1, used + 1);   // <- a fresh user gets now-1
```

A fresh user (every `superAdminSession()` makes one) gets step `now-1`. The test clock is `Date.now() + offset` (`apps/server/src/clock.ts`),
so it keeps running in real time. If a 30-second boundary passes between `totpCodeOf()` and the server's check, the server's `now` becomes
`now+1`, the code is two steps old, and the server refuses it with 401. The window is the duration of one HTTP request, so this fails rarely
but at random.

This has been in the helper since it was written (eb714aa37). The oldest step was chosen so that three codes for one user (`now-1`, `now`,
`now+1`) fit in one step before the clock has to move. That saving is exactly what makes the first code fragile.

The same "oldest step" pick is copied into two local helpers that check the code in-process: `two-factor-key.test.ts:40` and
`two-factor-legacy-refusal.test.ts:53` (`nextCode`: `Math.max(step + 1, totpStep(t.clock.now()) - 1)`). The race window there is smaller
(no HTTP), but the cause is the same. No E2E spec computes TOTP codes.

The 2FA challenge lives for 5 minutes (`CHALLENGE_TTL_MS`, `two-factor.ts:334`). A clock move of 30 s between the password step and the code
step, which the helper already does today, stays inside it.

## Options

### Runner

- **A. Shared reader that keeps only newline-terminated lines (recommended).** Parse up to the last `\n` and ignore the rest. A half-written
  line, or a file that exists but is still empty, counts as "not there yet", and the next poll tries again. A complete line that is not
  valid JSON still throws, so a real bug in a fake program is not hidden.
- B. Catch `JSON.parse` errors and return `[]`. This hides real errors in complete lines, and the card forbids it (it is a retry in
  disguise).
- C. Have the fake write to a temp file and rename it. That changes four fake programs instead of one reader, and it does not suit an
  append-only log.

### Server

- **A. Start at the current step (recommended).** Take `max(now, used + 1)`. That is the current step, or the next one when the current
  one is used. When both are used, move the clock forward just far enough. Both `now` and `now+1` remain accepted after one boundary
  passes (they become `now'-1` and `now'`), so one boundary between making and checking the code cannot fail the sign-in. The cost is
  that the clock moves at the 3rd code for the same user within one 30 s step (today it moves at the 4th). The move is 30 s, and it
  happens only when that many codes are used in one step.
- B. Keep `now-1` while enough of the current step is left (for example 10 s). This is heuristic, and it does not survive the acceptance
  test, which forces a boundary right after the code is made.
- C. Reset `user_totp.last_used_step` from the helper before each code. This avoids clock moves, but it switches off the server's replay
  state behind the tests' backs, and tests that check replay refusal would read the wrong thing. Rejected.

## Recommendation and design

### Runner: `readJsonLines` in `apps/runner/test/helpers.ts`

`helpers.ts` already imports `existsSync` and `readFileSync`, and all four affected files already import from it. A new file is not needed.

```ts
/**
 * The records of a JSON-lines file another process may still be appending to. Only lines that end in a newline count: a
 * last part without one is still being written (or the file was just created) and is left for the next read. No file: none.
 * A complete line that is not JSON still throws.
 */
export function parseJsonLines<T = any>(text: string): T[] {
  const end = text.lastIndexOf('\n');
  if (end < 0) return [];
  return text
    .slice(0, end)
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as T);
}
export const readJsonLines = <T = any>(file: string): T[] =>
  existsSync(file) ? parseJsonLines<T>(readFileSync(file, 'utf8')) : [];
```

(`noExplicitAny` is only a warning in `biome.json`, and `helpers.ts` already uses `any`. Callers keep their current loose typing, and
codex passes `<Recorded>`.)

Use it in the 7 helpers in the table:

- opencode: `ends: () => readJsonLines(join(dir, 'ends.jsonl'))` and `calls: () => readJsonLines(join(dir, 'calls.jsonl'))`.
- codex: `readJsonLines<Recorded>(join(dir, 'ends.jsonl'))` and `readJsonLines<Recorded>(calls)`.
- gemini: the same as opencode.
- provider-accounts-login: `calls: () => readJsonLines(join(dir, 'calls.jsonl'))`.

Drop any `existsSync` imports that become unused (lint will flag them).

Do not change the fake programs, the 20 ms polling interval, or any `waitUntil` timeout.

New unit test `apps/runner/test/read-json-lines.test.ts`. Use the real filesystem with `tmp()` and `cleanupTmp()` from helpers:

- A file with `{"n":1}\n{"n":2,"s":"ha` gives exactly `[{n:1}]` and does not throw (AC 1).
- Append `lf"}\n` to the same file: it now gives two records.
- An empty file gives `[]`. A missing file gives `[]`.
- `{"n":1}\nnot json\n` throws. This shows that complete lines are still checked.

### Server: `totpCodeOf` in `apps/server/test/helpers/app.ts`

```ts
const totpCodeOf: TestApp['totpCode'] = async (userId) => {
  const secret = secrets.get(userId);
  if (!secret) throw new Error('two-factor is not enabled for this user in the test');
  // The server accepts a step once, within one step of its clock either way. Take the current step, or the next one when
  // the current one was used: both are still accepted when a step boundary passes before the server checks the code (the
  // step before the current one would not be). When both are used, move the clock until the last used step is current.
  const used = lastStep.get(userId) ?? -1;
  let now = totpStep(clock.now());
  if (used > now) {
    clock.advance((used - now) * TOTP_STEP_MS);
    now = totpStep(clock.now());
  }
  const step = Math.max(now, used + 1);
  lastStep.set(userId, step);
  return totpCode(secret, step);
};
```

- `TOTP_STEP_MS = TOTP_STEP_SECONDS * 1000`. `totp.ts` already exports `TOTP_STEP_SECONDS`, so import it from there. Do not change
  `totp.ts`.
- After the move, `step` is `now'+1` (or `now'` if real time also crossed a boundary). Both survive one more boundary.
- `used > now` is the same condition as the old `used >= now + 1`. Advancing by `(used - now)` steps generalises the old single 31 s move.
  The old code returned an unaccepted `used+1` (401) when the clock had been moved back by more than one step after a code was used, so no
  test that passes today depends on that path.
- Keep the signatures of `login`, `totpCode` and `enableTwoFactor`. Keep `lastStep.delete` in `enableTwoFactor`.

Apply the same one-token fix to the copied local helpers (same cause; list them in the PR):

- `two-factor-key.test.ts:40`: `Math.max(step + 1, totpStep(t.clock.now()))`. Drop the `- 1`, and leave the `while` advance as it is.
- `two-factor-legacy-refusal.test.ts:53`: the same change.

New test `apps/server/test/login-helper.test.ts`. Set it up like `session-audit.test.ts`: `createTestApp()` in `beforeAll`, and `t.close()`
and `closeAdminPool()` in `afterAll`.

- **The code survives a step boundary (AC 3).** Create a user and `enableTwoFactor`. POST `/api/auth/login` with the password and take the
  `challenge`. Call `code = await t.totpCode(id)`. Then cross exactly one boundary:
  `t.clock.advance(30_000 - (t.clock.now().getTime() % 30_000) + 1)`. POST `/api/auth/login/2fa` with `{challenge, code}` and expect 200
  and a cookie. Do it a second time for the same user, which gives the "next step" branch, and expect 200 again. This test fails every time
  against the old helper, because it forces the race.
- **Repeated sign-ins (AC 4).** For one 2FA user, `await t.login(email)` three times in a row. Then do a fourth, which uses the
  clock-advance branch. Each cookie must give 200 on `GET /api/auth/me`.

Do not change `session-audit.test.ts`. After the fix, its root user signs in once with the current step.

### Risks

- **The clock now moves one code earlier.** A test that makes 3 or more helper codes for the same 2FA user within 30 s now sees one move
  of +30 s (before, it was at 4 or more). I checked the tests whose clock moves sit within a minute of a threshold (desk-direct-answers,
  composition-jobs, consultations-group-approval, platform-least-privilege, session-audit). They sign in fresh super admins once, or use
  no 2FA user, so none of them is affected. The full server suite is the final check, and about 80 files use this helper.
- **Server tests need Postgres and Mailpit**, as in CI. If the builder's sandbox has no database, ask DevOps (`aom devops`) to run the
  server suite, and do not skip it.

## Acceptance criteria → design

| Criterion | Covered by |
|---|---|
| Reader gets one call from one complete line plus one partial line, with no error | `read-json-lines.test.ts`, first case |
| `calls()` and `ends()` in opencode, and the other polling helpers, parse only newline-terminated lines | `readJsonLines` used in the 7 helpers in the table |
| Code made, clock moved over one 30 s boundary, sign-in succeeds | `login-helper.test.ts`, boundary case |
| Three sign-ins of the same user in a row succeed | `login-helper.test.ts`, repeated case (3, plus a 4th) |
| No server source change; TOTP window and replay rules unchanged | only `apps/server/test/**` changes; `totp.ts` and `two-factor.ts` untouched |
| No skip, timeout raise or retry | the reader waits only for incomplete lines; no `waitUntil` limit or poll interval changes |
| Both test files pass 20 runs in a row | for example `for i in $(seq 20); do pnpm -C apps/runner exec vitest run test/opencode-adapter.test.ts \|\| break; done`, and the same for `apps/server` `test/session-audit.test.ts`. Report the counts in the PR |
| Full runner and server suites, typecheck and lint pass | `pnpm -C apps/runner test`, `pnpm -C apps/server test`, `pnpm typecheck`, `pnpm lint` |
