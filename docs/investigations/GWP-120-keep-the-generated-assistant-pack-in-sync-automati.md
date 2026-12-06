# GWP-120: Keep the generated assistant pack in sync automatically

## Question

The assistant knowledge pack (`apps/server/src/assistant/pack/index.md` and `pack/topics/*.md`) is generated from the help
articles, but it is only regenerated at release (`assistantPackStep`) or by hand. Cards that change a help article leave the
pack stale on `development`, so `apps/server/test/assistant-pack.test.ts` fails until someone regenerates it (it happened at
1.10.3 and 1.10.4). How do we keep the pack fresh on every card, and catch a stale pack at handoff, without a second
generator, without running the server unit suite, and without any cost for cards that don't touch help?

## Findings

### The generator and its inputs

- `apps/server/scripts/build-assistant-pack.ts` (`pnpm --filter @aom/server assistant:pack`) writes `INDEX_FILE` and one
  file per article in `TOPICS_DIR`, and deletes topic files that no longer have an article. It has no check mode.
- `apps/server/src/assistant/pack-builder.ts` is pure and deterministic: inputs are sorted, line endings are LF, and it
  writes no dates. `buildIndexPack(root, live)` and `buildTopicFiles(root)` take the repository root. The files the pack is
  built from:
  - `apps/web/src/help/articles/*.md` (the in-app help, `DEFAULT_HELP_DIR` in `packages/shared/src/release/help-articles.ts`)
  - `docs/assistant/topics/*.md` (topics only the assistant has)
  - `docs/assistant/product-facts.md` (the index facts)
  - the generator code itself (`pack-builder.ts`, `build-assistant-pack.ts`).
- `assistant-pack.test.ts` "is up to date" compares the committed files with `buildIndexPack()` / `buildTopicFiles()` and the
  topic file list. That is exactly the comparison a check mode needs.

### The release safety net

- `apps/runner/src/git/release-docs-prep-assistant-pack.ts` (`assistantPackStep`) runs `corepack pnpm install
  --frozen-lockfile --prefer-offline`, then `corepack pnpm --filter @aom/server assistant:pack`, in the release prep sandbox
  (`ctx.exec`). It refuses if any file outside `ASSISTANT_PACK_DIR` changed. A repository without
  `ASSISTANT_PACK_GENERATOR_PATH` is skipped. The constants live in `packages/shared/src/release/docs-prep.ts`.
- Because the generator is byte-stable, once every card keeps the pack fresh this step finds nothing to change: `changed` is
  empty and it reports `regenerated: 0`. No change is needed for that acceptance criterion; the step stays as it is, using
  the shared argv constant.

### Handoff checks

- `supervisor.handoffChecks` (`apps/runner/src/shifts/supervisor.ts` ~4747) runs for every success handoff of a builder,
  tester or writer. The order is: commit the leftovers (tester/writer), read `headSha` and the card's `changedPaths` (the whole
  card diff against the base), `refreshDependencies`, then `runHandoffChecks`. It returns early when the project has no
  confirmed checks and no units (`cb.suites.length === 0 && units.length === 0`).
- `runHandoffChecks` (`apps/runner/src/checks/run.ts`) runs check jobs (format, lint, typecheck) under one budget, then unit
  jobs. Each job goes through `i.launch` (`RunManager.checkLaunch`: run-step sandbox, worktree writable, `network: 'none'`,
  offline package-manager environment) and `capture`. Results are `CheckEvidence` with `kind: 'check' | 'unit'`. A built-in
  check fits the existing schema: kind `check`, its own `name`, `fix`, `introduced`, `owed`. Neither the protocol nor the
  server needs to change.
- The writer's handoff runs the project's checks but no unit runs. The builder's unit runs pick tests by folder
  (`handoffUnitRuns`), so a help article change under `apps/web` never selects `apps/server/test/assistant-pack.test.ts`. That
  is why a stale pack slips through today. Relying on that test at handoff would also tie this check to the server suite and
  its database, which has a history of environment failures (GWP-248). The card forbids that.
