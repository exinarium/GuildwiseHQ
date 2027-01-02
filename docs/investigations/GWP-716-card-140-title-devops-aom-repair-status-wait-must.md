# GWP-716: `aom repair status --wait` must wait; the report filter refuses an approval from a read-only scan

Design for apps/runner of GuildwiseHQ, target branch development. The design builds on GWP-701, which is not merged yet;
see "Assumptions about unlanded dependencies".

## 1. Question

Three defects:

1. `--wait` is in `BOOLEAN_FLAGS` (`apps/runner/src/aom/aom-cli.ts`), so `aom repair status --id X --wait 5` reads
   `--wait` as a switch and `5` as a loose word. The command then never waits.
2. A read-only scan's `devops_approval` report that is not a question is refused only by the scan guard in the box.
   The runner's report filter lets it through.
3. The scan guard allows up to 6 loose words after `aom devops-done` and `aom devops-question`. The CLI takes none.

## 2. Findings

### 2.1 How `--wait` is parsed today (`parseArgs`, aom-cli.ts:194-243)

- Verbs `question`, `ceo`, `test`, `consult`: `--wait` takes the next word only if `parseWaitDuration(next) !== null`.
  `parseWaitDuration` is in packages/shared/src/questions/index.ts:78. It accepts `10m`, `90s`, `2h` or a bare
  number of **minutes**, and only when the value is > 0. Otherwise the value is `'true'` and the next word becomes a
  loose word. So `--wait abc`, `--wait -1` and `--wait 0` all silently mean "the default", and the word is ignored.
- Every other verb: `wait` is in `BOOLEAN_FLAGS`, so the value is always `'true'`.

Every command that reads `--wait`:

| Command | Reads | Unit as documented | Default (`--wait` alone) | Max | State today |
|---|---|---|---|---|---|
| `repair status --id <id>` (aom-cli.ts:3603) | `Number(one(p,'wait')) \|\| 0`, polls every 5 s | minutes (`REPAIR_USAGE`: `<minutes, max 10>`; prompt `--wait 10`; rpc.ts:125 and words.ts:35 `--wait 10`) | none (0) | 10 | **broken**: `Number('true')` is NaN, so it never waits |
| `maintenance benchmark-status <run id>` (3580) | sends `wait: Number(wait)`; the server side (maintenance/benchmark.ts:589) waits up to 30 min | minutes (`[--wait <minutes>]`) | none (0) | 30 | **broken**: the same bug (NaN, so no wait) |
| `ceo devops` (1602-1651), polls every 10 s | `Number(v) > 0 ? v : 600` | seconds (`[--wait <seconds>]`) | 600 s | none | works for `--wait 600`. `--wait 2m` silently becomes 600 s; `--wait abc` and `--wait -1` silently become 600 s plus an ignored loose word |
| `question` (2521-2555) | `parseWaitDuration ?? 0` → `questionWait` (throws on ≤ 0) | duration, bare = minutes | `QUESTION_WAIT.defaultMinutes` (10) | 10 | `--wait abc` and `--wait -1` silently use 10 min |
| `consult ask` (3273-3277) | the same as `question` | the same | 10 | 10 | the same |
| `test run <file>...` (743-766) | `parseWaitDuration`, error on null | duration | `AGENT_TEST_RUN_JOB_MINUTES` | ×3 | takes file names as loose words: kept as it is (see 3.1) |
| `run step` (3443-3453) | `has(p,'wait')` | **switch** | n/a | n/a | correct. Runner texts tell agents to run `aom run step --name "<n>" --wait` (runs/manager.ts:1868, 1911; the DevOps prompt) |

The CEO has one command of its own that waits: `aom ceo devops`. The waiting commands the CEO and every other role use
are `aom question --wait` and `aom consult ask --wait`.

### 2.2 Loose words

`parseArgs` puts every word that is not a flag into `positionals`. Each handler reads the indexes it knows and
**ignores the rest**. There is no arity table. These commands take free words, so a global "no loose words" rule would
break them:

