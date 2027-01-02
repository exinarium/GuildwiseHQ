# GWP-809: Terminal and installer ask where the team may work and where new repositories go

Part 3 of 3 of UAT card 204. Runner only (`apps/runner`), plus one shared words object and `docs/RUNNER.md`.

Revised 2026-12-28 after GWP-807 landed (commit `1c8b725e5`). Section 6 lists each assumption and what the landed code
does. Changes from the first version: step 7 calls `applyAccessChange` with no `confirm` flag (assumption 3); step 8
and the tests take into account that a re-sign-in keeps `confirmed` only for the same account while the default owner
is still visible (assumption 2); and 4.5 uses the `env` that `connectCommand` now takes from `headlessAdapters`.

## 1. Question

After a GitHub sign-in in the terminal installer and in `guildwise-runner connect github --terminal`, the runner
silently keeps the safe default: "Only repositories Guildwise creates", new repositories in the personal account. How
do we ask the two questions (where the team may work, where new repositories go) as short numbered choices, store the
answers as confirmed, and on a skip, an empty answer or a run with no keyboard keep the safe default unconfirmed and
say where to choose later, without ever hanging and without ever widening access on a skip?

## 2. Findings

### 2.1 The installer and the connect command are one code path

- The terminal installer does **not** sign in to GitHub in `setup.ts` or `trust.ts`. `setup.ts` only prints
  `GITHUB_OPTIONAL` (lines 93-95, 631-634) and asks the safety, involvement and DevOps questions.
- The installer's step "Connect your code" is the bash function `connect_code` in
  `apps/server/src/installer/templates/common.sh` (lines 1799-1812). It runs
  `runner connect github --terminal </dev/tty` as the runner user, and only when `interactive()` is true
  (`GUILDWISE_YES != 1` and `/dev/tty` readable, line 117). With no keyboard it prints
  `No keyboard to ask on. Later: guildwise-runner connect github --terminal` and never calls the runner.
- `connect --terminal` is `cli.ts connectCommand` → `setup/connect-terminal.ts runTerminalLogin`.
  It passes `interactive: Boolean(process.stdin.isTTY)` and the `terminalPrompter` for confirm and secret.
- The desktop app install skips the step ("connect your code from the Guildwise app later", browser flow, GWP-808).
  The Windows script has no GitHub step.

So **one change in `runTerminalLogin` / `connectCommand` covers both the installer and the connect command**. Neither
`setup.ts`, `trust.ts` nor `common.sh` needs a change. The server test `installer-easy-setup.test.ts` already proves the
installer calls `runner connect github --terminal </dev/tty` (lines 338-371).

### 2.2 Where the record is written today

- `integrations/github.ts beginPrivate().finish` (line 222) calls `recordSignIn(store, host, account, owners,
  commitAs)` with `owners = [login, ...user/orgs]` (max 50). `recordSignIn` keeps the limit (default `created` for a
  new host, `emptyHost`) and sets `defaultOwner` to the login unless a still-visible owner was set before. Since
  GWP-807 it also sets `confirmed`: `false` for a new host, and on a re-sign-in
  `h.confirmed === true && keepOwner && sameAccount` (same `account.id`, and the stored default owner is still in
  `owners`).
- `forge/github-access.ts applyAccessChange(store, host, { limit?, defaultOwner? })` is what the `github.access`
  runner command uses for the web's Finish button. It refuses when the host is not connected or the owner is not in
  `owners`, keeps GitHub ids of repositories that stay chosen, and returns `widened`. Since GWP-807 a change that holds
  **both** `limit` and `defaultOwner` sets `confirmed: true`; a change with only one leaves `confirmed` as it is.
- `HostAccessSchema.confirmed` is `z.boolean().optional()`; missing reads as not confirmed. `recordDisconnect` sets it
  to `false`. `accessFacts` reports `confirmed: h.confirmed === true`.
- Only the github.com sign-in goes through the private gh and writes the record. GitHub Enterprise hosts use the
  system gh (`begin` lines 234-258) and have no record: legacy mode. Nothing to ask there.

### 2.3 The CLI does not bind the private gh

`bindRepoLimit` is only called in `runner.ts` (line 1089). In the `connect` CLI process nothing is bound, so
`privateGhFor()` is null and `GitHubForge.status()` / `listRepos()` use the system gh (or `AOM_GH_BIN`), not the
runner's own gh where the sign-in lives. Two consequences:

