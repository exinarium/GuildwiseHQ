# GWP-736: instructions name `aom hygiene run`, which does not exist; `ledger search` and `devops` drop words

Type: bug, small. Repository: GuildwiseHQ, target branch `development`. Lands after GWP-730 (same file
`apps/runner/src/aom/aom-cli.ts`).

## 1. The question

1. Agent instructions (DevOps prompt, DevOps role text) and `docs/RUNNER.md` tell DevOps to run `aom hygiene run`.
   The CLI has no `hygiene` verb, so the command answers "not available in this version" (exit 2). Should the verb
   come back, or should the text go? And which other `aom` commands named to agents are missing too?
2. `aom ledger search a b` sends only `a`, and `aom devops fix the build` sends only `fix`. Which other verbs that take
   free words have the same fault?
3. How can a test stop an instruction from naming a missing command again?

## 2. Findings

### 2.1 The `hygiene` verb is gone on purpose, and no session needs it

- The verb was removed in fd753dc86 ("Ask for far fewer local approvals ..."). Since then a hygiene request starts
  **no AI session**: `runner.ts:5393` and `runner.ts:6781` send every DevOps request that carries `hygiene` to
  `supervisor.handleStart(..., { devopsMode: 'hygiene' })`. `Supervisor.runHygieneShift` (`supervisor.ts:6268-6360`)
  runs `runHygiene` (or, with `gitByRunner`, leaves the git work to the routine housekeeping) plus the container scan.
  It then reports `devops_done` itself. The local approval is the "Tidy the code folders every day" tick
  (`safety.ts` row `hygiene`, `policy/gate.ts:774`, `setup --hygiene run|ask`).
- The rpc `hygiene.run` has no handler left (only its name in `packages/shared/src/protocol/ipc.ts:358`). The JSDoc at
  `supervisor.ts:6199-6203` is a leftover: it sits on top of `devopsInstall`.
- So no flow can work only through a session verb. **The text goes and the verb stays removed**, as the card wants.
  The answer to the open point in R1 is that no flow needs it.

### 2.2 Where `aom hygiene run` is still named

| Place | What reads it | Change |
|---|---|---|
| `packages/shared/src/prompt/devops.ts:630-631` ("Your job in this shift", `devops.hygiene` branch) | DevOps prompt (this branch is unreachable today, see 2.1) | replace the sentence |
| `packages/shared/src/roles/builtin.ts:251-252` (DevOps role v11, `## Repository hygiene`) | **every** DevOps session (role text) | rewrite the paragraph, bump the role to v12 |
| `packages/shared/src/hygiene/index.ts:436` (`renderHygieneRequest`) | the request text on the hygiene request's thread (server `commands/hygiene.ts:190`). It is also the `summary` a DevOps prompt would show | replace the last sentence |
| `packages/shared/src/devops/index.ts:43`, `:328` | code comments | reword the comments |
| `apps/runner/src/shifts/supervisor.ts:6199-6203` | stray JSDoc (code comment) | delete it |
| `docs/RUNNER.md:1599-1603` (command list "DevOps shifts (repository hygiene requests)") | docs | replace the block |
| `docs/RUNNER.md:4284-4289` and `:4341-4342` ("Repository hygiene (DevOps)") | docs | reword it: the runner runs the routine itself |
| `docs/ARCHITECTURE.md:1558`, `:2075` | docs, current-state description | reword it (one sentence each) |
| `docs/design/phases.md:869,878`, `docs/design/git-free-and-devops-instructions.md:74`, `docs/investigations/*` | dated design and investigation records | **leave them**: they are history, not instructions |
| `e2e/tests/hygiene.spec.ts:27`, `apps/runner/test/devops-app-supervisor.test.ts:15,248` | comments in tests | leave them (builders do not edit E2E specs, and a stale comment is not an instruction) |

### 2.3 Every other `aom` command named to agents exists

I extracted every `aom <word>` from `packages/shared/src/prompt/*.ts`, `packages/shared/src/roles/*.ts`,
`packages/shared/src/devops/*.ts`, `packages/shared/src/hygiene/*.ts` and `docs/RUNNER.md`. I compared the result with
the keys of `VERBS` (`aom-cli.ts:2249`), including `ceo`, `browser`, `backlog` and `e2e-change`. Only two words are
not verbs:

- `hygiene`: the fault above.
- `command`: prose, not a command ("this agent may run only the aom command in the shell", the runtime message quoted
  in RUNNER.md:1958). The guard must not flag it (see 3.3).

`aom-env` and `aom-runner` are other programs. A hyphen follows `aom` there, not a space, so they never match.

### 2.4 Free words: which verbs drop them

`parseArgs` (`aom-cli.ts:202`) already splits flags from positionals, so a handler that reads only one positional loses
the other words without a word of warning. I walked every handler that reads `p.positionals`:

| Verb / sub-verb | Positional meaning | Today | Verdict |
|---|---|---|---|
| `ledger search <query>` | free text | `positionals[1]` only (`:2554-2559`) | **fault: fix** |
| `devops <text>` | free text | `positionals[0]` only (`:2928`) | **fault: fix** |
| `devops install <tool> [add\|remove <pkg>...]` | tool + list | all used (`:2917`) | OK, unchanged |
| `ceo show <kind> <ref...>`, `ceo search <in> <q...>`, `ceo route <q...>` | free text | `args.slice(1).join(' ')` / `args.join(' ')` | OK, already joined |
| `ceo workstation <ref...>` (`:2186`), `ceo dir add <path...>` (`:2214`) | free text | joined | OK |
| `graph query <words>` | free text | `slice(1).join(' ')` (`:3781`) | OK |
| `delegate <target> <task...>` | free text | `slice(1).join(' ')` (`:3870`) | OK |
| `browser fill\|type <selector> <text...>` | free text | `rest.join(' ')` (`:1495`), keeps "empty word present" | OK, do not touch |
| `test run <file>...`, `git fetch\|push <refspec>...`, `devops install ... <pkg>...` | lists | all used | OK |
| `question`, `comment`, `handoff`, `plan`, `brief`, `backlog suggest`, `doc file`, `consult *`, `report *`, `phase *`, `outbound draft`, `answer`, `escalate`, `devops-*`, `board *`, `session *`, `playbook run`, `prep *`, `risk`, `investigation record`, `design`/`investigate` | text only through flags (`--text`, `--note`, `--title`, ...) | no free positional text | OK, unchanged |
| `card <sub> [<REF>\|<path>]`, `block`, `group set <id>`, `ledger retire <id>`, `consult show <id>`, `outcome <id>`, `graph path\|explain\|impact <node>`, `skill show <key>`, `source attachment <key> [<file>]`, `run logs <svc>`, `env logs <svc>`, `maintenance benchmark-status <id>`, `repair <action>`, `toolchain add\|remove\|ensure <name>`, `deploy run <env>`, `risk <tier>`, `test runs [<id>]`, `test-services up <recipe>`, `file read\|list <path>`, `git status\|connect <provider>`, `session ... <id>` | an ID, a ref, a name or a path | one word | **not changed** (card R5). After GWP-730 a surplus word there is a usage error, not a silent loss |

So exactly two verbs have the fault. The rule that catches the class: a command that GWP-730's table marks **free**
must use **all** its positionals. Every free entry in GWP-730's list (devops, test run, git push, browser fill/type,
delegate, ledger search, graph query, the ceo text commands) is joined or used as a list once this card lands.

## 3. Options and decisions

### 3.1 Hygiene: restore the verb or remove the text

| Option | Pro | Con |
|---|---|---|
| A. Restore `aom hygiene run` | old text becomes true | brings back a session path the owner removed on purpose (quiet approvals); there is no rpc handler left; out of scope (card: "do not restore") |
| **B. Remove the text and say the runner does it** | matches the code (2.1); small | role text changes, so the DevOps role goes to v12 |

**B.** The role text is part of every DevOps session, so it matters most. The prompt branch is dead code today, but it
is fixed too, so a later change cannot bring the old sentence back.

### 3.2 Free words: where to join