- The server already treats a failing evidence row with `fix` correctly (`checkEvidenceProblem`: "Fix: `<fix>`, commit, then
  hand off again.").

### The docs stage and the writer

- The docs stage is the `code` workflow stage `docs`, claimed by the `writer` role (`packages/shared/src/roles/builtin.ts`,
  `WRITER_INSTRUCTIONS`, role version 6). The writer has a shell and may edit `**/*.md`, so it may edit both help articles and
  the pack files. There is no runner code specific to the docs stage. The writer's handoff goes through
  `supervisor.handoffChecks` like the others.

## Options

### Where to regenerate on the card

| Option | For | Against |
|---|---|---|
| A. Writer brief only: the writer runs the generator before committing | The pack lands in the docs commit; no new runner code | Depends on the agent remembering; can't be unit tested |
| B. Runner only: at the writer's handoff the runner runs the generator and commits the pack | Deterministic, unit testable, fully automatic | When the writer has already committed, the pack is a separate commit (unless the runner amends the agent's commit, which goes against the branch-move guards and DCO sealing) |
| **C. Both (recommended)** | The normal path puts the pack in the writer's docs commit; the runner makes sure it is done anyway; the handoff check is the final guard | A little more surface than A or B alone |

### How to detect a stale pack at handoff

| Option | For | Against |
|---|---|---|
| Run `assistant-pack.test.ts` | Already exists | Needs the server vitest setup (global setup, database); forbidden by the constraints |
| A project-configured check suite | No runner code | Runs on every handoff (no path trigger); configured in the UI, not in the repo; would not name the stale files |
| **A built-in runner check running the generator in `--check` mode, triggered by paths (recommended)** | Cheap (one `tsx` run, about 1 to 2 s); narrow; names the files; same generator, so the output is byte-identical | Adds a repository-specific step to the runner. The release step sets the precedent (gated on the generator path existing) |

## Recommendation and design

Use option C for regeneration, plus a built-in path-triggered pack check. Everything is gated on
`ASSISTANT_PACK_GENERATOR_PATH` existing in the worktree, so other repositories and cards see no change.

### 1. Generator: a check mode (one generator)

`apps/server/src/assistant/pack-builder.ts`: add a pure function that reuses the builders.

```ts
export interface PackDrift { kind: 'stale' | 'missing' | 'extra'; file: string } // file: repo-relative, '/' separators
/** What the generator would change: empty when the committed pack is up to date. Writes nothing. */
export function packDrift(root: string = REPO_ROOT, packDir: string = PACK_DIR, live = OPEN_SOURCE_LIVE): PackDrift[]
```

- Compare `index.md` with `buildIndexPack(root, live)`, and each topic with `buildTopicFiles(root)`. A topic file on disk that
  the generator would delete is `extra`. A missing index, topics folder or topic is `missing` (ENOENT is not an error).
  Sort the output by file.
- Paths are relative to `root` (`apps/server/src/assistant/pack/topics/desk.md`). Compute them from `packDir`, so a test can
  point at a temporary copy.

`apps/server/scripts/build-assistant-pack.ts`: with `--check`, call `packDrift(REPO_ROOT, PACK_DIR, live)` (the same `live`
flag logic as the write path) and write nothing.

- Drift: print one line per entry, `assistant-pack: stale <file>` (or `missing` / `extra`), then
  `assistant-pack: N file(s) out of date; run pnpm --filter @aom/server assistant:pack and commit the result`, and exit 1.
- Up to date: print `assistant-pack: up to date` and exit 0.
- A crash also exits non-zero but prints no `assistant-pack: stale|missing|extra` line. The runner relies on those marker
  lines, not on the exit code alone.
- `pnpm --filter @aom/server assistant:pack --check` forwards `--check` to the script (pnpm 7+, the repo uses pnpm 12).
  Verify it once; if it is not forwarded, use `-- --check` in the argv constant.

The write mode stays as it is. Don't add a second generator.

### 2. Shared constants and trigger (one decision for card stage, handoff and release)

In `packages/shared/src/release/docs-prep.ts`, next to the existing `ASSISTANT_PACK_*` constants (exported through the
package index as they are now):

```ts
export const ASSISTANT_PACK_ARGV = ['pnpm', '--filter', '@aom/server', 'assistant:pack'] as const;
export const ASSISTANT_PACK_CHECK_ARGV = [...ASSISTANT_PACK_ARGV, '--check'] as const;
/** What a person or agent runs to fix a stale pack. */
export const ASSISTANT_PACK_COMMAND = ASSISTANT_PACK_ARGV.join(' ');
export const ASSISTANT_PACK_CHECK_NAME = 'assistant pack';
/** The pack's inputs: a change here can change the pack. Folder prefixes end in '/'. */
export const ASSISTANT_PACK_INPUTS = [
  `${DEFAULT_HELP_DIR}/`, 'docs/assistant/topics/', 'docs/assistant/product-facts.md',
  'apps/server/src/assistant/pack-builder.ts', ASSISTANT_PACK_GENERATOR_PATH,
] as const;
export const assistantPackInputChanged = (paths: readonly string[]): boolean => /* prefix or exact match, '\\' -> '/' */;
/** An input or the pack itself (a hand edit) changed. */
export const touchesAssistantPack = (paths: readonly string[]): boolean =>
  assistantPackInputChanged(paths) || paths.some((p) => p === ASSISTANT_PACK_DIR || p.startsWith(`${ASSISTANT_PACK_DIR}/`));
```