1. The "already signed in" check of `connect github --terminal` asks the wrong gh. For the dedicated runner user there
   is normally no system gh, so a re-run of the installer signs in again every time.
2. "Repositories I choose" needs a repository list from the private gh; with nothing bound, `listRepos` cannot get it.

Binding the record in `connectCommand` (github target only) fixes both: `bindRepoLimit(fileAccessStore(root),
hostname(), privateGhPaths(root))`. `privateGhFor` still returns null when the record has no entry for the host, so
legacy mode is unchanged.

### 2.4 The prompter

`Prompter` (`setup/prompt.ts`) has `confirm`, `choose`, `text`, `secret`. The guided installer questions in `trust.ts`
(`askSafetyLevel`, `askInvolvementLevel`) print their lines through `say` and read the answer with
`p.text('Type 1, 2 or 3 (Enter: Check-ins):')`, re-asking on an unknown answer. Tests script `text()` answers
(`setup-guided.test.ts` `answering(...)`). The `p.choose(q, ['1','2'], '1')` form (setup.ts 290, 304) prints
`(1/2, default 1)` and suits a one-line yes/no, not a list with explanation lines. **Use the `askInvolvementLevel`
pattern.**

`terminalPrompter.ask` never resolves when stdin hits end of file. We only ask with `interactive` true (stdin is a TTY),
and every question gives up after 3 unknown answers, so it cannot loop. I leave `prompt.ts` unchanged: an EOF fix there
would make `askSafetyLevel` (which re-asks on an empty answer) spin.

### 2.5 Wording source

The 2.0 design (GW2-02 fr-17-code-scope, `docs/design/v2/GW2-02-SCREENS.md` line 506) and `GitHubAccessCard.tsx`:

- "Where may the team work?"
- "Your GitHub sign-in can reach all your repositories. This sets which ones Guildwise lets the team touch. You can
  change it any time."
- Limit labels: `GITHUB_LIMIT_LABELS` in `packages/shared/src/forge/index.ts` (already shared).
- Limit lines: "Safest start. Your existing code is untouched." / "Pick from your repositories next." /
  "Includes ones you create later." (today only in `GitHubAccessCard.tsx` `LIMIT_LINES`), "Recommended" on `created`.
- "Create new repositories in", options "`<login>` (personal)" / "`<org>` (organization)", hint "Some organizations ask
  an owner to approve GitHub’s sign-in tool once."
- The unconfirmed line in the web (GWP-808): "Choose where the team may work". Settings place: "Settings > Code
  hosting" (GWP-245 6.6 example line).

When this report was revised, GWP-808 had not added shared words yet (no `GITHUB_ACCESS_WORDS` in `packages/shared`).

## 3. Options

| | A. Questions inside `runTerminalLogin` | B. New module + hook in `runTerminalLogin` (recommended) | C. In `setup.ts` |
|---|---|---|---|
| Where | connect-terminal.ts grows GitHub record logic | `setup/github-choice.ts`; `runTerminalLogin` gets one optional `afterSignIn` dep | setup.ts after the safety question |
| Reaches installer | yes | yes | no: setup runs before the sign-in (step 8 vs 11) |
| AI target untouched | needs `if github` branches | yes, the dep is only wired for github | n/a |
| Testable with scripted prompter + memory store | harder (sign-in fakes needed for every case) | yes: the module alone, plus one wiring test through `runTerminalLogin` | n/a |

C is wrong: the setup questions run before the sign-in, when there is no account and no owners list.
**B**: keeps `runTerminalLogin` generic and puts the GitHub words and record logic in one small module, like
`involvement-choice.ts` / `first-choice.ts`.

Partial answers. Store only when **both** questions are answered: one `applyAccessChange` call holding both, which is
what confirms the record in GWP-807. "Decide later" on question 1 ends the questions (question 2 is not asked).
"Decide later" on question 2 drops the answer to question 1. The record stays as it was. This is the only reading that
can never widen access on a skip, and it never stores an unconfirmed widened limit.

Already signed in. Ask again only when the record is connected and **not confirmed**: a re-run of the installer
offers the questions until they are answered (parent AC 4: a connection that was never confirmed). A confirmed record
asks nothing, so `already signed in` stays one line, as today. After a **fresh** sign-in, always ask (parent AC 1/2:
after every sign-in). Enter keeps what is stored. The terminal code never writes `confirmed: false` itself; only
`recordSignIn` (807 rules) can clear it, on a different account or a default owner that is no longer visible.

