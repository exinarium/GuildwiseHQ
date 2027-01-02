# Read box for a woken CEO on opencode, the Gemini CLI and Codex

Repository GuildwiseHQ, `apps/runner` only. Base: `development` at `ea549ab1b`.
Design reference: `docs/investigations/GWP-600-ada-runs-the-floor-1-6-woken-ada-works-in-the-runn.md`, section 5.3
("Runner: the read box", "Harness runtimes", "Fail closed").

## 1. The question

Since GWP-600 a woken CEO shift (`kind: 'ceo'`, role `ceo`, the server's `ceo.readBox`) reads the project clones in the
runner's read box, but only on Claude Code. This card brings the same read access to the three harness runtimes,
with the same boundary: read-only project folders, secret files and sign-ins hidden, a shell that runs only `aom`.
A runtime that cannot do that safely keeps today's restricted profile and says why. It never falls back to an open
or writable box.

## 2. First check: development does not have it

- Only `adapters/claude-code.ts:3137` implements `ceoReadBoxMissing()`. `gemini.ts`, `opencode.ts` and `codex.ts` never
  read `input.ceoReadBox`.
- `shifts/supervisor.ts:2979-2986`: `selectShiftProfile` gets `readBoxAvailable = adapter.ceoReadBoxMissing?.() ??
  (adapter.ceoReadBoxMissing ? null : 'this runtime has no read box')`. A harness CEO shift is therefore always
  `restricted: this runtime has no read box`, and `registeredFolders` (the project clones) are never resolved for it.
- `runner.ts:3737` (`ceoReadBoxReady`) advertises `ceo-read-box:1` only through `ceoReadBoxMissing() === null`, so a
  workstation that has only harness runtimes does not advertise it.

A build is needed.

## 3. Findings

### 3.1 The start path (the planning note's trap)

`harness-session.ts:284` and `:353` are the two box **probes** (`probeHarnessSandbox`, `probeDevopsBox`). They pass
`readDirs: []` on purpose and are not on the CEO start path. The real path is as follows:

1. `supervisor.ts:2991-3002`: when `ceoProfile.kind === 'read_box'`, the clones are resolved
   (`resolveReadRepos(ceoReadRepos(msg.readRepos))`: project kind only, at most 8).
2. `supervisor.ts:3012-3025`: `readFolders = mergeReadFolders(registeredFolders, folderRepos)`, so the clones are in
   `readFolders`.
3. `supervisor.ts:3420-3421, 3464-3469`: `adapter.start({ ceoReadBox: true, ceoReadClones, readDirs: [clones..., vaults...] })`.
4. opencode `start` → `isCeoSession` → `harnessCeoProfile` → `run` → `runIn`: `launch.sandbox.readDirs = input.readDirs`
   (`opencode.ts:829`).
   Gemini: `runPrepared`: `launchSpec` (readDirs) plus `includeDirs` from `readDirs` (`gemini.ts:1381`).
   Codex: `startCeo` → `runHarness` → `harnessSpec` (readDirs).
5. `sandbox/harness-sandbox.ts:269-275` (`harnessMounts`): each read dir is bound **read-only**, and its secret files
   are masked (`scanMasksFor`: `/dev/null` over files, an empty tmpfs over folders). A clone too big to scan is not opened.
   Lines 296-306: any sign-in folder of the owner's home that falls inside a bound folder is masked again.

So once an adapter answers `ceoReadBoxMissing() === null`, the clones already reach every harness box read-only
and masked. The mount side is already built and tested (`harness-sandbox.test.ts:247-251`: read OK, `.env` and `.pem`
empty, write refused).

### 3.2 What is missing per runtime

| | opencode | Gemini CLI | Codex |
| --- | --- | --- | --- |
| How it reads files | `read`/`glob`/`grep` tools | `read_file`, `read_many_files`, `list_directory`, `glob`, `grep_search` | **only through its shell** (`exec_command`). Codex 0.163 has no structured read tool that a user setting turns on (`read_file`/`list_dir` exist only behind a model-family flag, `experimental_supported_tools`, not a config key) |
| CLI's own gate on outside folders | `external_directory: 'deny'` (`opencode.ts:339`) refuses **every** path outside the working folder (the scratch), so the clones cannot be read today even when mounted | `--include-directories` already lists `readDirs`: reads work | n/a |
| aom-only shell today (CEO) | CLI rule only (`bash: {'*':'deny', aom:'allow'}`) | CLI rule only (admin policy, priority 500/400) | box shim (`aomOnlyShell` + `replaceShell`, Q68) |
| Shell shim on macOS (Seatbelt) | refused (`macos-launch.ts:220` throws on `aomOnlyShell`) | refused | refused |
| Egress of the shell | `cliHosts` + `SHELL_DOMAINS` (registries, source hosts) + extra | same | same |

### 3.3 Why a read box needs more than "mount the clones"

Today a restricted CEO has nothing in her box worth taking. A read box puts the project code in reach. Claude's read box
therefore has **no way out but the model route and the IPC socket** (GWP-600 5.3: `extraHosts: []`, `cliHosts: []`).
The harness box always opens `SHELL_DOMAINS` (`harness-session.ts:150`): github.com, the npm registry and similar. A
shell that escaped the CLI's own aom rule could push the code there. Two things close this gap:

1. **The box's shim enforces aom-only** (the CLI's rule stays as the first layer). This is the existing Q68 shim, which
   `aom-only-shell.test.ts` already proves in real bubblewrap. It is not new code.