Runner helper module `apps/runner/src/checks/assistant-pack.ts` (new), used by the handoff check, the docs-stage
regeneration and the release step:

- `assistantPackApplies(worktree, changedPaths)`: `existsSync(join(worktree, ASSISTANT_PACK_GENERATOR_PATH)) &&
  touchesAssistantPack(changedPaths)`.
- `outsidePack(paths)`: the paths not under `ASSISTANT_PACK_DIR` (the `relative(...).startsWith('..')` test that is in the
  release step today).
- `packDriftLines(output)`: the `{ kind, file }` entries parsed from the `assistant-pack: (stale|missing|extra) <file>` lines.
- `judgePack(captured)`: one verdict for the check (see below).
- Move `changedPaths(wt)` (git status `-z`) here from the release module, or re-export it, so both use one implementation.

The release step keeps its behaviour. It runs `['corepack', ...ASSISTANT_PACK_ARGV]` (corepack prefix as today) and uses
`outsidePack`. It still always runs (it is the safety net) and is a no-op on a fresh pack.

### 3. The handoff check (`apps/runner/src/checks/run.ts`)

- In `runHandoffChecks`, compute `assistantPackApplies(i.worktree, i.changedPaths)`. When true, add one check job before the
  sorted project checks (it takes seconds, so lint can never starve it):
  `{ builtin: 'assistant-pack', kind: 'check', name: ASSISTANT_PACK_CHECK_NAME, argv: [...ASSISTANT_PACK_CHECK_ARGV], cwd:
  '.', timeoutMin: 2, fix: ASSISTANT_PACK_COMMAND }`. Add a `builtin?` field to `Job`, or synthesise a minimal suite. It runs
  through the same `i.launch` / `capture` / cache-by-head path as the other checks. When the trigger is false the job does
  not exist: no evidence and no cost (acceptance criterion 4).
- Verdict (`judgePack`), instead of `attribute` + `judge`:
  - `noVerdict` (aborted, spawn error, timeout): as for other checks, `error` / `timeout`.
  - exit 0: `passed` ("passed: the assistant pack matches the help articles").
  - exit non-zero **with** drift lines: `failed`, summary `N pack file(s) out of date`. The findings are
    `{ line: '<kind> <file>', paths: [file], changed: changedSet.has(file) }`, run through the existing `splitFindings`. A
    builder or writer may edit the pack, so it blocks for them. At a tester's handoff the files are owed by the builder and
    still block, with the tester's `reportHint`.
  - exit non-zero **without** drift lines: `error`, summary `the pack generator could not run here (an environment problem,
    not a stale pack): <missing-tool line or exit code>`, with `tail`. Don't set `environment` (that field's refusal text
    is about test services).
- `refusalText`: for `ev.name === ASSISTANT_PACK_CHECK_NAME` with a `fix`, print `Fix: run \`pnpm --filter @aom/server
  assistant:pack\` (it rebuilds the pack from the help articles; never edit the pack by hand), commit the result, then hand
  off again.` instead of the "may repair formatting and imports" line. The stale files appear under "In files this card
  changed" / "In other files" as for any check.
- Evidence cap: `CHECKS_MAX` (10) + `UNIT_SUITES_MAX` (10) already equals `CHECK_EVIDENCE_MAX` (20). Keep the evidence sent
  at most 20 entries (a project at both caps is the only case). Do it by putting blocking entries first if the list must be
  cut. Do not raise the schema maximum (older servers would refuse the report).

`apps/runner/src/shifts/supervisor.ts` `handoffChecks`:

- The early return `cb.suites.length === 0 && units.length === 0` must not skip the pack check. Keep it only when the
  generator also doesn't exist in the worktree. After `changedPaths` is known, return early (before `refreshDependencies`)
  when there are no suites, no units and `!assistantPackApplies(...)`.

### 4. Regenerating in the docs stage (runner-side, the guarantee)

In `handoffChecks`, for `msg.agent.roleKey === 'writer'` (the role that claims `code/docs`) with `mayCommit`, between the
leftovers commit and reading `headSha`, use this order: leftovers commit → `refreshDependencies` (move it earlier, still
inside the `checksRunning` section) → **regenerate** → read `headSha` / `changedPaths` → `runHandoffChecks`.