One owner. Question 2 is asked even when the sign-in sees only the personal account (choices: 1 the account,
2 Decide later). The card asks for both questions, and answering it is what confirms the place.

## 4. Design

### 4.1 Shared words (`packages/shared/src/forge/index.ts`)

The web (GWP-808) and the terminal must say the same thing, so the words go next to `GITHUB_LIMIT_LABELS`. If GWP-808
has already added such an object when this card is built, **reuse it and add only missing keys**. Do not make a second
copy.

```ts
/** The words of "where the team may work" (GW2-02 fr-17), shared by the web card and the terminal. */
export const GITHUB_ACCESS_WORDS = {
  question: 'Where may the team work?',
  subline:
    'Your GitHub sign-in can reach all your repositories. This sets which ones Guildwise lets the team touch. You can change it any time.',
  recommended: 'Recommended',
  limitLines: {
    created: 'Safest start. Your existing code is untouched.',
    chosen: 'Pick from your repositories next.',
    all: 'Includes ones you create later.',
  } satisfies Record<GitHubLimitMode, string>,
  ownerQuestion: 'Create new repositories in',
  personal: 'personal',
  organization: 'organization',
  ownerHint: 'Some organizations ask an owner to approve GitHub’s sign-in tool once.',
  notConfirmed: 'Choose where the team may work',
  settingsPlace: 'Settings > Code hosting',
  decideLater: 'Decide later',
} as const;
```

Do not edit `GitHubAccessCard.tsx` in this card (no web changes). GWP-808 switches the card to these words.

### 4.2 New module `apps/runner/src/setup/github-choice.ts`

```ts
import { GITHUB_ACCESS_WORDS as W, GITHUB_LIMIT_LABELS, GITHUB_LIMIT_MODES } from '@aom/shared';
import { type AccessStore, applyAccessChange, type HostAccess, normHost, type LimitMode } from '../forge/github-access.ts';
import type { Prompter } from './prompt.ts';

export interface GitHubChoiceDeps {
  host: string;
  store: AccessStore;
  prompter: Pick<Prompter, 'text'>;
  out(line: string): void;
  interactive: boolean;
  /** The repositories the sign-in can see, owner/name (for "Repositories I choose"). */
  listRepos(): Promise<string[]>;
  /** Tells a running runner to report the new record (touchRecheck). */
  touch(): void;
}

/** answered: stored and confirmed; later: nothing stored; none: nothing to ask (no record, legacy, not connected). */
export type GitHubChoiceResult = 'answered' | 'later' | 'none';

const MAX_WRONG = 3;

/** GWP-807: `confirmed` is an optional boolean; missing reads as not confirmed. */
const isConfirmed = (h: HostAccess): boolean => h.confirmed === true;

export async function askGitHubAccess(d: GitHubChoiceDeps, fresh: boolean): Promise<GitHubChoiceResult>
```

Flow:

1. `const r = d.store.read()`. If `r.kind !== 'ok'` or `!h?.connected`, return `'none'` and print nothing. This covers
   legacy mode, Enterprise hosts, an unreadable record and the AI.
2. If `!fresh && isConfirmed(h)`, return `'none'`: already chosen, nothing asked.
3. If `!d.interactive`, print the later line (4.4) and return `'later'`. No prompter call.
4. **Question 1.** Print:
   ```text
   Where may the team work?
       Your GitHub sign-in can reach all your repositories. This sets which ones Guildwise lets the team touch. You can change it any time.
       1) Only repositories Guildwise creates (Recommended). Safest start. Your existing code is untouched.
       2) Repositories I choose. Pick from your repositories next.
       3) All my repositories. Includes ones you create later.
       4) Decide later
   ```
   Read `d.prompter.text('Type 1, 2, 3 or 4 (Enter: decide later):')`. An empty answer or `4` means later. `1`-`3`
   map in `GITHUB_LIMIT_MODES` order. Anything else asks again, and after `MAX_WRONG` unknown answers it means later.
   Build the lines from `GITHUB_LIMIT_MODES`, `GITHUB_LIMIT_LABELS` and `W.limitLines`, never as literals.
