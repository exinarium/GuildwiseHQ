# Same cached start for every agent of a role; each standing order and handoff told once

Design for the card "Agents of one role share the cached start of a session, and nothing is told twice". Built on
`development` only (never `release/guildwise2.0`). Checked against `development` at `cdea930a3`.

## 1. The question

Every session starts with about 41,000 tokens. Two savings are wanted:

1. The instruction block (the system text the runner writes) must be byte-identical for all agents of one role, so the
   prompt cache of one agent's session serves the next one. What differs per shift moves to the first user message.
2. Each standing order and each handoff is told once.

Side conditions: nothing is lost after a Claude Code compaction (R2), no security rule leaves the instruction block
(R4), the other runtimes lose nothing and keep the fixed text first (R5), and the effect is measured (R6).

## 2. Findings (checked in the code)

### 2.1 How a shift's texts are built today

The instruction block of a card shift is built in three places and then written once:

1. `packages/shared/src/prompt/instructions.ts` `renderInstructions(brief)` renders: `# Who you are`, `# Role
   instructions`, `# Core rules`, `# Standing orders`, `# Project` (+ `PROJECT.md`), `# Boundaries`, `# How to report`.
2. `apps/runner/src/devops/requests.ts` `shiftTexts` / `rawShiftTexts` picks the renderer by shift kind (DevOps,
   CEO, BA task, release prep, consult, question, card), inserts `ENVIRONMENT_HELP_SECTION` before `# How to report` for
   card shifts, and drops unused role sections (`lean.ts` `dropSections`, `roleSectionsToDrop`).
3. `apps/runner/src/shifts/supervisor.ts` (lines ~3293 to ~3597) appends about 25 runner notes with
   `texts.instructions += ...`, then calls `identityLast` (`packages/shared/src/prompt/lean.ts`), which moves
   `# Who you are` to the end, and `adapter.writeInstructions`.

The card's lead "apps/runner, instructions.ts" is wrong: `apps/runner/src/app-draft/instructions.ts` is the app-draft
chat. The step, outcomes and time limit come from `renderInstructions` in `packages/shared`.

Claude Code gets the block with `--append-system-prompt-file <session dir>/instructions.md` and
`--system-prompt-snapshot off` (`claude-code.ts` `instructionArgs`, `writeSessionInstructions`); the first user message
is `-p <prompt>` (stdin when large). With snapshot off, Claude Code re-reads that file on every request, so text in the
instruction block survives a compaction today. That is why moving it needs R2.

Other runtimes: Codex writes the block to the session's own `CODEX_HOME/AGENTS.md`, Gemini CLI to its own context file,
opencode to its own `AGENTS.md` (named first), the direct/local model path passes it as `instructions` with the prompt as
the one user message (`direct-model.ts` lines ~262-302). In all of them the block comes before the first message.

### 2.2 Every per-shift line in the instruction block today (card shift)

