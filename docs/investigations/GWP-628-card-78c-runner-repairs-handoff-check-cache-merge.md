# GWP-628 (CARD 78c): handoff check cache, merge-check probes, repairs, macOS boxes, release-prep start test

Design report. Package: `apps/runner` only (no server, web or shared change is needed). Covers backlog items 94044547
(A), a65f2fcc (B), c28d7088 (C), 143d12c4 (D) and 4e0da35e (E). All five are released with this card.

Code read at development `ea549ab1b` (origin/development after `aom git fetch`: no newer commit).

## 1. Question

Five small runner repairs from the reviews of 24 December. For each part: is it already on development? If not, what
is the smallest change, and which test proves it? Each part gets one commit with its own test.

## 2. Is any part already on development?

| Part | On development? | Where I looked |
| --- | --- | --- |
| A | **No.** `ActiveShift.checkCache` (supervisor.ts:1167) is keyed by head, kind, suite, argv and cwd (checks/run.ts:927). The key has nothing about the environment. Nothing clears the cache: `grep checkCache` finds only its creation (7266) and its use (7391). `devopsInstall` (supervisor.ts:5914) returns the install result and does nothing else. | supervisor.ts, checks/run.ts, devops/dependency-install.ts |
| B | **No.** There is no `merge-check/probe.ts`, although the GWP-591 design (section 4, file table) planned it. `health()` in main.ts:201 reports `capabilities` as `{ <id>: 'found' \| 'missing' }`, taken straight from `approvedPrograms()`. A program that `boxPrograms` refuses (a folder under a credential folder of the home, the home itself, the runner data) shows as `found` in health. It is dropped only at launch, with a log warning (main.ts:229-231). | merge-check/*.ts, git log of the folder |
| C | **Cannot say yet.** The text of backlog c28d7088 is not in the repository, the vault or the ledger, and agents cannot read backlog items. I asked for it on the card thread (non-blocking question to Ada, 24 Dec). See section 5. | — |
| D | **No.** `launchMacBox` (macos-launch.ts:97), which builds every DevOps, CEO and owner-turn macOS profile (claude-code.ts:2429, 3255, 3399), defaults to `homeSecretPaths(home, { env: captureSignInEnv() })`, with **no `extra`**. Named Claude account folders (`configDir` from the account registry), a custom Codex `loginDir` and named Codex/Gemini account folders are therefore missing from the DevOps and CEO profiles. They are hidden only when they happen to match `~/.claude-gw-*` / `~/.codex-gw-*`. The scoped profile (`macHiddenReads`) already adds `ownerSignInDirs()`. The existing text test (sign-in-folders.test.ts:253) hands `hiddenReads` in by hand, so it cannot see this gap. | box/macos-launch.ts, box/macos-profile.ts, devops/home-secrets.ts, runner.ts:1260 |
| E | **No.** `macos-devops-prep-profile.test.ts:96-128` ("reaches the Seatbelt start (fails on the missing sandbox-exec here)") expects `/sandbox-exec is missing/`. The adapter gets there through `macBoxMissing()` (claude-code.ts:2296), and that function checks the real `/usr/bin/sandbox-exec`. On a Mac the file exists, so the test goes on to `boxCredentialReady`, the real home (`host.home` is not set, so `os.homedir()` is used), a real proxy and a real `sandbox-exec` launch. It fails there, or worse. | test file, claude-code.ts |

No part can be skipped. A, B, D and E each get their own commit and test. For C, see section 5.

## 3. Part A: forget a shift's cached check results when a DevOps install finishes in its worktree (94044547)

Background: the GWP-598 design, section 5.3.4. A cached failing verdict outlived a DevOps fix of `node_modules`
(GWP-121, GWP-282, GWP-397). The cache key `${headSha}\0${kind}\0${suite}\0${argv}\0${cwd}` does not change when only
`node_modules` changes. `aom devops install pnpm` with the locked dependencies changes no tracked file at all.

### Design

`apps/runner/src/shifts/supervisor.ts`:

```ts
/** `aom devops install ...`: ... (unchanged checks above) */
private async devopsInstall(s: ActiveShift, params: Record<string, unknown>): Promise<IpcRpcResponse> {
  // ... unchanged refusals and parse ...
  const dir = s.worktree.path;
  try {
    return await this.deps.devopsInstall({ shiftId: s.msg.shiftId, dir, repo: ..., change: parsed.change });
  } finally {
    // GWP-628 A: the environment of this worktree changed (also after a failed or partial install): its shifts' cached
    // check results are from before; the next `aom handoff` runs the checks again
    this.forgetCheckResults(dir);
  }
}