5. **Repositories I choose** (only for 2). `await d.listRepos()` (catch it). If it fails or the list is empty, print
   `    Could not list your repositories (<first line of the error> | none found). Choose them in Settings > Code hosting.`
   and treat the answer as later. Otherwise print the numbered list (`    1) owner/name`, at most 100: `listRepos`
   caps it) and read `text('Type the numbers of the repositories, separated by spaces (Enter: decide later):')`.
   Parse the numbers by spaces or commas and drop duplicates. All numbers must be in range, or it asks again
   (`MAX_WRONG`). Empty means later. Pre-select nothing. The person names the repositories here.
6. **Question 2.** Owners are `h.owners` when there are any, else `[h.account.login]` (old records), else ask
   nothing and treat it as later. Print:
   ```text
   Create new repositories in
       Some organizations ask an owner to approve GitHub’s sign-in tool once.
       1) sam-k (personal)
       2) pawsome-studio (organization)
       3) Decide later
   ```
   The first owner is the personal account (same rule as the web: index 0 is personal). Read
   `text('Type 1, 2 or 3 (Enter: decide later):')`; the prompt lists the real numbers (with one owner:
   `Type 1 or 2 (Enter: decide later):`). Same empty, unknown and `MAX_WRONG` rules.

   Old-record trap: `applyAccessChange` refuses an owner that is not in `h.owners`. A record with no `owners` (written
   before owners were stored) therefore refuses even `account.login`. Today every connected record has `owners`
   (`recordSignIn` always writes them, and step 1 only asks for a connected record, which a fresh sign-in has just
   rewritten). For an already-signed-in old record with no `owners`, step 7 returns `!ok`; that prints the not-saved
   line and counts as later. That is safe (nothing widened). Do not bypass the owner check.
7. **Both answered.** `applyAccessChange(d.store, d.host, { limit: { mode, repos }, defaultOwner })`. GWP-807
   confirms the record because the change holds both `limit` and `defaultOwner`. There is no `confirm` flag: do not
   add one, and do not write `confirmed` directly. The owner-in-owners check stays. If it returns `!ok`, print
   `Connect your code … not saved: <error> Choose it in Settings > Code hosting.` and return `'later'`. If it returns
   ok, call `d.touch()`, print the done line (4.4) and return `'answered'`. (Defensive: if `!isConfirmed(res.entry)`,
   treat it as `!ok`; with the landed code this cannot happen.)
8. **Later** (any skip). Write nothing. Re-read the record. If it is not confirmed, print the later line. If it is
   confirmed (a fresh sign-in by the same account on a record confirmed before, with the default owner still visible:
   `recordSignIn` kept it confirmed), print nothing more: the choice stands. Return `'later'`. A fresh sign-in by a
   different account, or one where the stored default owner is no longer visible, comes back unconfirmed from
   `recordSignIn`, so the later line is printed.

### 4.3 `runTerminalLogin` (`setup/connect-terminal.ts`)

Add one optional dep:

```ts
/** After a sign-in (fresh) or when already signed in: the GitHub access questions (never changes the exit code). */
afterSignIn?(fresh: boolean): Promise<void>;
```

- Already-signed-in branch (line 72): after `… done (already signed in)` → `await d.afterSignIn?.(false)`.
- Success branch (line 87): after `… done (<detail>)` → `await d.afterSignIn?.(true)`.
- Wrap it in try/catch so a throw (for example an unreadable record) prints
  `Connect your code … where the team may work is not saved: <message>. Choose it in Settings > Code hosting.` The
  exit code stays `CONNECT_EXIT.ok`, because the sign-in itself worked. The bash `connect_code` then prints "Your code
  is connected" as today.
- The no-keyboard branch (`!d.interactive`, not signed in) is unchanged: there is no sign-in, so nothing is stored.
- `terminalOwnsInput` (added for the AI on macOS) is AI-only; the GitHub path does not set it. No interaction.

### 4.4 Output lines

- Done: `Connect your code … the team works <where>; new repositories go to <owner> (change it in Settings > Code hosting)`.
  `<where>` is `only in repositories Guildwise creates`, `in <n> repositories you chose` or `in all your repositories`.
  This matches the GWP-245 6.6 example line.
