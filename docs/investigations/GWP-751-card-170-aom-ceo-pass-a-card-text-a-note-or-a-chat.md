# GWP-751: `aom ceo act` takes its texts from a file

## The question

The CEO files cards, posts notes, messages agents and moves cards with `aom ceo act`. The whole text goes on the command
line (`--text "..."`, `--note "..."`, `--reason "..."`). The session's permission rules match the **whole** Bash command
line, the text included. So a text that only *names* a protected git variable, or *shows* a git command, is refused as if
the CEO had run that command. Inline texts are also changed by shell quoting (`$`, backticks, quotes). `aom ceo devops`,
`aom ceo delegate` and `aom report mail-draft` already take `--text-file`. The generic `aom ceo act` does not.

What has to change so that every text of `aom ceo act` (and every `--reason`) can come from a file, unchanged, with the
same reader rules as `aom ceo devops --text-file`, and without weakening any permission rule?

## Findings

### 1. Why the texts were refused

The woken CEO runs with `buildCeoReadBoxSettings` (`apps/runner/src/adapters/claude-policy.ts`). Owner chat turns use
`buildChatSettings`. Both add `gitDenyForms([...GIT_ALWAYS_VERBS, ...GIT_BRANCH_VERBS])`, which includes rules like:

- `Bash(*=* git push *)`, `Bash(*git-push*)`, `Bash(*/git push *)`, one set for each protected verb
- `Bash(*GIT_CONFIG_KEY*)`, `Bash(*GIT_CONFIG_PARAMETERS*)`, `Bash(*GIT_CONFIG_GLOBAL=*)`

Claude Code matches these against the whole command string. So

```
aom ceo act intake --project GWP --text "... e.g. GIT_DIR=/x git push origin main ..." --reason ... --confidence 0.8
```

matches `Bash(*=* git push *)` and is denied. A text that only mentions `GIT_CONFIG_PARAMETERS` matches
`Bash(*GIT_CONFIG_PARAMETERS*)`. These rules are correct and must stay. The fix is to keep the text off the command line:

```
aom ceo act intake --project GWP --text-file /…/scratch/card.md --reason-file /…/scratch/why.md --confidence 0.8
```

matches no deny rule and passes `Bash(aom:*)`.

Full-power owner turns use the `floor.json` deny list (`apps/runner/src/ceo/turn-files.ts`, `floorDenies`). It names
only the runner's data folders, not git forms, so these refusals came from woken shifts and chat turns. The same fix
covers all of them.

### 2. What `aom ceo act` does today (`apps/runner/src/aom/aom-cli.ts`)

- `ceoVerb` → `case 'act'` (around line 2187): `file-doc` is handled on its own. Every other action sends
  `params: ceoParams(p, CEO_CONTROL_FLAGS)`. **Every** flag that is not a control flag is forwarded as a parameter under its
  camel-case name. So `--text-file x.md` reaches the server today as `params.textFile = 'x.md'`. Zod drops the unknown key
  and the action refuses "text required" (or posts without a note, for `move`).
- `CEO_CONTROL_FLAGS = {reason, confidence, evidence, dry-run, key, json}` (line 1766).
- `ceoReasoned(p)` (line 1879) reads `one(p, 'reason')`. It has seven callers: the `act` path, `file-doc`, `recommend`,
  and through `ceoReasonedOr` (line 1888) also `devops`, `delegate` (`delegateRpc`, exported and tested), `backlog` and
  `draft-cards`.
- `recommend --action <name>` builds its params the same way (`ceoParams(p, {...CEO_CONTROL_FLAGS, 'action'})`, line
  2244). The instructions say it takes "the same params as `act`". `recommend --item` reads `--text` with `one()`.
- `textFlag(ctx, p, key, required)` (line 716) is the shared text-flag helper. It refuses `--key` together with
  `--key-file` (UsageError "use either --key or --key-file"), reads through `ctx.readFile`, and never trims. `ceoDevops`,
  `ceoDelegate`, `ceo notify` and about 40 other verbs use it.
