# GWP-693: DevOps scan instructions name only what a read-only scan may do

Design report. Base: `development` at 2bf3e0165 (GWP-676 is merged; `aom card facts` shows every dependency merged).

## The question

A read-only scan ("Scan with DevOps", `scanKind` `run_scan` / `deploy_scan`) gets the instructions file of an ordinary
DevOps request from `renderDevopsInstructions` (`packages/shared/src/prompt/devops.ts`). That file names commands
and outcomes the scan can never use, so the agent spends turns on refusals. What should the scan get instead, and where
does the one list of "what a scan may run" live so that the renderer, the enforcement and the tests read the same thing?

## Findings

### 1. What the scan gets today (renderer-owned text)

`renderDevopsInstructions(brief, devops)` has no scan branch. For a scan it renders, besides who-you-are, role text,
core rules and standing orders:

| Section | Refused verbs / outcomes it names |
|---|---|
| `# Granted access` (lines 193-204) | `aom devops-approval`, `aom toolchain add/list/remove`, `aom repo create`, `aom git fetch/push`, `aom git status`, `aom git connect` (plus install/Docker/path switches that do not apply) |
| `# Repair actions` (only with `card.worktreePath` or `repair`) | `aom repair <action>` without `--dry-run` |
| `DEVOPS_RECHECK_RULE` | `aom devops-outside`, `aom devops-approval` |
| `# How to report` | every `brief.shift.outcomes` entry: the server always sends `devopsBriefOutcomes()` = `devops_done`, `devops_approval`, `devops_not_needed` (`apps/server/src/runner-gateway/brief.ts:1773`), so `aom devops-approval ...` and `aom devops-not-needed ...` are listed |
| `# The card of this request` (only with a card) | `aom card show/comment/update` |
| `# Boundaries` | `DEVOPS_CARD_BOUNDARY` (`aom devops install`), "ask with `aom devops-approval`" |

The prompt side (`renderScanSection`, `renderDevopsPrompt` "Your job") already names only allowed commands; it does not
change.

### 2. What enforces a scan today (no shared definition exists)

There is no shared list after GWP-676. The facts are spread over three places:

- **Shell guard** `apps/runner/src/devops/guard.ts`: `scanAom` (line 4532) allows `aom repair` through `scanRepair`
  (`list`, or any action with `--dry-run`) and otherwise only the paths in the local `AOM_SPECS` (line 4488):
  `setup propose`, `deploy probe`, `deploy status`, `devops-done`, `devops-question`. Each has a guard-local `FlagSpec`.
  Every other `aom` line is refused (`scan_read_only`). This covers both runtimes: the Claude Code hook and the
  opencode inner box guard shell both call `scanVerdict`.
