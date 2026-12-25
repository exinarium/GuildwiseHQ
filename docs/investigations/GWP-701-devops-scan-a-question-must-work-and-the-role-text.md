# GWP-701: a DevOps scan can ask a question, and its prompt names no command a scan cannot use

## The question

1. A read-only scan cannot ask a question. The scan guard allows `aom devops-question` only with `--question` / `--message`,
   but the CLI reads `--text` and `--reason`. How do the guard and the CLI read the flags from one declaration, so they
   cannot drift again? Do the other scan commands have the same kind of mismatch?
2. The built-in DevOps role text names commands a scan cannot use, in numbered paragraphs that `dropSections` cannot
   remove. How do we restructure it so a scan drops them, while every other DevOps request keeps the full text?

Builds on GWP-693 (merged; `docs/investigations/GWP-693-devops-scan-the-instructions-name-only-what-a-read.md`).

## Findings

### 1. Guard and CLI flags, command by command

The CLI has no flag declarations. `parseArgs` (`apps/runner/src/aom/aom-cli.ts:194`) puts every `--x` into a map and
each handler reads the keys it needs (`one`, `many`, `has`, `textFlag`). It **ignores** unknown flags and never rejects
them. The guard (`apps/runner/src/devops/guard.ts:5030` `SCAN_AOM_FLAGS`, `:5046` `AOM_SPECS`, `:5051`
`SCAN_REPAIR_SPEC`) uses a strict per-flag whitelist. Comparison:

| Scan command | Guard allows | CLI reads (handler) | Mismatch |
|---|---|---|---|
| `setup propose` | values `area`, `file` | `file`, `area` (`:2277`) | none |
| `deploy probe` | switches `local`, `ssh-hosts`; values `target`, `compose-file`, `dir`, `url` | also `host` (`:2213`) | none. The guard leaves out `--host` on purpose (comment at `:5034`) |
| `deploy status` | values `project`, `run` | `env`, `project`, `commit`, `target`, `reason`, `run` (shared with run/trial, `:2231`) | none (subset) |
| `devops-done` | values `summary`, **`message`**, **`note`**, `summary-file`, `commands-file`, `command` | `summary`, `summary-file` (via `textFlag`), `commands-file`, `command` (`:3138`) | **`--message` and `--note` are not CLI flags**: the guard lets them through and the CLI ignores them |
| `devops-question` | values **`question`**, **`message`** | `text`, `reason` (`:2981`, both required) | **the bug**: the guard refuses the real form, and the CLI fails on the form the guard allows (usage error) |
| `repair` (own parser) | switch `dry-run`; values `to`, `path`, `lock`, `ref`, `id`, `shift`, `check` | also `online`, `wait` (`repairParamsOf` `:96`, `:3573`) | none (subset) |

`maxPositionals: 6` on `devops-done` / `devops-question` does not match any CLI meaning either: the handlers ignore
positionals. That is not a flag, and requirement 4 says only the flag sets change, so it stays as it is (see Risks).

`--question/--message` and `--summary/--message/--note` date from the first scan whitelist (48eeff7d8). They were
guesses at the time and never matched the CLI.

### 2. How a question travels and arrives

`aom devops-question` posts `outcome('devops_approval', 'Question: <text>', { action: 'Question: <text>', reason,
commands: [] })` to the IPC **report** path (`report()`, `aom-cli.ts:502`). That path is not the RPC path, so the scan RPC
allowlist (`SCAN_RPC_ALLOWED`) does not apply. The supervisor's report filter (`supervisor.ts:8803`) only refuses a
non-question approval in the box. A scan runs in neither the box nor outside mode (route `scan`, `devopsMode`
undefined), so a question passes. The server takes it as a question (`apps/server/src/commands/devops.ts:1694`,
`isDevopsQuestion`), sends it up the escalation chain and resumes the request with the answer. When the scan resumes,
`renderDevopsPrompt` shows `## Answer to your question` (`packages/shared/src/prompt/devops.ts:577`). The guard is the
only thing in the way.

