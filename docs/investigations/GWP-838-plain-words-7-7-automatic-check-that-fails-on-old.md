# GWP-838 Plain words (7/7): an automatic check that fails on old words in texts for people

Design report. First written on `development` at 0cde6cfa4, before GWP-832 to GWP-837 landed. **Revised** on
`development` at 82702fe70, after all six merged (section 0). Read section 0 first: it lists what changed.

## 0. Revision: the assumptions checked against the landed code

How I checked: I read the landed code and the reports of GWP-832 to GWP-837 and GWP-849. I ran a scratch copy of the
rules in 4.2 to 4.4 (TypeScript parser plus the Markdown, shell, PowerShell and HTML extractors; it is not committed)
over every folder in 4.3. I also read the plain-words unit tests the six cards added, and the card thread.

| # | Assumption | Result |
| --- | --- | --- |
| 1 | GWP-832 keeps the old words only in `formerly`/`keywords` and shows them once as "earlier called" | **Holds.** `GlossaryEntry.formerly` (`help/types.ts:32`) and the article frontmatter `formerly:` hold them. `pages/Help.tsx:461-463` renders them once as "earlier called …". `formerly` is already in `IGNORED_PROPERTIES`, so the glossary needs no `ALLOW` entry. |
| 2 | Help articles stay Markdown with frontmatter under `apps/web/src/help/articles` | **Holds.** `private-space.md` is new and lives there. The What's new entries (`apps/web/src/whats-new/entries/*.md`) use the same format and are scanned too. |
| 3 | GWP-833/834 leave old words only in commands, code boxes or backticks; CEO texts use the CEO-name helper | **Holds.** The scan of `apps/web/src` (1,152 files) gives 10 hits: 1 real leftover, 7 third-party terms or names, 2 list headings (4.6). No new command component is needed in `CODE_ELEMENTS`. |
| 4 | GWP-835 output goes through `say/note/warn/step/die` and `Write-*/Start-Step/Complete-Step/Stop-Install`; the server scope is mail, push, installer and `commands/installer.ts` | **Revised.** GWP-835 uses more output helpers and more files. SQL strings and `.header()` values need skip rules. `runner-gateway/signed-sweep.ts` mixes mails with `/api/runner` errors and must stay out of scope (4.2, 4.3). |
| 5 | GWP-836 cleans `setup`, `doctor`, `window`, `preflight` and `trust-profile.ts`; setup shows "Balanced" | **Revised.** "Balanced" holds (`setup/screen.ts:42`). GWP-836 cleaned more files: its own guard lists them (`apps/runner/test/plain-words.test.ts`, `PEOPLE_FILES`). In those files `console.*` output is a text for people, so the `console` skip must not apply to the Guildwise app (4.2). |
| 6 | GWP-837 cleans every visible desktop text | **Holds.** One hit: `core/app-api-client.ts:94` "the runner answered …". The builder fixes it if a person can read it (4.6). |
| 7 | The shared texts for people that were cleaned are `packages/shared/src/preflight` (maybe `desk/choices.ts`, `forms/offline.ts`) | **Revised.** GWP-834 section 4.3 cleaned many more shared files. The exact list is in 4.3. Its only hits are a runtime's own sandbox (third-party, 4.4). |

Not assumptions, but owner decisions in the card thread and the ledger that change the design:

- **A. The word list and the matcher live in `@aom/shared`** (ledger 72ce678c: "Yes, export the list and matcher
  from @aom/shared"; thread 2026-12-28). It must be a pure module with no `fs` and no `typescript` dependency, so that
  the hosted repository (GWP-793) can use it by package name. The contract is GWP-793 design section 4.1 (copied in
  4.1 below). It stays out of the web bundle: only tests and the check import it. **This replaces
  `scripts/plain-words/config.mjs` as the place for the word list** (4.1).
- **B. GWP-849 leftovers belong to this card** (thread 2026-12-29). Rewrite them here and let the check cover them
  (section 8, step 4). Some of these files also hold texts for agents, so the check needs a way to scan only part of a
  file (`only`, 4.3).
- **C. Six local word lists exist now.** The landed cards added `OLD_WORDS` regexes in
  `apps/server/test/{plain-words-notices,plain-words-mail,installer-plain-words}.test.ts`,
  `apps/runner/test/plain-words.test.ts`, `apps/desktop/test/plain-words.test.ts` and
  `packages/shared/test/people-texts-plain-words.test.ts`. The card says to keep the word list in one place. Those
  tests switch to the shared list where the semantics are the same (section 8, step 5). Their file selection and
  output scans stay as they are.

## 1. Question

How do we build a check that runs with the normal checks, locally and in CI, and fails when a text that people
read uses an old word (workstation, runner, installer, sandbox, dedicated user, distro, CEO agent, Standard profile,
Agents as a group name)? It must not trip on code (identifiers, imports, URLs, API names, command names, file names,
docs, texts for agents). It needs one short allow-list with a reason for each entry. Each failure must name the file,
line, old word and the new word to use.

## 2. Findings

- **Where checks run today.** Root `package.json` has `"lint": "biome check ."`. CI runs `pnpm lint` in the job
  `checks` (`.github/workflows/ci.yml` ~line 91). Shared unit tests run in CI as `pnpm --filter @aom/shared test`
  (~line 116). `scripts/*.test.mjs` run through `test:scripts` (`node --test`), but CI does not run them.
- **Node 22.23 strips TypeScript types natively.** `node -e "import('<repo>/packages/shared/src/ceo/decided-for-you.ts')"`
  works with no flag and no warning. So a root `.mjs` script can import a pure `.ts` module from `packages/shared/src`
  by relative path. The module must use erasable syntax only: no `enum`, `namespace` or parameter properties, and
  imports with the `.ts` extension, as the package already does. `@aom/shared` exports `.ts` source by subpath
  (`"./minisign": "./src/security/minisign.ts"`), so a `./plain-words` subpath fits the convention.
- **A parser is available.** `typescript` (~5.9.3) is a root devDependency. `createSourceFile` parses TS, TSX and JS
  without type-checking. Biome has no rule for words inside strings or JSX text.
- **The in-scope surfaces use five file types:** TS/TSX/JS, Markdown (help articles, What's new), shell and
  PowerShell (installer templates), HTML (the Guildwise app window, desktop renderer).
- **Hyphenated lowercase words are code** (`guildwise-runner`, `aom-runner`, `workstations-and-installer`, test ids).
- **Single lowercase words are code values** (`'workstation'`, `'runner'`, `'installer'` as a report key).
  Capitalised whole labels (`'Agents'`) are labels.
- **"Standard" is ambiguous** (research depth in `ResearchThisDialog.tsx` against the profile).
- **Search synonyms keep old words on purpose** (`formerly`, `keywords`, `aliases`).
- **Third-party and system names remain in texts for people, and that is correct** (GWP-834 section 5, items 3 to 5):
  Homebrew's installer, the Command Line Tools installer, Docker Desktop's "default WSL distro" switch, a runtime's
  "own sandbox" (Codex, Gemini), "Claude Code sandboxing", the Windows task "Guildwise HQ runner", the system account
  and unit "Guildwise runner". These are text-level exceptions, the same in every repository, so they belong in the
  shared matcher, not in the per-file allow-list.
- **Mixed files.** Some files hold texts for people next to agent texts or machine values. Examples:
  `apps/runner/src/runner.ts`, where `'workstation offline'` and `'runner stopped'` are compared by
  `server/src/sessions/turns.ts:65` and must stay; `server/src/release/docs-prep*.ts`; and
  `runner-gateway/signed-sweep.ts`.
- **What the scan of the landed code found** (scratch copy of the rules, after the rule fixes in 4.2):
  - Web: 1 real leftover (`pages/OrgProviders.tsx:559` "Send to N workstation(s)").
  - Server: 1 real leftover (`public-forms/cleanup.ts:160` "The workstation could not be reached for 30 days.") and
    one stale label quoted in `installer/templates/common.sh:2320` ("No installer open?", which no window shows any
    more).
  - Desktop: 1 (`core/app-api-client.ts:94`).
  - The GWP-849 files of decision B: `release/docs-prep.ts` 841, 929, 1087, 1385; `docs-prep-tasks.ts` 385, 399, 417,
    628, 793; `facts.ts:177`; `external/jira.ts` 50, 180. `runner.ts` release prepare and sign, `poll.ts`,
    `repo/create.ts`, `forge/ssh.ts` and `runs/text.ts` are already clean.
  - Everything else is a third-party term, a name or code that the rules in 4.2 and 4.4 handle.

## 3. Options

| Option | How | For | Against |
| --- | --- | --- | --- |
| A. grep over raw text | regex per file | trivial | flags every identifier; long allow-list |
| B. Biome plugin (GritQL) | pattern on string nodes | inside `pnpm lint` | no context (attribute, callee, key); no Markdown/shell; hard to test |
| C. ESLint rule | AST rule | mature | ESLint is not in the repo |
| **D. Pure matcher and extractors in `@aom/shared` + a Node CLI with the TypeScript parser** | `node scripts/check-plain-words.mjs`; vitest for the module, `node:test` for the CLI | precise context, one word list shared with the hosted repository (decision A), no new dependency, testable with fixtures | ~500 lines of tooling |

**Recommendation: D.** (Revised: the pure parts moved from `scripts/plain-words/scan.mjs` into `@aom/shared`.)

## 4. Design

### 4.1 Files

| File | What |
| --- | --- |
| `packages/shared/src/plain-words/words.ts` | **The word list**: `PLAIN_WORDS` (old, pattern, use, why) and `TEXT_EXCEPTIONS` (third-party and system terms, each with a reason). Also `findOldWords(text)`, which applies the code-token blanking (4.4 step 1) and the text exceptions. Pure: no `fs`, no `typescript`. |
| `packages/shared/src/plain-words/extract.ts` | Pure extractors that return `{ line, column, text, kind }[]`: `humanTexts(ts, fileName, code, rules)` (the `typescript` module is **passed in**; only a type import), `visibleMarkdown(md)` / `markdownTexts(md)`, `shellTexts(src)`, `powerShellTexts(src)`, `htmlTexts(src)`. The context lists (`IGNORED_PROPERTIES`, `IGNORED_ATTRIBUTES`, `CODE_ELEMENTS`, `IGNORED_CALLS`, `SHELL_OUTPUT_FUNCTIONS`, `PS_OUTPUT_FUNCTIONS`) are defaults exported from here. |
| `packages/shared/src/plain-words/core-scope.ts` | **This repository's scope and allow-list**: `SCOPE` (4.3) and `ALLOW` (4.6). Pure data. Not re-exported from `index.ts`: only the CLI imports it. |
| `packages/shared/src/plain-words/index.ts` | Re-exports `words.ts` and `extract.ts`. |
| `packages/shared/package.json` | Add `"./plain-words": "./src/plain-words/index.ts"` to `exports`. **Do not** export it from `src/index.ts`, so the web bundle never pulls it in (decision A). |
| `packages/shared/test/plain-words.test.ts` | vitest unit tests of the pure module (section 6, tests 1 to 5), with inline sources. |
| `scripts/check-plain-words.mjs` | CLI. It walks `SCOPE` (or the paths given), reads the files, runs the extractors and `findOldWords`, applies `ALLOW`, prints the findings, reports unused `ALLOW` entries and sets the exit code. It imports `../packages/shared/src/plain-words/index.ts` and `core-scope.ts` by relative path (Node 22.23 strips types), and `typescript` from the root. |
| `scripts/check-plain-words.test.mjs` | `node:test` CLI tests on the fixtures (section 6, test 6). |
| `scripts/plain-words/fixtures/fail/*`, `fixtures/pass/*` | `Labels.tsx`, `article.md`, `install.sh`, `install.ps1`, `page.html`. Add `!scripts/plain-words/fixtures` to `files.includes` in `biome.json` if Biome objects to a fixture. The root has only `tsconfig.base.json` (no project includes `scripts/`), so typecheck is not affected. |
| `package.json` (root) | `"check:plain-words": "node scripts/check-plain-words.mjs"`, `"test:plain-words": "node --test scripts/check-plain-words.test.mjs"`, `"lint": "biome check . && node scripts/check-plain-words.mjs"`. |
| `.github/workflows/ci.yml` | Job `checks`: the Biome step is renamed "Lint, format and plain-words check" (it runs `pnpm lint`). Add a step "Plain-words check tests": `pnpm test:plain-words`. The shared vitest file already runs in the `@aom/shared` test step. |
| `CONTRIBUTING.md` | A short paragraph: what the check does, how to fix a failure, that `core-scope.ts` must grow when a new folder for people is added, and that `ALLOW` is reviewed. |

The public contract for GWP-793 (its design section 4.1). Names may differ slightly; GWP-793 adapts its imports:

```ts
export interface PlainWord { old: string; pattern: RegExp; use: string; why: string }
export const PLAIN_WORDS: readonly PlainWord[];
export interface OldWordHit { old: string; use: string; why: string; index: number; match: string }
/** Old words in one text a person reads. Code tokens are blanked and TEXT_EXCEPTIONS are applied. */
export function findOldWords(text: string, opts?: { kind?: 'prose' | 'literal'; file?: string }): OldWordHit[];
export function visibleMarkdown(md: string): string;   // same line count; hidden parts blanked with spaces
export function humanTexts(ts: typeof import('typescript'), fileName: string, code: string, rules?: Partial<Rules>):
  Array<{ line: number; column: number; text: string; kind: 'prose' | 'literal' }>;
```

Write `import type * as TS from 'typescript'` only (erased at run time). Return fresh `RegExp` objects or reset
`lastIndex`, because `/g` patterns are shared state. Follow the repository's Biome style (single quotes, 2 spaces,
width 110). Use Node built-ins only in the CLI. Write a hand-made recursive walk: no `fs.globSync`, and no
`git ls-files` (it would skip a new file that has not been added yet).

### 4.2 What is a "text for people"

**TS/TSX/JS** (`humanTexts`). Use `ts.createSourceFile(path, text, Latest, true, kindFromExt)` and walk every node.
Collect:

1. `JsxText`. Always a text for people (kind `prose`).
2. String values of JSX attributes not in `IGNORED_ATTRIBUTES` or `data-*` (kind `prose`).
3. Every other `StringLiteral` and `NoSubstitutionTemplateLiteral` (kind `literal`), and the literal parts of a
   `TemplateExpression` (kind `prose`; the `${...}` parts are walked as code).

Skip a string, and everything below the node, when:

- it is the module specifier of `import`/`export`, or the argument of `import()`, `require()`, `vi.mock()`,
  `new URL()` or `new RegExp()`;
- it is in a `LiteralTypeNode`, a property name or computed key, an element-access argument, an enum member name, or a
  `case` clause;
- it is an operand of `===`, `!==`, `==` or `!=`;
- it is the value of a property whose key is in `IGNORED_PROPERTIES`;
- it is inside a JSX element whose tag is in `CODE_ELEMENTS` (`code`, `pre`, `kbd`, `samp`, `LocalCommand`);
- it is an argument of a call in `IGNORED_CALLS`, or the first argument of the string methods `includes`,
  `startsWith`, `endsWith`, `indexOf`, `split`, `replace`, `replaceAll` and `match`;
- **(new)** it is SQL: the trimmed text starts with `SELECT`, `INSERT`, `UPDATE`, `DELETE` or `WITH` followed by a
  space (case-sensitive). Mails and notices in `apps/server` build queries inline (`push/notifier.ts:605`,
  `commands/installer.ts:114`, `commands/workstation-notices.ts`);
- **(new)** it is an argument of `.header()` or `.setHeader()` (the CSP value `"sandbox; default-src 'none'"` in
  `public-forms/routes.ts:710`).

**`IGNORED_CALLS` (revised).** Split it in two:
- Always skipped: `log.*`, `logger.*`, `debug`, `console.debug`, `querySelector*`, `getElementById`, `localStorage.*`,
  `sessionStorage.*`, `addEventListener`, `require`, `mock`, `header`, `setHeader`.
- `console.log`, `console.info`, `console.warn` and `console.error`: skipped **only** in browser code
  (`apps/web/src`, `apps/desktop/src/renderer`, `apps/runner/src/window/static`). In the Guildwise app, the desktop main
  process and the server CLI, they print to a person's terminal (as the GWP-836 guard treats them). `SCOPE` gives each
  entry a `consoleIsOutput` flag; the default is `false` for the browser folders and `true` elsewhere.

`throw new Error('...')` is checked. Comments are not nodes.

**Markdown.** Frontmatter: only `title:`, `summary:` and `description:` values. Body: skip fenced blocks and HTML
comments; blank out inline code, link targets `](...)`, autolinks, heading ids `{#...}` and bare URLs, keeping the
columns.

**Shell (`.sh`)** (revised list, from GWP-835 section 4): on lines whose first command is in
`SHELL_OUTPUT_FUNCTIONS` = `say`, `note`, `good`, `warn`, `step`, `step_ok`, `step_warn`, `die`, `ask_yn`,
`ask_typed_yes`, `ask_text`, `ask_secret`, `echo`, `printf`, `print_help`, `summary`, `help_footer`, take the quoted
arguments. For `report`, take **only the third argument** (the detail): the first is a step key (`report "installer"
start "linux"`). Blank out `$VAR`, `${...}` and `$(...)`. Skip comment lines. Apply the single-word literal rule
(4.4 step 2) to each quoted argument, so a lone lowercase key never counts.

**PowerShell (`.ps1`)** (revised list): `Write-Host`, `Write-Output`, `Write-Warning`, `Write-Info`, `Write-Good`,
`Write-Warn`, `Start-Step`, `Complete-Step`, `Stop-Install`, `Stop-Office`, `Request-Restart`, `Show-NeedsYou`,
`Read-Host`, `Format-WslFailure`. For `Send-Report`, only the detail argument (third). Blank out `$(...)`, `$Var` and
`$env:X`.

**HTML.** Remove `<script>`, `<style>`, `<code>`, `<pre>` and comments, keeping newlines. Check the text between tags
and the `title`, `aria-label`, `placeholder` and `alt` values.

Shell, PowerShell and HTML extraction is line-based: a multi-line string can be missed. That is acceptable; the
GWP-835 guard `installer-plain-words.test.ts` keeps covering the templates in depth.

### 4.3 `SCOPE` (in `core-scope.ts`), revised to what the cards actually cleaned

Each entry is a path (folder or file). An entry may carry `only: ['fnA', 'ClassName.methodB']`: then only texts inside
those named functions, methods or `const` initialisers are scanned (for mixed files). The extractor tracks the
enclosing `FunctionDeclaration`, `MethodDeclaration` (with its class name) or `VariableDeclaration` name.

```js
export const SCOPE = {
  include: [
    // web app (GWP-832, 833, 834), with help, glossary and What's new
    'apps/web/src',
    // server: mails, notices, installer output (GWP-835)
    'apps/server/src/mail',
    'apps/server/src/push',
    'apps/server/src/installer',            // render.ts, templates/*.sh|ps1, release.ts (see 4.6)
    'apps/server/src/commands/installer.ts',
    'apps/server/src/commands/workstation-notices.ts',
    'apps/server/src/cloud/mail.ts',
    'apps/server/src/auth/security-mail.ts',
    'apps/server/src/public-forms',
    // server: GWP-849 leftovers moved here (decision B), only the functions that build step failures for people
    { path: 'apps/server/src/release/docs-prep.ts', only: [/* builder: the functions holding lines 841, 929, 1087, 1385 */] },
    { path: 'apps/server/src/release/docs-prep-tasks.ts', only: [/* lines 385-417, 628, 793 */] },
    { path: 'apps/server/src/release/facts.ts', only: [/* line 177 */] },
    { path: 'apps/server/src/release/manual.ts', only: [/* the step failures a person sees */] },
    // the Guildwise app (GWP-836): its guard's PEOPLE_FILES plus the folders it cleaned
    'apps/runner/src/setup',
    'apps/runner/src/doctor',
    'apps/runner/src/window',
    'apps/runner/src/preflight',
    'apps/runner/src/policy/trust-profile.ts',
    'apps/runner/src/policy/env-plan.ts',
    'apps/runner/src/health/readiness.ts',
    'apps/runner/src/apps',
    'apps/runner/src/connection/leave.ts',
    'apps/runner/src/connection/rotate.ts',
    'apps/runner/src/update/floor.ts',
    'apps/runner/src/update/verify.ts',
    'apps/runner/src/update/apply.ts',
    // the Guildwise app: command errors people see (decision B)
    { path: 'apps/runner/src/runner.ts', only: ['Runner.releasePrepare', 'Runner.releaseSign'] },
    'apps/runner/src/integrations/poll.ts',   // whole file only if it holds no agent text; else `only`
    'apps/runner/src/repo/create.ts',
    'apps/runner/src/forge/ssh.ts',
    'apps/runner/src/runs/text.ts',
    { path: 'apps/runner/src/external/jira.ts', only: [/* the errors a person sees; lines 50 and 180 say "ask the manager": decide */] },
    // desktop app (GWP-837)
    'apps/desktop/src',
    // shared texts for people (GWP-834 section 4.3; scanned clean apart from third-party terms)
    'packages/shared/src/preflight',
    'packages/shared/src/integrations/registry.ts',
    'packages/shared/src/models',
    'packages/shared/src/security/local-steps.ts',
    'packages/shared/src/setup',
    'packages/shared/src/safety.ts',
    'packages/shared/src/desk/choices.ts',
    'packages/shared/src/desk/owner-word.ts',
    'packages/shared/src/api/push.ts',
    'packages/shared/src/devops/switch-places.ts',
    'packages/shared/src/forms/offline.ts',
    'packages/shared/src/ceo/involvement-words.ts',
    'packages/shared/src/orgs/plans.ts',
    'packages/shared/src/stacks/catalogue.ts',
    'packages/shared/src/cloud/cost.ts',
    'packages/shared/src/bootstrap/words.ts',
  ],
  exclude: [/\/test\//, /\.test\.[cm]?[jt]sx?$/, /\/__tests__\//, /\.d\.ts$/, /^apps\/web\/src\/mocks\//,
    /\/node_modules\//, /\/dist\//],
  browser: [/^apps\/web\/src\//, /^apps\/desktop\/src\/renderer\//, /^apps\/runner\/src\/window\/static\//],
  extensions: ['.ts', '.tsx', '.js', '.mjs', '.cjs', '.md', '.sh', '.ps1', '.html'],
};
```

**Deliberately not in scope** (each covered elsewhere or mixed; say so in CONTRIBUTING.md):
- `apps/server/src/runner-gateway/signed-sweep.ts`: its mail is for people (GWP-835) but lines 126 and 141 are
  `/api/runner` errors, out of scope by GWP-835. `plain-words-mail.test.ts` guards the mail.
- `apps/runner/admin/guildwise-admin.cjs`: comments in the files it writes and system names
  (`Description=Guildwise runner`). The GWP-836 guard covers it with its own rules (`ADMIN_NOT_PRINTED`).
- `apps/runner/src/cli.ts`, `policy/approvals.ts`, `policy/cli.ts`, `update/updater.ts`: they still hold reason
  texts such as `'denied on the workstation'` that may be machine values, and GWP-836 did not list them as clean. Add
  them later with a backlog suggestion; do not chase them here.
- The server error helpers in `apps/server/src/commands/**` etc.: GWP-849 guards them in
  `plain-words-notices.test.ts`, with its own file walk. That test switches to the shared list (decision C).
- Never the whole of `packages/shared` (it holds agent prompts), never `docs/`.

### 4.4 Matching inside a text (`findOldWords`)

1. **Blank out code tokens** (with spaces, to keep columns). Split on whitespace, strip surrounding punctuation
   `"'()[],;:!?….` (**revised:** the trailing full stop too, so `guildwise-runner).` is a name), then blank a token
   when it:
   - is inside backticks;
   - contains any of `/ \ _ @ = $ ~ { } < > |`, or a `.` or `:` between two word characters;
   - starts with `-` (a flag) or **(new)** with `.` followed by a word character (`.sandbox` after a `${...}`, as in
     `models/runtimes.ts:464`);
   - is all-lowercase kebab-case (`/^[a-z0-9]+(?:-[a-z0-9<>]+)+$/`).
2. **Single-word literal rule** (kind `literal`, and each quoted shell or PowerShell argument). A whole text that is
   one token is checked only when it starts with a capital letter followed by a lowercase letter. A literal exactly
   equal to `Standard` is flagged only in the files that match `STANDARD_LABEL_FILES`
   (`/apps\/runner\/src\/(setup|policy)\//`, `/trust|safety/i`).
3. **Text exceptions** (new, `TEXT_EXCEPTIONS` in `words.ts`, each with a reason). Blank these spans before matching:
   - `/\bGitHub Actions runners?\b|\bself-hosted runners?\b|\btest runners?\b/` (other products' runners);
   - `/\bWindows Installer\b|\bHomebrew installer\b|\bstandard installer for developer tools\b|\bCommand Line Tools installer\b/`;
   - `/\b(?:its|their|Codex's|Gemini's) own sandbox\b|\bthe sandbox this runtime uses\b|\bits sandbox\b(?= cannot)|\bClaude Code sandboxing\b/`
     (a runtime's own sandbox; GWP-834 "a provider's sandbox");
   - `/default WSL distro\b/` (Docker Desktop's own switch label, quoted);
   - `/\bGuildwise HQ runner\b/` (the Windows task name), `/\bGuildwise runner\b/` (the system account and unit name);
   - `/\bpayment sandbox\b|\bsandbox environment\b/` (a provider's test environment).
   The builder tightens each pattern against the real texts. A pattern with no hit in `SCOPE` is a smell: the unit
   test lists one example per pattern.
4. Run each `PLAIN_WORDS[i].pattern` over what is left. The word list itself is unchanged from the first design:

```ts
export const PLAIN_WORDS = [
  { old: 'workstation', pattern: /\bworkstations?\b/gi, use: 'computer', why: 'Workstation becomes Computer' },
  { old: 'runner', pattern: /\brunners?\b/gi, use: 'the Guildwise app', why: 'Runner becomes the Guildwise app' },
  { old: 'installer', pattern: /\binstallers?\b/gi, use: 'the Guildwise app (or "setup")', why: 'Installer becomes the Guildwise app' },
  { old: 'sandbox', pattern: /\b(?:un)?sandbox(?:es|ed|ing)?\b/gi, use: 'private space', why: 'Sandbox becomes Private space' },
  { old: 'dedicated user', pattern: /\bdedicated (?:runner )?(?:user|account)s?\b/gi, use: 'private space', why: 'Dedicated user becomes Private space' },
  { old: 'distro', pattern: /\bdistros?\b/gi, use: 'private space', why: 'Distro becomes Private space' },
  { old: 'CEO agent', pattern: /\bCEO agents?\b/gi, use: "the CEO's name (Ada unless renamed; use the CEO-name helper)", why: 'CEO agent becomes Ada or the given name' },
  { old: 'Standard profile', pattern: /\bStandard(?: trust)? profiles?\b/gi, use: 'Balanced', why: 'Standard profile becomes Balanced' },
  { old: 'Standard', pattern: /\b(?:under|beyond|on|to|from|than|with|choose|chose|use|uses|switch to|back to) Standard\b/g, use: 'Balanced', why: 'Standard profile becomes Balanced' },
  { old: 'Agents', pattern: /^Agents$|\bAgents(?= (?:page|tab|list|menu|section|area)\b)|\bAgents(?=\s*[>›→])/g, use: 'Team', why: 'Agents as the group becomes Team (one agent stays "agent")' },
];
```

5. **Allow-list** (in the CLI). A finding is dropped when an `ALLOW` entry has the same `file` and its `text` is a
   substring of the scanned text. Every entry must be used.

### 4.5 Output and exit code

Unchanged from the first design:

```
Old words in texts people read (packages/shared/src/plain-words/words.ts has the word list):

apps/web/src/pages/Settings.tsx:42:17  "workstation" -> use "computer" (Workstation becomes Computer)
    Add a workstation to start

1 old word in 1 file. Rewrite the sentence so it reads naturally (not a blind swap).
A shown command or file name: put it in backticks or a <code> box. A real exception: add it to ALLOW in
packages/shared/src/plain-words/core-scope.ts with a reason.
```

Exit 1 on any finding or unused `ALLOW` entry (`ALLOW entry not used: <file> "<text>" (remove it)`). On success,
exit 0 with `ok: no old words in texts for people (N files)`. Arguments: `node scripts/check-plain-words.mjs
[path...]`. Explicit paths are scanned even under `exclude` (fixtures). Findings go to stderr, sorted by file and line.

### 4.6 The allow-list and the leftovers, as found on 82702fe70

`ALLOW` (expected 4 entries, cap 10):

| File | Text | Reason |
| --- | --- | --- |
| `apps/runner/src/policy/trust-profile.ts` | `I accept the Standard profile` | The older typed sentence, still accepted, never shown (the GWP-836 guard has the same exception). |
| `apps/web/src/lib/sandbox.ts` | `Set "sandbox" back to "required"` | `sandbox` is the config key in `config.json`, shown as it is. |
| `apps/web/src/components/delegation/DelegateGrants.tsx` | `Agents` | Heading of a list of individual agents in a picker, not the group (GWP-834 4.1). |
| `apps/web/src/components/interests/RunLog.tsx` | `Agents` | Heading of the agents who worked on a run, not the group. |

If the builder prefers to reword the last two ("Agents" → "Who worked on it" would change meaning; do not force
it), the entries go away. Do not grow the list for code that the rules misread: fix the rule and add a pass-fixture
case.

**Leftovers to rewrite in this card** (with the phrasebooks of GWP-834 4.1 and GWP-835):
- `apps/web/src/pages/OrgProviders.tsx:559` "Send to {n} workstation(s)" → "Send to {n} computer(s)".
- `apps/server/src/public-forms/cleanup.ts:160` → "The computer could not be reached for 30 days."
- `apps/server/src/installer/templates/common.sh:2320`: the quoted label "No installer open?" no longer exists in
  the window. Name what the window shows today, or drop the quote.
- `apps/desktop/src/core/app-api-client.ts:94` "the runner answered {status}" → "the Guildwise app answered …", if
  the message reaches a person (check `AppApiError` users; if it is only logged, leave it and skip the call).
- `apps/server/src/installer/release.ts:318-333` and `render.ts:113` (release and template errors): check who reads
  them. If an admin or the platform page shows them, rewrite. If only logs, wrap or exclude the file with a reason.
- Decision B (GWP-849 leftovers): `release/docs-prep.ts` 841, 929, 1087, 1385; `docs-prep-tasks.ts` 385, 399, 417,
  628, 793; `facts.ts:177`; `manual.ts` (step failures); `ceo/orders.ts:325` "Only you can let the CEO enforce …" →
  the configured name through `ceoName()` from `push/ceo-name.ts` (already imported in that file; pass it through
  `rewordForOrg` as today); `runner/src/external/jira.ts` 50 and 180, if a person reads them. Update the tests that
  compare these texts: `apps/server/test/release-docs-prep.test.ts` 306, 704, 1305;
  `release-docs-prep-changelog-flow.test.ts:210`. **Before changing each string, grep `apps/*/src` and
  `packages/*/src` for code that compares it** (`ASSISTANT_PACK_RUNNER_TOO_OLD_NOTE = 'skipped: needs a newer
  runner'` in `packages/shared/src/release/docs-prep.ts:135` is compared and asserted: change the constant and its
  users together, or leave it and keep it out of `only`). `'no answer from the workstation'` is also used in
  `sessions/turns.ts:456` and `commands/agent-test-runs.ts`; change only the docs-prep copy.
- `packages/shared/src/setup/office.ts` (decision B item 4): GWP-834 did it; the scan confirms it is clean.

### 4.7 What it deliberately does not do

- It does not detect a hard-coded "Ada" where the configured name should be used (needs data flow; reviewers check
  it, and the runner guard keeps its own `HARD_CODED_CEO` rule).
- Lower-case plural "agents" mid-sentence is not flagged ("where it can be detected").
- It does not rename code.

## 5. Mapping to the acceptance criteria

| AC | How |
| --- | --- |
| 1. Passes on development after 1-6, short allow-list with reasons | Section 8 steps 3-4. The test asserts `ALLOW.length <= 10` and a non-empty `reason`. Unused entries fail. Expected `ALLOW`: 4 entries (4.6). |
| 2. A new visible text with an old word fails with file, line, old word, new word | 4.2 and 4.4 collect and match; 4.5 prints `file:line:col`, `"old"` and `use "new"`. Fail fixture plus CLI test. |
| 3. Identifiers, imports, URLs, API names, command names, docs and agent texts do not trigger | Skip contexts in 4.2 (now also SQL and headers), token rule and text exceptions in 4.4, `SCOPE` with `only` for mixed files, no `docs/` and no agent folders. Pass fixture. |
| 4. Runs in CI and through the normal local check | `pnpm lint` chains the check (CI job `checks`). `pnpm test:plain-words` in CI. The shared unit tests run in the `@aom/shared` CI step. |
| 5. Own tests with a failing and a passing fixture | `packages/shared/test/plain-words.test.ts` plus `scripts/check-plain-words.test.mjs` with `scripts/plain-words/fixtures/{fail,pass}`. |

## 6. Tests

`packages/shared/test/plain-words.test.ts` (vitest, inline sources; `import ts from 'typescript'` in the test only):

1. **Card test plan.** A TSX source with an old word in JSX text, a string literal, a command box
   (`<code>guildwise-runner sandbox</code>`) and an identifier: only the first two are found, with the right lines.
2. Markdown, shell (including `report "installer" start "linux"` → no hit, `report "x" ok "runner connected"` → hit),
   PowerShell (`Send-Report 'installer' 'start'` → no hit) and HTML extractors.
3. Pass cases: imports, `/settings/workstations`, `kind === 'workstation'`, `type K = 'runner'`, `className`,
   `data-testid`, `formerly: [...]`, `aliases: ['Agents']`, `console.log('runner up')` in a browser file (and the same
   line **is** a hit in a non-browser file), `<LocalCommand command="guildwise-runner doctor" />`, `label: 'Standard'`
   outside trust files, a backticked `` `aom-runner` ``, an SQL string, `.header('content-security-policy',
   "sandbox; …")`, `guildwise-runner).`, and `only` (a text outside the named function is not scanned).
4. Words: one case per `PLAIN_WORDS` entry, and one example per `TEXT_EXCEPTIONS` pattern (no hit). "3 agents are
   working" is not flagged.
5. Allow-list rules on the real `ALLOW`: at most 10 entries, each with a non-empty `reason`; every `SCOPE` path exists.
6. `scripts/check-plain-words.test.mjs` (`node:test`): the CLI on `scripts/plain-words/fixtures/fail` exits 1 and
   stderr has `Labels.tsx:<line>`, `"workstation"` and `use "computer"`; on `fixtures/pass` it exits 0; an unused
   `ALLOW` entry is reported (pass a test config through an environment variable or a `--config` option).

The existing guards that switch to `PLAIN_WORDS` (decision C) must stay as strict as before: run each of them.

## 7. Risks

- **False positives block unrelated PRs.** Narrow context rules, text exceptions and a clear failure message; every
  exception is visible in `core-scope.ts` and `words.ts`.
- **The shared module leaks into a bundle.** It is only reachable through the `./plain-words` subpath, never the root
  index. A web build would pull it only if web code imports it; reviewers check that only tests and the CLI do.
- **Node type stripping.** Erasable syntax only in `packages/shared/src/plain-words/*`. If a future Node flag change
  breaks it, the CLI can run with `tsx` (a root devDependency) instead.
- **Changing a compared string** while fixing the GWP-849 leftovers. Grep before each change (4.6).
- **Scope drift.** A new folder for people is not checked until it is added to `SCOPE`. CONTRIBUTING.md says so.
- **Merge pressure.** Small: `packages/shared/src/plain-words/`, `scripts/`, `package.json`, `ci.yml`,
  `CONTRIBUTING.md`, about 15 text lines and their tests, and the six guards' imports.

## 8. Build order

1. `packages/shared/src/plain-words/` (words, extract, core-scope, index), the `exports` subpath and
   `packages/shared/test/plain-words.test.ts`. Green with `pnpm --filter @aom/shared test`.
2. The CLI, fixtures and `scripts/check-plain-words.test.mjs`; then `package.json`, `ci.yml` and the CONTRIBUTING.md
   paragraph.
3. Run `node scripts/check-plain-words.mjs` on the branch. Sort each finding: code misread → fix the rule and add a
   pass case; third-party or system term → `TEXT_EXCEPTIONS` with a reason and a test example; real leftover → rewrite
   (4.6); real per-file exception → `ALLOW`. If more than about 30 real leftovers appear in an area, take that path
   out of `SCOPE`, add `aom backlog suggest`, and say so in the handoff.
4. Decision B: rewrite the GWP-849 leftovers (4.6) and fill in the `only` lists; update the release-docs-prep tests.
5. Decision C: in the six existing plain-words tests, replace the local `OLD_WORDS` regex with one built from
   `PLAIN_WORDS` (export a helper such as `oldWordsPattern()` from `words.ts`) where the words are the same. Keep each
   test's own file selection, names and allowed lists. If a test's list differs on purpose (the runner's
   `HARD_CODED_CEO`, the shared test's "the CEO"), keep that extra rule next to the import. Each test must still pass
   and still fail on its own negative case.
6. `pnpm lint`, `pnpm test:plain-words`, the shared suite, and the server, runner, desktop and web unit tests of the
   files whose texts changed. Paste the CLI's success line and the `ALLOW` list in the handoff.

## 9. Assumptions

All dependencies have landed. Section 0 records what was checked and revised. No open assumptions remain.