- `devops "<request>"` and `devops install <tool> add <pkg>...`
- `test run <file>...`
- `git push <refspec>...`
- `browser fill|type <selector> <words...>`
- `sudo` (everything)
- `delegate <target> "<task>"`
- `ledger search "<q>"`, `ceo search|route "<q>"`, `graph query "<words>"`
- `card facts|attach|attachments [<REF>|<path>]`, `block --on dependency <REF>`, `risk <tier>`, `outcome <id>`
- `file read|list <path>`, `skill show <key>`, `playbook run <key>`, `phase assign <REF>`
- `toolchain add|remove|ensure <name>`, `env logs <svc>`, `run logs <svc>`, `consult show <id>`
- `deploy run <env>`, `test-services up <recipe>`, `maintenance benchmark-status <run id>`, `ceo show <kind> <ref>`,
  `ceo backlog update <id>`, and others

**Answer to R1.4:** the rule cannot be made global in this card without an arity table for about 70 verbs and their
sub-commands. It applies to every command this card touches (list in 3.2). The rest is a follow-up (a backlog
suggestion). Exception named for the PR: `aom test run` keeps taking any number of file names, and its `--wait` keeps
today's rule.

### 2.3 The report filter (supervisor.ts `submitOnce`, around lines 8784-8840)

Every IPC report of a shift passes through `submitOnce` before `transport.send('shift.report', ...)`. The existing
refusals there return `rejected(text)`, which gives `{ accepted: false, message: 'Report rejected: …' }`. The `aom` CLI
prints that message to the agent ("the agent is told why"). The checks that apply here:

- line 8811: `s.devopsMode === 'box'` with a `devops_approval` that is not a question is refused. It uses its **own
  copy** of the rule, `/^\s*question:/i`.
- line 8834: `pointlessApproval`. It also has its own copy at line 8681.
- Nothing checks `isReadOnlyScan(msg)` for reports. A scan that does not run in the box (Claude Code: `scanInBox` is
  false, supervisor.ts:4476) has no runner-side layer at all.

`isReadOnlyScan` is in apps/runner/src/devops/requests.ts:91. `isDevopsQuestion` is in packages/shared/src/devops/index.ts:119
and uses the same regex. `redactSecrets` is already imported in supervisor.ts (line 449). The supervisor logs through
`this.log` (`deps.log`, passed by runner.ts from `RunnerOptions.log`). Tests can inject
`log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }` through `startHarness({}, { log, adapters })`.

### 2.4 The scan guard (guard.ts `scanAom`, around line 5828)

`parseFlags` already supports `maxPositionals`. When there are too many loose words it returns `bad` = the first extra
word, and `scanAom` refuses that with `refuseScan`. `devops-done` and `devops-question` have `maxPositionals: 6` today,
and still do on the GWP-701 branch.

## 3. Design

### 3.1 `--wait` with a value (R1.1-R1.3)

**Parser** (`parseArgs`): replace the special case at lines 221-230 with a verb table:

```ts
/** Verbs where `--wait` takes a time (`--wait 5`, `--wait 90s`, or `--wait` alone for the command's default). */
const TIMED_WAIT_VERBS = new Set(['question', 'ceo', 'consult', 'repair', 'maintenance']);
...
else if (key === 'wait' && TIMED_WAIT_VERBS.has(verb ?? '')) {
  // the next word is the time whenever it is not a flag: a bad one (`abc`, `-1`) is a usage error naming --wait,
  // never a loose word that is silently ignored
  const next = argv[i + 1];
  if (next !== undefined && !next.startsWith('--')) { value = next; i++; } else value = 'true';
} else if (key === 'wait' && verb === 'test') {
  // `aom test run <file>... --wait [<duration>]`: file names are loose words, so only a duration is taken (as today)
  const next = argv[i + 1];
  if (next !== undefined && parseWaitDuration(next) !== null) { value = next; i++; } else value = 'true';
}
```

`wait` stays in `BOOLEAN_FLAGS`, so `run` and every other verb keep it as a switch (R1.2). Keep the parse test
`parseArgs(['--wait','x'],'run')` → `['true']` as it is.

