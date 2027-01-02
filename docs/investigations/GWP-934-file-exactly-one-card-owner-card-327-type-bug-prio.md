# GWP-934: DevOps cannot work on a Mac (it asks for bubblewrap)

Base: `release/guildwise2.0` at `e592b3b62`. Bug, urgent, one card.

## 1. Question

On a Mac every DevOps request is parked with
"DevOps cannot work on <computer>: bubblewrap is not installed (apt install bubblewrap)", although Claude Code itself
reports "enforced (macOS Seatbelt)". Why, and what is the smallest fix that (a) puts Claude Code DevOps into the Seatbelt
box on a Mac, (b) never shows a Mac owner apt/bubblewrap advice, (c) keeps unused runtimes from parking DevOps work and
(d) lets the parked requests resume on their own, with Linux unchanged?

## 2. Findings

### 2.1 Root cause (confirmed by reading the code)

`ClaudeCodeAdapter` has a test hook `host.platform`. `registry.ts buildAdapters` never sets it, so in the real app it is
`undefined`. Four places compare the hook directly:

| Line (claude-code.ts) | Code | Effect on a real Mac |
|---|---|---|
| 1079 `boxMissing` | `if (this.host.platform === 'darwin')` | false, falls through to `sandboxMissing` (null on darwin via its default parameter) then **`probeBwrap()`** -> "bubblewrap is not installed (apt install bubblewrap)" |
| 1966 `startBoxedSession` | same | would take the bubblewrap launch (never reached because `boxMissing` already refuses) |
| 3309 CEO read box (`darwin = ...`) | same | Linux bind logic on a Mac |
| 3472 owner full-power outer box | same | Linux path on a Mac |

The exact owner text is `bwrap.ts:41` (`probeBwrap`) wrapped by `runner.ts askBoxFix` / the server's `parkedText`
("DevOps cannot work on <ws>: <missing>"). The reason travels as `devopsBlocked.missing` into the Desk
`devops_parked` item and is shown verbatim by `DevopsParkedBlock` (`data.missing`).

The other reads that pass `this.host.platform` to a helper (`sandboxMissing`, `probeHarnessSandbox`, `probeDevopsBox`,
`sandboxState`, `devopsBoxProbe`) happen to work, because those helpers declare `platform = process.platform` as a default
parameter and JS applies the default for an explicit `undefined`. They are fragile, not broken; the card still wants one
resolved value everywhere, and that is what the design does.

Tests pass today because every Mac test sets `platform: 'darwin'` on the hook (e.g.
`macos-devops-prep-profile.test.ts`, `claude-scoped-box.test.ts`).

### 2.2 Other adapters

- `gemini.ts` and `opencode.ts` already have `private platform() { return this.host.platform ?? process.platform }` and use
  it for their checks. Their `boxMissing` passes the raw hook into `devopsBoxProbe(this.host.platform, ...)` (works by the
  default-parameter accident) and on a Mac returns "the Gemini CLI runs only on Linux here" / "opencode runs only on Linux
  here". Those requests are then **parked** (cause `box`) with a fix ("run `guildwise-runner setup`") that can never work.
- `codex.ts` uses `this.host.platform ?? process.platform` everywhere except pass-throughs
  (`devopsBoxProbe(this.host.platform, ...)` 1420, `probeHarnessSandbox(this.host.platform)` 1192,
  `platform: this.host.platform` 1624). On a Mac `sandboxKind()` is `native`, so the runner's early
  `devopsRuntimeProblem` refusal (runner.ts 5579) answers with "set ... runtimes.codex.sandbox "harness", Linux and WSL2"
  - no apt, but not a fix that exists on a Mac.
- gemini 1696 and opencode 1333 pass `platform: this.host.platform` into `harness-devops-box.ts`, which resolves
  `d.platform ?? process.platform` itself (line 420). Works; make explicit for consistency.
- `box/devops-launch.ts devopsBoxProbe(platform?)` passes the raw value on and calls `probeBwrap()` after
  `sandboxMissing` (which returns null on darwin). Any future Mac caller would get the apt text. It needs its own resolved
  platform and a non-Linux early return.

### 2.3 devops.state and parking (requirement 3)

- Runner `reportDevopsState` (runner.ts 6747) already lists **every adapter that has `boxMissing`** (claude-code, codex,
  gemini, opencode; mock and direct-model have no box and no DevOps) as `{ runtime, missing }`.