| # | Item | Built in | Varies by |
|---|------|----------|-----------|
| 1 | `# Who you are`: agent name, seniority, project, pack agent section (`packAgentSection`, `handlesNote`) | `renderInstructions` | agent |
| 2 | `Allowed outcomes for the "<stage>" stage` + commands | `renderInstructions` # How to report | stage |
| 3 | `aom continue` line (`CONTINUE_COMMAND_LINE`) and the still-blocked sentence (`STILL_BLOCKED` vs `STILL_BLOCKED_WITH_CONTINUE`) | `renderInstructions` | stage (`continueAllowed`) |
| 4 | `This shift may run for at most N minutes.` | `renderInstructions` | stage / org setting |
| 5 | `## Base commit` (`baseCommitNote`) | supervisor ~3296 | shift |
| 6 | Worktree kept-at note (`startSettle.keptAt`) | supervisor ~3298 | shift |
| 7 | Capabilities index (`capabilities.instructionsIndex(..., { agentId })`) | supervisor ~3308 | agent (viewer) |
| 8 | `playbookNote(msg.playbookGrants)` | supervisor ~3313 | agent grants |
| 9 | `prepNote(worktreePrep)` ("Your worktree was prepared") | supervisor ~3314 | shift |
| 10 | `# Folders you can read`: working directory (card path), repositories, vaults | supervisor ~3384 (`renderReadableFolders`) | shift |
| 11 | Card attachments (`renderCardAttachments`) | supervisor ~3411 | card |
| 12 | `## Graph context` (`graph.briefSection`) | supervisor ~3421 | card |
| 13 | `## Bringing the branch up to date` (`updateBranchCommandNote(baseBranch)`) | supervisor ~3436 | stage, card base |
| 14 | DevOps re-check note (`devopsRecheckNote`) | supervisor ~3459 | request |
| 15 | DevOps scratch clone note (`scratchCloneNote(dir, branch)`) | supervisor ~3465 | request |
| 16 | Toolchain list (`toolchainNote`) | supervisor ~3469 | workstation, changes when a toolchain is added |
| 17 | MCP sign-in note (`mcpSignInNote`) | supervisor ~3471 | shift |
| 18 | Tester environment (`environmentNote`) | supervisor ~3474 | card |
| 19 | Test services (`testServicesNote`, `noTestServicesNote`) | supervisor ~3486 | shift |
| 20 | Tester scratch (`testerScratchNote(AOM_E2E_DIR)`, a per-shift path) | supervisor ~3510 | shift |
| 21 | Browser note (`browserNote`) | supervisor ~3565 | shift |
| 22 | Suite job (`suiteJobInstructions`) | supervisor ~3571 | card |
| 23 | Scan box note (`scanBoxNote(cwd)`, holds a path) | supervisor ~3445 | request |
| 24 | Form submission copy (`startFormSubmissionCopy`: folder, answers and file list in untrusted blocks; came with development after this report) | supervisor ~3470 | card (journey step) |

Other shift kinds carry their own per-shift lines in their renderers:

- question (`question.ts`): identity line names the card ref; (the commands with the item id are already in the prompt).
- BA task (`ba-task.ts`, `intake/batch.ts`, `intake/spec-card.ts`, `mail/draft.ts`, `review-task.ts`): identity with
  phase ref, `Task: <title>`, the outcomes, the follow-up sentence that depends on `task.kind`.
- CEO (`ceo.ts`): agent name, outcomes, the `purpose` sentence (wake vs review).
- DevOps (`devops.ts` `renderDevopsInstructions`): agent name, outcomes, the time-limit line in the access list; the
  workstation name, granted access, context orders, scan/box/outside notes are workstation or mode rules.
- release prep (`release/docs-prep-task.ts`): agent name and the writable file list.
- consult (`requests.ts` `renderConsultInstructions`): project key and name only (project-level, no per-shift line).

Notes that are rules and stay fixed: `ENVIRONMENT_HELP_SECTION`, `READ_ONLY_WORKTREE_NOTE`, `readBoxNote`,
`devopsBoxNote`, `devopsOutsideNote`, the maintenance section, `delegateNote` (a permission), `DEVOPS_RECHECK_RULE`, the
sentences of `renderReadableFolders` that say what is blocked, the vault read-only sentence, and the "If a tool is
missing, do not install it yourself" sentence of `toolchainNote`. For row 24 the untrusted-content rule of the copy
stays in the block of every card shift as `FORM_SUBMISSION_RULE` (worded for the case the note is there); the copy
keeps its untrusted blocks, each with its own notice, in the note.

### 2.3 Duplicates

- **Outcomes told twice.** The stage outcomes in `# How to report` (item 2) are the same list, same commands, as
  `## Your job in this shift` at the end of `renderShiftPrompt`. For card shifts, item 2 is a duplicate and is simply
  removed from the block; nothing needs to move.
