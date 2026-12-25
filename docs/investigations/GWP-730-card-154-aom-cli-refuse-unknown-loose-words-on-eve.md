# GWP-730: aom CLI refuses unknown loose words on every command (arity table) and benchmark-status --wait polls

## 1. Question

1. Every `aom` handler in `apps/runner/src/aom/aom-cli.ts` ignores the loose words (positionals) it does not read.
   GWP-716 added `noLooseWords` for 8 commands only. How do we refuse a surplus word on every command and sub-command
   through one table without breaking any command that agents are shown?
2. `aom maintenance benchmark-status <run id> --wait <n>` blocks inside one RPC (the server waits up to 30 min). On the
   loopback `fetch` fallback a call longer than 300 s hits the header timeout. How should it poll?

## 2. Findings

### 2.1 Dispatch and the existing check

- `runAom` (aom-cli.ts:4217) looks the verb up in `VERBS` (aom-cli.ts:2249, ~75 verbs), parses with
  `parseArgs(rest, verb)` and calls the handler inside one `try`. A `UsageError` prints `aom <verb>: <message>`, exit 1.
- Sub-commands are dispatched inside each handler (`p.positionals[0]`, sometimes `[1]`), several in helper functions
  (`reportVerb`, `phaseVerb`, `orgDesign`, `browserVerb`, `ceoVerb`, `ceoBacklog`, `testRun`, `cardDraft`,
  `investigationReport`).
- `noLooseWords(p, command, takes)` (aom-cli.ts:406) throws
  `aom <command> does not take "<word>": give its values with their flags (quote a text with spaces)` for
  `p.positionals[takes]`. Callers today: `question` (0), `devops-question` (0), `devops-done` (0),
  `consult ask` (1, or 2 with `--propose-order FIRST THEN`), `run <sub>` (1, `logs` 2), `maintenance benchmark-status` (2),
  `repair <action>` (1, any action), `ceo devops` (1).
- Two handlers have their own check with a different message: `file` (`extra.length > 0` gives `FILE_USAGE`) and
  `fetch-pinned` (`p.positionals.length > 0` gives its usage). No test asserts those messages for a loose word.
- The browser ops are exported as `BROWSER_OPS` (apps/runner/src/browser/rpc.ts) and match `browserVerb`.

### 2.2 Commands that take free words

From the handlers (these join or forward their remaining words): `devops "<request>"` and `devops install <tool> add|remove <pkg>...`,
`test run <file>...`, `git push|fetch --repo <dir> <refspec>...`, `browser fill|type <selector> <text...>`,
`delegate <target> "<task>"`, `graph query "<words>"`, `ceo show <kind> <ref...>`, `ceo search <in> <q...>`,
`ceo route <q...>`, `ceo diag workstation <name...>`, `ceo dir add <path...>`, `sudo` (removed; answers the same text
for anything). `ledger search` reads only `positionals[1]` but the card names it free, so it stays free.
Internal hooks that agents never call (`skill-guard`, `subagent-guard`, `subagent-deadline`, `subagent-done`,
`devops-guard`, `ceo-permission-mcp`, `browser-mcp`, `ceo guard`) must never be refused: a refused `skill-guard` or
`subagent-deadline` blocks every call of the session. They are marked free.

### 2.3 Examples shown to agents (prototype run)

I ran a throw-away extractor (outside the repository) over `packages/shared/src/prompt/*.ts`,
`packages/shared/test/__snapshots__/**`, `packages/capabilities/skills/**/SKILL.md`, `docs/RUNNER.md` and
`apps/web/src/help/articles/*.md`: every `` `aom ...` `` span and every line that starts with `aom `, normalised
(rules in 3.4), parsed with the real `parseArgs` and checked against the table of 3.2. Result: 260 distinct minimal forms
and 280 maximal forms; every failure left was an extraction artefact (fixed by the rules in 3.4), plus these real ones:

1. **`--decision` is a boolean flag, but the CEO is shown it with a value**: `aom ceo correction record [--decision <id>]`
   (apps/server/src/ceo/brief.ts:493, `CEO_USAGE`) and `aom ceo act approve-step --card <REF> --decision approve|send_back|escalate`,
   `approve-devops --decision approve|reject`, `approve-recipe ... --decision`, `approve-definition --decision`,
   `finish-with-gap --decision finish|keep_open`. Today `parseArgs` makes `decision: 'true'` and the value a loose word
   that is dropped, so the server receives `decision: 'true'` (apps/server/src/ceo/actions10.ts compares
   `p.decision === 'approve'`). This is a live bug, and with the table these documented commands would be refused.
   Fix in the parser: `takesValue` also returns true for `verb === 'ceo' && key === 'decision'`
   (`aom investigation record --decision` stays a switch: verb `investigation`).