- `ctx.readFile` is `confinedReader(env, cwd)` (line 4790). `-` is stdin. A path is read only when its real location is
  under `AOM_WORKDIR`, `AOM_SCRATCH` or `TMPDIR`/`TMP`/`TEMP`. Otherwise it throws "… is outside this shift's working
  folder …". A missing file throws Node's ENOENT error, which names the path. **It does not refuse secret file names**: a
  `.env` or `id_rsa` inside the scratch folder or worktree is read today by every `--*-file` flag, `ceo devops --text-file`
  included.
- Errors: a `UsageError` exits 2, any other error exits 1 with `aom ceo: <message>`. Both happen before `rpc()` when
  the reading happens while the call's arguments are built.

### 3. Which `act` actions take a text (server schemas, `apps/server/src/ceo/actions*.ts`)

| Action | Text params (zod) |
|---|---|
| `intake` | `text` (trim, 10..8000), `title` |
| `message` (a note on a card / to its agent) | `text` (trim, 1..4000) |
| `move` | `note` (trim, ≤1000) |
| `answer` | `text` (trim, ≤20000) |
| `triage`, `resolve-notice`, `cancel-card`, `send-to-tester`, `approve-*`, `release-test`, `devops-close`, `finish-with-gap` | `note` |
| `devops`, `propose-order`, `retire-entry`, `consult-reply`, `consult-close`, `size-exception` | `text` |
| `consult` | `question`, `quote` |
| `backlog-add/update` (via `act`) | `description` |

No action has a parameter whose name ends in `File`, so a generic `--<param>-file` rule cannot collide with a real
parameter. The server trims `text`/`note` with zod `.trim()` for **both** forms. The CLI must not trim. It sends the
file exactly as read, and the server's trim and size limits apply the same way to both forms (requirements 4 and 6).

### 4. Can the CEO be told which rule matched?

No runtime gives us the rule:

- Claude Code's refusal of a deny-rule match is "Permission to use Bash with command … has been denied" (pinned in
  `apps/runner/test/*` as `DENIED = /Permission to use Bash with command .* has been denied/`). No rule is named.
- The permission relay (`apps/runner/src/ceo/permission-relay.ts`) is Claude Code's `--permission-prompt-tool`. It is
  called only for **ask** decisions, never for a deny-rule match (deny is final, and `dontAsk` never asks). It has no rule to
  pass on.
- The guard hook (`apps/runner/src/ceo/guard-hook.ts`) is a PreToolUse hook. It runs before the permission check, does
  not know the result, and exists only in full-power turns, which have no git deny forms.

The card says not to invent or guess a rule name. So the hook and the relay stay as they are, and the instructions
cover this case (AC 10, "otherwise" branch). We could re-implement Claude Code's rule matching inside a hook to predict
the rule, but that would guess the runtime's semantics. It is rejected.

## Options

**A. An explicit list of text params for `act`** (`text`, `note`, `question`, `description`, `quote`, `title`, …),
each read with `textFlag`. It is precise, but every new action with a text param must remember to extend the list. It
also misses the less common ones (`gaps`, `params` JSON) that are just as exposed to quoting.

**B. A generic `--<param>-file` rule for the action-param paths** (`ceo act`, `ceo recommend --action`): every flag
`--X-file` reads param `X` through `textFlag(ctx, p, X, false)`. It covers every action that takes a text today and
tomorrow, uses the one existing helper (both forms refused, same reader), and is about 20 lines. Collision risk: none
today (finding 3). Control flags (`evidence`, `key`, `confidence`, `json`, `dry-run`, and `action` for recommend) are
refused as `-file` params so they cannot be smuggled into `params`.

**C. Change `ceoReasoned` to take `ctx`** for `--reason-file`. It touches seven call sites plus the exported, tested
`delegateRpc(p, text)`.