- **IPC allowlist** `apps/runner/src/devops/requests.ts:97` `SCAN_RPC_ALLOWED` = `setup.propose`, `deploy.probe`,
  `deploy.status`, `devops.audit` (the hook's own audit). Its doc comment already says "the same set the guard's
  `AOM_SPECS` lets its shell run", but nothing ties the two.
- **Server** `apps/server/src/commands/devops.ts:678` `notNeededRefusal`: a `devops_not_needed` report is refused for
  `run_scan` / `deploy_scan`. `devops_approval` is not refused by the server for a scan; the scan can only not *send* it,
  because `aom devops-approval` is not in `AOM_SPECS`.

So the outcomes a scan can actually report = the outcomes of the `aom` commands the shell guard lets through:
`devops-done` → `devops_done`. (`devops-question` also reports `devops_approval`, see finding 3.)

`isReadOnlyScan` (`requests.ts:89`) decides the scan case: `msg.kind === 'devops' && !!(devops.scan || devops.scanKind)`.

### 3. A pre-existing mismatch (not fixed here)

`AOM_SPECS` allows `aom devops-question` only with `--question` / `--message`, but the CLI
(`apps/runner/src/aom/aom-cli.ts:2924`) requires `--text` and `--reason`. A real `aom devops-question --text ... --reason ...`
is therefore refused in a scan, and `--question` is a CLI usage error. The verb is effectively unusable in a scan. The
card forbids changing enforcement, so this design keeps the entry as it is, does **not** offer it in the scan
instructions, and files a backlog follow-up.

### 4. The role text

`brief.role.instructions` (the built-in DevOps role, `packages/shared/src/roles/builtin.ts:227`) names
`aom devops-approval`, `aom devops-question`, `aom repo create`, `aom git status/connect`, `aom hygiene run`, `aom run ...`.
It is the organisation's role definition (versioned, can be customised) and sits in numbered paragraphs, not `##`
sections, so `dropSections` cannot trim it. This card does not rewrite the role text (see options).

## Options

### Where the shared definition lives

| Option | For | Against |
|---|---|---|
| A. Keep the list in the guard; the test copies it | No shared change | Fails requirement 3 and the AC "no copied list" |
| B. New `packages/shared/src/devops/scan.ts` with the scan's `aom` commands (name, rpc, outcome, usage); guard keeps its `FlagSpec`s keyed by the shared names (typed `Record`, so a missing or extra key is a type error); `SCAN_RPC_ALLOWED` and the scan outcomes are derived from it | One source; same pattern as `PLATFORM_DEVOPS_GUARD` (GWP-596: one shared list read by server and instructions); flags stay with the parser that owns them | Small edit in guard.ts (overlap with GWP-692/683/671/665/654 is a few lines around `AOM_SPECS`) |
| C. Move the `FlagSpec`s into shared as well | Usage strings could be generated from flags | Moves guard internals into shared; larger diff in a hot file; no gain for this card |

**Recommended: B.**

### What the scan does with the role text

| Option | For | Against |
|---|---|---|
| 1. Keep the role text, add one sentence in the scan section that the role's other commands do not work in a scan | Smallest change; the owner's role text stays; the renderer-owned text names only allowed verbs | The role paragraphs still name refused verbs |
| 2. Replace the role text for scans by a fixed scan role text | Text names nothing refused | Drops the organisation's role definition for one shift kind; larger behaviour change than the card asks |
| 3. Restructure the DevOps role into `##` sections and drop them for scans via `roleSectionsToDrop` | Clean long-term | Changes the role text of every DevOps shift: violates "non-scan instructions byte-for-byte the same" |

**Recommended: 1** for this card; 3 goes to the backlog as a follow-up. The AC test therefore asserts the whole text with
a neutral fixture role (as `m3.test.ts` does) and, with the real built-in DevOps role, everything outside
`# Role instructions`.

## Design

### 1. `packages/shared/src/devops/scan.ts` (new)

```ts
import { DEVOPS_OUTCOME_APPROVAL, DEVOPS_OUTCOME_DONE, type DevopsShift } from './index.ts';

/**
 * The `aom` commands a read-only scan may run (GWP-693). One definition, read by the runner's scan guard (`scanAom`:
 * a command not here is refused), the runner's scan IPC allowlist (`rpc`) and the scan instructions (`usage`: only
 * these are offered). The flags each one accepts stay with the guard's parser.
 */
export const DEVOPS_SCAN_COMMANDS = [
  { command: 'setup propose', rpc: 'setup.propose', usage: 'aom setup propose --area run|deploy --file <path>',
    what: 'submit the proposal (a JSON file in your scratch directory); fix and submit again when it is refused' },
  { command: 'deploy probe', rpc: 'deploy.probe',
    usage: 'aom deploy probe --local | --ssh-hosts | --target <deploy target name> --dir <folder>',
    what: 'fixed read-only probes of Docker on this computer or of a server of this project' },
  { command: 'deploy status', rpc: 'deploy.status', usage: 'aom deploy status [--project <KEY>] [--run <id>]',
    what: "the project's deploys, read-only" },
  { command: 'devops-done', outcome: DEVOPS_OUTCOME_DONE, usage: 'aom devops-done', what: 'end the request (see How to report)' },
  // allowed by the guard, not offered: its guard flags (--question/--message) do not match the CLI (--text/--reason)
  { command: 'devops-question', outcome: DEVOPS_OUTCOME_APPROVAL },
  // allowed by the guard only as `list` or with --dry-run (`scanRepair`); not offered
  { command: 'repair' },
] as const;

export type DevopsScanCommandName = (typeof DEVOPS_SCAN_COMMANDS)[number]['command'];

/** The scan commands the instructions offer. */
export const devopsScanOffered = () => DEVOPS_SCAN_COMMANDS.filter((c) => 'usage' in c);

/** The outcomes a scan may report: those of the commands it is offered (today `devops_done`). */
export const DEVOPS_SCAN_OUTCOMES: readonly string[] = devopsScanOffered().flatMap((c) => ('outcome' in c ? [c.outcome] : []));

/** The runner verbs a scan may call: the commands' own, plus the guard hook's audit. */
export const DEVOPS_SCAN_RPC: readonly string[] = [
  ...DEVOPS_SCAN_COMMANDS.flatMap((c) => ('rpc' in c ? [c.rpc] : [])),
  'devops.audit',
];

/** A "Scan with DevOps" request (read-only). */
export const isDevopsScan = (d: Pick<DevopsShift, 'scan' | 'scanKind'>): boolean => !!(d.scan || d.scanKind);
```

Notes for the builder:
- **Import cycle**: do not `export * from './scan.ts'` in `devops/index.ts` (scan.ts reads index.ts constants at module
  load). Export it from `packages/shared/src/index.ts` next to `./devops/repair.ts`, as repair.ts is.
- Exact wording of `usage`/`what` is the builder's; keep `usage` strings within what the guard's `FlagSpec` accepts (the
  runner test below checks one example line per command).

### 2. `apps/runner/src/devops/guard.ts`

Replace the literal `AOM_SPECS` by flags keyed on the shared names; behaviour and order unchanged:

```ts
const SCAN_AOM_FLAGS: Record<Exclude<DevopsScanCommandName, 'repair'>, FlagSpec> = {
  'setup propose': { valueLongs: ['area', 'file'], maxPositionals: 0 },
  'deploy probe': { longs: ['local', 'ssh-hosts'], valueLongs: ['target', 'compose-file', 'dir', 'url'], maxPositionals: 0 },
  'deploy status': { valueLongs: ['project', 'run'], maxPositionals: 0 },
  'devops-done': { valueLongs: ['summary', 'message', 'note', 'summary-file', 'commands-file', 'command'], maxPositionals: 6 },
  'devops-question': { valueLongs: ['question', 'message'], maxPositionals: 6 },
};
const AOM_SPECS = DEVOPS_SCAN_COMMANDS.flatMap((c) =>
  c.command === 'repair' ? [] : [{ path: c.command.split(' '), spec: SCAN_AOM_FLAGS[c.command] }],
);
```

Keep the existing comment on `--target` vs `--host`. `scanAom`'s `repair` branch stays (it may compare with the shared
name). No other guard change.