/** Drops the cached handoff check results of every shift working in `dir` (other worktrees keep theirs). */
private forgetCheckResults(dir: string): void {
  const n = forgetCheckResultsIn(this.active.values(), dir);
  if (n) this.log.info(`handoff checks: cached results of ${n} shift(s) in ${dir} dropped after a package install`);
}
```

Put the pure part next to the cache's user, in `apps/runner/src/checks/run.ts` (or a small `checks/check-cache.ts`):

```ts
/**
 * GWP-628: after a package install in `dir`, the shifts working there get an EMPTY cache map. The map is replaced, not
 * cleared: a check run already in flight keeps writing into the old map, so its pre-install results are not cached.
 */
export function forgetCheckResultsIn(
  shifts: Iterable<{ worktree?: { path: string } | undefined; checkCache?: Map<string, unknown> }>,
  dir: string,
): number {
  const key = resolve(dir);
  let n = 0;
  for (const s of shifts)
    if (s.worktree && resolve(s.worktree.path) === key && s.checkCache) {
      s.checkCache = new Map();
      n++;
    }
  return n;
}
```

Decisions and traps:
- **Replace, do not `clear()`.** `runHandoffChecks` gets `cache: s.checkCache` once, when the run starts. It writes
  each result when its job ends (run.ts:1237). A `clear()` during a run would let that run's pre-install results back
  in. A new map avoids this. The supervisor's `s.checkCache ??= new Map()` (7266) still works.
- **Run already in flight.** A repeat `aom handoff` at the same commit still joins it (unchanged; RUNNER.md, "One run,
  many short waits"). Its results are no longer cached, so the next handoff after it runs fresh. Say this in one
  sentence in docs/RUNNER.md under "Handoff checks" (lines 2910-2919): "A package install through `aom devops install`
  in the worktree drops the cached results; a run already in flight finishes as it is and is not cached."
- **All shifts in that worktree, nothing else.** The match is on the worktree path, not the shift id. If two shifts
  share a worktree, the environment changed for both. Shifts in other worktrees keep their caches (AC A).
- **`finally`.** An install that fails half-way can still have changed `node_modules`, so the cache is dropped in
  every case.
- Do not touch `depsRefreshed`. The install itself prepared the dependencies, and an offline re-prepare would not add
  anything.
- The repair action `reinstall-packages` (GWP-598) needs nothing here. It is refused while a shift works in the folder
  (`busy.ts`), so no live cache exists for that worktree.

### Tests (new `apps/runner/test/handoff-check-cache.test.ts`)

1. `forgetCheckResultsIn`: three fake shifts. Two are in `/w/a` (one spelled `/w/a/`) and one in `/w/b`, each with a
   filled map. Call it on `/w/a`. Both `/w/a` shifts get a new, empty map (`not.toBe(old)`, size 0); the `/w/b` map is
   the same object with the same entries. It returns 2.
2. "Next handoff runs again", at the `runHandoffChecks` level: a check suite `sh -c 'echo x >> "$COUNTER"; exit 0'`
   (counter file in a temp dir, passed through the suite env or as an absolute path in argv). Call 1 with `cache: m`
   runs it (count 1). Call 2 with the same `m` and head does not (count 1). Replace the map as
   `forgetCheckResultsIn` does, and call 3 runs it again (count 2). Follow the call shape of `handoff-checks.test.ts`
   or of the existing `runHandoffChecks` unit tests.
3. Supervisor wiring (pattern: `fetch-pinned-supervisor.test.ts`, a `new ShiftSupervisor({...})` with stub deps):
   `deps.devopsInstall` is a stub that resolves `{ ok: true }`, and a second stub rejects. Put two `ActiveShift`
   entries into `sup['active']` (worktrees `/w/a` and `/w/b`, filled caches). Call the private `devopsInstall` (cast)
   for the `/w/a` shift. The `/w/a` cache is replaced and the `/w/b` cache is kept, also when the install rejects.

## 4. Part B: merge-check start-up health probes; refused programs reported as left out (a65f2fcc)

### Design

New `apps/runner/src/merge-check/probe.ts` (the module GWP-591 planned):

```ts
import type { BoxForbidden } from './box.ts';
import { boxBindRefusal } from './box.ts';
import type { ApprovedProgram, ApprovedProgramId } from './programs.ts';