- **Standing orders twice.** `readVaultContext` reads the vault `standing-orders.md` (org and project folder) as one
  order each, titled "Vault standing orders" / "Project standing orders (vault)". `withVaultContext` puts them before
  the ledger orders (`brief.standingOrders`, from `apps/server/src/queries/ledger.ts` `standingOrdersFor`) with no
  comparison. `mergeVaultContexts` only drops bodies that are equal as whole files. The vault file is written by the
  server as a copy of the ledger (`apps/server/src/commands/decisions.ts` `appendStandingOrder` and the edit path), one
  block per order in the shape of `packages/shared/src/vaults/index.ts` `renderStandingOrderBlock`:
  `\n## <title>\n\n<body>\n\n_Added <day>._\n[_Review by <date>._\n]`. So every ledger order is told twice, and the
  date lines make a plain string comparison fail. (The instruction block of this very shift shows it: the five orders
  appear under "Organization vault standing orders" and again as ledger orders.) The same happens in chats
  (`chat.ts` ~1612-1672: `ctx.standingOrders` plus the vault section of `renderChatVaultSection`).
- **Handoffs twice.** `renderShiftPrompt` prints `## Previous handoffs` (`renderHandoffs`, fenced, in full for the
  latest few) and `## Recent thread`, whose last messages include the same handoff as a thread message of kind
  `handoff` (the brief of this shift shows Brian's note in both). The thread copy is capped (`capThread`, 3 messages
  within 3 KB) and may be cut.

### 2.4 Cache behaviour that matters for the design

- Anthropic prompt caching matches prefixes at cache breakpoints; Claude Code puts a breakpoint after the system text,
  so a single differing byte anywhere in the appended block makes the whole block a cache write. The card's direct test
  (22,425 cached with an equal block, 13,715 with one extra line) fits: ~13.7k is Claude Code's own prefix (tools and
  default prompt), ~8.7k is our block.
- **Risk to check first:** Claude Code adds its own environment section (working directory, additional directories,
  sandbox paths, model) after the appended text. Those differ per shift. If Claude Code keeps that section inside the
  same cached segment as the appended text, a per-role block alone will not raise the cache read. The card's direct test
  suggests it does not (the block was cached on its own), but it was one machine and one folder. The build starts with a
  two-run check (section 5, step 0).
- Codex (OpenAI), Gemini and local servers (llama.cpp, vLLM, Ollama) cache the longest equal prefix with no
  breakpoints. For them the order inside the block matters too: role text first, then organization, then project.

## 3. Options compared

### 3.1 Where the per-shift text goes

| Option | For | Against |
|---|---|---|
| A. First user message, a `# This shift` section before the card prompt (recommended) | One place for all runtimes; the card prompt is already there; no runtime feature needed | Lost from Claude Code's view after a compaction unless re-delivered (R2) |
| B. A second system block | Keeps weight | Claude Code has one appended file; a second breakpoint is not controllable from the CLI |
| C. Files the agent reads on demand (`aom card`) | Smallest start | The agent may not read them; outcomes and limits must be seen |

### 3.2 Scope of "the same block"

