# GWP-676: "Scan with DevOps" end-to-end test fails outside a shift

## Question

`e2e/tests/run-steps.spec.ts`, "Scan with DevOps: the mock engineer reads the project and proposes steps", fails outside an
agent session (and the three tests after it are not run). The shift ends as crashed with
`aom card failed: card.get is not available in a read-only scan`, and the spec waits for a hold that never comes.
How should the scripted agent get its task and end a scan without any verb a scan may not call, and without making the
scan allow-list any wider?

## Findings

### 1. Why the shift crashes

- `main()` in `apps/runner/src/adapters/mock-agent.ts` (about line 2337) starts every non-chat shift with
  `aom card --json`, which is the RPC `card.get`.
- In a read-only scan the supervisor refuses every RPC outside `SCAN_RPC_ALLOWED`
  (`apps/runner/src/shifts/supervisor.ts` about line 4869:
  `if (isReadOnlyScan(s.msg) && !SCAN_RPC_ALLOWED.has(req.method)) return { ok: false, error: scanRpcRefusal(...) }`).
  This check runs before the generic `card.get` handler (about line 4974), so the scripted agent gets the refusal,
  prints `aom card failed: ...` and exits 1, and the shift ends as crashed.
- `SCAN_RPC_ALLOWED` (`apps/runner/src/devops/requests.ts:97`) is `setup.propose`, `deploy.probe`, `deploy.status`
  and `devops.audit`. It must stay as it is (GWP-636, T3).

### 2. How a real scan gets its task

A real tool never calls `aom card` in a scan. The runner renders the task itself and hands it to the adapter at shift
start:

- `shiftTexts` → `rawShiftTexts` (`apps/runner/src/devops/requests.ts:169`) → `renderDevopsInstructions(brief, devops)`
  (instructions file) and `renderDevopsPrompt(devops)` (the prompt), both in `packages/shared/src/prompt/devops.ts`.
- The supervisor passes them to `adapter.start({ prompt: texts.prompt, instructionsMarkdown, kind: msg.kind,
  devopsGuard, ... })` (`supervisor.ts` about line 3535). For a scan, `devopsGuard.readOnlyScan === true`
  (`devopsGuardFor` in `requests.ts:83`).
- `MockAdapter.start` (`apps/runner/src/adapters/mock.ts:193`) **ignores `input.prompt`**. That is why the scripted
  agent has no other way to learn its task than `aom card`.

The scan prompt (`renderDevopsPrompt` + `renderScanSection` + `renderDeployScan`) holds everything the scripted agent
uses today:

| Scripted agent uses | Where it is in the prompt |
| --- | --- |
| `d.summary` (tokens `[no_proposal]`, `[crash]`, compose project name) | `## Request` section (the request summary; it already contains "The user says: <note>") |
| `d.scan.area` | heading `## Scan request (<run|deploy>): <name> (<key>)` |
| `d.scan.repos[0].repoId` | `### Repositories ...` lines `- <name> (repo id <uuid>)...` |
| `d.scan.deploy.targets` (`kind === 'local_docker'`, `name`) | `### Deploy targets of the project` lines `- <name>: Docker on a computer...` / `- <name>: a server over ssh (alias <host>)...` |

### 3. How a real scan ends

- `aom devops-done` is **not an RPC**. It is a terminal report: `aom-cli.ts:3081` →
  `report(ctx, outcome('devops_done', ...))` → `POST IPC_REPORT_PATH` → the supervisor's `report:` handler
  (`this.submit(s, req.report)`), which is not subject to `SCAN_RPC_ALLOWED`.