**One helper for the value** (next to `recommendWhy`):

```ts
/**
 * `--wait [<n>]` of a command that waits: milliseconds, or undefined when --wait was not given. A bare number counts in
 * the command's unit; `90s`, `5m`, `1h` are accepted everywhere. `--wait` alone gives the command's default (an error
 * when it has none). A word that is no time, or a negative one, is a usage error naming --wait.
 */
function waitMsOf(p: Parsed, o: { unit: 'seconds' | 'minutes'; dflt?: number; max?: number; zeroOk: boolean }): number | undefined {
  const raw = one(p, 'wait');
  if (raw === undefined) return undefined;
  const unitMs = o.unit === 'seconds' ? 1000 : 60_000;
  const how = `--wait takes a number of ${o.unit}${o.max !== undefined ? ` (at most ${o.max})` : ''} or a time like 90s, 5m or 1h`;
  if (raw === 'true') {
    if (o.dflt === undefined) throw new UsageError(`--wait needs a number: ${how}`);
    return o.dflt * unitMs;
  }
  const t = raw.trim();
  const bare = /^\d+(?:\.\d+)?$/.test(t);
  const minutes = bare ? null : parseWaitDuration(t);
  const ms = bare ? Number(t) * unitMs : minutes !== null ? minutes * 60_000 : Number.NaN;
  if (!Number.isFinite(ms) || ms < 0 || (ms === 0 && !o.zeroOk)) throw new UsageError(`--wait "${raw}": ${how}`);
  return o.max !== undefined ? Math.min(ms, o.max * unitMs) : ms;
}
```

How each command uses it:

| Command | unit | dflt | max | zeroOk | Change |
|---|---|---|---|---|---|
| `repair status` | minutes (pending the owner's answer, see 3.5) | none: `--wait` alone is an error that names the missing number (R1.1, since no default exists) | 10 | yes (check once) | `const until = now() + (waitMsOf(...) ?? 0)`. Keep the 5 s poll loop as it is (decision on the planner's open point: poll, do not block; the RPC answers at once and the loop already returns as soon as `running` is false) |
| `ceo devops` | seconds | 600 | none | yes | `waitSec = …` becomes `waitMsOf(...)`; `has(p,'wait')` stays the trigger |
| `question` | minutes | `QUESTION_WAIT.defaultMinutes` | `QUESTION_WAIT.maxMinutes` | no | pass `ms / 60_000` to `questionWait` (its ≤ 0 guard stays) |
| `consult ask` | minutes | the same | the same | no | pass `ms / 60_000` to `consultWait` |
| `maintenance benchmark-status` | minutes | none (error) | 30 | yes | send `wait: ms / 60_000`. The server already caps it at 30 |

The usage lines say what the number means (R1.1). `REPAIR_USAGE`: `status --id <repair id> [--wait <minutes, at most
10, or 90s>]`. The USAGE line of `repair` names `status --id <id> [--wait <minutes>]`. The `maintenance` usage:
`[--wait <minutes, at most 30>]`. `CEO_USAGE` already says `[--wait <seconds>]`. The `question` line keeps `[--wait
[10m]]`. The consult usage keeps `[--wait 5m]`. Do not change the prompt texts under the recommended answer.

`aom test run`: no change in behaviour (exception, see 2.2).

### 3.2 Loose words (R1.4)

Add a helper:

```ts
/** A loose word the command does not take is a usage error that names it and the command (never ignored). */
function noLooseWords(p: Parsed, command: string, takes: number): void {
  const extra = p.positionals[takes];
  if (extra !== undefined)
    throw new UsageError(`aom ${command} does not take "${extra}": give its values with their flags (quote a text with spaces)`);
}
```

Call it at the top of these handlers. `takes` counts the sub-command words.