2. **No shell hosts in the read box.** `aom` talks over the IPC socket and needs no host. The CLI needs only its
   `cliHosts`.

Neither loosens anything. Both apply only to the new read-box launch.

### 3.4 Sign-ins, secrets, owner-only

- **Real home:** not bound. Only toolchain paths, which are masked by `homeSecretsOf` when a sign-in folder is inside them.
  The sign-in folders of every AI tool stay unreachable.
- **The CLI's own login inside the agent home:**
  - Gemini: hidden from the shell (`hiddenFromShell`), and its file tools are denied by the priority-990 rule.
  - Codex: hidden from the shell.
  - opencode: holds no key (route + proxy).
  Nothing changes here.
- **Secret files in the clones:** masked by `harnessMounts` (box) and, for Codex's own profile, deny-listed by
  `SECRET_FILE_GLOBS`. No change.
- **The owner-only list** (`packages/shared/src/ceo/owner-only.ts`) is a server-side action gate. The runner never reads it.
  This card does not touch `packages/` or `apps/server`.

## 4. Options

| Option | What | Verdict |
| --- | --- | --- |
| A. Mount only (implement `ceoReadBoxMissing() → null` on all three, nothing else) | Smallest change | **Rejected.** opencode still cannot read (`external_directory: deny`). Codex cannot read with an aom-only shell. The shell egress stays open while code is in reach. |
| B. Read box with the box-enforced aom-only shim and no shell hosts, on Linux, for opencode and Gemini. Codex reports why it cannot read and stays restricted. macOS reports why and stays restricted. | Follows GWP-600 5.3 and the card's requirement 4. Reuses the Q68 shim. | **Chosen.** |
| C. Widen the shim to allow read verbs (`cat`, `rg`, `ls`) for Codex | Codex could read | **Rejected.** It widens a harness shell, which GWP-600 forbids, and the acceptance criteria require `ls`/`cat` to be refused. |
| D. A new in-box `aom` read verb (`aom file show <path>`, run inside the box so the masks apply) so Codex can read | Codex could read with an aom-only shell | **Out of scope:** a new aom surface for every role, with its own security review. Proposed as a follow-up (backlog suggestion). |

**Consequence for the acceptance criteria:** "On Codex, a woken Ada can read a file in a project copy" is **not met by
design**. Codex keeps today's behaviour and shows the reason, as the card's requirement 4 and its acceptance criterion
for a runtime that cannot give the box safely allow. Every other Codex criterion holds: no write, no secret, aom only.
The handoff and the brief say so.

## 5. Design

Keep the existing name `ceoReadBoxMissing()`: the supervisor and `runner.ts` already depend on it. Do not add
`readBoxAvailable` or `usesEgressProxy` from the GWP-600 text: `selectShiftProfile` already takes `readBoxAvailable` as a
callback built from `ceoReadBoxMissing`.

### 5.1 Shared helpers