- Later (one line in total, not one per question):
  `Connect your code … Choose where the team may work later in Settings > Code hosting (for now: only repositories Guildwise creates; new repositories go to <defaultOwner>)`.
  Build it from `W.notConfirmed` and `W.settingsPlace`, and read the "for now" part from the record (its current
  limit and default owner; for an unconfirmed new sign-in that is the safe default).

No token, code, URL or path ever goes into these lines. The repository names and owners are already in the record and
in the web.

### 4.5 `cli.ts connectCommand`

`connectCommand` already does `const { env, adapters } = headlessAdapters(pairingPaths(opts));` (since the macOS
Claude sign-in change). For `target === 'github'`:

```ts
const paths = pairingPaths(opts);
const { env, adapters } = headlessAdapters(paths);
...
if (target === 'github') {
  const store = fileAccessStore(paths.root);
  bindRepoLimit(store, hostname(), privateGhPaths(paths.root));   // the private gh for status and the repo list (2.3)
}
...
afterSignIn: target === 'github'
  ? (fresh) => githubAfterSignIn({ dataDir: paths.root, secretsDir: paths.secrets, host: instance,
      prompter: terminalPrompter, out: (l) => console.log(l), interactive: Boolean(process.stdin.isTTY),
      listRepos: async () => (await new GitHubForge(env.forge, instance).listRepos({})).map((r) => r.fullName),
    }, fresh)
  : undefined,
```

Reuse `env.forge` from `headlessAdapters` if `AdapterEnv` exposes it (check the real field names when you build);
otherwise build the forge env the way `headlessAdapters` does. The AI target gets no `afterSignIn` and no bind.

To make the wiring testable without `process`, put it in an exported helper in `github-choice.ts`:
`githubAfterSignIn({ dataDir, secretsDir, host, prompter, out, interactive, listRepos }, fresh)`. It builds
`fileAccessStore(dataDir)` and `touch: () => touchRecheck(secretsDir)` and calls `askGitHubAccess`. `connectCommand`
then only passes the real values.

`touchRecheck` is the right reporting path: the running runner's git watch sees the file change and calls
`reportGit`, which sends `accessFacts(...)` including `confirmed` (GWP-807). The web line then goes away.

### 4.6 Docs

`docs/RUNNER.md`, section "GitHub sign-in with the runner's own gh": add a paragraph on the two questions after
`connect github --terminal` (and so in the installer): the numbers, the "Decide later" choice, and that Enter, a skip
or no keyboard keeps *Only repositories Guildwise creates* in the personal account, unconfirmed, until chosen in
Settings > Code hosting. Answering both stores them and confirms. A confirmed choice is not asked again when already
signed in; a new sign-in asks again, and keeps the earlier choice on Enter only for the same account. Also mention
that the connect command now checks the runner's own gh for "already signed in".

## 5. Acceptance criteria → design → tests

| AC | Design | Test |
|---|---|---|
| Installer asks both questions as numbered choices after sign-in | 2.1 (installer = `connect github --terminal`), 4.3 `afterSignIn(true)`, 4.2 steps 4-6 | `connect-terminal.test.ts`: "installer route: a fresh GitHub sign-in asks both questions, answers 1 and 2 give a confirmed record" (fake device sign-in whose `finish` calls `recordSignIn` on a memory store, scripted `text` answers). Also "installer re-run: already signed in but not confirmed asks both questions". The existing server test `installer-easy-setup.test.ts` covers the bash call. |
| Connect command asks both questions | 4.5 wiring helper | `github-choice.test.ts`: `githubAfterSignIn` on a temp data dir with a real `fileAccessStore`: answers `3`, `1` give `limit all`, `defaultOwner` personal, `confirmed: true`, `touch` called once (recheck file exists). Also `2` → list → `1 3` → `1` gives `chosen` with those two repositories. |
| Skip, empty answer or no keyboard keeps the safe default unconfirmed and prints where to choose later | 4.2 steps 3, 4, 6, 8; 4.4 later line | `github-choice.test.ts`: (a) Enter on Q1 → record deep-equal to before, not confirmed, Q2 not asked, exactly one later line; (b) `4` on Q1, same; (c) Q1 `3`, Q2 Enter → limit still `created` (never widened), not confirmed; (d) `interactive:false` → prompter never called, record unchanged, later line; (e) three unknown answers → later; (f) list fails → later, nothing stored. |
| Answering both stores the choice and marks it confirmed | 4.2 step 7 (`applyAccessChange` with both fields) | The confirmed tests above check `confirmed === true` and the done line. Plus: a confirmed record, already signed in → nothing asked (existing "already signed in" test stays green with no `afterSignIn`, plus a new one with a confirmed record). Plus: a fresh sign-in by the **same account** on a confirmed record, Enter → still confirmed, record unchanged, no later line. Plus: a fresh sign-in by a **different account** (`recordSignIn` with another `account.id`) on a confirmed record, Enter → not confirmed, later line printed. |
| Runner tests cover installer, connect, skip, non-interactive | as above | Run `connect-terminal`, `github-choice` (new), `setup-choices`, `setup-guided`, `setup`, `integrations-terminal`, `github-identity`, `repo-limit` with `pnpm --filter` vitest (unit only). |