- The real scan prompt tells the agent to end exactly this way: "submit the proposal with `aom setup propose`, then
  report with `aom devops-done`" (`renderDevopsPrompt`, "Your job in this shift"; also `renderScanSection`). The
  server says the same for a scan (`notNeededRefusal` in `apps/server/src/commands/devops.ts:676`: "finish it with
  `aom devops-done` instead").
- `aom setup propose` → RPC `setup.propose` (allowed) and `aom deploy probe --local` → RPC `deploy.probe` (allowed).

So both scan branches of the scripted agent (project scan and `d.scan.area === 'deploy'`) **already end with verbs a
scan may use**. The only fault is the start. The deploy scan has the same fault because it is reached through the same
`aom card --json` start.

### 4. The hold the spec waits for

- `routeDevopsShift` (`apps/runner/src/policy/devops-route.ts:144`) returns `{ route: 'scan' }` for a granted read-only
  scan (unless the runtime runs scans in the inner box and the box is missing, which does not apply to the mock), and
  `runner.ts:5325` starts it at once with `supervisor.handleStart`. Nothing is held, so `approveScanHold` in
  `run-steps.spec.ts` (lines 133-146) waits 60 s for a row in `workstation_holds` that never appears and then fails.
- Inside an agent session both scan tests already skip with `test.skip(IN_AGENT_SESSION, LOCAL_APPROVAL_REASON)`, and the
  grant is written only outside an agent session (setup test). The other tests do not use the helper.

### 5. Does the brief of a real scan tell the agent to run `aom card`?

No. Checked every text a real scan receives:

- Prompt (`renderDevopsPrompt` with `devops.scan`): names only `aom setup propose`, `aom deploy probe ...` (deploy) and
  `aom devops-done`. No `aom card`.
- Instructions (`renderDevopsInstructions`): the `aom card show|comment|update` block is rendered only when
  `devops.card` is set. A scan request is created by `setup-proposals.ts:209` without a card, so
  `buildDevopsShiftStart` (`apps/server/src/runner-gateway/brief.ts:1698`) sets `card` to undefined for a scan and the
  block is never rendered. `devopsCardBrief` itself only builds that card block.
- Role text (`DEVOPS_INSTRUCTIONS`, `packages/shared/src/roles/builtin.ts:236`, step 4b): `aom card show` appears only
  under "A request filed for a card (the prompt has a Card section)". A scan prompt has no Card section.

Seen on the way (not in this card's scope): the generic parts of the DevOps instructions and role text still name verbs
a scan refuses (for example `aom toolchain add`, `aom repo create`, `aom git status|connect`, and the
`devops-not-needed` outcome in "How to report"). They are conditional or generic, not part of the scan job, and a call
gets a clear refusal instead of a crash. I filed this as a backlog suggestion instead of changing production text here
(the card limits production changes to a needed fix, and none is needed for `aom card`).

## Options

**A. Make `aom card` work in a scan (add `card.get` to `SCAN_RPC_ALLOWED`).** Not allowed by the card and weakens T3.
Rejected.

**B. A new brief file written by the supervisor for every shift.** Changes production runner behaviour for every
runtime. The card limits the supervisor to read-only. Rejected.

**C. The mock adapter hands the scripted agent the prompt the runner already gives every real tool (recommended).**
`MockAdapter.start` already receives `input.prompt`, `input.kind` and `input.devopsGuard`. For a read-only scan it
writes `input.prompt` to a file next to the instructions (as `writeInstructions` writes `CLAUDE.md` into
`sandbox.configDir`) and names that file in the environment. The scripted agent reads its task from the prompt, like a
real tool. The change stays inside the mock runtime: no production path, no RPC, no allow-list change, no secret (the
prompt is the task text a real tool already gets).

- A file, not an environment variable holding the prompt: a deploy scan prompt can carry several probe outputs (6000
  characters each), run instructions and the saved plan. One environment string is limited to 128 KiB on Linux
  (`MAX_ARG_STRLEN`), and a spawn would fail with E2BIG.
- Only for scans: outside a scan the scripted agent keeps its `aom card --json` start (AC4).

**D. The scripted agent tries `aom card`, and falls back on refusal.** It still calls a refused verb in every scan (AC2
says never) and leaves a refusal in the log. Rejected.

## Recommendation

Option C. Keep both scan endings as they are (`aom setup propose` then `aom devops-done`): they already use only what a
scan may use and are the same path a real scan takes. Remove `approveScanHold` from the spec (tester).

## Design

### Files and changes

1. **New `apps/runner/src/adapters/mock-scan.ts`** (node builtins only, like `mock-vault-file.ts`; the scripted agent
   must not load zod or `@aom/shared` eagerly):

   ```ts
   /** The file with the scan prompt the runner gave the mock runtime (only for a read-only scan). */
   export const MOCK_SCAN_PROMPT_ENV = 'AOM_MOCK_SCAN_PROMPT_FILE';

   export interface MockScanTask {
     summary: string;
     scan: {
       area: 'run' | 'deploy';
       repos: Array<{ repoId: string; name: string }>;
       deploy?: { targets: Array<{ name: string; kind: 'local_docker' | 'remote_ssh'; host: string | null }> };
     };
   }

   /** The task of a scan, read from the prompt a real tool gets (renderDevopsPrompt). Null: not a scan prompt. */
   export function scanTaskFromPrompt(prompt: string): MockScanTask | null
   ```

   Parsing (from the rendered text in `packages/shared/src/prompt/devops.ts`):
   - area: `/^## Scan request \((run|deploy)\): /m`. None: return null.
   - summary: the text of the `## Request` section, between `\n## Request\n\n` and the next `\n\n## ` (it holds the raw
     summary for the workstation owner, or the fenced copy for anyone else; both contain the words). If the section is
     missing, use the whole prompt. Do **not** use the whole prompt when the section exists: `markEnvironmentFixed`
     matches `/docker/i` and `/\b(app|start|deploy)/i` on the summary, and the scan section says "docker version", which
     would drop extra environment markers into the shared mock state.
   - repos: in the `### Repositories` section, `/^- (.+) \(repo id ([0-9a-f-]{36})\)/gm`.
   - deploy targets (area deploy): in the `### Deploy targets of the project` section,
     `/^- (.+?): (Docker on a computer|a server over ssh \(alias ([^)]*)\))/gm` → `local_docker` (host null) or
     `remote_ssh` (host = alias).

2. **`apps/runner/src/adapters/mock.ts`, `start()`**: when `input.kind === 'devops' && input.devopsGuard?.readOnlyScan
   === true`, `mkdirSync(input.sandbox.configDir, { recursive: true })`, write `input.prompt` to
   `join(input.sandbox.configDir, 'scan-prompt.md')` and add `[MOCK_SCAN_PROMPT_ENV]: <that path>` to the env passed to
   `spawnSession`. Nothing changes for any other shift. (A small exported helper such as
   `mockScanEnv(input): Record<string, string>` makes it unit-testable; optional.)

3. **`apps/runner/src/adapters/mock-agent.ts`**:
   - `main()`: after the chat checks and **before** `aom(['card', '--json'])`:

     ```ts
     const scanPromptFile = process.env[MOCK_SCAN_PROMPT_ENV];
     if (scanPromptFile) {
       const task = scanTaskFromPrompt(readFileSync(scanPromptFile, 'utf8'));
       if (!task) {
         process.stderr.write('mock scan: the prompt has no scan request\n');
         return 1;
       }
       return devopsMain({ ...task, access: SCAN_ACCESS });
     }
     ```

     with `SCAN_ACCESS = { allowInstall: false, allowDocker: false, allowedPaths: [], sudo: false }` (only the non-scan
     `needsApproval` path reads `access`, and a scan never reaches it).
   - `devopsMain` takes the task (`d: DevopsBrief['devops']`) instead of the whole brief; the existing call becomes
     `devopsMain((brief as DevopsBrief).devops)`. Its body stays the same: the three progress steps, usage,
     `markEnvironmentFixed`, the `[crash]`/`[hang]`/`[no_report]` tokens, the deploy scan branch and the project scan
     branch, both still ending with `aom devops-done` (a report, allowed in a scan).
   - Import `MOCK_SCAN_PROMPT_ENV` and `scanTaskFromPrompt` statically from `./mock-scan.ts`, like `mock-vault-file.ts`.
   - The `DevopsBrief.devops.scan` type can use `MockScanTask['scan']` so both paths share one shape.

4. **`e2e/tests/run-steps.spec.ts`** (tester; recorded with `aom e2e-change`): remove `approveScanHold` (lines 133-146),
   its two calls (lines 166 and 210) and the now unused `approveHeld` import. Keep
   `test.skip(IN_AGENT_SESSION, LOCAL_APPROVAL_REASON)` on both scan tests. Fix the comment above the helper: a granted
   scan runs at once, nothing is held.

5. **No change** to `SCAN_RPC_ALLOWED`, `scanRpcRefusal`, `isReadOnlyScan`, `handlerFor`, the supervisor, the server
   (`devops.ts`, `brief.ts`), or the shared prompt texts.

### Data model and API

None. One new environment variable of the mock runtime only (`AOM_MOCK_SCAN_PROMPT_FILE`), naming a file with the
prompt text. No secret is added: the prompt is what a real tool receives already.

### Tests (builder)

- **New `apps/runner/test/mock-agent-scan.test.ts`**:
  - `scanTaskFromPrompt` on real `renderDevopsPrompt` output (import from `@aom/shared`): a run scan (area, repo id and
    name, note `[no_proposal]` found in the summary); a deploy scan with one `local_docker` and one `remote_ssh` target
    and a probe block (targets, kinds, host); a request not from the workstation owner (fenced summary still found);
    a plain DevOps prompt and a run request prompt → null. This pins the parser to the renderer, so a wording change
    breaks a unit test, not the E2E run.
  - Harness test with the real `MockAdapter` (`startHarness({ rpc, reportResult })`, default adapters,
    `grantedAuthority`): send `makeDevopsStart(...)` extended with `scanKind: 'run_scan'` and a schema-valid `scan`
    (area run, one repo with a uuid), and again with `scanKind: 'deploy_scan'` and `scan.area: 'deploy'` with one
    `local_docker` target. Assert: the shift ends with a `devops_done` report (not crashed, no `aom card failed`); every
    method the fake server's `rpc` saw is in `SCAN_RPC_ALLOWED` (run scan: `setup.propose`). For the deploy scan the
    local probe may find no compose stack in the test; the shift must still end with `devops_done`.
  - A plain DevOps shift (no scan) with the real mock still reaches its report through `aom card --json` (AC4), or a
    unit test that `mockScanEnv` returns nothing for a card shift and for a non-scan DevOps shift.
- **`packages/shared/test/setup-proposal.test.ts`, "the scan brief"**: add a guard test that the run-scan and deploy-scan
  prompts and `renderDevopsInstructions` for a scan without a card do not contain `aom card`, and that the scan job names
  `aom setup propose` and `aom devops-done` (AC8, confirmed and pinned).
- **Unchanged**: `apps/runner/test/scan-ipc.test.ts` (allow-list equality and refusals) must still pass as it is (AC7).
- Run: the runner and shared unit suites (`mock-agent*`, `scan-ipc`, `setup-proposal`, the DevOps supervisor tests), plus
  typecheck and lint of `apps/runner` and `packages/shared`. The E2E run is for the tester / devbox.

### Risks

- **Parser drift**: the scripted agent depends on the prompt wording. Covered by the parser test on real
  `renderDevopsPrompt` output.
- **Mock state markers**: use only the `## Request` section as the summary (see above), or the run-steps scan could mark
  `env-ok-docker_missing` in the shared mock state and change later environment-check tests in the same E2E run.
- **Instructions dir**: `sandbox.configDir` might not exist yet when `start` runs. Create it (`recursive: true`) before
  writing, as `writeInstructions` does.
- Overlap: GWP-671, GWP-665 and GWP-654 work in the DevOps guard and box area, not in `mock.ts`, `mock-agent.ts` or this
  spec. No conflict expected.

### Acceptance criteria mapping

| AC | Design |
| --- | --- |
| 1. run-steps.spec.ts passes outside a session (devbox, after build) | Scripted agent no longer crashes (3), spec no longer waits for a hold (4). Run by the tester on devbox. |
| 2. No `aom card` in a scan, no refusal in the log, not crashed | `main()` reads the task from the scan prompt file before `aom card` (3); harness test asserts it ends with `devops_done`. |
| 3. Both scan kinds end with allowed verbs, steps visible in review | Unchanged endings `aom setup propose` (allowed RPC) + `aom devops-done` (report, the real scan's path); harness test for run_scan and deploy_scan checks RPCs ⊆ `SCAN_RPC_ALLOWED`. |
| 4. Outside a scan, still `aom card --json` first; mock tests pass | The env var is set only for read-only scans (2); plain DevOps/card test. |
| 5. `approveScanHold` removed | Spec change (4), recorded for the tester. |
| 6. In an agent session scan tests skip with the known reason, others pass | `test.skip(IN_AGENT_SESSION, LOCAL_APPROVAL_REASON)` kept; other tests untouched. |
| 7. `SCAN_RPC_ALLOWED` and `scanRpcRefusal` unchanged | No change to `requests.ts` or the supervisor; `scan-ipc.test.ts` unchanged and passing. |
| 8. Real scan brief names no `aom card` | Confirmed (finding 5); pinned by the new shared test. |