- `repair <action>` (every action, `status` included): `noLooseWords(p, \`repair ${action}\`, 1)`
- `ceo devops`: `(p, 'ceo devops', 1)`
- `question`: `(p, 'question', 0)`
- `consult ask`: `(p, 'consult ask', 1)`
- `maintenance benchmark-status`: `(p, 'maintenance benchmark-status', 2)`
- `run`: `info`, `status`, `step`, `service`, `ready`, `fail` take 1; `logs` takes 2. Words after `--` are not
  positionals (RUN_CMD_FLAG), so `aom run step --name x -- npm test` keeps working.
- `devops-done` and `devops-question`: 0. The CLI side of R3.1. The runner's own callers (mock-agent.ts,
  health/role-smoke.ts) pass flags only, so they are not affected.

### 3.3 Scan approvals in the report filter (R2.1-R2.3)

supervisor.ts:

```ts
/** A `devops_approval` report that asks for an approval, not a question (`aom devops-question` reports "Question: ..."). */
const isApprovalAsk = (report: ShiftReport): boolean =>
  report.kind === 'outcome' &&
  (report as { outcomeId?: string }).outcomeId === 'devops_approval' &&
  !isDevopsQuestion(String((report as { data?: { action?: unknown } }).data?.action ?? ''));
```

In `submitOnce`, put this right after the consult block and **before** the box check (line 8810). That way a boxed
scan gets the scan reason and the log line too:

```ts
// GWP-716: a read-only scan only asks questions. The scan guard refuses `aom devops-approval`; this second layer refuses
// any other approval that still reaches a report, logs it and never sends it
if (isReadOnlyScan(msg) && isApprovalAsk(report)) {
  const action = redactSecrets(String((report as { data?: { action?: unknown } }).data?.action ?? '')).slice(0, 300);
  this.log.warn(
    `shift ${msg.shiftId} (${msg.devops?.card?.ref ?? 'no card'}, devops request ${msg.devops?.requestId ?? '?'}): approval refused in a read-only scan: ${action}`,
  );
  return rejected(SCAN_APPROVAL_REFUSAL);
}
```

`SCAN_APPROVAL_REFUSAL` is a module constant:

> "This is a read-only scan: it asks no approvals. Ask with `aom devops-question --text "<question>" --reason
> "<what you checked>"`, or finish with `aom devops-done` and name what the scan could not do."

Use the shared helper in the two old places too: replace the inline regex at line 8681 (`pointlessApproval`) with
`isDevopsQuestion(...)`, and the one at lines 8814-8816 (the box check) with `isApprovalAsk(report)`. Both are the same
regex, so behaviour does not change, and only one definition is left (the "Question:" constraint). Import
`isDevopsQuestion` from `@aom/shared`.

A non-scan shift is not affected: the guard is `isReadOnlyScan(msg)` (R2.3). A question from a scan passes as GWP-701's
`scan-question.test.ts` expects.

### 3.4 The scan guard (R3.1)

guard.ts: in `SCAN_AOM_FLAGS`, set `maxPositionals: 0` for `devops-done` and `devops-question`. The GWP-701 version
derives `valueLongs` from `scanCliFlagNames(...)`; keep that and change only `maxPositionals`. In `scanAom`, give a
loose word on these two commands a clear reason before the generic `p.bad` refusal:

```ts
if (p.bad && (m.path[0] === 'devops-done' || m.path[0] === 'devops-question') && p.positionals.length > 0)
  return refuseScan(`\`aom ${m.path.join(' ')} ${p.bad}\` (a loose word: aom ${m.path[0]} takes only its flags; quote the text of a flag)`);