### 3. What a scan's full prompt is made of

- `shiftTexts` (`apps/runner/src/devops/requests.ts:150`) = `renderDevopsInstructions` (who you are, **role text**, core
  rules, standing orders, `# What a scan may run`, `# How to report` filtered to `DEVOPS_SCAN_OUTCOMES`, close-file form,
  `# Boundaries`) passed through `dropSections(…, roleSectionsToDrop(roleKey, kind, …))`, plus `renderDevopsPrompt`
  (request, `renderScanSection`, `## Your job in this shift`).
- The supervisor appends (`supervisor.ts:3213-3234`): `devopsBoxNote` only when `devopsMode === 'box'`, `scanBoxNote`
  for a scan in the inner box (opencode), and the maintenance, recheck and outside notes only in box or outside mode.
  **A scan gets `scanBoxNote` (opencode) or nothing.** `scanBoxNote` names no `aom` command. The box and outside notes
  name `aom devops-comment` / `devops-approval` / `devops-outside`, but a scan never gets them, so the trap the planner
  raised does not apply (the prompt test includes `scanBoxNote` to prove it).
- After GWP-693 the renderer-owned scan text names only `setup propose`, `deploy probe`, `deploy status` and
  `devops-done`. What is left is the **role text** (`packages/shared/src/roles/builtin.ts:227`):

| Passage | Commands named | Allowed in a scan? |
|---|---|---|
| para 3 | `aom devops-approval`, `aom devops-question` | approval no; question yes after this card |
| para 4 | `aom repo create` | no |
| para 4a | `aom git status`, `aom git connect` (and `aom-runner git-connect`, which is not an `aom` verb) | no |
| para 4b | `aom card show/comment/update` | no |
| para 5 | `aom devops-done` | yes |
| `## Repository hygiene` | `aom hygiene run` | no |
| `## Running a project` | `aom run …`, `aom devops-question`, `aom devops-done` | `aom run` no |

`roleSectionsToDrop` (`packages/shared/src/prompt/lean.ts:61`) returns `[]` for every role except `ba`.
`lean.test.ts:100` pins `roleSectionsToDrop('devops','devops')` to `[]`.

### 4. Built-in role versions

`apps/server/src/catalogue/boot.ts:54` registers a built-in role once per `(key, version)`, and agents only follow a
newer version. **A change to `DEVOPS_INSTRUCTIONS` without bumping `version: 10` never reaches a running server.**
`packages/shared/test/builtin-version-snapshot.test.ts` enforces the bump (hash per version; update with
`UPDATE_BUILTIN_SNAPSHOT=1`).

## Options

### A. Where the shared flag declaration lives

| Option | For | Against |
|---|---|---|
| A1. Copy the CLI flags into `SCAN_AOM_FLAGS` by hand | Smallest | Forbidden by requirement 2. This is how the bug happened |
| A2. Make the CLI reject unknown flags for the scan commands | The CLI really "knows" its flags | Changes CLI behaviour (`--text x --reason y --foo z` works today). Forbidden by the constraints |
| A3. Test-only: record which keys the handlers read (spy on `p.flags`) | No product change for the other commands | `parseArgs` is internal to `runAom`, so it needs a hook. It still leaves `devops-question` without a shared declaration (AC3) |
| **A4. New leaf module `packages/shared/src/devops/cli-flags.ts` with `SCAN_CLI_FLAGS`**: per scan command, the switches and value flags the CLI reads, as `{ meaning: 'flag-name' }` maps. The CLI handlers of these commands read their flag names from it, the guard builds its `FlagSpec`s from it (all, or a typed subset), and `DEVOPS_SCAN_COMMANDS`' usage line for `devops-question` is generated from it | One source for the CLI, the guard and the scan text. A rename changes the CLI and the guard at runtime, and a removed name fails typecheck in the handler. Shared is already imported by both (`guard.ts:23`, the CLI's `@aom/shared` imports) | Small edits in five CLI handlers |