/** How the service sees one approved program: usable in the box, or left out with the reason. */
export interface ProgramHealth {
  id: ApprovedProgramId;
  state: 'available' | 'left_out';
  /** Why it is left out: 'not installed', or the box rule that refuses one of its folders. */
  reason?: string;
  /** First line of `<bin> --version` (nginx: `-v`), when the start-up probe got one. */
  version?: string;
  /** The version probe failed (informational: the program stays available). */
  versionProblem?: string;
}

export interface MergeCheckProbes {
  /** ISO time the start-up probes finished; null while they run. */
  probedAt: string | null;
  /** Job limits (delegated cgroup): `mergeCheckUnavailable`'s answer. */
  cgroup: { ok: boolean; reason: string | null };
  /** `probeBwrap('/usr/bin/bwrap', run)`: version and the flags the box needs. */
  bwrap: { ok: boolean; reason: string; version?: string };
  programs: ProgramHealth[];
  /** One line per left-out program: `codex (not installed)`, `claude (the box would show the credential folder ...)`. */
  leftOut: string[];
}

/** Synchronous, no process started: missing -> left out 'not installed'; a folder boxBindRefusal refuses -> left out. */
export function programHealth(programs: ApprovedProgram[], f: BoxForbidden): ProgramHealth[];

/** Runs `<bin> --version` with a fixed env, from the given cwd and with a time limit; never throws. */
export type ProbeRun = (bin: string, args: string[]) => Promise<{ code: number | null; out: string }>;