The card says "every agent of the same role in the same organization". Project text (`# Project`, `PROJECT.md`,
the project's standing orders) is part of today's block and carries weight. Options:

- **Per role and project (recommended).** The block is a function of organization, project, role, shift kind and a
  few runtime/workstation settings (section 4.2). Project text stays in the block, placed last, so prefix-caching
  runtimes still share the role and organization part across projects. Most sessions in a cache window are of the same
  project, so little is lost. The acceptance test (two cards, same role, same organization) uses two cards of one
  project.
- Per role across projects: move `# Project`, `PROJECT.md` and project standing orders to the first message. Rejected:
  standing orders are binding rules and would lose weight (spirit of R4), and Claude Code gains only when two projects
  of one organization run the same role within one cache window.

This is a reading of the card, not a change of it; the owner can ask for the second option later as its own card.

### 3.3 Compaction (R2)

| Option | For | Against |
|---|---|---|
| Claude Code `SessionStart` hook with matcher `compact` that prints the shift context file (recommended, plus the command below) | Automatic; documented: the stdout of a SessionStart hook is added to the context, and the `compact` matcher fires after auto and manual compaction | Claude Code only |
| `aom shift context` command, named in the fixed block (recommended, for every runtime) | Works in Codex, Gemini, opencode; the agent can re-read at any time | The agent must think of it |
| `PreCompact` hook | — | Cannot add context to the summary |

Both: the hook for Claude Code and the command for all runtimes. The hook is plain shell like the existing
`addInstallRedirect` hook (no node start): `cat '<own dir>/shift-context.md' 2>/dev/null || exit 0`.

### 3.4 Which standing-order copy wins

- **Ledger copy wins** (recommended). It is the source the vault file is copied from, it is per order with the
  right project scope, it is current (an edit rewrites the vault later), and it has no date lines. A vault block that
  matches a ledger order is dropped. A vault block that matches nothing (written by hand in the vault, or an order the
  ledger has retired but the vault still holds) stays in full, as today. A `_Review by <date>._` line of a matched
  vault block is kept by appending it to the ledger order's body, so no owner-written fact is lost. The `_Added_` line
  is bookkeeping of the vault file and goes with the duplicate.
- Vault copy wins: keeps the dates, but the vault clone may be stale, and a file-level order cannot be scoped.

Matching two copies: split the vault file into blocks at lines that start with `## ` (outside code fences); for each
block, take the body after the heading, remove trailing lines that match `^_Added \d{4}-\d{2}-\d{2}\._$` and
`^_Review by [^_]+\._$`, and compare `normalize(body)` with `normalize(ledger.body)`, where `normalize` trims and
collapses every run of white space to one space. A title is not needed for the match (titles are cut with `…` in the
ledger and may be edited), but when several ledger orders have the same normalized body, one vault block removes one
of them only. Text before the first `## ` (a file header) stays with the remaining vault text; a vault order whose
blocks all matched disappears.

### 3.5 Which handoff copy wins

`## Previous handoffs` wins (it is the structured, fenced copy with the budget rules). In `## Recent thread`, a message
of kind `handoff` whose normalized body equals the normalized note of a handoff printed in full in `## Previous
handoffs` is replaced by one line: `- <author> (handoff, <at>): shown in full under Previous handoffs.` The order of the
thread is kept and nothing of the note is lost. A thread handoff whose handoff is only a one-liner in `## Previous
handoffs` (older than the full ones) stays in full in the thread. A cut thread copy (`cut: true`) is matched when the
note starts with its body (without the cut marker); it is then also replaced.

## 4. Design

### 4.1 The split, in shared

New module `packages/shared/src/prompt/shift-context.ts`:

```ts
/** One piece of per-shift text: it goes into the first user message, never into the instruction block. */
export interface ShiftNote {
  key: ShiftNoteKey;
  text: string; // markdown, with its own `## ` heading
}
export type ShiftNoteKey =
  | 'identity' | 'report' | 'time_limit' | 'base_commit' | 'kept_worktree' | 'capabilities' | 'playbooks'
  | 'worktree_prep' | 'folders' | 'attachments' | 'graph' | 'update_branch' | 'recheck' | 'scratch_clone'
  | 'toolchains' | 'mcp_sign_in' | 'environment' | 'test_services' | 'tester_scratch' | 'browser' | 'suite_job'
  | 'task'; // BA task title, CEO purpose, release prep files

/** The `# This shift` section: the per-shift notes in a fixed key order. Empty list: ''. */
export function renderShiftContext(notes: readonly ShiftNote[]): string;

/** The first user message: the shift context, then the prompt as today. */
export function firstMessage(notes: readonly ShiftNote[], prompt: string): string;
```

`renderShiftContext` opens with `# This shift` and the notes in the order of `SHIFT_NOTE_ORDER` (identity, report,
time limit, base commit, folders, attachments, graph, the rest), each note's text unchanged. It is the same text the
compaction hook and `aom shift context` print.

Each instruction renderer gets a split form; the old name stays as `fixed + '\n\n' + renderShiftContext(notes)` for
callers that need one text (role preview, `review/benchmark`):