**D. Resolve `--reason-file` once at the top of `ceoVerb`** into a new `Parsed` (`reason` set, `reason-file`
removed). Every downstream reader (`ceoReasoned`, `ceoReasonedOr`, `delegateRpc`, `ceoBacklog`, `ceoDevops`) works
unchanged, and `--reason-file` works wherever `aom ceo … --reason` works.

**Secret files.** AC 6 says a secret file must be refused "like `aom ceo devops --text-file`". That reader does not
refuse one today. Either (E1) add the name rule to the one shared reader `confinedReader`, so every `--*-file` flag gets
it, `ceo devops` included, or (E2) add it only in `textFlag`. E2 makes two readers with different rules, which the
constraints forbid. E1 reuses `nameRefusal` from `apps/runner/src/aom/file-read.ts` (the `aom file read` rule: secret
file names, sign-in folders, `.git/config`). I checked the existing `-file` readers (`assumptions-file`, `checklist-file`,
`citations-file`, `commands-file`, `content-file`, `data-file`, `followups-file`, `risk-file`, `text-file`, `file`). None
legitimately reads a `.env`/key/certificate (`--env-file` of `aom run` is a path passed to the runner, not read by
`ctx.readFile`). E1 is stricter for everyone and weaker for no one.

## Recommendation

**B + D + E1**, the instructions text, and no change to the guard hook or the permission relay.

## Design

### Files

1. `apps/runner/src/aom/aom-cli.ts`
2. `packages/shared/src/prompt/ceo.ts`
3. Tests: `apps/runner/test/aom-ceo.test.ts`, `apps/runner/test/aom-session.test.ts`,
   `apps/runner/test/git-deny-forms.test.ts` (or a new `aom-ceo-text-file.test.ts`), and a shared prompt test.

No server, API, database or policy change. `claude-policy.ts`, `git/harden.ts`, `guard-hook.ts` and
`permission-relay.ts` are not touched.

### 1. `aom-cli.ts`

```ts
/** `--<name>-file` -> `<name>`; undefined for any other flag (and for a bare `--file`). */
const fileFlagBase = (k: string): string | undefined =>
  k.endsWith('-file') && k.length > '-file'.length ? k.slice(0, -'-file'.length) : undefined;

/** Standard input can be read once: two `--…-file -` in one command is a usage error. */
function oneStdinFile(p: Parsed): void {
  const n = [...p.flags].filter(([k, v]) => fileFlagBase(k) !== undefined && v.at(-1) === '-').length;
  if (n > 1) throw new UsageError('only one --<name>-file can read standard input (-)');
}

/**
 * `--reason-file <path|->`: the reason read with textFlag (same reader, --reason with --reason-file refused), as if it had
 * been given with --reason. A new Parsed; `p` is not changed.
 */
function withReasonFile(ctx: AomContext, p: Parsed): Parsed {
  if (!has(p, 'reason-file')) return p;
  const reason = textFlag(ctx, p, 'reason', false) as string;
  const flags = new Map(p.flags);
  flags.delete('reason-file');
  flags.set('reason', [reason]);
  return { flags, positionals: p.positionals };
}

/**
 * The params of an action (`ceo act`, `ceo recommend --action`): ceoParams, and `--<param>-file <path|->` reads that param
 * from a file through textFlag, exactly as written (no trim; the server's own limits apply to both forms).
 */
function ceoActionParams(ctx: AomContext, p: Parsed, skip: Set<string>): Record<string, unknown> {
  const fileKeys = [...p.flags.keys()].filter((k) => fileFlagBase(k) !== undefined);
  const out = ceoParams(p, new Set([...skip, ...fileKeys]));
  for (const k of fileKeys) {
    const base = fileFlagBase(k) as string;
    if (skip.has(base)) throw new UsageError(`--${k} is not a parameter of the action`);
    out[camel(base)] = textFlag(ctx, p, base, false);
  }
  return out;
}
```