### 3. `apps/runner/src/devops/requests.ts`

```ts
export const isReadOnlyScan = (msg: ShiftStartMsg): boolean =>
  msg.kind === 'devops' && !!msg.devops && isDevopsScan(msg.devops);
export const SCAN_RPC_ALLOWED: ReadonlySet<string> = new Set(DEVOPS_SCAN_RPC);
```

Same sets as today. Update the doc comment of `SCAN_RPC_ALLOWED` to point at the shared list.

### 4. `packages/shared/src/prompt/devops.ts` `renderDevopsInstructions`

`const scan = isDevopsScan(devops);` then, **only when `scan`**:

- Replace `# Granted access` with a `# What a scan may run` section rendered from `devopsScanOffered()`:
  one sentence that this is a read-only scan and the runner refuses every command that starts, stops, builds, installs,
  downloads, connects or writes, and every `aom` command except the list; one bullet per offered command
  (`` `usage`: what ``); then the role-text sentence (option 1), e.g. "The role text above describes DevOps work in
  general: its other commands (approvals, questions, installs, tool registration, repositories, git) do not work in a
  scan. When something needs more than a read, say so in the proposal's notes or questions and in your summary." Use
  words, not `aom` verbs, in that sentence.
- Skip `renderRepairSection`, `DEVOPS_RECHECK_RULE` and `# The card of this request`.
- `# How to report`: list `brief.shift.outcomes.filter((o) => DEVOPS_SCAN_OUTCOMES.includes(o.id))` (rendered with
  `commandForOutcome` as now). Replace "Log every command that changed the environment with --command ..." by a scan
  line (a scan changes nothing; summarise what was found and that the proposal was submitted).
- Keep `renderPlatformGuard()` (when set), `DEVOPS_CLOSE_FILE_FORM` (the file form is allowed: the guard checks the files
  are in the scratch folder) and the CEO line.
- `# Boundaries` for a scan: one request per shift; read-only: write only the proposal and the summary files in your
  scratch directory, never in the repositories, a card worktree or anywhere else (no `DEVOPS_CARD_BOUNDARY`, which names
  `aom devops install`); the runner data directory / credentials line; the max-minutes line.

**Every non-scan path must stay byte-for-byte the same**: put the scan text in a separate branch or helper
(`renderScanInstructionsParts` or similar) rather than editing shared strings.

`renderDevopsPrompt` / `renderScanSection` do not change.

### 5. Tests

Order matters for AC3: **write and commit the snapshot test first, against the unchanged renderer**, then change code.

1. `packages/shared/test/devops-instructions-snapshot.test.ts` (new, AC3): `toMatchFileSnapshot` (vitest; snapshots under
   `test/__snapshots__/`) of `renderDevopsInstructions` for representative non-scan requests: plain request (the m3
   fixture), with a card + `worktreePath` and a `repair`, with `platformGuard`, `contextOrders` and `origin: 'ceo'`, a run
   request (`run` set) and a hygiene request. Commit the generated files in their own commit before touching
   `devops.ts`; they must not change afterwards.