```

The rule stays `scan_read_only`. Unknown flags keep the generic refusal, which GWP-701's tests match. The
`--summary-file`/`--commands-file` scratch check of `devops-done` is unchanged.

### 3.5 The open question: the unit of `repair status --wait`

The card (R1.1 and AC1) says `--wait 5` means 5 **seconds**. The command, its usage line, the DevOps prompt
(packages/shared/src/prompt/devops.ts:138, 141 and its snapshot), rpc.ts:125 and words.ts:35 all say **minutes** and
tell DevOps to run `--wait 10`. A reinstall takes minutes. If the bare number became seconds, every documented call
would return after 10 s with "still running".

I asked (non-blocking) and recommended this: keep minutes for a bare number and accept `5s`/`90s`/`2m` through
`waitMsOf`. AC1 is then tested as `--wait 5s` (up to 5 seconds) **and** `--wait 5` (up to 5 minutes). If the answer
is "seconds": set `unit: 'seconds', max: 600` for `repair status`, and change the four texts above to `--wait 600`
(plus the snapshot `card-worktree-repair.md`). The rest of the design does not change.

## 4. Options compared

| Topic | Option | Verdict |
|---|---|---|
| Parsing `--wait` | A: a per-verb table in `parseArgs`, value validated in each handler through one helper | **chosen**: small, local, keeps `run` a switch |
| | B: drop `wait` from BOOLEAN_FLAGS everywhere | breaks `aom run step --wait` (R1.2) |
| | C: a full per-command flag schema | right long term, far beyond this card |
| Loose words | A: `noLooseWords` in the touched handlers | **chosen** |
| | B: a global arity table | about 70 verbs; follow-up suggestion |
| Repair wait | poll (5 s, existing loop) | **chosen**: returns early, and the RPC stays short (no 300 s fetch limit) |
| | block in the RPC | needs a change in rpc.ts/jobs.ts, and long IPC calls |
| Scan filter place | `submitOnce`, before the box check | **chosen**: one place for every report, logged, and also covers scans outside the box |
| | the IPC server | does not know the shift kind |

## 5. Files to change

- `apps/runner/src/aom/aom-cli.ts`: `TIMED_WAIT_VERBS` and the parser branch; `waitMsOf`; `noLooseWords`; the
  handlers `repair`, `ceoDevops`, `question`, `consult ask`, `maintenance benchmark-status`, `run`, `devops-done`,
  `devops-question`; the usage texts (`REPAIR_USAGE`, `USAGE` repair line, maintenance usage).
- `apps/runner/src/shifts/supervisor.ts`: `isApprovalAsk`, `SCAN_APPROVAL_REFUSAL`, the scan check in `submitOnce`,
  and `isDevopsQuestion` in the two old places.
- `apps/runner/src/devops/guard.ts`: `maxPositionals: 0` for the two commands, and the loose-word reason in `scanAom`.
- Tests (new): `apps/runner/test/aom-cli-wait.test.ts`, `apps/runner/test/scan-approval-filter.test.ts`; added cases
  in `apps/runner/test/scan-guard.test.ts`, or a new `scan-guard-loose-words.test.ts`.
- No change to apps/server, the database, the UI or packages/shared (under the recommended answer).

## 6. Tests and the acceptance criteria

| AC | Test |
|---|---|
| 1 `repair status --wait 5` waits, returns early | aom-cli-wait: a stubbed `devops.repair.status` RPC answers `running` twice and then `done`, with a fake clock (`ctx.sleep`/`ctx.now`, as in aom-ceo-front-door.test.ts `cli()`). `--wait 5s` and `--wait 5`: exit 0 after 2 sleeps of 5 s (early return). Running forever with `--wait 5s`: "still running", exit 1, and the clock ≥ 5 s and < 15 s. `--wait 0`: one call, no sleep |
| 2 each timed command with `--wait <n>` and `--wait` alone | `repair status`: `--wait` alone is a usage error that names `--wait` and "number". `ceo devops`: `--wait 30` gives up after 30 s; `--wait` alone polls up to 600 s; `--wait 2m` = 120 s. `question` and `consult ask`: the existing tests stay, plus `--wait 1m`. `maintenance benchmark-status R1 --wait 5` sends `wait: 5`; alone it is a usage error |
| 3 `run --wait` unchanged | `run step --name b --wait` sends `run.step` with `wait: true`. `run step --name b -- npm test` sends `wait: false` and `cmd`. The parse test `parseArgs(['--wait','x'],'run')` → `['true']` stays |
| 4 `--wait abc` / `--wait -1` | for repair status, ceo devops, question, consult ask and benchmark-status: exit 1, stderr contains `--wait`, no RPC/report sent |
| 5 loose word | `repair status --id X extra`: exit 1, stderr names `extra` and `repair status`, no RPC. The same for `question --text x extra`, `devops-done --summary s extra`, `run step --name b --wait extra` |
| 6 scan approval refused, logged | scan-approval-filter: harness with the logger injected (`startHarness({}, { log, adapters })`). A ScriptedAdapter posts a `devops_approval` with action `install pwsh` in a scan (`scanKind: 'run_scan'`). The `ctl.post` answer has `accepted: false` and the message says read-only scan. `h.server.received` has no `shift.report` with `devops_approval`. `log.warn` was called with the shift id, the request id and `install pwsh` |
| 7 a scan question goes through | the same harness with action `Question: which folder?` reaches the server (GWP-701's scan-question test covers it too) |
| 8 a non-scan approval goes through | the same approval from a normal DevOps shift (`makeDevopsStart` without a scan) reaches the server as `shift.report` |
| 9 the guard and loose words | `classifyCommand` with `readOnlyScan: true`: `aom devops-done --summary s extra` and `aom devops-question --text q --reason r extra` are refused (`scan_read_only`, the reason contains "loose word"). The same lines without `extra`, and `devops-done --summary-file <scratch>/s.md`, are allowed |
| 10 regression | scan-question, scan-cli-flags, scan-prompt-commands, scan-commands-shared, scan-guard, devops-guard, mock-agent-scan, aom-cli-question, aom-cli-consult, aom-ceo-front-door, aom-cli-test-run: all pass unchanged |

Run the unit tests only, file by file with a hang limit. supervisor.ts pulls in much of the runner suite, and the
ledger records a "vitest related" handoff check that timed out on such a change before. Run the named files and the
full runner suite once.

## 7. Risks

- **Changed `--wait` parsing on question/consult/ceo.** A word after `--wait` that is not a flag is now taken as the
  time. Before, it was a silently ignored loose word, so this only turns hidden mistakes into errors. No documented
  call puts a loose word after `--wait`.
- **`maintenance benchmark-status --wait N` now really waits**, inside one RPC, up to 30 min. Over the IPC socket there
  is no client timeout. The loopback fallback (`fetch`) has a 300 s header limit, so a wait over 5 min on that route
  can fail with a fetch error where before it returned at once. This is rare (the socket is the normal route). It is
  noted, not fixed here.
- **Under the recommended answer**, the card's "5 seconds" reading is met with `--wait 5s`, not `--wait 5` (see 3.5).
- The box check and the new scan check both refuse a boxed scan's approval. The scan check runs first, so the agent
  gets the scan text, not the box text. That is intended and logged.

## 8. Assumptions about unlanded dependencies (GWP-701)

1. guard.ts `SCAN_AOM_FLAGS` keeps an entry per scan command, with a `maxPositionals` field for `devops-done` and
   `devops-question` (6 on the 701 branch). If 701 drops the field or builds the specs elsewhere, set the loose-word
   limit to 0 wherever those two specs are built.
2. The `repair` handler in aom-cli.ts reads the wait flag name as `SCAN_CLI_FLAGS.repair.values.wait` (`'wait'`).
   `waitMsOf` reads `'wait'`; if 701 keeps the shared name, read it from there to stay consistent.
3. GWP-701's `scan-question.test.ts` sends a scan's `devops_approval` question through `submitOnce` to the server. The
   new filter lets questions pass, so that test stays green. If 701 lands a different question format (not
   "Question: ..."), `isDevopsQuestion` is still the single test, and the filter follows it.
4. `isDevopsQuestion` stays exported from `@aom/shared` with the `/^\s*question:/i` rule. If 701 moves it, import it
   from its new place; never copy the regex.
5. GWP-701's guard tests match unknown-flag refusals by ``/`aom devops-question --(question|message)`/``. The new
   loose-word reason applies only to loose words, so those tests stay as they are.

## 9. Follow-ups (not in this card)

- A per-verb arity table so that every `aom` command refuses unknown loose words (R1.4 in full).
- `benchmark-status --wait` over the loopback fallback: a long wait needs a poll loop like `repair status`.