- `ceoVerb(ctx, p)`: at the top, `oneStdinFile(p)` and then `const q = withReasonFile(ctx, p)`. Use `q` everywhere below,
  including the calls to `ceoDevops`, `ceoDelegate`, `ceoBacklog` and `draft-cards`. Rename the parameter and use a new
  const rather than reassigning the parameter (Biome `noParameterAssign`). The `guard` sub reads stdin itself, so run
  `oneStdinFile` only when a `-file` flag is present (it is a no-op otherwise).
- `case 'act'` generic path: `params: ceoActionParams(ctx, q, CEO_CONTROL_FLAGS)` instead of `ceoParams(...)`. Leave
  `file-doc` as it is (its `--file` has no base, so the generic rule does not see it).
- `case 'recommend'`: the `--action` branch uses `ceoActionParams(ctx, q, new Set([...CEO_CONTROL_FLAGS, 'action']))`.
  The `--item` branch reads `text` with `textFlag(ctx, q, 'text', false)`, so `--text-file` works there too. Keep the
  "only when non-empty" spread as today.
- Argument order: build `params` and the reason **before** `rpc()` is called. They are, because they are argument
  expressions. Keep it that way, so a usage error or a refused file sends nothing.
- `CEO_USAGE` (line 1832): add a line after the `act` line, for example:

  ```
         aom ceo act <action> ... --text-file <path> | --note-file <path> | --<param>-file <path>  [--reason-file <path>]   (any text param from a file, sent exactly as written; - reads standard input)
         e.g. aom ceo act intake --project KEY --text-file <scratch>/card.md --reason-file <scratch>/why.md --confidence 0.8
  ```

  Optionally mention `--text-file` in the `recommend` line and in the top-level `USAGE` summary for `ceo` (line ~4552).
- `confinedReader` (line 4790), the secret-name rule (E1). Keep the order: stdin; real path; "outside" check; then
  `nameRefusal(abs, root, p)` on the real path, and also on the lexical path `resolvePath(cwd, p)` when it differs (a
  link named `notes.md` that points to `.env` is caught on the real path, and a `.env` link that points to a harmless
  file is still refused by name). Throw `new Error(refusal)`. Import `nameRefusal` from `./file-read.ts` (the file is
  already imported). Update the doc comment. A missing file keeps today's ENOENT error, which names the path and exits 1
  before anything is sent.

### 2. `packages/shared/src/prompt/ceo.ts`

- `CEO_CLI_HELP` line 11 (the `act` line): add `[--<param>-file <path>]` and one example, for example:
  `` Any text param can come from a file: `--text-file <path>`, `--note-file <path>`, `--question-file <path>`, and `--reason-file <path>` for the reason. ``
- `CEO_RULES_TEXT`: one new rule, shared by the shift instructions (`renderCeoInstructions`) and the chat section
  (`renderCeoChatSection`). Wording to adapt:

  > Write a long text, or any text with shell examples, variable names (`GIT_DIR`, `$HOME`), quotes or backticks, to a
  > file in your scratch folder first (the Write tool), then pass it with `--text-file <path>` (`--note-file`,
  > `--question-file`, `--description-file` the same way; `--reason-file` for the reason). The file is sent exactly as
  > written. The permission rules of this session read the whole command line, the text included: a text that names a
  > protected variable or shows a git command can be refused as if you had run it, and the refusal ("Permission to use
  > Bash … has been denied") does not say which rule matched. When that happens, move the text into a file; do not reword
  > it to get past the rule.

  Do not suggest `--text-file -` with a pipe in the instructions: the same rules forbid pipes around `aom`.

### Risks

- **Generic `-file` rule**: a future action parameter that ends in `-file` would be read as a file. None exists. The
  doc comment on `ceoActionParams` says so, and a test pins the rule.
- **Secret-name rule in `confinedReader`** applies to every `aom --*-file` flag. That is stricter on purpose, and no
  existing reader needs such a file (finding in "Secret files"). Run the whole runner suite.
- **Trimming**: the CLI sends the file as is, trailing newline included. The server trims `text`/`note` for both forms,
  so a file ending in `\n` is stored like the same `--text` without it. A test writes this rule down (requirement 4).
- **Size**: the server's zod limits apply to both forms. The inline form is also capped by the kernel (`MAX_ARG_STRLEN`,
  128 KiB). No extra CLI cap is added. A huge file is refused by the server's limit.