2. `packages/shared/test/devops-scan-instructions.test.ts` (new, AC1, AC2):
   - Fixture: m3's devops fixture with `scanKind: 'run_scan'` and a `scan` object (and a `deploy_scan` variant); also a
     variant with a card + `worktreePath`, `repair` and `platformGuard` to prove those sections are suppressed.
   - Every `devopsScanOffered()` usage is in the text; `commandForOutcome(o)` for every outcome in
     `DEVOPS_SCAN_OUTCOMES` is in the text.
   - For every outcome of `devopsBriefOutcomes()` whose id is not in `DEVOPS_SCAN_OUTCOMES`: neither its id nor
     `commandForOutcome(o)` nor its verb (`aom devops-approval`, derived as `` `aom ${commandForOutcome(o).split(' ')[1]}` ``)
     appears.
   - Every `aom ` mention in the text (scan each index of `/\baom /g`) starts with an offered command name followed by a
     non-name character. This is the generic "no refused verb" check; no copied list.
   - Derived refused verbs: collect the `aom` command names the non-scan instructions name (render with card, repair and
     platform guard) and drop those that start with a `DEVOPS_SCAN_COMMANDS` name; assert the set is not empty and none
     appears in the scan text.
   - With `getBuiltinRole('devops')` as the role: the same checks on the text with the `# Role instructions` section cut
     out, and the role-text sentence is present.
3. `apps/runner/test/scan-commands-shared.test.ts` (new, AC4 regression and the test-plan item "the guard refuses each
   verb"):
   - One example line per shared command in a `Record<DevopsScanCommandName, string>` (typed, so a new shared command
     needs a line): `scanVerdict` allows each (repair: `aom repair list`). Use the cfg/cwd helper of `scan-guard.test.ts`.
   - For every outcome of `devopsBriefOutcomes()` not in `DEVOPS_SCAN_OUTCOMES`: `scanVerdict(commandForOutcome(o))` is
     refused with `scan_read_only`.
   - Every non-offered verb derived from the non-scan instructions (as in 2) is refused by `scanVerdict` (`aom <name>`),
     except the ones that start with a shared command name.
   - `[...SCAN_RPC_ALLOWED].sort()` equals `['deploy.probe', 'deploy.status', 'devops.audit', 'setup.propose']`
     (literal on purpose: it is the "unchanged" regression check).
   - `isReadOnlyScan` is true for `scan` only, `scanKind` only, both; false for a plain request and a non-devops kind.
4. Existing `apps/runner/test/scan-guard.test.ts` and the other `readOnlyScan` tests pass unchanged; existing `m3.test.ts`
   devops tests pass unchanged.

Run: `pnpm --filter @aom/shared typecheck`, `pnpm --filter @aom/runner typecheck`, `pnpm lint` (biome), the full
`packages/shared` and `apps/runner` vitest suites (unit only; leave E2E to the tester).

## Acceptance criteria mapping

| AC | Where |
|---|---|
| Scan instructions list `aom setup propose`, `aom deploy probe`, `aom deploy status`, `aom devops-done` and the scan's outcomes | Design 4 (`# What a scan may run` from `devopsScanOffered()`, filtered `# How to report`); test 2 |
| Unit test: no refused verb/outcome in the scan text, lists from the shared definition | Test 2 (reads `DEVOPS_SCAN_COMMANDS`, `DEVOPS_SCAN_OUTCOMES`, `devopsBriefOutcomes()`; refused verbs derived, not copied) |
| Unit test: non-scan instructions identical to before | Test 1 (file snapshots committed before the renderer change) |
| Guard allows/refuses exactly as before; existing tests pass unchanged | Design 2/3 (same paths, flags, order, RPC set); test 3 + unchanged `scan-guard.test.ts` |
| Typecheck, lint, shared and runner suites pass | Run list above |

## Risks

- **Import cycle** in shared (scan.ts ↔ devops/index.ts): export scan.ts from `src/index.ts` only (finding in design 1).
- **AOM_SPECS order / prefix match**: `scanAom` takes the first path that is a prefix of the args; no shared path is a
  prefix of another, keep the order anyway.
- **Conflicts** with other cards editing `guard.ts` (GWP-692, 683, 671, 665, 654): the change is confined to the
  `AOM_SPECS` literal and one import; merge main before handing off.
- **Older server**: the renderer only reads `scan`/`scanKind` and filters outcomes by id; nothing new is needed from the
  server.
- **Role text** still names refused verbs (option 1). Mitigated by the precedence sentence; follow-up below.

## Follow-ups (backlog)

- Scan guard: `aom devops-question` flags in the scan allowlist (`--question/--message`) do not match the CLI
  (`--text/--reason`), so a scan cannot ask a question. Decide: align the flags or drop the entry.
- DevOps role text: move the command-heavy parts into `##` sections so `roleSectionsToDrop` can leave them out of scans.