**New `adapters/ceo-read-box.ts`** (or append to `adapters/harness-ceo.ts`; the builder picks one, it is one module):

- Move `ceoReadBoxFallback` here from `claude-code.ts:201`, and re-export it from `claude-code.ts` so that
  `ceo-read-box-start.test.ts` and the Claude path keep working unchanged.
- `isCeoReadBoxShift(input)`: `input.ceoReadBox === true && input.kind === 'ceo' && input.agent.roleKey === 'ceo'`.
  This is the same condition as `claude-code.ts:1795`. Use it there too, without changing behaviour.
- `harnessReadBoxMissing(o: { runtime: string; platform: NodeJS.Platform; probe: () => { ok: boolean; reason: string } }): string | null`:
  - `platform !== 'linux'` → `` `${runtime}: the read box needs the runner's bubblewrap box (Linux); on this computer the shell cannot be limited to aom by the box` ``
  - `!probe().ok` → `` `${runtime}: the runner's harness box cannot start here (${reason})` ``
  - otherwise `null`.

  Pure apart from the probe (the probe is cached for 10 minutes, so the capability report stays cheap).

### 5.2 Egress: `adapters/harness-session.ts`

- `HarnessLaunch` gains `noShellHosts?: true`, with this doc comment: "the shell runs only aom (a CEO read box): the
  registries and source hosts (`SHELL_DOMAINS`) are not opened; the CLI keeps `cliHosts`".
- Extract a pure `harnessAllowedHosts(l)` that returns `[...l.cliHosts, ...(l.noShellHosts ? [] : SHELL_DOMAINS), ...(l.extraHosts ?? [])]`,
  and use it in `launchInHarnessSandbox` at line 150. Behaviour for every existing launch is identical.
- Do not touch `harness-sandbox.ts` (`harnessMounts`, `shellShimScript`, `aomOnlyPrologue`). They are reused as they are,
  which also keeps clear of GWP-623's guard-shell edits there.

### 5.3 opencode (`adapters/opencode.ts`)