/** The start-up probes: programHealth, then each available program's version and bubblewrap. Never throws. */
export async function runStartupProbes(o: {
  programs: ApprovedProgram[];
  forbidden: BoxForbidden;
  unavailable: string | null;
  run: ProbeRun;
  bwrap?: () => { ok: boolean; reason: string; version?: string };
  now?: () => number;
}): Promise<MergeCheckProbes>;
```

The default `ProbeRun` lives in `main.ts` and is built on `execFile`: timeout 10 s, `maxBuffer` 64 KB, env
`{ PATH: '/usr/bin:/bin', HOME: <a fresh temp dir removed afterwards>, LANG: 'C' }`, cwd that temp dir, and no host
variables. That way a CLI's `--version` can never read a sign-in. The probes run in parallel. A failed or timed-out
version probe sets `versionProblem` and does **not** leave the program out. Only "not approved" (bind refused) and "not
found" (missing) mean left out, which is what the card asks for. `bwrap` reuses `probeBwrap` from `box/bwrap.ts` with
the absolute `/usr/bin/bwrap`.

`apps/runner/src/merge-check/main.ts` (`createMergeCheckService`):
- Split `forbidden(jobDir, clonePath)` into `forbiddenBase()`, which has `allowedInData: [cacheRoot]` and the same
  `extra`, and the per-job version, which adds `jobDir` and `<clone>/.git`. The start-up probe uses the base. The
  per-job box keeps `boxPrograms(programs, fb)` and its warning as a second check. Both use `boxBindRefusal`, so health
  and box agree.
- New optional inputs for tests: `findPrograms?: () => ApprovedProgram[]` (default: today's `approvedPrograms({...})`),
  `probeRun?: ProbeRun` and `bwrapProbe?`. With `platform !== 'linux'` the cgroup is never touched, as today.
- `health()` returns
  `capabilities: Object.fromEntries(ph.map((p) => [p.id, p.state]))`. The value is now `'available' | 'left_out'`
  instead of `'found' | 'missing'`. It also returns `programs: ph` and `probes` (the latest `MergeCheckProbes`, or
  `{ probedAt: null, ... }` with the synchronous `programHealth` filled in while the async part runs).
- `probes: () => runStartupProbes({...})` is passed to the service (below).

`apps/runner/src/merge-check/service.ts`:
- `MergeCheckHealth` gets optional `programs?: ProgramHealth[]` and `probes?: MergeCheckProbes`. They are optional so
  that the existing test fixtures (`agent-test-run.test.ts:60`, `merge-check-recover.test.ts:137,182`,
  `merge-check-store.test.ts:238`) still typecheck unchanged.
- `MergeCheckServiceDeps` gets `probe?: () => Promise<void>`, and the service gets `runProbes(): Promise<void>`. It
  calls the dep once (a second call returns the same promise), logs one INFO line
  (`merge-check probes: available claude, bwrap; left out: codex (not installed), nginx (not installed)`) and never
  throws. A failure is a WARN, and health then keeps the synchronous part.

`apps/runner/src/cli.ts` (`mergeCheckServe`): after `listen()` and `watchUpdates()`, add `void service.runProbes();`.
The socket answers at once. Health shows the synchronous program states at once and the version/bwrap part when it is
done (`probedAt`).

Callers checked:
- `checks/agent-test-run.ts` `serviceProblem` reads only `unavailable`. No change.
- `doctor/probes.ts:142` reads only `unavailable`. No change.
- `cli.ts` `merge-check status` prints the JSON, which now has the new states, `leftOut` and `probes`.
- No code reads `capabilities[<id>] === 'found'`. Only `merge-check-box-real.test.ts` reads `ApprovedProgram.state`,
  and that stays `'found' | 'missing'`: only the health view uses the new words.

Docs: in docs/RUNNER.md, "Merge check service and test box", "The box" bullet (lines 3350-3356), replace "A program
that is not installed is listed as missing in `guildwise-runner merge-check status`" with: at start the service probes
the job limits, bubblewrap and each approved program; `merge-check status` lists each program as `available` or
`left_out`, with the reason (not installed, or a folder the box may not show); a left-out program is never bound into
the box.

### Tests

- New `apps/runner/test/merge-check-probe.test.ts`. It uses no host program; every path is under a temp "home":
  1. `programHealth`: `claude` found with `dirs: [<home>/.codex/bin]` (inside a credential folder of
     `HOME_SECRET_ENTRIES`), `bwrap` found with `dirs: []`, `nginx` missing. Expected: claude `left_out` with a reason
     that names the credential folder, bwrap `available`, nginx `left_out` with `not installed`.
  2. `runStartupProbes` with a fake `run` (counts calls; bwrap answers `bubblewrap 0.11.0`) and a fake `bwrap`: the
     version probe runs for the available programs only (never for a left-out one). `leftOut` holds
     `claude (...)` and `nginx (not installed)`. `probedAt` is set. A `run` that rejects or times out gives
     `versionProblem` and the program stays `available`.
  3. Service: `new MergeCheckService({... probe, health })` built as main.ts builds it (or `createMergeCheckService`
     with `platform: 'darwin'`, a temp `dataDir`/`home`, `findPrograms` and `probeRun` injected). After
     `await service.runProbes()`, `healthView()` has `capabilities.claude === 'left_out'`,
     `capabilities.bwrap === 'available'`, `probes.leftOut` naming claude and nginx, and `probes.probedAt` not null
     (AC B: "the probes ran").
- `merge-check-recover.test.ts`, `merge-check-store.test.ts` and `agent-test-run.test.ts` must pass unchanged.

## 5. Part C: repairs, points 2 to 4 of backlog c28d7088

**Open: the backlog text is missing.** The card says "do points 2 to 4 of the backlog item; point 1 belongs to
GWP-605". It does not quote the points. They are not in the repository, the vault or the ledger, and agents cannot
read backlog items. On 24 Dec I asked Ada on the card thread to paste points 1 to 4. The planner's lead is
`apps/runner/src/devops/repair/*` ("backup.ts and neighbours"). GWP-605 (Ada uses the repair actions) is in build, and
its open conflict is in `devops/repair/words.ts` and `shifts/supervisor.ts`. Point 1 is probably on that side, so
**do not edit `words.ts`** in this card.

What the builder does:
1. Read the answer on the card thread. If it is not there when the build starts, build A, B, D and E first. Then ask
   with `aom question --topic requirements --wait`, quoting this section, and stop before C rather than guess.
2. For each of points 2 to 4: first check development, as the card requires. If one is already done, say so in a card
   comment that names the commit or file. Otherwise make one commit with its own test per point.
3. Conventions for the tests: the GWP-597 suite (`test/repair-actions.test.ts`) and the GWP-598 suite
   (`test/repair-actions-598.test.ts`, `test/repair-check-runner.test.ts`) build temporary repositories and inject
   `RepairDeps` and `ShiftControl` (`devops/repair/types.ts`). Add the new cases there. Run both suites whole: they
   guard the five landed actions, which must not change byte for byte (GWP-598 design, risks).
4. Post a card comment: "Point 1 of backlog c28d7088 belongs to GWP-605 and is not done in this card." AC C asks for
   it. I post it too, at design time.

## 6. Part D: macOS boxes also hide named Claude account folders and custom Codex and Claude login folders (143d12c4)

### Finding

The owner-chosen sign-in folders are registered once, in runner.ts:1260 `setOwnerSignInDirs`: Claude account
`configDir`s, Codex accounts (the main one at the configured `loginDir` included) and Gemini accounts. The moved
folders come from the runner's environment through `captureSignInEnv` (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, ...).

| Profile | Built by | Owner-chosen folders | Moved (env) folders |
| --- | --- | --- | --- |
| Scoped (`macScopedProfile`) | `macHiddenReads` (claude, codex, gemini, opencode adapters) | yes (`ownerSignInDirs()` plus `extra`) | yes |
| DevOps inner/outer, release prep, CEO read box (`macDevopsProfile`) | `launchMacBox` default (macos-launch.ts:97) | **no** | yes |

So the DevOps and CEO profiles on a Mac do not deny `~/work/claude-acct` (a Claude account with its own
`configDir`), a Codex `loginDir: ~/logins/codex` or `~/logins/codex-b` (a named Codex account outside
`~/.codex-gw-*`). `(deny default)` hides them only while no read path covers them. Every other profile denies them
explicitly. This card adds the explicit deny.

### Design (only denials are added)

`apps/runner/src/box/macos-launch.ts`:

```ts
/**
 * GWP-628 D: the reads the DevOps and CEO profiles hide: the one list of home secrets with the folders the runner's
 * variables move (CLAUDE_CONFIG_DIR, CODEX_HOME, ...) and every owner-chosen account folder (named Claude accounts'
 * config dirs, the Codex and Gemini login folders, the configured ones included). Unlike `macHiddenReads`, never the
 * runner's data dir (these profiles read agent folders under it).
 */