```ts
export interface SplitInstructions { instructions: string; notes: ShiftNote[] }
export function splitInstructions(brief: ShiftBrief): SplitInstructions;            // instructions.ts
export function splitQuestionInstructions(brief, q): SplitInstructions;              // question.ts
export function splitBaTaskInstructions(brief, task): SplitInstructions;             // ba-task.ts and its sub-renderers
export function splitCeoInstructions(brief, ceo): SplitInstructions;                 // ceo.ts
export function splitDevopsInstructions(brief, devops, opts): SplitInstructions;     // devops.ts
export function splitReleasePrepInstructions(agent, project, rp): SplitInstructions; // release/docs-prep-task.ts
```

Card shift (`splitInstructions`):

- `# Who you are` → note `identity` (text unchanged).
- `# How to report`: the fixed part keeps the intro line, "Other commands" (without the continue line), the error
  line, the authorship paragraph and the "Never end the shift…" paragraph **without** its last sentence. The outcomes
  list is dropped (it is already in the prompt's `## Your job in this shift`). Note `report` carries the
  still-blocked sentence (`STILL_BLOCKED` or `STILL_BLOCKED_WITH_CONTINUE`) and, when `continueAllowed`,
  `CONTINUE_COMMAND_LINE`. Note `time_limit` carries `This shift may run for at most N minutes.`
- Section order of the fixed block, for prefix caches: `# Role instructions`, `# Core rules`, `# Boundaries`,
  `# Environment help`, `# How to report`, `# Standing orders`, `# Project` (+ `PROJECT.md`). That is role text first,
  then organization orders, then project. (Standing orders mix org and project orders; the ledger query orders them by
  `created_at`; keep them in one section as today.)
- Add one fixed line to `# How to report` "Other commands": ``- `aom shift context`: print the "This shift" notes
  again (stage, outcomes, time limit, base commit, folders, attachments).`` This is the only new text; it is needed
  for R2.

The other renderers: identity, outcomes, `Task:`/purpose lines and time-limit lines go to notes the same way; the rest
stays fixed. Where an outcomes list is already in that kind's prompt (question), the copy in the block is dropped;
where it is not (BA task, CEO, DevOps, release prep), it moves to note `report`.

### 4.2 What the fixed block may depend on

The block is a pure function of: organization (standing orders, org settings such as maintenance), project (project
section, `PROJECT.md`, project orders), role (instructions, extensions, skills list, core rules, permissions,
delegation grants), shift kind and sub-kind (BA task kind, DevOps scan), the DevOps mode and its security state (box or
outside, outer problem, Docker decision: these are security rules and stay, R4), the CEO read-box profile, the runtime,
and which vaults the server named (`shiftVaultsOf(msg).length > 0`, not whether a clone was found: the vault
read-only rule is then the same for every card of the project).

Nothing else: no agent id or name, card, stage, shift id, path, time, commit or file list.

### 4.3 The runner

`apps/runner/src/devops/requests.ts`: `shiftTexts` returns `{ instructions, notes, prompt }` using the split
renderers. `dropSections` still applies to `instructions`.

`apps/runner/src/shifts/supervisor.ts`, lines ~3293-3597: every `texts.instructions += X` of section 2.2 becomes
`notes.push({ key, text: X })`; the rule notes of section 2.2 stay `texts.instructions +=`. Splits needed:

- `renderReadableFolders` (`packages/shared/src/prompt/readable.ts`): split into `readableFolderRules({ vault })`
  (fixed: the vault read-only paragraph when the shift has vaults, the "Everything else on the machine is blocked…"
  and "If you need another repository…" paragraphs) and `readableFolderList(folders, { workingDir })` (note
  `folders`: heading, working directory, the list). Same words, two places.
- `toolchainNote` (`apps/runner/src/toolchain/registry.ts`): the list and the off note go to note `toolchains`; the
  sentence "If a tool is missing, do not install it yourself…" stays fixed for non-DevOps shifts.
- `scanBoxNote(cwd)`, `scratchCloneNote`, `environmentNote`, `browserNote`, `testServicesNote`: the builder reads each;
  a sentence that is a rule (what is blocked, what must not be done) stays fixed, the paths, ports, URLs and states go
  to the note. Where a rule sentence names a path, the fixed sentence says "your working directory" / "the folder named
  under This shift" and the path is in the note.
- `identityLast` is no longer needed for shifts (identity is in the first message); keep the function (the benchmark
  and tests use it) but the supervisor stops calling it, or it becomes a no-op because the block no longer opens with
  `# Who you are`.
- After the last note: `texts.prompt = firstMessage(notes, texts.prompt)`; write `renderShiftContext(notes)` to the
  session's own folder as `shift-context.md` (0600) and keep it on `s` so `aom shift context` can answer.
- Notes that already went to the prompt (`mainSyncNote`, `branchUpdateNote`, the E2E areas) stay where they are.

`aom shift context`: a new IPC verb `shift.context` (read-only, allowed in every profile including the DevOps inner
box `INSIDE_BOX_RPC` and the consult read-only list) that returns the stored text; CLI verb in
`apps/runner/src/aom/aom-cli.ts` next to `aom card`. A resumed shift rebuilds the notes at start as today, so the file
is rewritten.

### 4.4 Compaction hook (Claude Code)

In `claude-code.ts`, where the session settings are built (next to `addInstallRedirect`), add:

```ts
export function addCompactReplay(settings: ClaudeSettings, file: string): void {
  const quote = (w: string) => `'${w.replace(/'/g, `'\\''`)}'`;
  settings.hooks = {
    ...(settings.hooks ?? {}),
    SessionStart: [
      ...(settings.hooks?.SessionStart ?? []),
      { matcher: 'compact', hooks: [{ type: 'command' as const, command: `cat ${quote(file)} 2>/dev/null; exit 0`, timeout: 5 }] },
    ],
  };
}
```

The file is the session's own `shift-context.md` (the runner writes it next to `instructions.md` in
`writeSessionInstructions`; the start input gets a `shiftContextMarkdown` field like `instructionsMarkdown`). Trap:
`prepareSkills` and `prepareSubagents` assign `settings.hooks = { PreToolUse: [...] }` and drop any other event; change
both to spread `...settings.hooks` first, or add the SessionStart hook after them. The `ClaudeSettings` hook type needs a
`SessionStart` entry. Chat sessions are not card shifts and get no hook.

Notes that must survive compaction (the whole `# This shift` section): identity, report (still-blocked sentence,
continue line), time limit, base commit, folders (working directory = card path, readable folders), attachments,
form submission copy, graph, update-branch note, tester environment and scratch, test services, browser, toolchains, suite job. The outcomes
of a card shift are in the card prompt, which `aom card` already prints again; the hook output also names
`aom card` through the fixed "Other commands" list.