2. **`aom hygiene run`** is shown in the DevOps prompt (packages/shared/src/prompt/devops.ts:631) and docs/RUNNER.md:1601,
   but there is no `hygiene` verb in `VERBS`: today it answers "not available in this version" (exit 2). Pre-existing drift,
   outside this card: keep it as the one named exception of the examples test and file a backlog suggestion.
3. `consult answer|... --order <FIRST> <THEN>` and `consult ask --propose-order <FIRST> <THEN>` put the second card in the
   loose words (`consultOrderOf` reads `p.positionals[1]`). A per-command maximum cannot express "one more when the flag
   has no comma". Fix in the parser (3.3), so both commands take 0 loose words.

No other documented example is refused by the proposed table.

### 2.4 benchmark-status

- Client (aom-cli.ts:3647): one `maintenance.benchmark.status` RPC with `wait: <minutes>`; prints `JSON.stringify(result)`
  and returns 0 whatever the job state; an `ok: false` answer (unknown run, permission off) throws: exit 1.
- Server (apps/runner/src/maintenance/benchmark.ts:586): without `wait` (or `wait: 0`) `status` answers at once with
  `{ runId, state, exit, result, out, withheld, flagged, copiedTo, tail }`; `state` is `running` until the job ends
  (`completed | failed | stopped | timed_out`). So a non-blocking status call already exists; no server change is needed.
- Loopback fallback: `ipcFetch` (aom-cli.ts:4427) uses `socketFetch(AOM_IPC_SOCKET, tcp)`; when the socket cannot be
  reached (ENOENT, ECONNREFUSED...) it falls back to `fetch` (undici, 300 s header timeout) or the sandbox proxy.
- Model: `repair status --wait` (aom-cli.ts:3673): status call without waiting, `sleep(min(5000, left))`, loop until done
  or the deadline.

## 3. Design

### 3.1 Options compared

| Topic | Option | Verdict |
| --- | --- | --- |
| Where the arity lives | A: one table keyed by command path, checked in `runAom` before the handler | **chosen**: one place, before any RPC, testable without a server |
| | B: `noLooseWords` call in every handler | rejected: ~150 call sites, easy to forget, no completeness test |
| | C: table drives sub-command dispatch (handlers rewritten) | rejected: refactor of every handler, high risk for 2.0 |
| 'free' | a value in the same table (`number \| 'free'`) | **chosen** (the card asks for one table, each entry a number or free) |
| consult FIRST THEN | parser takes both words as the flag value (`FIRST,THEN`) | **chosen**: entries stay plain numbers |
| | function entries (`(p) => number`) | rejected: breaks "number or free" |
| benchmark wait | client polls status without `wait` every 10 s (like repair) | **chosen**: every call returns at once; works with a fake clock |
| | long-poll with `wait <= 1 min` per call | rejected: needs real time in tests, the loop cannot tell a fast fake server from a finished wait |

### 3.2 The table (apps/runner/src/aom/aom-cli.ts, next to `noLooseWords`)

```ts
/** Loose words a command takes after its command words: at most n, or 'free' (it joins or forwards them). */
type LooseWords = number | 'free';

/**
 * Every aom command and sub-command (GWP-730): the loose words it takes after its command words. Keys are command
 * paths: 'verb', 'verb sub', 'verb sub sub'. 'verb *' matches any one sub-command word (its actions are defined
 * elsewhere: the runner's repair actions; `run` keeps naming an unknown sub-command). A word too many is a usage
 * error before anything is sent. Flags and their values are never loose words.
 */
export const AOM_LOOSE_WORDS: Readonly<Record<string, LooseWords>> = { ... };
```

Lookup (`looseWordsEntry(verb, positionals)`): the first key that exists of `verb P0 P1` (2 words used), `verb P0`
(1), `verb *` (1, only when P0 exists), `verb` (0). No key: no check (a verb without that sub-command; the handler
refuses it with its own usage before any RPC, as today). Check:

```ts
function checkLooseWords(verb: string, p: Parsed): void {
  const e = looseWordsEntry(verb, p.positionals);
  if (!e || e.takes === 'free') return;
  // the same error as GWP-716: names the first surplus word and the command path
  noLooseWords(p, e.command, e.used + e.takes);
}
```

`e.command` is `[verb, ...positionals.slice(0, used)].join(' ')` (so `repair status`, `run bogus`, not `repair *`).
In `runAom`: `const parsed = parseArgs(rest, verb); checkLooseWords(verb, parsed); return await handler(ctx, parsed);`
inside the existing `try`, so the output stays `aom <verb>: aom <command> does not take "<word>": ...`, exit 1.
Export `AOM_LOOSE_WORDS`, `looseWordsEntry` (or `checkLooseWords`) and the verb names (`export const AOM_VERBS =
Object.keys(VERBS)`) for the tests.

The table (proposed; the prototype accepts every documented example with it). Values are the words AFTER the key:

| Verb | Entries |
| --- | --- |
| file | `file read` 1, `file list` 1 |
| deploy | `deploy run` 1, `deploy trial` 1, `deploy status` 1, `deploy probe` 0 |
| recipe, setup, runner, doc, bug | `recipe save` 0, `setup propose` 0, `runner restart|status|logs` 0, `doc file` 0, `bug triage` 0 |
| card | `card` 1 (the `<REF>` of a BA task), `card create` 0, `card update|specify|facts|show|comment|attach|attachments` 1 |
| ledger | `ledger search` free, `ledger retire` 1 |
| no sub-command, 0 | `comment`, `question`, `handoff`, `plan`, `brief`, `e2e-change`, `publish`, `digest`, `devops-approval`, `devops-outside`, `devops-question`, `devops-done`, `devops-not-needed`, `devops-still-needed`, `answer`, `escalate`, `finalize`, `investigate`, `transcript`, `fetch-pinned`, `design` |
| no sub-command, 1 | `block` (card ref), `risk` (tier), `outcome` (outcome id) |
| group | `group set` 1, `group clear` 0 |
| review, design-review | `review approve|changes` 0, `design-review approve|send-back` 0 |
| test | `test pass|fail|suite` 0, `test run` free, `test runs` 1 |
| env | `env info|restart|suites` 0, `env logs` 1, `env suites propose` 0 |
| devops | `devops` free, `devops install` free |
| repo, git | `repo create` 0; `git push` free, `git fetch` free, `git merge-main|verify-merge` 0, `git status|connect` 1 |
| test-services | `test-services up` 1 |
| consult | `consult answer|decide|no-answer|clarify|agree|reply|ask` 0, `consult show` 1 |
| batch, intake | `batch done|ask|skip|fail` 0, `intake map|unmapped` 0 |
| design | `design` 0, `design confirm|revise` 0 |
| investigation, outbound | `investigation record` 0, `outbound draft` 0 |
| org | `org catalogue|department` 0, `org role draft` 0, `org workflow draft|variant` 0, `org validate|submit` 1 |
| phase | `phase list|propose|ready|report|results` 0, `phase assign|submit` 1, `phase followup brief|done|fail` 1 |
| prep, report | `prep done|fail` 0; `report brief|mail-draft|mail-draft-fail|spec-card|spec-card-fail` 0, retired `report triage|notes|signals|floor` 0 |
| run | `run info|status|step|service|ready|fail` 0, `run logs` 1, `run *` 0 (an unknown sub-command keeps today's `run <sub> does not take` error) |
| maintenance | `maintenance containers|ci-rerun|vault-file|benchmark|restore-points|restore` 0, `maintenance benchmark-status` 1 |
| repair | `repair *` 0 (the actions are the runner's; every action keeps the GWP-716 message `repair <action>`) |
| toolchain | `toolchain list` 0, `toolchain ensure|add|remove` 1 |
| graph | `graph query` free, `graph path` 2, `graph explain|impact` 1 |
| source | `source read` 0, `source attachments` 1, `source attachment` 2 |
| ceo | `ceo snapshot|costs|recommend|owner-word|notify|review-reply|devops|delegate|draft-cards|done|report` 0; `ceo show|search|route` free; `ceo act` 1; `ceo desk present|waiting|decide|clarify|leave` 0; `ceo task create|update|list` 0; `ceo memory propose|confirm` 0; `ceo correction record` 0; `ceo job start|log|repeats` 0; `ceo backlog add|list` 0, `ceo backlog update|send` 1; `ceo topic list|propose` 0; `ceo order invoke` 1, `ceo order decline|done` 0; `ceo diag server` 0, `ceo diag workstation` free; `ceo dir add` free; `ceo guard` free (hook) |
| browser | `browser open|click|wait|press` 1, `browser fill|type` free, `browser snapshot|screenshot|console|status|close` 0 |
| backlog, skill, playbook | `backlog suggest` 0; `skill show` 1, `skill list` 0; `playbook run` 1 |
| delegate, sudo | free |
| session | `session show|ask|answer|propose|phase|draft|validate` 0, `session note add` 0, `session note update|remove` 1, `session step` 1 |
| board | `board show|add|next|pause|converge|cast|score|minutes` 0, `board disagreement add` 0 |
| hooks (free) | `devops-guard`, `skill-guard`, `subagent-guard`, `subagent-deadline`, `subagent-done`, `ceo-permission-mcp`, `browser-mcp` |

Write one key per line (`'review approve': 0,`), grouped by verb in `VERBS` order, with a one-line comment on each
`free` entry saying why (joins the words / forwards refspecs / internal hook).

### 3.3 Parser changes (`parseArgs`)

1. `takesValue`: add `(verb === 'ceo' && key === 'decision')` (finding 2.3.1). This changes what the CEO's
   `act approve-step|approve-devops|approve-recipe|approve-definition|finish-with-gap --decision <d>` and
   `correction record --decision <id>` send: the value instead of `'true'` (the documented behaviour; list it in the PR).
2. `consult` `--order` / `--propose-order`: take the next word; when it has no comma and the word after it exists and
   does not start with `--`, take that one too and store `FIRST,THEN`:

   ```ts
   // `aom consult answer --order FIRST THEN`: both cards are the flag's value (FIRST,THEN), never a loose word
   else if (verb === 'consult' && (key === 'order' || key === 'propose-order')) {
     const first = argv[i + 1];
     if (first === undefined) throw new UsageError(`--${key} needs a value`);
     const then = argv[i + 2];
     const two = !first.includes(',') && then !== undefined && !then.startsWith('--');
     value = two ? `${first},${then}` : first;
     i += two ? 2 : 1;
   }
   ```

   `consultOrderOf` then reads only the flag (`v.split(',', 2)`; no `p.positionals[1]`), and `consult ask` loses its
   own `noLooseWords` (the table gives 0). `--order P-1` alone still gives the usage error. The odd form
   `consult answer P-2 --order P-1` (never documented) is now refused.
3. Remove the per-handler checks folded into the table: the 8 GWP-716 `noLooseWords` calls, `extra.length > 0` in `file`
   (keep the rest of that condition) and `p.positionals.length > 0` in `fetch-pinned`. Those two now give the
   `noLooseWords` message instead of their usage text (one error style, as the card asks).

### 3.4 Tests (apps/runner/test, new file `aom-loose-words.test.ts` unless noted)

Use the `cli()` helper pattern of aom-cli-wait.test.ts (real `IpcServer`, recorded `calls`/`reports`) or a `fetch` stub
that records every request; both prove "nothing sent".

1. **Every bounded entry refuses one word too many** (AC 2): for each key with a number `n`: argv = key words (for
   `verb *` use `x-sub`) + `n` words `w1..wn` + `extra`. Expect exit 1, stderr contains
   `aom <command> does not take "extra"`, zero RPC and zero report calls. Also with `n` words: no
   `does not take` in stderr (the handler may still fail on a missing flag; that is fine).
2. **Free commands take several words** (AC 3): `devops fix the build please`, `test run a.spec.ts b.spec.ts c.spec.ts`,
   `git push --repo <dir> main v1 v2`, `browser fill #q hello big world`, `browser type #q a b c`,
   `delegate persona:x write the plan now`, `ledger search a b c`, `graph query who calls run`: exit 0 and the RPC params
   are as today (`graph.query` text joined, `delegate.run` task joined, `browser` value joined, `git.push` refspecs,
   `test.files` files, `devops.request` text = first word as today, `ledger.search` query = first word as today).
3. **Completeness** (AC 4): (a) the set of verbs in `AOM_LOOSE_WORDS` (first word of each key) equals `AOM_VERBS`;
   (b) every key's first word is a verb; (c) `browser` sub-keys equal `BROWSER_OPS`; (d) every sub-command word of a
   non-`*` key occurs in aom-cli.ts outside the table (a deleted sub-command fails); (e) a unit test of the comparison
   helper: a fake verb list with an extra verb gives a failure naming it, and a fake table with an extra key too.
   (f) every verb without a bare or `*` entry refuses an unknown sub-command `aom <verb> x-unknown` with exit 1 and
   nothing sent (proves "no entry" never lets a call through). Exclude the hooks and `sudo`.
4. **Examples** (AC 5, new file `aom-examples.test.ts`): sources `packages/shared/src/prompt/*.ts`,
   `packages/shared/test/__snapshots__/**`, `packages/capabilities/skills/**/SKILL.md`, docs/RUNNER.md,
   `apps/web/src/help/articles/*.md`, plus `apps/server/src/ceo/brief.ts` (the CEO brief, where the `--decision`
   examples are) and the `USAGE`/`CEO_USAGE` text of aom-cli.ts. Extract `` `aom ...` `` spans and lines starting with
   `aom `. Normalise (the prototype's rules, all needed):
   - drop `\``, `\'`, `${...}` templates; cut at ` # ` (comment), at two or more spaces followed by a letter or `(`
     (a description column), at a trailing `\`;
   - every `<...>` placeholder (spaces allowed) becomes one word `X`; `"..."` becomes `X`; a standalone `...` is dropped;
   - `(a | b)` becomes `a`; a top-level ` | ` ends the example; a word `a|b|c` becomes `a`;
   - check two forms: minimal (every `[...]` group removed) and maximal (brackets removed, content kept, only for groups
     whose content starts with `--`, `<` or `"`);
   - a last flag that needs a value (prose such as "`aom run fail --reason`") gets `X` appended;
   - skip examples whose verb is not a word (`aom ...`, `aom <verb>`), and the named exception `hygiene` (not a verb, see
     2.3.2) in a list with its reason. An unknown verb anywhere else fails the test.
   Each example goes through `parseArgs` + `checkLooseWords`; a failure prints the example and its file. Tokenise with
   the shell rules of `parseCommandLine` from @aom/shared if it fits, else a quote-aware split.
5. **GWP-716 regression** (AC 6): keep every test in aom-cli-wait.test.ts as it is except the one in 3.5.
6. **benchmark-status** (AC 7), in aom-cli-wait.test.ts: see 3.5.
7. Parser: `parseArgs(['answer','--order','P-1','P-2'],'consult')` gives flag `P-1,P-2` and no positionals;
   `['--decision','approve'], 'ceo'` gives `decision: ['approve']`; `['record','--decision'], 'investigation'` stays
   `'true'`. `aom ceo act approve-step --card C-1 --decision approve --reason r --confidence 0.9` sends
   `params.decision: 'approve'`.

### 3.5 benchmark-status --wait polls (R5)

In the `maintenance` handler:

```ts
/** How often `aom maintenance benchmark-status --wait` asks for the run's state (each call answers at once). */
const BENCHMARK_POLL_MS = 10_000;
...
} else if (sub === 'benchmark-status' && p.positionals[1]) {
  const runId = p.positionals[1];
  const waitMs = waitMsOf(p, { unit: 'minutes', max: 30, zeroOk: true });
  const now = ctx.now ?? Date.now;
  const until = now() + (waitMs ?? 0);
  // short calls only: a status that waits inside one call outlasts the 300 s header limit of the loopback fallback
  for (;;) {
    r = await rpc(ctx, 'maintenance.benchmark.status', { runId });
    const left = until - now();
    if ((r as { state?: string } | null)?.state !== 'running' || left <= 0) break;
    await sleepOf(ctx)(Math.min(BENCHMARK_POLL_MS, left));
  }
}
```

The final print (`JSON.stringify(r, null, 2)`) and exit 0 stay; an `ok: false` answer still throws (exit 1). Without
`--wait`: exactly one call `{ runId }` (as today). The wire never carries `wait` any more; leave the server's `wait`
support in `BenchmarkService.status` untouched (no server change). Note the card's test plan says a failed job ends
"with the same non-zero exit as today": today a failed job prints its status with exit 0; keep that (exit 1 only when
the RPC itself is refused).

Tests:
- Replace the first benchmark test (aom-cli-wait.test.ts:232): `--wait 5`, `--wait 90s`, `--wait 45`, no wait, with a
  server answering `state: 'completed'`, each make one call with params `{ runId: 'B1' }`.
- New: fake loopback. `ctx.fetch = ipcFetch({ AOM_IPC_SOCKET: '<tmp>/missing.sock' }, loopback)` so `socketFetch`
  fails with ENOENT and falls back to `loopback`, a stub that rejects any call whose params ask for a wait of 5 minutes
  or more (`Object.assign(new Error('Headers Timeout Error'), { code: 'UND_ERR_HEADERS_TIMEOUT' })`, as undici does)
  and otherwise answers `state: 'running'` until the fake clock passes 6 minutes, then `completed`. Run
  `--wait 10`: exit 0, stdout has `"state": "completed"`, clock >= 6 min, every sleep <= 10 s, no call rejected.
  (On today's code this test fails: it sends `wait: 10`.)
- New: still running at the deadline (`--wait 1`): prints the `running` status, exit 0. Unknown run (`ok: false`):
  exit 1 after one call.

### 3.6 Docs

docs/RUNNER.md section "The `aom` command (inside a shift)" (line 1490): one paragraph: every command knows how many
loose words it takes; a word too many is refused with `aom <command> does not take "<word>"` and nothing is sent;
commands that take free text (devops, test run, git push/fetch --repo, browser fill/type, delegate, ledger search,
graph query, ceo show/search/route) take any number. At line 1063 (benchmark): `--wait <minutes>` asks every 10 seconds
until the run ends (at most 30 minutes). No prompt, skill or help example needs a change.

## 4. Files to change

- apps/runner/src/aom/aom-cli.ts: `AOM_LOOSE_WORDS`, `looseWordsEntry`/`checkLooseWords`, `AOM_VERBS`, call in
  `runAom`; `takesValue` (`ceo --decision`); `parseArgs` consult order; `consultOrderOf`; remove the 8 GWP-716 calls and
  the `file`/`fetch-pinned` positional checks; benchmark-status poll.
- apps/runner/test/aom-loose-words.test.ts (new), apps/runner/test/aom-examples.test.ts (new),
  apps/runner/test/aom-cli-wait.test.ts (benchmark tests).
- docs/RUNNER.md (3.6).
- Not changed: apps/runner/src/maintenance/*, server code, prompts, skills, help. apps/runner/src/direct/tools.ts calls
  `runAom` in-process: the check applies there too; nothing to change, check it builds.

## 5. Risks

- A documented example missed by the extractor gets refused at run time. Mitigation: the examples test over all sources
  incl. the CEO brief and `aom help`; the prototype found only the three cases in 2.3.
- Hooks refused by mistake would block sessions: they are free and test 3(f) excludes them.
- `--decision` value change reaches the server for CEO approvals: it is what the server expects (actions10.ts); a
  test pins the params.
- The arity check runs before handler validation, so for a call with both a surplus word and a missing flag the error is
  now the surplus word. No existing test depends on that order (check `consult ask` tests in aom-cli-wait.test.ts).
- The DevOps scan guard (apps/runner/src/devops/guard.ts `maxPositionals`) is a separate layer; out of scope.
- Sequencing: no other card may change aom-cli.ts while this builds.

## 6. Acceptance criteria mapping

| AC | Design |
| --- | --- |
| One table, number or free | 3.2 `AOM_LOOSE_WORDS` |
| One word too many refused, names word and command, nothing sent | 3.2 check in `runAom`; test 3.4.1 |
| Free commands take several words | 3.2 free entries; test 3.4.2 |
| Completeness both ways | test 3.4.3 |
| Examples all accepted | 3.3.1, 3.3.2; test 3.4.4 |
| GWP-716 behaviour and messages kept | same `noLooseWords` text and command names (`repair *`, `run *`, `ceo devops`, ...); 3.4.5 |
| benchmark-status polls; >5 min on loopback ends normally | 3.5 and its tests |
| Runner and shared tests, type check, lint | builder runs `pnpm -C apps/runner test`, `typecheck`, lint, and packages/shared tests |

## 7. Follow-ups (outside this card)

- `aom hygiene run` is documented but no verb exists (prompt devops.ts:631, RUNNER.md:1601).
- `aom ledger search a b` and `aom devops fix the build` send only the first word; joining the words would match the
  "free" intent.