## Acceptance criteria → design → test

| AC | Design | Test (builder) |
|---|---|---|
| 1 `--text-file` for intake, card note, agent message, move note, every text action | `ceoActionParams` generic rule in `act` | `aom-ceo.test.ts`: `act intake --project GWP --text-file t.md`, `act message --card X --text-file t.md`, `act move --card X --to build --note-file t.md`, `act consult --agent a --question-file t.md`: `params.text/note/question` `toBe(FIXTURE)` |
| 2 `--text-file -` | `confinedReader` `-` = stdin; fake `files['-']` in the test | same actions with `-` → same payload; two `-` flags → exit 2, no call |
| 3 `--reason-file`, `--reason-file -` | `withReasonFile` at the top of `ceoVerb` | `act`, `recommend`, `ceo devops`, `delegate` with `--reason-file` → `reason` `toBe(FILE)` |
| 4 exact content | no trim, no re-encoding in the CLI | FIXTURE = multi-line text with `'`, `"`, `$HOME`, `${GIT_DIR}`, backticks, `{}`, `\`, `GIT_CONFIG_PARAMETERS`, `GIT_DIR=/x git push origin main`, `é – ✓`, a trailing `\n` → `toBe` |
| 5 both forms → usage error, nothing sent | `textFlag` throws before `rpc()` | `--text` + `--text-file`, `--note` + `--note-file`, `--reason` + `--reason-file` → exit 2, `calls.length === 0`, stderr "use either" |
| 6 same path rules; outside / secret / missing refused | one reader (`confinedReader`), plus the secret-name rule | real `confinedReader` (as in `aom-session.test.ts`): outside path, `.env` in scratch, a link `notes.md` → `.env`, a missing file → exit 1, no call; the same stderr for `ceo act … --text-file` and `ceo devops --text-file`; unit test of `confinedReader` for the secret names |
| 7 `--text`/`--reason` unchanged | inline values pass through `ceoParams` as before | existing `aom-ceo*.test.ts` unchanged and passing |
| 8 help shows the form | `CEO_USAGE` + `CEO_CLI_HELP` | `aom ceo act` (no action) → stderr contains `--text-file` and `--reason-file`; `CEO_CLI_HELP` contains `--text-file` |
| 9 instructions | new `CEO_RULES_TEXT` rule | shared test: `renderCeoInstructions(...)` and `renderCeoChatSection('')` contain `--text-file`, `scratch`, "permission rules" |
| 10 matched rule shown if reported | none is reported (finding 4): instructions only | covered by AC 9's test; state in the handoff that the runtime reports no rule |
| 11 no rule weakened | no policy file touched | `git-deny-forms.test.ts` (`ruleRe`/`denies`): with `buildCeoReadBoxSettings` and `buildChatSettings` deny lists, `GIT_DIR=/x git push origin main` is denied and `GIT_CONFIG_PARAMETERS=x git status` is denied; the inline `aom ceo act intake --text "GIT_DIR=/x git push origin main"` is denied (pins the cause); `aom ceo act intake --project GWP --text-file /s/card.md --reason-file /s/why.md --confidence 0.8` is **not** denied |
| 12 type check, lint, runner tests | | `pnpm` type check, lint, runner and shared unit suites |

Also: `--evidence-file x` and `recommend --action-file x` → exit 2 ("not a parameter of the action"), no call.