Further: the AI target (`target:'ai'`) never calls `afterSignIn`. The existing AI tests cover this unchanged.

## 6. Assumptions about GWP-807, checked against the landed code (`1c8b725e5`)

1. **Holds.** `HostAccessSchema.confirmed` is `z.boolean().optional()`; missing reads as not confirmed. `isConfirmed(h)`
   is `h.confirmed === true`.
2. **Partly holds (revised).** A new host gets `confirmed: false` and the safe default. A re-sign-in keeps `confirmed`
   only when it was `true`, the `account.id` is the same and the stored default owner is still in the new `owners`;
   otherwise it becomes `false`. The terminal code is unchanged (it never writes on a skip and re-reads the record in
   step 8). The tests in section 5 now cover both re-sign-in cases (same account: stays confirmed; different account:
   unconfirmed with the later line).
3. **Does not hold as written (revised).** There is no `confirm` flag. `applyAccessChange(store, host, { limit,
   defaultOwner })` confirms whenever the change holds both, and keeps the owner-in-owners check. Step 7 calls it
   with both fields and no flag.
4. **Holds.** `accessFacts` reports `confirmed`; `reportGit` sends it; `touchRecheck` makes a running runner call
   `reportGit` (git watch in `runner.ts`). Step 7 calls `touch()` as designed.
5. Wording: GWP-808 had not added shared words when this was checked. Add `GITHUB_ACCESS_WORDS` (4.1), or reuse 808's
   if it lands first. If 808 chose different words for the unconfirmed line, the terminal uses 808's.

## 7. Risks

- **Behaviour change in "already signed in".** Binding the private gh in `connectCommand` makes the check ask the gh
  that really holds the sign-in. An installer re-run on a connected computer now says "already signed in" instead of
  starting a new device sign-in. That is correct, but it is a visible change. Test it.
- **Binding in the CLI process** also turns on `assertLimit` for gh calls made with a repository. The connect command
  makes none (status and `repo list` carry no repository), so nothing new is refused.
- **Interactive but stdin closes (Ctrl-D)**: `terminalPrompter` never resolves on EOF (pre-existing, 2.4). This is out
  of scope. If the reviewer insists, the fix is `rl.on('close', () => resolve(''))` in `ask`, plus an EOF guard in
  `askSafetyLevel`. That is a separate card.
- **Org repositories in "Repositories I choose"**: `gh repo list` with no owner lists only the account's own
  repositories, the same list the web picker shows. This keeps parity. Adding org repositories is a follow-up for both
  surfaces.
- **Old record with no `owners`, already signed in**: step 7 is refused by the owner check; it prints the not-saved
  line and stays unconfirmed. Safe; a fresh sign-in rewrites `owners`.
- No secret: the record holds no token. The new lines print names the record already holds.

## 8. Files

- `packages/shared/src/forge/index.ts`: `GITHUB_ACCESS_WORDS`, unless 808 added it.
- `apps/runner/src/setup/github-choice.ts` (new): `askGitHubAccess`, `githubAfterSignIn`, line builders.
- `apps/runner/src/setup/connect-terminal.ts`: the `afterSignIn` dep and its two calls.
- `apps/runner/src/cli.ts`: `connectCommand` binds the private gh for github and passes `afterSignIn`.
- `apps/runner/test/github-choice.test.ts` (new); `apps/runner/test/connect-terminal.test.ts` (new cases).
- `docs/RUNNER.md`: section "GitHub sign-in with the runner's own gh".
- Not changed: `setup.ts`, `trust.ts`, `prompt.ts`, `common.sh`, the web app, `forge/github-access.ts`.