### 4.5 Standing orders once

New pure function in `packages/shared/src/prompt/standing-orders.ts`:

```ts
/** Vault orders without the blocks the ledger already carries (ledger wins; review dates carried over). */
export function dedupeStandingOrders(
  vault: readonly PromptStandingOrder[],   // as readVaultContext(s) returns them: one per file
  ledger: readonly PromptStandingOrder[],
): { vault: PromptStandingOrder[]; ledger: PromptStandingOrder[] };
export function splitVaultOrderBlocks(body: string): { head: string; blocks: Array<{ title: string; body: string; added?: string; reviewBy?: string }> };
export const normalizeOrderBody = (s: string): string => s.trim().replace(/\s+/g, ' ');
```

Used in `apps/runner/src/vaults/context.ts` `withVaultContext` (so `withVaultContexts` and the supervisor get it) and
in `mergeVaultContexts` (org and project vault holding the same block: keep the first), and in `chat.ts` before
`renderChatInstructions` (ledger `ctx.standingOrders` vs `vaultCtx.standingOrders`). A vault order with blocks left
is rebuilt from its head and its remaining blocks in their original text.

### 4.6 Handoffs once

In `packages/shared/src/prompt/shift-prompt.ts` `renderShiftPrompt`, before rendering `## Recent thread`: compute the
set of normalized notes printed in full by `renderHandoffs` (export a helper `handoffsShownInFull(handoffs)` that
reuses its budget loop) and map thread messages of kind `handoff` that match to the one-line pointer of section 3.5.
`aom thread read` is not changed (it prints the live thread).