Put the logic in `assistant-pack.ts` as a testable function, for example:

```ts
regenerateAssistantPack({ worktree, changedPaths /* card diff */, launch, capture, signal, commit }):
  Promise<{ ran: false } | { ran: true; ok: false; reason: string } | { ran: true; ok: true; files: string[] } | { refused: string }>
```

1. If `!assistantPackApplies(worktree, cardDiffPaths)`, return `{ ran: false }`: the generator does not run (acceptance
   criterion 2).
2. Launch `ASSISTANT_PACK_ARGV` with `runs.checkLaunch({ key: '<shift8>-pack', worktree, argv, network: 'none',
   minimalHostEnv: true })` (the worktree is writable in the run-step profile). Capture with a 2-minute cap within the
   handoff deadline, then remove the tmp folder.
3. Non-zero, timeout or launch error: don't commit and don't refuse. Add a progress line. The pack check that follows gives
   the verdict (an `error` reported as an environment problem).
4. Success: `changedPaths(wt)`. If anything is outside the pack (`outsidePack`), refuse: "regenerating the assistant knowledge
   pack changed <paths>; nothing was handed on; ask with `aom question --topic code`". If nothing changed, do nothing: no
   commit (acceptance criterion 2). Otherwise run `git add -A -- apps/server/src/assistant/pack` and `git commit` with the
   shift's identity env (`s.env`), `--signoff` when `signOffOn(s)`, and the message `Regenerate the assistant knowledge pack`
   (prefixed `<ticket>: ` only when the card has a ticket, `ticketOf(s.msg)`). Add a progress line and put `assistant pack
   regenerated (N files)` in the handoff summary.

Because the writer's brief (below) asks it to run the generator before committing, the pack normally lands in the docs commit
itself and step 4 finds nothing to change. The runner's commit happens only when the writer forgot. Amending the writer's
commit was rejected (it moves the branch under the guards and the DCO sealing). The acceptance criterion's "in the docs
commit" is therefore met on the normal path, and on the fallback path by a separate commit of the docs stage, on the card
branch, before the checks.

The builder's build stage gets no automatic regeneration (the card scopes that to the docs stage). If a builder edits a help
article, its handoff is refused by the check with the fix command, so by the docs stage the pack is fresh.

### 5. Writer brief (`packages/shared/src/roles/builtin.ts`)

Bump the writer role `version` 6 → 7 and add a step to `WRITER_INSTRUCTIONS` (before "Commit on the card branch"), for
example:

> The assistant knowledge pack (`apps/server/src/assistant/pack/`) is generated from the help articles
> (`apps/web/src/help/articles/`), `docs/assistant/topics/` and `docs/assistant/product-facts.md`. Never edit the pack by
> hand. When you change any of those sources, run `pnpm --filter @aom/server assistant:pack` and commit the pack with your
> docs. At your handoff the runner regenerates and commits it if you did not, and the handoff check "assistant pack" refuses
> a pack that does not match.

Optionally add a core rule: "Never hand-edit the generated assistant pack." Keep the existing rules.

### 6. Docs

- `docs/RUNNER.md` "Handoff checks": a new bullet, **Assistant pack (GWP-120)**. Cover the trigger paths, that it runs only
  when the generator exists and the card diff touches an input or the pack, the `--check` command, the verdicts (failed
  names the files and the fix command; a generator that cannot run is an environment error, never "stale"), that it never
  runs the server unit suite, and the writer's automatic regeneration and commit at the docs stage. Also update the bullet
  "A project with no confirmed check of a kind is unaffected" (the pack check runs even with no confirmed checks when it
  applies).
- `docs/RUNNER.md` release prep (around "Project commands run in the sandbox" / the assistant pack step): one sentence saying
  that cards keep the pack fresh, so the step normally changes nothing and stays as the safety net.
- `docs/ARCHITECTURE.md` (the "Assistant help by topic" bullet, ~line 2901) and `docs/design/ai-assistant.md` (the generator
  line): mention `--check` and that the pack is kept fresh per card.

## Files to change