export function macDevopsHiddenReads(home: string, env: NodeJS.ProcessEnv | SignInEnv = process.env): string[] {
  const owner = ownerSignInDirs();
  return [...new Set([...homeSecretPaths(home, { env: captureSignInEnv(env), extra: owner }), ...owner])];
}
```

and in `launchMacBox` line 97:
`const hiddenReads = o.profile.hiddenReads ?? macDevopsHiddenReads(o.profile.home);`

Nothing else changes:
- `devopsHiddenReads` (macos-profile.ts:101) still keeps `~/.ssh` and `~/.gitconfig` readable for the plain outer
  level. The release prep and the CEO read box still deny every git sign-in through `MAC_GIT_SIGN_IN_ENTRIES`, after
  the hidden reads.
- The deny line stays after the read allow (Seatbelt: the last rule wins), as today.
- The session's own Claude login never sits in an owner folder: the boxed CLI's config dir is under
  `<runner>/agents/<id>` and the model proxy adds the credential. So no `own` exception is needed (contrast
  `claude-policy.ts:276`).
- The hard-coded `~/.claude`, `~/.claude.json` and `~/Library/Keychains` deny stays.

Callers checked: `launchMacBox` is called at claude-code.ts:2429 (DevOps inner/outer and release prep), 3255 (CEO
read box) and 3399 (`startOwnerTurn`, the owner's turn in the outer profile). None passes `hiddenReads`, so all three gain the denials. `macHiddenReads` and the
scoped profile do not change.

### Tests (extend `apps/runner/test/sign-in-folders.test.ts`, describe "the other sandboxes read the same list")

On profile text, with a fake home `/Users/o` (no real path read). `setOwnerSignInDirs(() => [...])` is restored in
`finally`, as the GWP-574 rework test does:

1. `setOwnerSignInDirs(() => ['/Users/o/work/claude-acct', '/Users/o/logins/codex', '/Users/o/logins/codex-b'])`,
   `env = { CLAUDE_CONFIG_DIR: '/Users/o/cc', CODEX_HOME: '/Users/o/cx' }`. Then
   `macDevopsProfile({ level, home, readPaths: ['/Users/o/work'], writePaths: [], proxyPort: 1, hiddenReads: macDevopsHiddenReads('/Users/o', env), hiddenReadPatterns: macHiddenReadPatterns('/Users/o') })`
   for `outer`, `inner`, `outer` with `releasePrep` and `outer` with `gitCredentials: false`. For each, one
   `(deny file-read* ...)` line holds `(subpath "...")` for each of the five folders, and its index is greater than
   the index of the last `(allow file-read*` line. That last check proves that a read path above the folder
   (`/Users/o/work`) does not re-open it.
2. The same profile without any owner folder or env (provider `() => []`) is line for line the profile before this
   change, apart from the deny line's content. Nothing is allowed that was not before, and the plain outer level still
   reads `~/.ssh` and `~/.gitconfig` (no weakening, no unintended narrowing).
3. The scoped profile: `macHiddenReads('/runner', '/Users/o', {}, [])` with the same provider holds the named Claude
   folder and the custom Codex folders, and `macScopedProfile` denies them. This pins today's behaviour so that both
   generators stay in step.

Manual QA on a Mac (the card's test plan): a DevOps box cannot list the named Claude account folder or the custom Codex
login folder (`ls` gives "Operation not permitted").

## 7. Part E: the macOS release-prep start test does not depend on the computer (4e0da35e)

### Finding

`macos-devops-prep-profile.test.ts` "reaches the Seatbelt start (fails on the missing sandbox-exec here), not the old
refusal" depends on the host in three ways:
1. `macBoxMissing()` (claude-code.ts:2296 and 1053) checks the real `/usr/bin/sandbox-exec`. On Linux it is missing,
   so the test passes. On a Mac it is present: the test does not stop there, the `/sandbox-exec is missing/`
   expectation fails, and the adapter goes on to `boxCredentialReady`, the real home, a real egress proxy and a real
   `sandbox-exec`.
2. `host.home` is not set, so `realHome()` is `os.homedir()` (the user's real home).
3. The config `bin: '/usr/bin/true'` names a real host program. `boxedBin` is stubbed, so it is not needed.

### Design

`apps/runner/src/adapters/claude-code.ts`: add a test hook to the `host` options, in the style of `seatbeltProbe` and
`macLaunch`:

```ts
/** Test hook: is the macOS Seatbelt box missing here (default: `macBoxMissing()`, the real sandbox-exec). Never passed by registry.ts. */
macBoxMissing?: () => string | null;
```

Use it at both call sites: `boxMissing()` at line 1053
(`(this.host.macBoxMissing ?? macBoxMissing)() ?? this.boxModelMissing(agent)`) and `startMacBoxedSession` line 2296.
Production behaviour is unchanged: registry.ts never passes it.

Test change (the builder may edit unit tests; this file is not an E2E spec):

```ts
const adapter = new ClaudeCodeAdapter(
  ClaudeRuntimeConfigSchema.parse({ bin: '/nonexistent/claude' }),   // never looked up: boxedBin is stubbed
  runnerPaths(t),
  { platform: 'darwin', home: join(t, 'home'), macBoxMissing: () => 'stub: no sandbox-exec' } as never,
);
...
expect(err).not.toMatch(/release prep runs only in the runner's safety box on Linux/);
expect(err).toBe('the DevOps safety box cannot start on this computer: stub: no sandbox-exec');
```

The exact message proves the start reached the Seatbelt step (after `refusePrepOutsideBox` and `boxedBin`). It reads
no host path, user or program, so it gives the same result on Linux CI and on a Mac. Add a header comment to the test:
"host-independent: platform, home and the Seatbelt check are injected". The other tests in the file are text tests.
The `macGitPointers` case uses `git` and a temp folder through `realpathSync`, which behaves the same on both systems;
leave it as it is.

Check the other users of `macBoxMissing` with the same pattern in other test files (`path-limited-edit.test.ts`,
`opencode-adapter.test.ts`, `gemini-adapter.test.ts`, `macos-whole-cli.test.ts`). They already inject their reason
(`seatbeltProbe`, `missing:`) and need no change. Run them to confirm.

## 8. Files to change (by commit)

| Commit | Files | Test |
| --- | --- | --- |
| A | `shifts/supervisor.ts` (`devopsInstall` finally, `forgetCheckResults`), `checks/run.ts` (`forgetCheckResultsIn`), docs/RUNNER.md one sentence | `test/handoff-check-cache.test.ts` |
| B | new `merge-check/probe.ts`; `merge-check/main.ts` (base forbidden, injectable programs and probe run, health), `merge-check/service.ts` (optional health fields, `probe` dep, `runProbes`), `cli.ts` (`void service.runProbes()`), docs/RUNNER.md | `test/merge-check-probe.test.ts` |
| C | per backlog points 2-4 (`devops/repair/*`, not `words.ts`) | per point, in the 597/598 suites |
| D | `box/macos-launch.ts` (`macDevopsHiddenReads`, `launchMacBox` default) | `test/sign-in-folders.test.ts` |
| E | `adapters/claude-code.ts` (`host.macBoxMissing` hook, 2 call sites), `test/macos-devops-prep-profile.test.ts` | the changed test |

## 9. Risks

- **A, a run in flight:** a repeat `aom handoff` at the same commit still joins a run that started before the install.
  This is accepted and documented. The alternative, cancelling the in-flight run, would also kill a long unit run the
  agent is waiting on.
- **B, health shape:** the per-program state words change from `found/missing` to `available/left_out`. Only humans
  read them (`merge-check status`). The new fields are optional in the type, so the fixtures stay valid.
- **B, version probes:** `claude --version` and the others run on the host, outside the box, with an empty env and a
  temp HOME. They must not read or write a sign-in folder. The 10 s limit and running them in parallel keep the start
  short, and the socket is open before they run.
- **D, overly broad owner folders:** an owner who configured a login folder that is the home or a parent of it would
  hide the whole home in the DevOps box. The scoped profile and the Claude policy already behave this way, and the box
  then fails closed, which is not a widening. Not changed here.
- **E:** none. Only a test hook is added.
- **C:** unknown until the backlog text arrives. Point 1 must stay with GWP-605 (conflict risk in `words.ts` and
  `supervisor.ts`).
- **Overlap with GWP-605:** it also changes `supervisor.ts`. Part A adds one private method and a `try/finally` in
  `devopsInstall`, far from GWP-605's repair wiring, so a textual conflict is unlikely. No dependency is recorded.

## 10. Acceptance criteria and the design

| AC | Where |
| --- | --- |
| Each part has its own commit and test, or a comment | section 8. A, B, D and E: none is on development (section 2). C: per point. |
| A: the next handoff runs again; other shifts kept | section 3, tests 1-3 |
| B: probes run; refused program listed as left out with its name; approved ones available | section 4, tests 1-3 |
| C: points 2-4 done; point 1 left to GWP-605 and said so | section 5 (blocked on the backlog text; comment posted) |
| D: profile text denies named Claude account and custom Codex/Claude login folders | section 6, tests 1-3 |
| E: same result on Linux and a Mac, no host dependence | section 7 |
| Backlog items released with the card | finalize (BA) |
| Typecheck, lint, affected unit suites | `pnpm --filter @aom/runner typecheck`, biome, and the suites named above, plus the 597/598 repair suites, `merge-check-*.test.ts`, `handoff-checks*.test.ts`, `sign-in-folders.test.ts`, `macos-*.test.ts` |