| Option | Pro | Con |
|---|---|---|
| a. Join in `parseArgs` (one `text` field) | one place | `parseArgs` does not know which positionals are text and which are sub-verbs or IDs; it would break `card <REF>`, `devops install`, ... |
| **b. One helper `freeText(p, from)` next to `one`/`many`/`has`, used by the free-text handlers** | small; explicit per verb; a single quoted word gives the same string | every new free-text verb has to call it (GWP-730's table already forces the author to decide "free") |
| c. Leave it to GWP-730 to refuse the extra words | no change here | not what the owner wants: "send all the words" |

**b.**

### 3.3 Guard test: where and how

| Option | Pro | Con |
|---|---|---|
| a. In `packages/shared/test` | next to the texts | `shared` cannot import the runner's `VERBS` (wrong dependency direction) |
| **b. In `apps/runner/test`** (the runner depends on `@aom/shared`) | sees both `VERBS` and every renderer and role | none |
| c. Extend GWP-730's `aom-examples.test.ts` only | reuses its source collector | it checks that the parser accepts the examples, not that the verb exists; its "hygiene" exception has to go anyway |

**b**, a new file. It reuses GWP-730's source collector when that is exported (see section 6). Without it, the file
reads the sources itself.

## 4. Design

### 4.1 R1: hygiene text (`packages/shared`, docs)

**`packages/shared/src/prompt/devops.ts:631`**: replace the hygiene sentence with:

```ts
: devops.hygiene
  ? 'This is a repository hygiene request. The runner does the tidy-up on its own (a fixed routine with its own approval on this computer), so there is nothing for you to run: do not run git commands for it, and end the request with `aom devops-done --summary "<what you saw>"`.'
```

**`packages/shared/src/roles/builtin.ts:251-252`**: keep the heading `## Repository hygiene` (`DEVOPS_SCAN_DROP` in
`prompt/lean.ts:69` drops it by that title). Replace the first three sentences and keep the rules sentences word for
word:

```
## Repository hygiene
The runner tidies this workstation's project repositories on its own, once a day and when the manager asks: a fixed routine with its own approval on this computer, with no session for you and nothing for you to run. Rules it enforces and you keep: the working branch is confirmed by the manager, never guessed. While a repository has none you do not commit, pull or push there; the uncommitted changes are reported and the manager is asked on the desk which branch it is (the options are the repository's branches). A dirty tree on a branch that is not the working branch is reported, not committed. Conflicts and authentication failures are reported to the manager through the BA; do not force-push, reset or discard anything to make them go away. When a new intake starts or a phase is created or activated, the question "keep the working branch or name a new one" goes to the manager in your name; you have nothing to do for it.
```

- Bump the DevOps role `version: 11` to `12` (`builtin.ts:603`). Agents only follow a newer version
  (`builtin-version-snapshot.test.ts`). Regenerate `packages/shared/test/fixtures/builtin-definitions.snapshot.json`
  with `UPDATE_BUILTIN_SNAPSHOT=1 npx vitest run test/builtin-version-snapshot.test.ts` (in `packages/shared`). Only the
  devops entry may change.
- `packages/shared/test/devops-role-sections.test.ts`:
  - `is version 11` becomes 12.
  - "every sentence of the previous text is still there": keep the v10 fixture and add an explicit
    `RETIRED_IN_V12` list of the sentences removed on purpose (expected: "Once a day (and when the manager asks) you
    get a repository hygiene request ...", "Run `aom hygiene run`; it ends the request.", "It fetches and pulls,
    commits uncommitted changes to the working branch and pushes, ..."). Filter them out of the check, and assert that
    each one is really gone from the text. Take the exact strings from the test's own `sentences()` output. Do not
    edit `fixtures/devops-role-v10.md`.
  - Line 51: remove `'aom hygiene run'` from the "still there" list and assert `md` contains `## Repository hygiene`
    instead. Line 66 (`not.toContain`) may stay.
- Snapshot `packages/shared/test/__snapshots__/devops-instructions/builtin-role.md`: only the hygiene paragraph
  changes. `hygiene.md` does not change (`renderDevopsInstructions` has no "Your job" part).

**`packages/shared/src/hygiene/index.ts:436`**: replace the last sentence ("Run `aom hygiene run`: it does exactly
that, ...") with: "The runner does this on its own as a fixed routine: it refuses to commit or push to a repository
whose working branch is not confirmed, logs what it did and ends this request." Fix the two comments in
`devops/index.ts:43,328` ("repository hygiene, run by the runner").

**`apps/runner/src/shifts/supervisor.ts:6199-6203`**: delete the stray JSDoc (comment only).

**`docs/RUNNER.md`**:
- Lines 1599-1603: replace the block with one paragraph: **Repository hygiene requests** start no DevOps session:
  the runner tidies the repositories itself as a fixed routine (see "Repository hygiene" below).
- Lines 4286-4289: "... the server sends the workstation a repository hygiene request listing the project
  repositories: ... The runner does not start a DevOps session for it: its own git code, a fixed routine with its own
  approval ("Tidy the code folders every day" on Approvals on this computer), runs as your user with your git
  credentials, and for each repository:"
- Lines 4340-4342: "The commands that changed something are logged in the request's record (`devops_done`)." Also: "The
  DevOps agent may `git push` from its own shell ...; the pushes of the tidy-up are the runner's, not the model's."
- Keep line 4575 as it is.

**`docs/ARCHITECTURE.md:1558,2075`**: same correction (the runner's fixed routine, no session, no verb).

Do not change `apps/runner/src/devops/hygiene.ts`, `housekeeping.ts`, the schedule or the approval.

### 4.2 R4/R5: free words (`apps/runner/src/aom/aom-cli.ts`)

Add the helper next to `one`/`many`/`has` (`:364-366`):

```ts
/**
 * The free words of a command from positional `from` on, joined with single spaces (`aom ledger search a b` -> "a b").
 * One quoted word comes back exactly as given. Undefined when there is none. Flags are never part of it (parseArgs).
 */
const freeText = (p: Parsed, from: number): string | undefined =>
  p.positionals.length > from ? p.positionals.slice(from).join(' ') : undefined;
```

`ledger search` (`:2554-2560`). Keep today's guard, so `""` stays a usage error:

```ts
if (p.positionals[0] !== 'search' || !p.positionals[1]) throw new UsageError(...);
const result = await rpc(ctx, 'ledger.search', { query: freeText(p, 1), scope: one(p, 'scope') ?? 'all' });
```

`devops` (`:2928`), after the `install` branch, which stays as it is:

```ts
const text = freeText(p, 0) ?? one(p, 'text');
```

- A single quoted argument: `slice(1).join(' ')` of one element is that element, so the request is byte-identical.
- Flags before, between or after the words: `parseArgs` already takes them (and their values) out of `positionals`. A
  switch such as `--json` takes no value. A value flag such as `--scope decision` takes its value. Nothing ends up in
  the text.
- `aom devops install ...` keeps its own branch. `aom devops "install docker"` (quoted) is one positional and not equal
  to `install`, so it is text, as today.
- Exit codes and the unknown-verb answer do not change. `hygiene` stays out of `VERBS`.
- Usage strings stay as they are (`"<query>"` and `"<request>"` remain correct). You may add "(quoting is optional)"
  but it is not needed.
- Optional: move the existing `slice(n).join(' ')` sites (`graph query`, `delegate`, `ceo show/search/route`,
  `ceo workstation`, `ceo dir add`) to `freeText`. The behaviour stays the same; skip it if it touches GWP-730's lines.
  Do not touch `browser fill/type`: it keeps an empty word ("present") on purpose.

GWP-730's table: `ledger search` and `devops` must be marked `'free'` there. If GWP-730 landed them with a number (1),
change those two entries to `'free'` in this card. That is the only edit to its table.

### 4.3 R2/R3: guard test (`apps/runner/test/aom-instruction-verbs.test.ts`, new)

**Verb list.** Use the accessor from GWP-730 if it exports one (its completeness test compares against `VERBS`).
Otherwise add one line after the `VERBS` table in `aom-cli.ts`:

```ts
/** The verbs `runAom` dispatches (plus `help`, which it answers itself): what instructions may name. */
export const AOM_VERB_NAMES: readonly string[] = Object.freeze([...Object.keys(VERBS), 'help']);
```

**Sub-verbs.** Take them from GWP-730's table (`AOM_LOOSE_WORDS`, keys `'verb sub'`). Check the second word only for a
verb whose table has `'verb sub'` keys and neither a bare `'verb'` nor a `'verb *'` key (a closed set of sub-verbs),
and only for mentions inside a code span or code line (see the rule below). If that is not practical with the table as
landed, check verbs only and say so on the card (R3 allows it).

**Extractor** (pure, exported from the test file or a small `test/aom-mentions.ts` helper):

```ts
// `aom <verb> [<sub>]` named in a text. A hyphen after aom (aom-env, aom-runner) is another program.
const MENTION = /(?<![\w/.-])aom ([a-z][a-z0-9-]*)(?: ([a-z][a-z0-9-]*))?/g;
// prose words after "aom", never commands; each must not be a verb (asserted)
const PROSE = new Set(['command', 'commands', 'cli', 'shim', 'verb', 'verbs']);
export function unknownAomCommands(text: string, verbs: ReadonlySet<string>, subsOf: (v: string) => ReadonlySet<string> | null): string[]
```

- `subsOf(v)` returns null when the verb's sub-verbs are open or free (then no sub check). Stop the sub-verb at `|`
  (`aom git fetch|merge-main`, which the regex already does). Never check a placeholder (`<...>`), a flag or a quoted
  word (the regex already skips them).
- The result: `file:line: aom <verb> [<sub>]` for each unknown command, so the failure message names the place.

**Sources** (all read or rendered in the test, no network and no runner):
1. Every `BUILTIN_ROLES` entry's `instructions` and `coreRules`.
2. The rendered DevOps prompt for a plain, a run, a scan and a **hygiene** request
   (`renderDevopsPrompt({ ...plain, hygiene: { trigger: 'manual', repos: [] } })`): this is the AC case, it must name
   no unknown command, and it must contain "The runner does the tidy-up on its own".
3. The source text of `packages/shared/src/prompt/**/*.ts`, `packages/shared/src/roles/*.ts`,
   `packages/shared/src/devops/*.ts` and `packages/shared/src/hygiene/index.ts`, read with `readFileSync` relative to
   the test file (`new URL('../../../packages/shared/src/...', import.meta.url)`). This catches renderer branches that
   are hard to build a brief for. If GWP-730 exports its collector (the renderers, `rawShiftTexts`, the CEO brief),
   add that too.
4. `docs/RUNNER.md` in full.
5. `USAGE` of `aom-cli.ts` (shown by `aom help`).

**Cases.**
- Each source has `[]` unknown commands.
- Negative: `unknownAomCommands('Run `aom hygiene run` now.', ...)` gives `['aom hygiene run']`. A made-up command in
  a fixture string (`aom frobnicate --x 1`) is flagged. A made-up sub-verb of a closed verb (`` `aom run bogus` ``) is
  flagged when the sub check is on. `the aom command`, `aom-env --timeout 5 -- x` and `aom-runner doctor` give `[]`.
- `PROSE` and `AOM_VERB_NAMES` share no word.
- Remove the `hygiene` exception from GWP-730's `aom-examples.test.ts` (its report: "only exception hygiene"). It is not
  needed any more.

### 4.4 Tests for R4/R5 (`apps/runner/test/aom-cli.test.ts`, or a new `aom-cli-free-text.test.ts` with the same `setup()` pattern)

1. `ledger search a b` sends `{ method: 'ledger.search', params: { query: 'a b', scope: 'all' } }`. `ledger search "a b"`
   (one argv element) sends the same. `ledger search cookies --scope decision` stays as the existing test at `:150`
   has it.
2. Flags around the words: `ledger search --scope decision a b`, `ledger search a --scope decision b` and
   `ledger search a b --scope decision` all give `query: 'a b', scope: 'decision'`.
3. `devops fix the build` sends `{ text: 'fix the build' }`. `devops "fix the build"` sends the same. The existing
   `devops 'start the app'` test (`:332`) is unchanged. `devops fix --repair remove-stale-lock --lock index the build`
   gives `text: 'fix the build'` and the repair params. `devops --text "x"` still works.
4. `devops install pnpm` still calls `devops.install` (regression).
5. `ledger search` with no word and `ledger search ""` are still usage errors (exit 1, no rpc).
6. `runAom(['hygiene', 'run'])` returns 2 and prints "is not available in this version".
7. A unit test of `freeText`: undefined, one word, several words, `''`.

## 5. Acceptance criteria mapped to the design

| AC | Covered by |
|---|---|
| No instruction from `packages/shared/src/prompt` and no part of `docs/RUNNER.md` names `aom hygiene run` or another missing command | 4.1 (all sites of 2.2); 2.3 shows hygiene is the only one; guard 4.3 sources 1-4 |
| A new test compares the commands named in the instructions with VERBS and fails on a made-up one | 4.3 (`aom-instruction-verbs.test.ts`, negative cases) |
| `ledger search a b` sends 'a b'; the quoted form is unchanged | 4.2, tests 4.4 #1, #5 |
| `devops fix the build` sends 'fix the build'; the quoted form is unchanged | 4.2, tests 4.4 #3, #4 |
| Flags before, between or after the words keep working and stay out of the text | `parseArgs` as it is; tests 4.4 #2, #3 |
| Every other free-text verb checked; the faulty ones fixed; the lists are on the card | 2.4 (checked: all the rows; fixed: `ledger search`, `devops`). The builder copies this list into the handoff |
| `hygiene` not reintroduced; the tidy-up routine and its approval unchanged | 2.1, 4.1 (no change to `devops/hygiene.ts`, `housekeeping.ts`, schedule, gate); test 4.4 #6 |
| Each change has tests; type check, lint, aom-cli tests and DevOps snapshot tests pass (snapshot changes only for the removed text) | 4.1 snapshot note, 4.3, 4.4; `pnpm typecheck`, `pnpm lint` (`biome check .`), `apps/runner` and `packages/shared` vitest |

## 6. Assumptions about unlanded dependencies (GWP-730)

1. GWP-730 adds `AOM_LOOSE_WORDS` and marks `ledger search` and `devops` as `'free'`. If it marks them with a number,
   this card changes those two entries to `'free'` (4.2). Otherwise `aom ledger search a b` would be refused.
2. GWP-730 checks the loose words in `runAom` before the handler. The join here happens inside the handlers, so the
   two do not overlap. If GWP-730 moved the positional reading into a shared place, call `freeText` from there.
3. GWP-730's completeness test needs the list of verbs and may export it. If it does, the guard uses that export and
   does not add `AOM_VERB_NAMES`.
4. GWP-730's `aom-examples.test.ts` exempts `hygiene`. This card removes that exception. If GWP-730 exports its
   instruction collector or normaliser, the guard reuses it for its sources.
5. The sub-verb check reads the `'verb sub'` keys of GWP-730's table. If the table has another shape, check verbs only
   and record that on the card.

## 7. Risks

- **Role version.** The DevOps role text changes, so it must go to v12 with the snapshot JSON regenerated. Without
  that the change never reaches production. Organisations with their own copy of the DevOps role keep the old sentence
  (they have to update it themselves). That is harmless, because no hygiene session starts.
- **False positives in the guard.** Prose such as "the aom command" is handled by `PROSE`. Each entry is asserted not
  to be a verb, so the list cannot hide a real command.
- **Behaviour change for unquoted text.** `aom devops fix the build` used to send "fix". Now it sends the whole
  sentence. This is the wanted fix, and nobody relied on the truncation.
- Size: about 120-180 changed lines (helper and two call sites, role and docs text, a new guard test file, test
  updates). Not large.

## 8. Follow-ups (outside this card)

- The IPC method name `hygiene.run` (`packages/shared/src/protocol/ipc.ts:358`) and its mention in
  `devops/requests.ts:97,245` have no handler left. Remove them in a clean-up card.
- The stale comment in `e2e/tests/hygiene.spec.ts:27`: the tester can fix it when that spec is next touched.