- Parking happens only on the server, only when a **shift of that agent** is refused with `cause: 'box'`
  (`devops-park.ts parkOnRejection`, keyed by workstation + org + DevOps agent). `resumeFromState` resumes a park when
  `boxes` has `{ runtime: <the agent's runtime>, missing: null }`. So an installed-but-unused runtime with a broken box
  already cannot park or hold back DevOps work; the server test at `apps/server/test/devops-park.test.ts:280` covers
  "another runtime working, this one broken: park stays", but not the converse ("this runtime working, another broken:
  resumes"). That converse test is what requirement 3 needs; no product change is required there.
- Side note (no change): the 30 s re-probe in `reportDevopsState` runs while any box is missing. On a Mac with Codex
  installed that is permanent, but the Mac probes are cheap (`existsSync` + credential check).

### 2.4 Resume after the update (requirement 4)

After the runner update the runner restarts, reconnects, and on welcome pushes `devops.state` (probe is fresh, in-memory
cache is empty). With the fix, Claude Code's `boxMissing()` on a Mac is `macBoxMissing() ?? boxModelMissing()` = null on
a Mac with `sandbox-exec` and a Claude credential, so the server's `resumeFromState` resumes every park whose agent runs on
`claude-code`, closes the Desk item ("DevOps can work on <ws> again") and triggers the dispatcher. The runner's in-memory
`devops.box` local step disappears with the restart. So requirement 4 follows from the fix; it needs tests, not new code.
(Parks of Gemini/opencode DevOps agents on a Mac never resume by state; their next backed-off probe shift is now refused
with the plain Mac text, see 3.3, which is the intended outcome.)

### 2.5 Mac-visible texts that carry apt/bubblewrap

| Where | Reached on a Mac today? | Action |
|---|---|---|
| `box/bwrap.ts:41` `probeBwrap` reason | yes (the bug) | unchanged; no longer reached on a Mac after the fix |
| `harness-session.ts` `probeHarnessSandbox` non-Linux reason ("...uses bubblewrap and runs on Linux...") | via claude-code boxMissing (after fix: no), codex 1192 only in `harness` kind | unchanged (Linux-only probe); no Mac DevOps path reaches it after the fix |
| `harness-session.ts probeDevopsBox` non-Linux reason ("the bubblewrap DevOps box runs on Linux only") | via claude-code / devopsBoxProbe | not reached on a Mac after the fix (guarded before) |
| `local-steps.ts LOCAL_STEP_TEXT['devops.box']` ("often: bubblewrap is too old...") | yes: Desk local-step notice body, Desk `LocalCommand`, web Workstation Approvals page | platform-aware (3.4) |
| `runs/manager.ts:1526` services private space ("install bubblewrap (`apt install bubblewrap`)") | yes: `sandboxAvailable()` is false on every non-Linux | platform-aware text (3.5) |
| `git/release-docs-prep-exec.ts:211` ("needs the private space (Linux bubblewrap)...") and :214 (apt) | 211 yes on a Mac (DevOps release prep); 214 Linux only | reword 211 without "bubblewrap" (3.5) |
| `claude-code.ts:1069` scan text, `claude-policy.ts:1564`, `setup.ts:577`, `doctor/legacy.ts:383` | no: all gated on Linux / `sandboxMissing` (null on darwin) | unchanged |
| web `lib/sandbox.ts`, `RunPanel.tsx`, `OS_WRITE_LIMIT_MISSING_REASON` | generic sandbox wording, not DevOps, not apt advice | out of scope (mention in handoff) |

## 3. Options and decisions

### 3.1 Platform value

- A. Resolve in the adapter: `private platform(): NodeJS.Platform { return this.host.platform ?? process.platform; }`
  (the gemini/opencode pattern) and use it for every check and pass-through. **Chosen.** Keeps the hook (constraint), one
  source, minimal diff.
- B. Set `platform: process.platform` in `registry.ts`. Rejected: the hook would silently become the production source,
  and every other constructor (tests, benchmark) would still be wrong.

### 3.2 Runtimes without a Mac DevOps box

- A. Keep parking them with a better reason. Rejected: a park waits for a local fix that does not exist.
- B. Refuse before routing on a Mac with one plain sentence, like Codex-native is refused today (GWP-509 pattern:
  `runtime_role_refused`, nothing held, nothing parked). **Chosen.** The same sentence is also the adapters'
  `boxMissing` reason, so `devops.state` and any other surface show it.

Text (shared, one place): `The DevOps engineer cannot run on ${short} on a Mac yet. Use Claude Code.`
(`short` = `Codex`, `Gemini CLI`, `opencode` from `RUNTIME_GUARANTEES`). This is the card's example; it deliberately does
not use the `devopsGuaranteeProblem` prefix (the card asks for a plain sentence).

### 3.3 Where the Mac check lives

Add to `packages/shared/src/models/runtimes.ts`:

```ts
export interface RuntimeEnvironment {
  ...
  /** The runner's operating system (process.platform). Absent: unknown (server, web); only 'darwin' changes an answer. */
  platform?: string;
}
// RuntimeGuarantees: new flag, true for codex, gemini, opencode
/** The runner's DevOps safety box for this runtime is bubblewrap only (Linux, WSL2): none on macOS yet. */
devopsBoxLinuxOnly?: boolean;

export function devopsMacRuntimeText(runtime: string): string {
  const short = RUNTIME_GUARANTEES[runtime]?.short ?? runtime;
  return `The DevOps engineer cannot run on ${short} on a Mac yet. Use Claude Code.`;
}

// in devopsRuntimeProblem, right after the `!g.devopsBox` branch and BEFORE the harness branch:
if (g.devopsBoxLinuxOnly && env.platform === 'darwin') return devopsMacRuntimeText(runtime);
```

Server and web never pass `platform`, so their answers are unchanged; Linux passes `'linux'`, unchanged.

### 3.4 Desk / local-step text

```ts
// local-steps.ts
export const LOCAL_STEP_TEXT_MAC: Readonly<Partial<Record<LocalStepKind, string>>> = {
  'devops.box':
    'DevOps cannot work on this computer yet, because its safety box cannot start here. Nothing was run. The line above says why. On a Mac the DevOps engineer runs on Claude Code in the macOS safety box; pick Claude Code for the DevOps engineer if it uses another runtime. Fix that on the computer, then run this there.',
};
export function localStepText(kind: string, platform?: string | null): string {
  if (platform === 'darwin') {
    const mac = (LOCAL_STEP_TEXT_MAC as Record<string, string>)[kind];
    if (mac) return mac;
  }
  return (LOCAL_STEP_TEXT as Record<string, string>)[kind] ?? LOCAL_STEP_TEXT.held;
}
```

`LOCAL_STEP_TEXT['devops.box']` (the Linux text) stays byte-for-byte. Callers that know the workstation's platform pass it:

- Server `commands/workstation-notices.ts syncLocalStepNotices`: select `name, platform` from `workstations` (the column
  exists, set from `hello`), call `sentenceOf(s.kind, w.platform)`; widen the `sentenceOf` type to
  `(kind: string, platform?: string | null) => string`. `runner-gateway/handlers.ts:2184` already passes the shared
  `localStepText`, so it works unchanged. Also put `platform: w.platform` into the notice `data` (for the web).
- Web `pages/Desk.tsx` (~1018, `workstationLocalStep`): pass
  `sentence={localStepText(kind, typeof item.data.platform === 'string' ? item.data.platform : null)}` to `LocalCommand`
  (it already accepts `sentence`).
- Web `pages/WorkstationApprovals.tsx` (~158 and 168): `ws?.platform` is on `WorkstationDto`; pass
  `sentence={localStepText(s.kind, ws?.platform)}` / use it in the ceiling fallback.
- `DevopsParkedBlock.tsx` shows `data.missing` (now Mac-correct at the source) and `LocalCommand kind='setup'`/`'devops.grant'`
  (no bubblewrap in those sentences). No change needed; optionally add `platform` to the park's Desk `data` in
  `devops-park.ts` for symmetry (not required).

### 3.5 Other texts

- `runs/manager.ts:1526`: choose the text by `this.deps.platform ?? process.platform` (or the launcher's `opts.platform`;
  use whichever the manager already has, else `process.platform`): Linux keeps the current sentence exactly; other
  platforms: `the private space for services runs on Linux (and WSL2) only, so it is not available on this computer: allow
  runs outside it in the settings of the Guildwise app ("sandbox": "best_effort" with allowUnsandboxed)`.
- `git/release-docs-prep-exec.ts:211` (non-Linux branch): `needs the Guildwise app's private space to run ${cmd}, which
  runs on Linux (and WSL2) only for now; this computer runs ${platform}`. Line 214 (Linux only) unchanged.

## 4. Design (files to change)

### Runner

1. `apps/runner/src/adapters/claude-code.ts`
   - Add `private platform(): NodeJS.Platform { return this.host.platform ?? process.platform; }` next to `realHome()`.
   - Replace every `this.host.platform` read and every `this.host.platform ?? process.platform` with `this.platform()`:
     1066, 1079, 1081, 1085, 1088, 1125, 1847, 1870, 1966, 1977, 1979, 2009, 2066, 2718, 2781, 3013, 3309, 3472. Also
     1199 `process.platform === 'linux'` -> `this.platform() === 'linux'` (only changes a hook-set test; see Risks).
   - `boxMissing`: `const platform = this.platform(); if (platform === 'darwin') return (this.host.macBoxMissing ??
     macBoxMissing)() ?? this.boxModelMissing(agent);` then the Linux sequence unchanged (`probeBwrap` is still called
     only there).
   - `startBoxedSession`: `if (this.platform() === 'darwin') return this.startMacBoxedSession(...)`; the bwrap path below
     unchanged.
   - Keep the `host.platform` doc comment ("Test hook"), add "Unset in the app: `process.platform` is used".
   - `scopedBoxProbe` (line 139) is only used for the bwrap launcher; leave it.
2. `apps/runner/src/adapters/codex.ts`
   - Add the same `private platform()` helper; use it for the existing `?? process.platform` reads and the pass-throughs
     1192 (`probeHarnessSandbox(this.platform())`), 1420 (`devopsBoxProbe(this.platform(), ...)`), 1624
     (`platform: this.platform()`).
   - `boxMissing`: first line `if (this.platform() === 'darwin') return devopsMacRuntimeText(CODEX_RUNTIME);` (before
     the `sandboxKind` check, so a Mac never gets the "harness, Linux and WSL2" advice).
   - `devopsEnvironment()`: add `platform: this.platform()` (so `devopsUnboxedProblem` at 2544 and the 1514 check give
     the Mac text on a Mac). Widen the return type `Pick<RuntimeEnvironment, 'harness' | 'runtimeVersion' | 'platform'>`.
3. `apps/runner/src/adapters/gemini.ts`, `opencode.ts`
   - `boxMissing`: `const p = this.platform(); if (p === 'darwin') return devopsMacRuntimeText(GEMINI_RUNTIME /
     OPENCODE_RUNTIME); if (p !== 'linux') return <existing text>;` and `devopsBoxProbe(p, this.host.pathVar)`.
   - The `platform: this.host.platform` pass-throughs (gemini 1696, opencode 1333) -> `this.platform()`.
   - Leave the bare `process.platform` reads (gemini 1612, 2033; opencode 1099; codex 2221) alone: they already use
     the real OS and do not ignore `process.platform`; changing them is not needed for the card.
4. `apps/runner/src/box/devops-launch.ts devopsBoxProbe`:
   `const p = platform ?? process.platform; if (p !== 'linux') return 'the DevOps safety box of this runtime runs on Linux (and WSL2) only';`
   then the existing sequence with `p`. (Linux: identical behaviour.) No "bubblewrap" in that sentence.
5. `apps/runner/src/runner.ts devopsEnvOf` (6077): return `{ platform: this.platform(), ...env }` plus the existing
   version rule; widen its return type to include `platform`. This makes the early refusal at 5579 answer
   `runtime_role_refused: The DevOps engineer cannot run on Gemini CLI on a Mac yet. Use Claude Code.` for
   gemini/opencode/codex on a Mac, before any hold, park or "fix the box" step. `devopsOuterProblem` (6095) gets the
   same env; fine.
6. `apps/runner/src/runs/manager.ts:1526`, `apps/runner/src/git/release-docs-prep-exec.ts:211`: texts per 3.5.

### Shared

7. `packages/shared/src/models/runtimes.ts`: `RuntimeEnvironment.platform`, `devopsBoxLinuxOnly` on codex, gemini,
   opencode, `devopsMacRuntimeText`, the new branch in `devopsRuntimeProblem` (3.3). Export `devopsMacRuntimeText` from
   the package index like its neighbours.
8. `packages/shared/src/security/local-steps.ts`: `LOCAL_STEP_TEXT_MAC`, `localStepText(kind, platform?)` (3.4).

### Server

9. `apps/server/src/commands/workstation-notices.ts`: `sentenceOf(kind, platform)`, select `platform`, put it in the
   notice `data`.

### Web

10. `apps/web/src/pages/Desk.tsx` and `apps/web/src/pages/WorkstationApprovals.tsx`: pass the platform-aware sentence
    (3.4). `DevopsParkedBlock.tsx`: no change.

No schema migration, no protocol change (`devops.state` already carries every runtime).

## 5. Tests (builder)

New file `apps/runner/test/mac-platform-registry.test.ts` (name free):

```ts
const calls = vi.hoisted(() => ({ bwrap: 0, mac: 0 }));
vi.mock('../src/box/bwrap.ts', async (orig) => ({
  ...(await orig<typeof import('../src/box/bwrap.ts')>()),
  probeBwrap: () => { calls.bwrap++; return { ok: false, reason: 'bubblewrap is not installed (apt install bubblewrap)' }; },
}));
vi.mock('../src/box/macos-launch.ts', async (orig) => ({
  ...(await orig<typeof import('../src/box/macos-launch.ts')>()),
  macBoxMissing: () => { calls.mac++; return 'stub: Seatbelt probe'; },
}));
const real = Object.getOwnPropertyDescriptor(process, 'platform')!;
const setPlatform = (p: string) => Object.defineProperty(process, 'platform', { ...real, value: p });
afterEach(() => Object.defineProperty(process, 'platform', real));
```

- T1 (AC1, AC3): `setPlatform('darwin')`; `const a = buildAdapters(cfg, runnerPaths(tmp()))` exactly as
  `office-mode.test.ts` builds it (RunnerConfigSchema.parse, no hook); `a.get('claude-code')!.boxMissing!()` equals
  `'stub: Seatbelt probe'`, `calls.mac === 1`, `calls.bwrap === 0`. Fails today (returns the bubblewrap text,
  `calls.bwrap === 1`).
- T2 (AC2, AC3): same setup; stub `boxedBin` with `Object.assign` as `macos-devops-prep-profile.test.ts` does; call
  `startBoxedSession` with a minimal DevOps input (that test's input shape with `kind: 'devops'`, `devopsBox: true`,
  no `releasePrepBox`); expect the rejection message to contain `stub: Seatbelt probe` and not `bubblewrap`,
  `calls.bwrap === 0`. Fails today.
- T3 (AC6): `setPlatform('linux')` with the same mocks: `boxMissing()` returns the bubblewrap reason, `calls.bwrap === 1`,
  `calls.mac === 0` (Linux unchanged).
- T4 (AC4, AC5): `setPlatform('darwin')`; construct `CodexAdapter`, `GeminiAdapter`, `OpencodeAdapter` without the
  platform hook (as registry.ts does, or via `buildAdapters` with fake bins as `gemini-adapter.test.ts` does): each
  `boxMissing()` equals `devopsMacRuntimeText(<runtime>)`; assert it contains the runtime's short name and "Claude Code"
  and does not match `/\bapt\b|bubblewrap/i`. Linux counterparts keep their existing tests.
- T5 (AC5, shared): `packages/shared/test/runtimes*.test.ts` (or the existing runtimes test): `devopsRuntimeProblem(r,
  { platform: 'darwin' })` is the Mac text for codex, gemini, opencode; null for claude-code; unchanged for
  `{ platform: 'linux' }` and `{}` (existing tests pass unchanged).
- T6 (AC5, AC6): `packages/shared/test/local-steps.test.ts`: `localStepText('devops.box', 'darwin')` has no
  `apt`/`bubblewrap` and names Claude Code; `localStepText('devops.box')` and `(..., 'linux')` equal the old string.
- T7 (AC5): `devopsBoxProbe('darwin')` returns a reason without apt/bubblewrap and never calls `probeBwrap`.
- T8 (AC5): runner routing: a DevOps `shift.start` for a gemini (or opencode) agent on a runner whose `opts.platform` is
  `'darwin'` is rejected with `runtime_role_refused: The DevOps engineer cannot run on ...` and no `devopsBlocked`
  (nothing parked). Use the harness pattern of the GWP-509 routing tests ("Codex native refused with no hold"); a stub
  adapter registered under the runtime key is enough.
- T9 (AC7, AC8, server): `apps/server/test/devops-park.test.ts`, next to the test at line 280: park a `claude-code`
  agent for a box cause with `missing` = the old bubblewrap text; send `devops.state` with
  `boxes: [{ runtime: 'claude-code', missing: null }, { runtime: 'codex', missing: devopsMacRuntimeText('codex') }]`;
  the park resumes (`DevOpsWorkResumed`, Desk item resolved, requests queued/dispatched) with no other action. Also:
  `devops.state` with only codex missing creates no park.
- T10 (AC7, runner): with `buildAdapters` under darwin (claude-code ok via mock, plus one other adapter with a missing
  box), the runner's pushed `devops.state` lists both runtimes with their own status. If the harness cannot take
  `process.platform` cleanly, assert on `reportDevopsState` input by overriding the adapters' `boxMissing` as
  `devops-park.test.ts` does (runner) and keep the darwin part in T1.
- T11 (web): `apps/web/src/test/desk-devops-parked.test.tsx` stays green; add a Desk local-step test: a
  `workstationLocalStep` item with `stepKind: 'devops.box'` and `platform: 'darwin'` shows no "bubblewrap".
- Server `workstation-notices` test (if one exists for `syncLocalStepNotices`): the Mac workstation's notice body has the
  Mac sentence; a Linux one the old sentence.

Run: the full runner suite (`cd apps/runner && npx vitest run`), shared and web suites, and the touched server files
(`AOM_TEST_DB_URL=... npx vitest run test/devops-park.test.ts test/<notices test>`; if Postgres is not reachable in the
sandbox, say so and leave them for the tester).

## 6. Acceptance criteria mapping

| AC | Design | Test |
|---|---|---|
| 1 boxMissing uses the Mac probe via registry, no probeBwrap | 4.1 `platform()` in `boxMissing` | T1 |
| 2 startBoxedSession takes the Mac path | 4.1 | T2 |
| 3 regression fails before, passes after | T1/T2 assert `calls.bwrap === 0` and the Mac stub reason; both fail on `e592b3b62` | T1, T2 (builder shows the red run in the handoff) |
| 4 one platform value; no check ignoring process.platform | 4.1-4.4 | T1-T4, T7; grep `this.host.platform` in claude-code.ts leaves only `platform()` |
| 5 Mac: plain runtime message, no apt/bubblewrap anywhere shown | 3.2-3.5, 4.2-4.10 | T4-T8, T11 |
| 6 Linux unchanged | all Linux branches keep their code and texts | T3, T5, T6, existing suites unchanged |
| 7 devops.state lists every runtime; unused runtime does not park | already true (2.3); Mac texts now correct | T9, T10 |
| 8 parked requests resume after update | already true once boxMissing is null (2.4) | T9 (+ existing runner "pushes the fixed state" test) |
| 9 full runner suite + touched shared/web | | builder attaches output |
| 10 not run on a real Mac | | handoff sentence |

## 7. Risks

- **Line 1199 (`dotnetShmDir`, `pnpmLockDirs`)**: switching to `this.platform()` changes only tests that set the hook to
  `'darwin'` on Linux (`claude-scoped-box.test.ts` darwin worlds). If one of them asserts those Linux-only settings, it
  is a Mac test reflecting Linux leakage; adjust that expectation and say so in the handoff. Linux tests are unaffected.
- **Real Mac tests**: tests that do not set the hook and assume Linux would now take Mac paths when run on a Mac. CI and
  this workstation are Linux; note it, no action.
- **`process.platform` stub** must be restored in `afterEach` (descriptor copy, as above); never leave it on darwin for
  other files (vitest isolates files per worker, but be strict).
- **Sandbox strength**: nothing is relaxed. Mac DevOps still needs `sandbox-exec` and fails closed (`macBoxMissing`);
  there is no unboxed fallback. Gemini/opencode/codex DevOps on a Mac is refused, as before in effect, now plainly.
- **Behaviour change on a Mac for gemini/opencode DevOps**: from "parked forever" to "refused with the Mac sentence".
  That is intended (requirement 2) and matches the Codex-native precedent (GWP-509).
- **Not verifiable here**: the Seatbelt box itself on a real Mac. The owner's assistant checks it before release.

## 8. Out of scope (for the handoff)

- Generic sandbox wording that mentions bubblewrap but is not DevOps and not apt advice: web `lib/sandbox.ts`,
  `RunPanel.tsx` tooltip, `OS_WRITE_LIMIT_MISSING_REASON`. A follow-up can make them platform-aware.
- The permanent 30 s re-probe on a Mac while an unsupported runtime is installed (cheap; could treat "not on this OS" as
  static later).