### 4.7 First-call cache numbers (R6)

`claude-stream-parser.ts` keeps the `usage` of the first assistant message (`firstCallUsage`: input, cache read, cache
creation). The supervisor logs one line at the end of a shift: `first call: cache read N, cache creation N, input N`,
and adds it to the shift counter it already sends, so the numbers can be read from the runner log or the shift record
without reading a transcript. Codex, Gemini and opencode parsers report it where their stream gives usage per turn.

## 5. Build order

0. Check the cache risk of section 2.4 before the refactor: two `claude -p` runs with the same appended file and
   different working directories and `--add-dir` lists, one minute apart; compare `cache_read_input_tokens` of the
   first call. If the second run does not read the appended block from the cache, say so on the card before going on
   (the saving then needs a Claude Code setting, and the owner decides).
1. Shared: `shift-context.ts`, split renderers, `dedupeStandingOrders`, handoff dedup; tests.
2. Runner: `shiftTexts`, supervisor notes, readable-folder and toolchain splits, `shift-context.md`, `aom shift
   context`, compaction hook, first-call usage; tests.
3. Snapshots reviewed and updated (`packages/shared/test/__snapshots__`, `devops-instructions`).

## 6. Tests and how each acceptance criterion is met

| Acceptance criterion | Design | Test |
|---|---|---|
| Byte-identical blocks for two agents of one role on two cards, every role with a shift kind | 4.1, 4.2, 4.3 | New `packages/shared/test/instruction-split.test.ts`: for each renderer (card for every seeded role: BA, architect, planner, builder, reviewer, tester, writer if present; question; BA task of each kind; CEO wake and review; DevOps box, outside, scan; release prep; consult), two briefs that differ in agent name, seniority, stage, outcomes, `continueAllowed`, time limit, card ref, phase ref, request → `instructions` equal byte for byte. New runner test `apps/runner/test/shift-block-shared.test.ts` through `ShiftSupervisor` with the mock adapter: two card shifts of one role (different base commit, worktree path, reference folders, attachments, graph section, agent) → the written instruction files are equal. |
| Each per-shift item in the first message and absent from the block | 4.1, 4.3 | Same runner test: each value (agent name, stage label, each outcome command, minutes, base sha, worktree path, each folder path, attachment name, a graph node name, toolchain name) `toContain` in the prompt and `not.toContain` in the instructions. |
| Standing orders and the handoff once, in full | 4.5, 4.6 | `apps/runner/test/vault-context.test.ts`: a vault `standing-orders.md` made with `renderStandingOrderBlock` (with `_Added_` and one `_Review by_`) plus the same orders from the ledger and one vault-only order, and a handoff that is also a thread message; build the brief with `withVaultContexts`, render with `shiftTexts`; count each order body and the handoff note: exactly 1, full text, review date kept. Plus unit tests for `dedupeStandingOrders` (whitespace differences, duplicate bodies, header text, code fence) and `mergeVaultContexts` across two vaults. `chat-vault.test.ts` for the chat. |
| Security rules stay in the block | 4.2, 4.3 | New test that lists the rule sentences (BOUNDARIES lines, authorship paragraph, "Never end the shift…", `ORG_TEXT`/untrusted rules in the renderers, readable-folder blocked/secret sentences, vault read-only sentence, `READ_ONLY_WORKTREE_NOTE`, DevOps box/outside/scan rules, `DEVOPS_RECHECK_RULE`, platform guard, toolchain "do not install") and asserts each is in `instructions` and not in the shift context. Existing `prompt-injection.test.ts` stays green. |
| Compaction: named notes, agent gets them back | 4.4 | Unit test on the built Claude settings: a `SessionStart` hook with matcher `compact` whose command prints the session's `shift-context.md` (run the command with `sh -c` in the test and compare the output with `renderShiftContext(notes)`); the other hooks (install redirect, skill guard, subagent guard) still present. `aom shift context` test through the IPC. Manual check recorded on the card by the tester: one real long Claude Code shift, `/compact`, then ask the agent for its base commit. |
| Other runtimes get everything, fixed first | 4.3 | `codex-adapter.test.ts`, `gemini-adapter.test.ts`, `opencode-adapter.test.ts`, `direct-model.test.ts`: the written instructions file and the prompt together contain every note; the instructions file has no per-shift value; the prompt starts with `# This shift`. |
| Table of first-call cache numbers, before and after | 4.7 | Not a unit test: the tester (or owner) runs one real session per role before the merge (on `development`) and after, and puts the table on the card (section 7). |
| Signals to watch | 7 | — |
| All runner, shared and server suites pass, snapshots reviewed | 5.3 | Full suites. |