| File | Change |
|---|---|
| `apps/server/src/assistant/pack-builder.ts` | `packDrift()` |
| `apps/server/scripts/build-assistant-pack.ts` | `--check` mode |
| `packages/shared/src/release/docs-prep.ts` | argv, command, name, inputs, `assistantPackInputChanged`, `touchesAssistantPack` |
| `apps/runner/src/checks/assistant-pack.ts` (new) | `assistantPackApplies`, `outsidePack`, `packDriftLines`, `judgePack`, `changedPaths` (moved), `regenerateAssistantPack` |
| `apps/runner/src/checks/run.ts` | built-in job, its verdict, refusal fix line, evidence cap |
| `apps/runner/src/shifts/supervisor.ts` | early-return condition; writer regeneration step and order |
| `apps/runner/src/git/release-docs-prep-assistant-pack.ts` | use the shared argv and `outsidePack` / `changedPaths` |
| `packages/shared/src/roles/builtin.ts` | writer instructions, version 7 |
| `docs/RUNNER.md`, `docs/ARCHITECTURE.md`, `docs/design/ai-assistant.md` | as above |

No database, protocol, schema or server change, and no new dependencies.

## Tests

- `apps/server/test/assistant-pack.test.ts`:
  - `packDrift()` on the repo is `[]`.
  - On a temporary copy (articles, `docs/assistant`, the pack): editing an article gives `stale …/topics/<slug>.md` (and the
    index when the title or summary changed); a hand edit of a topic gives `stale` for that file; an extra topic file gives
    `extra`; a deleted topic gives `missing`.
  - Two builds are identical (exists).
  - Use a temp dir from `AOM_TEST_TMP`/`os.tmpdir()`.
- `apps/runner/test/handoff-checks.test.ts` (fake spawn / launch):
  - stale output + article change → refused, naming the file and `pnpm --filter @aom/server assistant:pack`;
  - exit 0 → passed;
  - diff without inputs or pack → no "assistant pack" evidence and the launch is not called;
  - generator crash (exit 1, no marker) or `tsx: not found` → `error` with environment wording, not `failed`;
  - a tester handoff with a stale pack → blocks, owed by the builder;
  - a project with no confirmed checks but an article change still runs the pack check.
- Docs-stage regeneration (unit test of `regenerateAssistantPack`, plus one supervisor case in `handoff-checks.test.ts` with a
  writer at stage `docs`):
  - article change + generator writes a topic → one commit containing only pack paths;
  - article change + no diff → no commit;
  - no article change → launch never called;
  - generator touches a file outside the pack → refused.
- `apps/runner/test/release-docs-prep-assistant-pack.test.ts` still passes. Add a case: up-to-date pack → `files: []`,
  `regenerated: 0`.
- Leave the manual or integration checks in the test plan for the tester and UAT. Only unit suites should run in build.

## Acceptance criteria → design

| Criterion | Where |
|---|---|
| A help article edit ends the docs stage with the regenerated pack committed | Writer brief (in the docs commit) + runner regeneration at the writer's handoff (§4) |
| No extra commit when the pack doesn't change; no generator run without a help-article change | §4 steps 1 and 4 (`assistantPackApplies`, empty status → no commit) |
| A stale pack is refused, naming the files and the command; passes after regenerating | §3 `judgePack` + refusal fix line; the cache is per head, so a new commit reruns it |
| The check does not run on unrelated diffs | §3: the job exists only when `assistantPackApplies` |
| `assistantPackStep` still works and is a no-op on a fresh pack | §2: unchanged behaviour, shared argv; release test |
| `assistant-pack.test.ts` passes on development after such a card | The check blocks every handoff with a stale pack, so a stale pack cannot be merged |
| Writer brief and RUNNER.md describe it | §5, §6 |

## Risks and traps

- **pnpm argument forwarding.** Confirm `pnpm --filter @aom/server assistant:pack --check` reaches `process.argv`. Otherwise
  use `--` in `ASSISTANT_PACK_CHECK_ARGV`.
- **Exit code 1 is ambiguous.** Node also exits 1 on an uncaught error. "Failed" needs the marker lines; otherwise it is an
  environment `error`.
- **Offline sandbox.** The check runs with `network: 'none'` and the offline pnpm environment, after `refreshDependencies`.
  Missing `node_modules` shows up as a missing tool (error), as for lint.
- **The `live` flag.** Check mode must use the same `OPEN_SOURCE_LIVE || --open-source-live` logic as the write path, or the
  output differs.
- **Merge overlap.** `checks/run.ts` and `supervisor.handoffChecks` are also changed by GWP-116, GWP-118 and GWP-119 (same
  group). Keep the pack job self-contained: one job, one verdict branch.
- **The desk alert for a check that "cannot run" twice.** Its body says to "unconfirm the check", which a built-in check
  can't be. That is acceptable for now; reword only if it causes trouble.
- **Sources outside help.** `product-facts.md` and `pack-builder.ts` are included in the trigger on purpose. They feed the
  pack, and leaving them out would let the same failure through another door.