**Recommended: A4.** It lives in shared, not `apps/runner/src/aom`, because `scan.ts` (shared) must build the
`devops-question` usage line from it, and shared cannot import the runner.

### B. Should a scan be offered `devops-question`?

| Option | For | Against |
|---|---|---|
| B1. Allowed by the guard but not offered (today's stance) | Scans stay one-shot | The card's goal ("a question must work") is unreachable in practice: the agent is never told. The role text's question passage would still have to go |
| **B2. Offer it** in `# What a scan may run`, with a `what` that limits it to questions the scan cannot go on without; questions about the proposal itself stay in the proposal's `questions` | Matches the card title and the role text's own question passage | A scan can now park on an answer. It resumes with `## Answer to your question` (already rendered) |

**Recommended: B2.** One trap: `DEVOPS_SCAN_OUTCOMES` is "the outcomes of offered commands". If the `devops-question`
entry keeps `outcome: DEVOPS_OUTCOME_APPROVAL`, offering it would add `devops_approval` to `# How to report`, rendered
as `aom devops-approval …`. That is refused in a scan and breaks the GWP-693 tests. So the entry gets a separate key
(`asks: DEVOPS_OUTCOME_APPROVAL`) that `DEVOPS_SCAN_OUTCOMES` does not read: it stays `['devops_done']`.

### C. How the scan drops the role passages

| Option | For | Against |
|---|---|---|
| C1. A scan-only replacement role text | Nothing refused | Drops the organisation's role definition for one shift kind |
| **C2. Move every passage that names a refused command under its own `##` heading (sentences moved verbatim), and drop those headings for a scan via `roleSectionsToDrop(…, { readOnlyScan })`** | The card's requirement. Non-scan text keeps every sentence | Role version bump, snapshot updates |

**Recommended: C2.** Key the scan case on `kind === 'devops' && opts.readOnlyScan`, **not** on `roleKey === 'devops'`.
A scan is always a DevOps shift, whatever key the organisation's DevOps role has.

## Design

### 1. `packages/shared/src/devops/cli-flags.ts` (new, no imports)

```ts
/**
 * The flags the `aom` CLI reads for the commands a read-only DevOps scan may run (GWP-701). The CLI handlers take their
 * flag names from here and the runner's scan guard allows these or a subset, so the guard can never allow a flag the
 * CLI does not read, nor refuse one it needs. Keys: what the handler means; values: the flag name on the command line.
 */
export const SCAN_CLI_FLAGS = {
  'setup propose': { switches: {}, values: { area: 'area', file: 'file' } },
  'deploy probe': {
    switches: { local: 'local', sshHosts: 'ssh-hosts' },
    values: { host: 'host', target: 'target', composeFile: 'compose-file', dir: 'dir', url: 'url' },
  },
  // the run/trial/status branch of `aom deploy` reads these (only `status` is a scan command)
  'deploy status': {
    switches: {},
    values: { env: 'env', project: 'project', commit: 'commit', target: 'target', reason: 'reason', run: 'run' },
  },
  'devops-done': {
    switches: {},
    values: { summary: 'summary', summaryFile: 'summary-file', commandsFile: 'commands-file', command: 'command' },
  },
  'devops-question': { switches: {}, values: { text: 'text', reason: 'reason' } },
  repair: {
    switches: { dryRun: 'dry-run', online: 'online' },
    values: { to: 'to', path: 'path', lock: 'lock', ref: 'ref', id: 'id', shift: 'shift', check: 'check', wait: 'wait' },
  },
} as const;

export type ScanCliCommand = keyof typeof SCAN_CLI_FLAGS;
type Names<C extends ScanCliCommand> =
  | (typeof SCAN_CLI_FLAGS)[C]['switches'][keyof (typeof SCAN_CLI_FLAGS)[C]['switches']]
  | (typeof SCAN_CLI_FLAGS)[C]['values'][keyof (typeof SCAN_CLI_FLAGS)[C]['values']];
export type ScanCliFlag<C extends ScanCliCommand> = Names<C>;

/** Every flag name the CLI reads for `c`. */
export const scanCliFlagNames = <C extends ScanCliCommand>(c: C): { switches: string[]; values: string[] } => ({
  switches: Object.values(SCAN_CLI_FLAGS[c].switches),
  values: Object.values(SCAN_CLI_FLAGS[c].values),
});
```

Export from `packages/shared/src/index.ts` next to `./devops/scan.ts`. The exact type helpers are the builder's call.
What matters: a subset picked by the guard is typed to the declared names, so a name that is not declared fails
typecheck.

The `repair` command name is the CLI's verb, `DEVOPS_SCAN_COMMANDS`' name and the guard's branch at once. Consider
typing `SCAN_CLI_FLAGS` as `satisfies Record<DevopsScanCommandName, …>` (import the type only, from `./scan.ts`) so a new
scan command must declare its flags.

### 2. `packages/shared/src/devops/scan.ts`

- The `devops-question` entry becomes offered, with usage built from the declaration:
  ```ts
  const Q = SCAN_CLI_FLAGS['devops-question'].values;
  { command: 'devops-question', asks: DEVOPS_OUTCOME_APPROVAL,
    usage: `aom devops-question --${Q.text} "<the question>" --${Q.reason} "<what you checked, the options>"`,
    what: 'only when the scan cannot go on without an answer (for example which of two folders is the app); it ends this shift and the scan resumes with the answer. Questions about the proposal itself go in its `questions`' }
  ```
  (wording is the builder's; keep `asks`, not `outcome`.)
- Replace the comment "Allowed by the guard but not offered: its guard flags … do not match the CLI" with one saying
  the flags come from `SCAN_CLI_FLAGS`, and that `asks` is not a scan outcome (the How-to-report lists only
  `devops_done`; a question reports through `devops_approval` with a "Question:" action).
- Update the module doc comment ("The flags each one accepts stay with the guard's parser") to point at `cli-flags.ts`.
- `DEVOPS_SCAN_OUTCOMES` stays `['devops_done']` (it reads only `outcome`). `DEVOPS_SCAN_RPC` stays the same.

### 3. `packages/shared/src/prompt/devops.ts` `renderScanAccess`

The closing sentence says "its other commands (approvals, questions, installs, …) do not work in a scan". Drop
"questions" from that list: a scan can now ask. Nothing else changes (the offered list is generated).

### 4. `apps/runner/src/devops/guard.ts`

```ts
const F = SCAN_CLI_FLAGS;
const SCAN_AOM_FLAGS: Record<Exclude<DevopsScanCommandName, 'repair'>, FlagSpec> = {
  'setup propose': { valueLongs: Object.values(F['setup propose'].values), maxPositionals: 0 },
  'deploy probe': {
    longs: Object.values(F['deploy probe'].switches),
    // `--target <name>` probes that deploy target's OWN host; an arbitrary `--host` (any alias in ~/.ssh/config) is not offered
    valueLongs: pick('deploy probe', ['target', 'compose-file', 'dir', 'url']),
    maxPositionals: 0,
  },
  'deploy status': { valueLongs: pick('deploy status', ['project', 'run']), maxPositionals: 0 },
  'devops-done': { valueLongs: Object.values(F['devops-done'].values), maxPositionals: 6 },
  'devops-question': { valueLongs: Object.values(F['devops-question'].values), maxPositionals: 6 },
};
const SCAN_REPAIR_SPEC: FlagSpec = {
  longs: pick('repair', ['dry-run']),
  valueLongs: pick('repair', ['to', 'path', 'lock', 'ref', 'id', 'shift', 'check']),
  maxPositionals: 0,
};
```

`pick(c, names: ScanCliFlag<c>[])` returns `names` (typed). Effect on behaviour:
- `devops-question`: `--text`, `--reason` allowed; `--question`, `--message` now refused (`scan_read_only`, same
  message shape `` `aom devops-question --question` ``).
- `devops-done`: `--message`, `--note` now refused. The CLI never read them, so a scan that used them lost the text
  without notice. This is requirement 3's "fix on the guard side". Say so in the handoff/thread.
- Everything else is the same set as today. The refusal texts, the secret-path checks, the `--summary-file` /
  `--commands-file` scratch-folder check, `scanAom`'s signature and every existing export stay unchanged.
- **Add one export** for the consistency test, read-only:
  `export const SCAN_AOM_SPECS: ReadonlyArray<{ path: readonly string[]; spec: FlagSpec }> = [...AOM_SPECS, { path: ['repair'], spec: SCAN_REPAIR_SPEC }]`
  (or a function). Also export the `FlagSpec` type if it is not exported already. Additive only.

### 5. `apps/runner/src/aom/aom-cli.ts`

Read the flag names of the scan commands from `SCAN_CLI_FLAGS` (import from `@aom/shared`):
- `'devops-question'` (`:2981`): `const Q = SCAN_CLI_FLAGS['devops-question'].values; one(p, Q.text)`,
  `one(p, Q.reason)`, and the usage error built from `Q`. **Same behaviour, same output** for the same argv (the
  existing `aom-cli.test.ts:489` test must pass unchanged).
- `setup` (`:2277`), `deploy` probe and run/trial/status branches (`:2211`), `'devops-done'` (`:3138`:
  `textFlag(ctx, p, D.summary, true)`, `one(p, D.commandsFile)`, `many(p, D.command)`), `repairParamsOf` (`:96`) and
  the `repair` handler's `id` / `wait` / `dry-run` reads: use the declared names instead of string literals. Pure
  renames, no behaviour change.
- `textFlag` derives `${key}-file` itself. Keep the declaration's `summaryFile: 'summary-file'` and add a one-line
  test assert that `D.summaryFile === \`${D.summary}-file\``.
- Help line `:4096` (`devops-question --text "<q>" --reason "<r>"`): build it from `Q` too, if it is not a plain
  template literal that is awkward to change. Optional.

### 6. `packages/shared/src/roles/builtin.ts` (DevOps instructions; `version: 10` → `11`)

Move whole sentences **verbatim** (only the list markers change). New layout:

```
<intro paragraph>

<"You run directly on the workstation…" paragraph>

1. Read the request and the workstation's granted access (installs, Docker, sudo, writable paths).
2. Check the current state first; do the least that satisfies the request.
3. When done, log every command that changed the machine with `aom devops-done`; that record is the audit trail.

## Asking for approval
Anything destructive, or anything outside the granted access, is not yours to run even though nothing technically stops you: stop and ask with `aom devops-approval`. After the manager approves, the request resumes with the approval attached. When the prompt says the project does not require the owner's approval for merges, resolve merge conflicts … ; still ask for anything destructive (…) or outside your access.

## Asking a question
A plain question (which branch, which option, what is missing) is not an approval: ask it with `aom devops-question --text "<the question>" --reason "<what you checked and the options>"`; it goes through the normal chain of people and agents, and the request resumes with the answer.

## Git, vaults and new repositories
You may fetch, pull and push with the user's git credentials (…). A new repository is still not yours to create, … `aom repo create …` … Do not try `gh repo create` or any other host tool yourself.
The runner syncs the vaults automatically every few minutes. When a sync fails (…) or you are asked to, sort it out yourself.

## Connecting to a git host
<para 4a, verbatim without "4a. ">

## A request filed for a card
<para 4b, verbatim without "4b. "; it starts "A request filed for a card (the prompt has a Card section): …">

## Repository hygiene      (unchanged)
## Running a project       (unchanged)
```

Notes:
- The vault-sync paragraph moves into the git section. It names no command, but "sort it out yourself" (push) is
  wrong guidance for a scan, and it is about git credentials. The meaning does not change for non-scan requests.
- The question section **stays** in a scan (`devops-question` is now allowed). It names only allowed commands.
- Bump `version: 10` → `11` (otherwise servers keep v10, see finding 4). Regenerate
  `packages/shared/test/fixtures/builtin-definitions.snapshot.json` with `UPDATE_BUILTIN_SNAPSHOT=1`.

### 7. `packages/shared/src/prompt/lean.ts`

```ts
/** The DevOps role's passages for commands a read-only scan cannot use (approvals, git, repositories, the card, hygiene, run). */
export const DEVOPS_SCAN_DROP = [
  'Asking for approval',
  'Git, vaults and new repositories',
  'Connecting to a git host',
  'A request filed for a card',
  'Repository hygiene',
  'Running a project',
] as const;

export function roleSectionsToDrop(roleKey, kind, opts: { batchIntake?: boolean; readOnlyScan?: boolean } = {}) {
  // a read-only scan is always a DevOps shift, whatever the organisation calls its DevOps role
  if (kind === 'devops' && opts.readOnlyScan) return [...DEVOPS_SCAN_DROP];
  if (roleKey !== 'ba') return [];
  …unchanged
}
```

Update the doc comment ("Only the BA's long role text is trimmed").

### 8. `apps/runner/src/devops/requests.ts` `shiftTexts`

```ts
roleSectionsToDrop(brief.role.key, msg.kind, {
  batchIntake: !!baTaskOf(msg)?.batch,
  readOnlyScan: isReadOnlyScan(msg),
}),
```

Update the comment above it. Nothing else changes. `dropSections` runs on the whole instructions file, so the
headings are only dropped under `# Role instructions` as long as no other `##` heading in a scan's instructions
starts with one of these titles (see Risks).

## Tests

All unit tests. Run `pnpm --filter @aom/shared typecheck`, `pnpm --filter @aom/runner typecheck`, `pnpm lint`, the full
`packages/shared` vitest suite and the runner suites named in step 6, in the foreground with a timeout.

1. **Scan asks a question and it arrives** (AC1). New `apps/runner/test/scan-question.test.ts`:
   - Guard: `classifyCommand('aom devops-question --text "which folder is the app?" --reason "A) web B) site"', scanCfg,
     SCRATCH)` is `allowed` (`scanCfg` as in `scan-commands-shared.test.ts`, `readOnlyScan: true`).
   - CLI and arrival: start an `IpcServer` with a `report` handler, as `aom-cli.test.ts` `setup()` does, and run
     `runAom(['devops-question', '--text', …, '--reason', …], ctx)`. It returns 0 and the recorded report is
     `outcomeId: 'devops_approval'`, `isDevopsQuestion(report.data.action) === true`, `reason` kept.
   - Better (if the harness allows it without much work): the same through a real scan shift. Use
     `scan-ipc.test.ts`' `ScriptedAdapter` + `startHarness` + `makeDevopsStart({ … scanKind: 'run_scan' })`, post that
     report to `/v1/report` from the scripted agent, and assert the fake server receives a `devops_approval` report
     with a "Question:" action (shows that the supervisor's report filter passes a scan's question).
   - Negative (AC2): `--question "…"` and `--message "…"` (with and without `--reason`) are `refused`, rule
     `scan_read_only`.
2. **Every scan spec matches the CLI** (AC3, AC4). New `apps/runner/test/scan-cli-flags.test.ts`:
   - For each entry of `SCAN_AOM_SPECS` (guard export): `SCAN_CLI_FLAGS[path.join(' ')]` exists. The command exists in
     the CLI: `runAom([...path], ctxWithoutIpc)` does **not** print `is not available in this version`. Every
     `spec.longs` entry is a declared switch and every `spec.valueLongs` entry is a declared value flag. A switch
     declared as a value (or the other way round) fails.
   - Every switch in `SCAN_CLI_FLAGS` is in the CLI's `BOOLEAN_FLAGS`, or `parseArgs` treats it as a switch: assert
     `parseArgs(['--x'], verb).flags.get('x')` is `['true']` (catches a guard switch the CLI would parse as a value).
   - `SCAN_AOM_SPECS` for `devops-question` equals `Object.values(SCAN_CLI_FLAGS['devops-question'].values)` (the "same
     declaration" AC).
   - Every `--flag` in each offered `usage` of `DEVOPS_SCAN_COMMANDS` is allowed by the guard's spec for that command.
     Simplest check: run each usage line, with placeholders replaced by plain words, through `classifyCommand`.
   - Update `apps/runner/test/scan-commands-shared.test.ts` `EXAMPLES['devops-question']` to
     `aom devops-question --text "which service is the app" --reason "A) web B) api"` (it uses `--question` today and
     would now fail).
3. **The full scan prompt names no refused command** (AC5). New `apps/runner/test/scan-prompt-commands.test.ts`
   (runner side, because the "refused" set comes from the guard):
   - Build `ShiftStartMsg`s for a `run_scan` and a `deploy_scan` (reuse `makeDevopsStart` / the GWP-693 fixtures) with
     the **built-in DevOps role** (`getBuiltinRole('devops')`) in `brief.role`, and devops outcomes =
     `devopsBriefOutcomes()`. Text = `shiftTexts(msg, brief)` instructions + prompt + `scanBoxNote('/tmp/x')`.
   - Collect every `/\baom ([a-z][a-z-]*)(?: ([a-z][a-z-]*))?/g` mention. A mention passes when the guard (scan cfg)
     allows `aom w1 w2` or `aom w1`. Assert every mention passes. This is derived from the guard, with no copied list.
   - Explicitly: the text has no `aom devops-approval`, `aom repo create`, `aom hygiene run`, `aom git connect`,
     `aom card comment`, `aom run`. Also assert `classifyCommand` refuses each of these, so the explicit list is itself
     checked against the guard.
   - Positive: the text has `aom devops-question --text`, and the `## Asking a question` heading is kept.
4. **Non-scan keeps everything** (AC6). `packages/shared`:
   - Re-run `devops-instructions-snapshot.test.ts` with `-u` **only for `builtin-role.md`**, and review the diff: only
     the moved sentences, the new `##` headings and the list renumbering (5 → 3) may change. The other six snapshots
     must not change.
   - New test in `packages/shared/test/devops-role-sections.test.ts`: before you edit `builtin.ts`, save the v10
     `DEVOPS_INSTRUCTIONS` once as `packages/shared/test/fixtures/devops-role-v10.md` (a baseline, not a second rule
     list). Split it into sentences (strip `^\d+[a-z]?\. ` list markers, split on `(?<=[.;:])\s+` or by line) and
     assert that every sentence appears in the v11 text. With `roleSectionsToDrop('devops', 'devops')` (no scan),
     `dropSections` returns the role text unchanged. With `{ readOnlyScan: true }` it removes exactly the six
     sections and keeps the intro, the numbered list and `## Asking a question`.
   - `lean.test.ts:100` keeps passing; add a case: `roleSectionsToDrop('devops', 'devops', { readOnlyScan: true })`
     equals `DEVOPS_SCAN_DROP`; `roleSectionsToDrop('my-devops', 'devops', { readOnlyScan: true })` too;
     `roleSectionsToDrop('ba', 'card', { readOnlyScan: true })` is unchanged (it is not a devops kind).
   - `builtin-version-snapshot.test.ts`: regenerate the fixture for `role/devops/11`.
   - `devops-scan-instructions.test.ts` (GWP-693): its "role text cut out" checks still pass. It may now also check
     the full text with the built-in role after `dropSections`. `expect(DEVOPS_SCAN_OUTCOMES).toEqual(['devops_done'])`
     must still hold (see option B).
5. Existing suites that must stay green (AC7): `apps/runner/test/devops-guard*.test.ts`, `scan-guard.test.ts`,
   `scan-commands-shared.test.ts` (after the EXAMPLES update), `scan-ipc.test.ts`, `mock-agent-scan.test.ts`,
   `aom-cli.test.ts`, `aom-cli-deploy.test.ts`, `codex-devops-guard-real.test.ts` (if it runs locally), the
   `devops-card-fence` / `devops-app-ops` / `card22-texts` tests, and the full `packages/shared` suite.
   `scan-sandbox-real.test.ts` and other `*-real` tests may need a real box: leave them to the tester if they cannot run
   in the sandbox, and say so in the handoff.

No E2E spec references these flags or the role text (`e2e/` searched): no E2E change.

## Acceptance criteria mapping

| AC | Design | Test |
|---|---|---|
| Scan runs `aom devops-question --text … --reason …`: guard allows, CLI accepts, the question arrives | 1, 4, 5 | 1 |
| `--question` / `--message` refused in a scan | 4 | 1 (negative) |
| `devops-question` flags in `AOM_SPECS` come from the CLI's declaration | 1, 4, 5 | 2 (equality and typed `pick`) |
| Every `AOM_SPECS` entry: the command exists in the CLI, its flags are CLI flags; drift fails | 1, 4 (`SCAN_AOM_SPECS` export) | 2 |
| The full scan prompt names no command the guard refuses (incl. devops-approval, repo create, hygiene run) | 2, 3, 6, 7, 8 | 3 |
| Non-scan role text keeps all previous instructions | 6 (verbatim moves) | 4 (snapshot + v10 sentence baseline) |
| Existing guard and shared prompt tests pass | all | 5 |

## Risks

- **Role version**: forgetting the bump means production never sees the new headings (finding 4). The snapshot test
  catches it.
- **Organisation copies of the DevOps role** (custom versions made from v10) have no `##` headings. A scan with such a
  role still names those commands; the guard refuses them anyway. Not fixable from here; a follow-up could add a note.
- **Heading prefix collisions**: `dropSections` runs over the whole instructions file. A binding or context standing
  order whose `##` title starts with e.g. "Repository hygiene" would also drop in a scan. That is the same pre-existing
  mechanism the BA uses. The chosen titles are specific; keep them so.
- **`devops-done --message/--note` now refused in a scan**: correct (the CLI ignored them), but it is a narrowing.
  Mention it in the handoff and on the card thread.
- **`maxPositionals: 6`** on devops-done / devops-question is left as it is (requirement 4). The CLI ignores
  positionals. Tightening it to 0 is a separate decision (backlog).
- **Scans can now park on a question.** The server already handles a question on any DevOps request (`devops.ts:1694`)
  and the resume prompt renders the answer. The `what` text keeps proposal questions in the proposal.
- **Conflicts**: `guard.ts` is edited by GWP-683, GWP-692, GWP-706 and GWP-665 (same group). This change only touches
  `SCAN_AOM_FLAGS` / `SCAN_REPAIR_SPEC` / one new export near `scanAom`. Merge main before handing off.
- **A scan with a card or broker clones**: `renderDevopsPrompt`'s `## Card` (`aom card show` in a clipped field note) and
  `renderBrokerClones` (`aom git fetch|push`) would name refused commands, and `dropSections` does not touch the prompt.
  A scan is filed from the project's setup screen, not for a card. I did not check whether broker clones are passed
  to a scan. The builder checks the scan route in `supervisor.ts` once. If a scan can get them, it reports that on the
  thread (backlog), and the fixtures match the real case.

## Follow-ups (backlog suggestions)

- Runner report filter: refuse a non-question `devops_approval` from a read-only scan (as the box does at
  `supervisor.ts:8803`). Defence in depth now that scans report through that outcome.
- Scan guard: `maxPositionals` of `devops-done` / `devops-question` to 0 (the CLI takes none).