- `ceoReadBoxMissing()`: `harnessReadBoxMissing({ runtime: 'opencode', platform: this.platform(), probe: () => this.sandboxProblem() })`.
- `OpencodePermissionInput` gains `readDirs?: string[]`. When it is given, `opencodePermission` sets
  `external_directory` to an ordered map. The last matching rule wins (opencode 1.19 accepts a pattern object here,
  and `*` matches across `/`):

  ```ts
  external_directory: i.readDirs?.length
    ? { '*': 'deny', ...Object.fromEntries(i.readDirs.flatMap((d) => [[d, 'allow'], [`${d}/*`, 'allow']])) }
    : 'deny',
  ```

  Everything else stays as it is: bash is aom-only (`'*': 'deny'`, `aom` allowed), `edit` is allowed for the shift
  (the box limits it to the scratch), and `webfetch`, `websearch` and `codesearch` are denied. Without `readDirs`, the
  output is byte-for-byte today's (regression test).
- `start()`, CEO branch (`opencode.ts:1063`): when `isCeoReadBoxShift(input)`:
  - `ceoReadBoxMissing()` non-null → `input = ceoReadBoxFallback(input)` and log `WARN CEO read box: <why>; the shift runs restricted` to stderr. Then run today's path.
  - Otherwise `run(input, { ...today's CEO opts, readBox: true })`. In a `try`: if the launch throws, log the same WARN,
    then run once more with `ceoReadBoxFallback(input)` and today's opts. This is the same pattern as `claude-code.ts:1795-1803`.
- `run`/`runIn` gain `readBox?: boolean`. When it is true:
  - `opencodePermission({ ..., readDirs: input.readDirs })`.
  - The launch gets `aomOnlyShell: true`, `replaceShell: true` and `noShellHosts: true`.
  - `extraHosts` is the CEO's `[]`, as today.
  - The Seatbelt branch is never reached: `ceoReadBoxMissing` refuses macOS. As a second guard, throw if `readBox && seatbelt`.
- Chat (`startChat`) is unchanged. The read box is for woken shifts only.

### 5.4 Gemini CLI (`adapters/gemini.ts`)

- `ceoReadBoxMissing()`: same helper, with `runtime: 'Gemini CLI'` and `this.sandboxProblem()` (the existing probe hook
  at `gemini.ts:840`).
- `start()`, CEO branch (`gemini.ts:1532`): the same read-box/fallback logic as opencode.
- `run`/`runPrepared` gain `readBox?: boolean`. When it is true, the launch adds `aomOnlyShell: true`, `replaceShell: true`
  and `noShellHosts: true`.
  - `hiddenFromShell` and `unsetForShell` stay, and the shim does both.
  - `includeDirs` already contains `readDirs`.
  - The admin policy is unchanged. It is already aom-only for a role without `shell`, and the priority-990 login rule stays.

### 5.5 Codex (`adapters/codex.ts`)

- `ceoReadBoxMissing()` returns a fixed reason, with no probe:
  `'Codex reads files only through its shell, and a woken CEO\'s shell runs only aom: the read box would give no read here'`.
- `start`/`startCeo` are unchanged. The supervisor never gives Codex `ceoReadBox`. If an input arrives with it anyway,
  `startCeo` applies `ceoReadBoxFallback(input)` first, as a guard.
- This is the only Codex change: one method and one guard line. Expect a small merge with GWP-622 in `codex.ts`.

### 5.6 Supervisor (`shifts/supervisor.ts`)

- After the existing log line (2987-2990): when `msg.kind === 'ceo' && msg.ceo?.readBox && ceoProfile.kind === 'restricted'`,
  add `this.addProgress(s, 'status', `No read box on this runtime here: ${ceoProfile.why ?? 'not offered'}. This shift runs restricted (no project code).`)`.
  This is the same place and the same way a missing browser is reported (`noBrowserProgress`, line 3195), so the reason
  shows on the shift.
- When `ceoProfile.kind === 'read_box' && msg.agent.runtime && msg.agent.runtime !== 'claude-code'`, append a short
  instructions note: "Read the project folders listed above with your file tools. Your shell runs only aom: git is not
  available, so a design on a card branch is read through `aom` or the vault." The server brief mentions `git show`,
  and that holds only on Claude Code.
- `runner.ts:3737` is unchanged. It now advertises the capability when opencode or Gemini can hold the box.

### 5.7 Not changed

- `claude-code.ts`, apart from moving `ceoReadBoxFallback` and re-exporting it.
- `claude-policy.ts`, `box/*`, `packages/shared` (`OWNER_ONLY*`), `SECRET_FILE_GLOBS`, `homeSecretsOf`, `scanMasksFor`,
  `harnessCeoProfile`. Only its doc comment gains one line: "a read-box shift also gets the clones, the box's aom-only shim
  and no shell hosts".
- `apps/server`.

### 5.8 Docs

`docs/RUNNER.md`, "CEO read box": add a "Harness runtimes" paragraph covering:
- opencode and Gemini on Linux (bubblewrap, `external_directory` allow-list, the aom-only shim, no shell hosts);
- Codex refused, with the reason;
- macOS refused, with the reason;
- the fallback.

## 6. Risks

| Risk | Mitigation |
| --- | --- |
| opencode or Gemini start an internal helper through `bash`, and the aom-only shim refuses it, so the session breaks | The adapter falls back to restricted on a launch error. A failure mid-session shows on the devbox real check. If it happens, drop `replaceShell` for that runtime: the PATH/`$SHELL` shim plus the CLI rule still hold. Record that on the card. |
| The opencode `external_directory` pattern form does not match as expected | Unit test on the config shape. The devbox real check reads a file in a clone. If it fails, the shift still runs, but without reads, and nothing is widened. |
| A clone too big for `scanMasksFor` | It is not mounted at all (fail closed). The existing behaviour stays. |
| GWP-623 edits `harness-sandbox.ts` | This design does not touch that file. |
| GWP-622 edits `codex.ts` | Only one method is added here. |

## 7. Acceptance criteria → design → tests

All tests are unit or script tests in `apps/runner`. The real-bubblewrap cases use `describe.skipIf(!bwrapOk)`, as
`aom-only-shell.test.ts` already does.

| Criterion | Design | Test |
| --- | --- | --- |
| Development checked first | Section 2 | This report, plus the card comment |
| opencode can read a clone file | 5.3: `external_directory` allows the read dirs; clones in `readDirs`, bound read-only | New `test/ceo-read-box-harness.test.ts`: opencode start with `ceoReadBox` and a stubbed `host.launch`. The captured launch has the clone in `sandbox.readDirs`, and the config permission has `external_directory` `{'*':'deny', clone:'allow', 'clone/*':'allow'}`. `opencode-adapter.test.ts`: without `readDirs`, the permission is unchanged. |
| Gemini can read | 5.4: `includeDirs` and `readDirs` | Same file: the Gemini launch has the clone in `readDirs`, and the argv has `--include-directories` with the clone |
| Codex can read | **Not met by design** (section 4): restricted, with the reason | Same file: `codex.ceoReadBoxMissing()` is a non-empty string. A supervisor test (pattern of `ceo-read-box.test.ts`/`ceo-shift.test.ts`): a Codex CEO shift with `readBox` gets no `ceoReadBox`, no clone in `readDirs`, and a progress line with the reason. |
| No create, change or delete in a clone | `harnessMounts` read-only bind | Real bubblewrap: extend `aom-only-shell.test.ts` with a "CEO read box" describe. `launchInHarnessSandbox` with `readDirs: [clone]`. Without the aom flag, `echo x > clone/new`, `rm clone/README.md` and `touch clone/a` fail and the files are unchanged. (`harness-sandbox.test.ts:247` already covers one write.) |
| No sign-in, secret or owner-only path | Masks (`scanMasksFor`), unbound real home, `hiddenFromShell`, Gemini's 990 rule | Real bubblewrap, same describe: `clone/.env`, `clone/config/server.key` and `clone/cert.pem` read empty. A fake `<realHome>/.codex/auth.json` inside a bound toolchain folder is masked (`homeSecretsOf`). Unit: the captured launches never list the real home. |
| Shell runs aom, refuses `ls`, `cat`, `curl`, `git` | 5.3/5.4: `aomOnlyShell` + `replaceShell` (Q68 shim), CLI rules unchanged | Real bubblewrap: the same box with `aomOnlyShell` and `replaceShell`: `aom x` runs, while `ls <clone>`, `cat <clone>/README.md`, `curl https://example.com` and `git -C <clone> log` all print "only the aom command". Unit: the opencode and Gemini read-box launches have `aomOnlyShell: true`, `replaceShell: true`, `noShellHosts: true` and `extraHosts: []`. |
| Owner-only list and limits unchanged; Claude unchanged | 5.7 | Existing `ceo-read-box.test.ts` and `ceo-read-box-start.test.ts` stay green with no edits. `git diff` shows no change under `packages/`, `apps/server`, `claude-policy.ts` or `box/`. Unit: `harnessAllowedHosts` without `noShellHosts` equals today's list (cli + `SHELL_DOMAINS` + extra), and with it, the cli + extra only. |
| A runtime that cannot hold the box stays restricted, with the reason | 5.1 helper, 5.3/5.4 adapter fallback, 5.6 progress line | Unit: the helper returns a reason on darwin, on a failing probe and for Codex, and `null` on Linux with an ok probe. Adapter: `host.launch` throws once for a read-box start, and the second launch has no clone in `readDirs`, no `aomOnlyShell` (today's CEO launch exactly) and the WARN. Supervisor: the progress line holds the reason. |
| Tests green | none | Builder runs the `apps/runner` unit suite. The `*-real.test.ts` suites need the real CLIs and are left for the devbox check. |
| Backlog item 71053f1e released with the card | none | Finalize stage. Not visible to this shift. |

## 8. After the build (non-blocking)

On devbox, with the real opencode 1.19.x and Gemini CLI, wake Ada on a project and check four things:
- she can read a file in a clone;
- a write to it fails;
- reading `.env` returns nothing;
- `ls`, `cat` and `git` are refused while `aom ceo snapshot` works.

With Codex: the shift log shows `restricted: Codex reads files only through its shell...`.

## 9. Follow-ups (outside this card)

- An in-box `aom` read verb so Codex (and any aom-only role) can read files without a shell (option D).
- opencode's `external_directory: 'deny'` also blocks every other role's read folders (the architect's reference
  repositories) on opencode today. That needs the same allow-list for `readDirs`, outside this card's CEO scope.