Existing tests that will change: `packages/shared/test/lean.test.ts` (identity and outcomes tests: rewrite to the new
split), `prompt.test.ts`, `standing-orders-prompts.test.ts`, `devops-instructions-snapshot.test.ts`,
`devops-scan-instructions.test.ts`, `ba-prompts.test.ts`, `build-continue-prompt.test.ts`,
`question-dependency-prompt.test.ts`, `ceo-runtime` snapshot; runner `vault-context.test.ts`, `card-vaults.test.ts`,
`chat-vault.test.ts`, `lean-v6.test.ts`, `handoff-check-cache.test.ts`, the adapter tests above; server
`commands/role-preview.ts` tests (the preview shows the fixed block and then `# This shift`).

## 7. Measurement and what to watch

Roles for the before/after table: BA (finalize), architect (design), planner, builder (build), reviewer (review),
tester (test), DevOps (box request), CEO (daily review). One session each, same project, first call only.

| Role | Cache read before | Cache creation before | Uncached input before | Cache read after | Cache creation after | Uncached input after |
|---|---|---|---|---|---|---|
| (one row per role) | | | | | | |

To make a fair "after", run two shifts of the same role within five minutes and take the second one's first call.

Watch in the week after the release, per card, compared with the week before:

- **Rework rounds per card**: the card's `Rework round` (card page and `cards.rework_round`); a rise means agents
  miss something that moved.
- **Failed reviews and tests**: review `changes_requested` and test `fail` outcomes per card (card thread handoffs and
  the board's cost/outcome report, `apps/server/src/costs/report.ts`).
- **Calls per card**: model calls (turns) per shift and per card, from the shift usage records (`costs/stamp.ts`,
  costs report); and questions asked per card (desk items), since a lost note tends to turn into a question.
- Also: `aom shift context` calls per shift (runner log), and shifts that end with no terminal command (time limit
  lost after compaction).

## 8. Risks

- Claude Code's own environment section may sit in the cached segment (section 2.4): step 0 checks it.
- Outcomes and limits in the first message weigh less than system text. Mitigation: they are still in the first
  message (as the card prompt's `## Your job` already is), re-delivered after compaction, and the terminal-command
  rules themselves stay fixed.
- A per-shift note that holds a rule sentence could move it by mistake: the rule test of section 6 lists them.
- `settings.hooks` is overwritten in two places in `claude-code.ts` (4.4 trap).
- Prompt size: moving about 2-4 KB per shift into the first message does not grow the total; removing the duplicated
  orders, outcomes and handoffs shrinks it.
- The vault file may be edited by hand in a way that changes a body slightly: that block then stays (told twice, as
  today), never lost.

## 9. Out of scope

The two savings already in 2.0 (two tools off, Claude Code memory off) stay as they are. Chat instruction blocks are
not made per-role here (only their standing-order duplicates are removed). Moving project text out of the block
(section 3.2, second option) is a possible later card.
