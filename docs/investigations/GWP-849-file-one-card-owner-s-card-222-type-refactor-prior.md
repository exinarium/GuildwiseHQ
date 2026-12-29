# GWP-849: plain words in the error messages the server returns to the web app

Slice 4 of GWP-835 (CEO decisions d58e9012 and b750e92e). The first design was written on the tip of the GWP-835 branch
(c407cb53e). This revision checks it against `development` after GWP-835 merged (986c97e56) and adds the scope that was
put on the card after the first design (section 0).

## 0. Assumption review after GWP-835 merged (2026-12-29)

| # | Assumption | Result on 986c97e56 |
|---|---|---|
| 1 | `push/ceo-name.ts` exports `ceoName(db, orgId)` and `DEFAULT_CEO_NAME` | **Holds.** `ceoName(db: Queryable, orgId)` catches its own query error and falls back to `DEFAULT_CEO_NAME` (`'Ada'`). |
| 2 | `plain-words-notices.test.ts` keeps `OLD_WORDS`, `AGENT_FACING`, `clean`, `valueFrom`, `helperBody` | **Holds, with one detail.** `OLD_WORDS` is module level. `AGENT_FACING`, `depth`, `valueFrom`, `helperBody` and `clean` are local to the describe `every desk and push notice…`. Move them (do not copy them) to module level so the new scan uses the same ones. The merged file also has a describe `the reason texts…` (`REASON_FILES`, `prose()`), and a small describe `error messages the web shows use the plain words` (line 115) that only checks `notFound('workstation not found`. Put the new scan **inside that describe** (section 4.4). |
| 3 | About 185 messages remain | **Holds as a method; the list changed (revised).** A fresh scan finds **175** helper calls in **61** files (appendix A, new line numbers). 8 of them are kept (runner routes, agent file), so about **167** remain. The card thread added more after the first design: `sessions/offer.ts` (about 10 reason texts that become API errors), the hard-coded name "Ada" in API errors (`ceo/key-chat.ts` and 5 more), the constant `NO_PROJECT_VAULT`, and the Guildwise app's command errors (section 4.7). `POST_AS_RUNNER_TOO_OLD_MESSAGE` and `SIGN_OFF_RUNNER_TOO_OLD_MESSAGE` were already rewritten by GWP-835: no change. |
| 4 | GWP-838's `PLAIN_WORDS` / `findOldWords` are not available | **Holds.** Nothing in `packages/` or `apps/` exports them. |

What changed in this report: 0, 2.2, 2.3, 2.6, 4.1, 4.4, the new 4.6 and 4.7, 6 and appendix A. Everything else stands
as designed.

## 1. The question

Error messages from `badRequest`, `conflict`, `forbidden`, `notFound`, `gone`, `unprocessable`, `unauthorized` and
`new HttpError` in `apps/server/src` reach people unchanged. `app.ts` sends `{ error: { code, message } }` and the
web shows `message` (`apps/web/src/api/client.ts`). Many of these messages still say workstation, runner, sandbox,
Agents or the CEO. The task: rewrite them with the GWP-835 phrasebook (its section 5.1), change the setup checklist's
"Add a workstation", and extend the guard so that a new message with an old word fails a test.

## 2. Findings

### 2.1 The helpers do not all put the message in the same place (trap)

`apps/server/src/errors.ts`:

| Helper | Signature | Message is |
|---|---|---|
| `badRequest`, `conflict`, `gone`, `unprocessable` | `(code, message, details?)` | **2nd** argument |
| `forbidden`, `unauthorized` | `(message)` | 1st |
| `notFound` | `(message, code)` | **1st** (code second) |
| `new HttpError` | `(status, code, message, details?)` | 3rd |

For `badRequest`/`conflict` the first argument is the **code** and must not change. Plain `throw new Error(...)` never
reaches a person (the error handler turns it into `500 internal server error`) and is out of scope.

### 2.2 Size on `development` after GWP-835

The scan (appendix C) reads the message argument by position, keeps only its literal text (no interpolations, no
backticked commands, no `guildwise-runner…`/flag/file names) and matches the old words. It finds **175 calls in 61
files**. Kept: `routes/installer.ts` 313, 335, 349, 356, 373, 392 and `routes/card-attachments.ts:67` (runner routes,
2.4) and `ceo/actions.ts:1183` (agent file). **About 167 messages to rewrite**, plus:

- **176 calls pass the message in a variable.** Constants with an old word:

| Constant | Where | Status |
|---|---|---|
| `NO_PROJECT_VAULT` | `delivery/recipes.ts:81` ("…on the Owner’s workstation") | rewrite: "…on the Owner’s computer" |
| `POST_AS_RUNNER_TOO_OLD_MESSAGE` | `commands/commit-as.ts:71` | already plain (GWP-835): no change |
| `SIGN_OFF_RUNNER_TOO_OLD_MESSAGE` | `packages/shared/src/repo/sign-off.ts:21` | already plain (GWP-835): no change |

- `sessions/offer.ts` `harnessProblem()` and `runtimeProblem()` (section 4.6): their texts are thrown as
  `conflict('runtime_unavailable', problem)` (`sessions/turns.ts:304`, `persona-chat.ts:166`), as
  `badRequest('runtime_unavailable', problem)` (`delegate-grants.ts:417`) and stored as a failed turn
  (`turns.ts:520`). The web shows all of them.
- A hard-coded "Ada" in six error messages (section 4.3).

The builder still traces every other local `problem` / `why` / `refusal.message` (appendix B) and rewrites the literal
it comes from when it is in a file in scope.

### 2.3 The full inventory

Appendix A lists every file and line on 986c97e56. Most hits: `release/signing.ts` 10, `commands/runs.ts` 9,
`commands/passkeys.ts` 8, `commands/sharing.ts` 8, `commands/pack-holders.ts` 7, `commands/provider-keys.ts` 7,
`routes/installer.ts` 7 (6 kept), `ceo/home.ts` 6, `commands/agents.ts` 6, `commands/integrations.ts` 6,
`commands/packs.ts` 6, `commands/workstations.ts` 5.

### 2.4 Out of scope, found in the scan

- `routes/card-attachments.ts:67` `forbidden('this workstation was unpaired')`: `runnerOf()` is the runner-token check of
  a runner route. The Guildwise app prints it, and `e2e/tests/polish.spec.ts` reads it from the runner log. **Keep.**
- `routes/installer.ts:313, 335, 349, 356, 373, 392`: the `/api/runner/release*` and `/api/runner/releases/:file` routes
  and `refuseLegacy()`. The Guildwise app reads them. **Keep.** `routes/installer.ts:230` (`/install/:token/:file`, a
  browser download) **is** in scope.
- `ceo/actions.ts:1183` and everything under `assistant/`, `runner-gateway/`, `public-api/`, `browser-gateway/`,
  `data-migrations/`, `ceo/gateway*`, `ceo/actions*`, `ceo/diagnostics*` (the merged `AGENT_FACING`): texts for agents.
  **Keep.**
- `commands/cards.ts:171` ("agents may not set the completion action…"): text for agents, only the plain "agents".
  **Keep.**
- A message that a web route **and** an agent path both reach (most of `commands/*`) is in scope.
- The public API (`routes/public-api*`, `ceo/key-chat.ts`) is out of scope **except** the hard-coded name "Ada" in its
  error messages, which the owner asked this card to take (card thread, 2026-12-28). Codes (`ada_off`,
  `ada_messages_per_hour`) and routes (`/api/v1/ada/...`) stay.

### 2.5 Code that compares message text

One comparison of an old-word text: `sessions/turns.ts:65` `isTransientTurnError`
(`startsWith('workstation offline')`, `=== 'runner stopped'`). Those strings come from `apps/runner/src/runner.ts:2096`
and `:2985` (chat errors), not from the helpers. **Leave them, and leave the two runner strings, and list them in the
handoff.** `runtime_unavailable` is compared only as a prefix code (`shifts.ts:1930,2042`), never the text after it.
The other hits compare texts without old words. No web, shared or E2E code parses a server error message. The phone
uses the same web app, so "web" covers both.

### 2.6 Tests that pin a message text

Server tests mostly assert the **code**. The ones that pin text and must follow the rewrite:

- `apps/server/test/direct-model.test.ts:165, 168, 405, 448` and `org-provider-keys.test.ts:1121`
  (`… is not set up on this workstation[ for this organization]`). **Correction:** these come from `sessions/offer.ts`
  (`runtimeProblem`, lines 98, 114, 128), not from `commands/workstations.ts:734`, which has the same sentence. Both
  sources change (4.6).
- `apps/server/test/devops-setup.test.ts:131` (`'gh is not installed on this workstation'`): a fake runner answer that
  mirrors `apps/runner/src/repo/create.ts:120`. Update it with 4.7.
- `apps/server/test/delegate-grants.test.ts` (`'update the runner'`): find its source with the suite.
- `apps/server/test/setup-steps.test.ts:49`: the inline snapshot of the checklist (2.7).
- Web mocks that copy a server message: `apps/web/src/mocks/handlers-agent-move.ts`,
  `apps/web/src/test/run-steps.test.tsx`, `apps/web/src/test/release-docs-prep.test.tsx`,
  `apps/web/src/test/desk-devops-allow-list.test.tsx:22`. They only show the text they are given; update them to the new
  wording so they mirror the server.

Any other failure in the server suite after the rewrite is a text assertion to update to the new wording. Never assert a
weaker pattern.

### 2.7 The setup checklist

`queries/setup-checklist.ts:343` and `:372` say `title: 'Add a workstation'`. The step `id: 'workstation'` is a key (the
web and `setup-checklist.test.ts` use it) and **stays**. Only `apps/server/test/setup-steps.test.ts` (inline snapshot)
pins the title. `docs-settings.test.ts` reads `docs/*.md`, not the checklist: leave it. No web unit test reads the title.
`e2e/tests/ceo-chat.spec.ts:52` waits for text from the web (`CeoChatExtras.tsx`, GWP-834), not from the checklist: no E2E
change from this card.

### 2.8 The words, from the phrasebook (GWP-835 report 5.1)

| Old | New |
|---|---|
| workstation / a workstation / workstations | computer / a computer / computers |
| the Workstations page, Add a workstation | the Computers page (Settings › Computers), **Add a computer** |
| the runner (the program) | the Guildwise app |
| runner X.Y.Z / update the runner | Guildwise app X.Y.Z / update the Guildwise app |
| the runner release, signed runners | the Guildwise app release, signed releases of the Guildwise app |
| "Only signed runners" (setting) | the label the web shows at build time; otherwise "this server accepts only signed releases of the Guildwise app" |
| the installer | setup / the setup command |
| sandbox / sandboxed | private space / inside the private space |
| dedicated user / runner user | the private space (its own user account); shown names stay names |
| Agents (page or group) | Team, on the Team page |
| CEO agent / your CEO (as a name) | the configured name (`ceoName()`) |

Keep the lower-case sentence style of each file, and use the web label of a page as it is at build time (nav
**Computers**, **Team**, **Works for**). "The CEO" named as a person becomes the configured name; the **role** "CEO"
("one CEO", "no CEO", "this organization has no CEO") stays.

## 3. Options

| | A. Rewrite each literal in place; the guard reads the source (recommended) | B. Move every message into a words module first |
|---|---|---|
| Diff | ~170 one-line text edits, plus ~30 sites that read the CEO name | hundreds of moved strings |
| Card rule "only the message text" | kept (except the CEO name lookup, 4.3) | broken: structural change |
| Guard | scans the helper calls, like GWP-835's notice scan | scans one file, but the move is the risk |

For the CEO name: read the configured name with `ceoName(tx, orgId)`, never a hard-coded "Ada". **Choose A.**

## 4. Design

### 4.1 Files to change

- About 60 files in `apps/server/src` (appendix A), message text only.
- `apps/server/src/delivery/recipes.ts:81` (`NO_PROJECT_VAULT`).
- `apps/server/src/sessions/offer.ts` (4.6) and the "Ada" messages (4.3).
- `apps/server/src/queries/setup-checklist.ts:343,372`: `'Add a workstation'` becomes `'Add a computer'`.
- `apps/runner/src/…` command errors (4.7), with the runner tests that pin them.
- `apps/server/test/plain-words-notices.test.ts`: the new guard (4.4); `apps/runner/test/plain-words.test.ts` (4.7).
- `apps/server/test/setup-steps.test.ts` (snapshot) and the text tests from 2.6, plus the web mocks.
- No change: error codes, `details`, status codes, routes, response fields, `errors.ts`, the checklist step ids,
  `sessions/turns.ts:65`, the files in 2.4, `commit-as.ts`/`sign-off.ts` constants (already plain).

### 4.2 How to rewrite (per message)

1. Before editing, grep `apps/*/src`, `packages/*/src`, `apps/*/test`, `apps/web/src/test`, `e2e/tests` for the exact
   text. If code compares it, leave it and list it in the handoff.
2. Rewrite the whole sentence with the phrasebook: articles, plurals, "the Guildwise app" with "the", possessive "the
   Guildwise app's", capital at a sentence start. Keep the file's sentence style.
3. Keep commands, flags, field names and file names exactly: `acknowledgeUnsandboxed`, `RUNNER_RELEASE=official`,
   `aom-runner-*.tgz`, `guildwise-runner …`, interpolated `cliHint(...)`/`runnerCommandText(...)`.
4. No phrasebook entry: keep the old wording and list it in the handoff.

Representative rewrites (line numbers on 986c97e56; the builder writes the rest the same way):

| Where | Today | New |
|---|---|---|
| `commands/agents.ts:361` | `… without an OS sandbox: an agent could read files your user can read, including the runner token. Run the runner in WSL2 to sandbox it, or set acknowledgeUnsandboxed …` | `… without a private space: an agent could read files your user can read, including the Guildwise app's token. Run the Guildwise app in WSL2 to give it a private space, or set acknowledgeUnsandboxed …` |
| `commands/agents.ts:470` | `DevOps engineers are hired automatically per workstation` | `DevOps engineers are hired automatically, one per computer` |
| `commands/agents.ts:472` | `the CEO is built in: every organization has one, and it cannot be hired` | `` `${name} is built in: every organization has one CEO, so another cannot be hired` `` |
| `commands/agents.ts:887` | `the CEO is built in and cannot be fired: pause it on the CEO page` | `` `${a.name} is your built-in CEO and cannot be fired: pause ${a.name} on ${a.name}'s page` `` |
| `commands/agents.ts:945` | `pause the CEO on the CEO page` | `` `pause ${a.name} on ${a.name}'s page` `` |
| `commands/agents.ts:764`, `mcp-servers.ts:130` | `… reported by one of your own workstations` | `… reported by one of your own computers` |
| `commands/workstations.ts:368` | `The workstation this computer was linked to is no longer linked to this account, so this link would add a NEW workstation (…)` | `The computer this link belonged to is no longer linked to this account, so this link would add a NEW computer (with its own DevOps engineer, every switch off).` |
| `commands/workstations.ts:374` | `This link belongs to a different account than the workstation "${ws.name}" this computer is linked to. Using it adds a NEW workstation …` | `This link belongs to a different account than "${ws.name}", the computer this one is linked to. Using it adds a NEW computer for that account; "${ws.name}" stops working on this computer.` |
| `commands/workstations.ts:501` | `workstation is already unlinked` | `computer is already unlinked` |
| `commands/workstations.ts:728` | `this workstation does office work only and cannot run Claude Code` | `this computer does office work only and cannot run Claude Code` |
| `commands/workstations.ts:734` | `` `${override.backend} is not set up on this workstation` `` | `` `${override.backend} is not set up on this computer` `` |
| `ceo/home.ts:28` | `the CEO is working right now: try again in a minute` | `` `${name} is working right now: try again in a minute` `` |
| `ceo/home.ts:35` | `workstation not found: the CEO runs on your own workstation` | `` `computer not found: ${name} runs on your own computer` `` |
| `ceo/home.ts:39` | `that workstation does not work for this organization yet: switch it on under Works for on the Workstations page, then move the CEO` | `` `that computer does not work for this organization yet: switch it on under Works for on the Computers page, then move ${name}` `` |
| `ceo/home.ts:73,90` | `only the organization Owner can talk to the CEO` | `` `only the organization Owner can talk to ${name}` `` |
| `ceo/chat-state.ts:31,111` / `:38,113` | `the CEO chat does not exist yet` / `the CEO agent is gone` | `` `the chat with ${name} does not exist yet` `` / `` `${name} is no longer hired` `` |
| `ceo/commands.ts:53,74` | `only the Owner and Admins can pause the CEO` | `` `only the Owner and Admins can pause ${name}` `` |
| `governance/gates.ts:54` | `the CEO keeps its own policy (Settings > CEO): gates do not apply to it` | `` `${name} keeps a policy of their own, on ${name}'s page: gates do not apply to the CEO` `` |
| `commands/chats.ts:157` | `DevOps works through your CEO now: ask the CEO, who delegates to DevOps` | `` `DevOps works through ${name} now: ask ${name}, who passes it on to DevOps` `` |
| `commands/mail-draft.ts:104` | `… Hire a BA under Agents, or write the reply yourself.` | `… Hire a BA on the Team page, or write the reply yourself.` |
| `commands/runs.ts:592` | `the runner on ${ws.name} is too old to run a branch: update the runner on that machine` | `` `the Guildwise app on ${ws.name} is too old to run a branch: update it on that computer` `` |
| `commands/runs.ts:995` | `that workstation already runs ${n} environments: stop one first` | `that computer already runs ${n} environments: stop one first` |
| `commands/integrations.ts:614` | `this workstation is offline: start its runner and try again` | `this computer is offline: start the Guildwise app on it and try again` |
| `commands/provider-keys.ts:77` (and `target-secrets.ts:44`, `delivery/admin.ts:144`, `org-apps.ts:211`, …) | `the runner's key changed: reload the page and enter the key again` | `the Guildwise app's key changed: reload the page and enter the key again` |
| `commands/passkeys.ts:423` | `This workstation is offline. Approve when its runner is connected.` | `This computer is offline. Approve when the Guildwise app on it is connected.` |
| `commands/update-check.ts:45` | `This runner is too old to check on request. …` | `This Guildwise app is too old to check on request. It checks for updates by itself once a day.` |
| `commands/devops.ts:852` | `sudo for the DevOps engineer was removed: the installer sets up the baseline once, DevOps installs stack tools in the runner home, …` | `sudo for the DevOps engineer was removed: setup installs the baseline once, DevOps installs stack tools in the Guildwise app's home folder, and other system packages are installed by the computer's owner` |
| `auth/security-settings.ts:185` | `` `${unsigned} workstation(s) run an unsigned or outdated runner …` `` | `` `${unsigned} computer(s) run an unsigned or outdated Guildwise app and will be unlinked: confirm to continue` `` |
| `platform-team/pins.ts:119` | `` `runner ${v} is older than the oldest runner ${SINCE} trusts (${MIN}): pin ${MIN} or newer, or reinstall the workstation` `` | `` `Guildwise app ${v} is older than the oldest version ${SINCE} trusts (${MIN}): pin ${MIN} or newer, or reinstall the Guildwise app on the computer` `` |
| `release/signing.ts:85` | `` `${t.name} has no runner signing key` `` | `` `${t.name} has no signing key for the Guildwise app` `` |
| `release/signing.ts:548` | `the workstation that packaged the runner is not known` | `the computer that packaged the Guildwise app is not known` |
| `routes/installer.ts:230` | `this install link has expired; create a new one on the Workstations page` | `this install link has expired; create a new one with Add a computer (Settings › Computers)` |
| `sessions/turns.ts:294` | `a direct-model turn spends the keys of the workstation owner: run it on your own workstation` | `a direct-model turn spends the keys of the computer's owner: run it on your own computer` |
| `sessions/discovery.ts:254` | `… or try again once your CEO is set up.` | `` `… or try again once ${name} is set up.` `` (the earlier "no CEO" is the role: keep) |
| `delivery/recipes.ts:81` | `… a local folder on the Owner’s workstation)` | `… a local folder on the Owner’s computer)` |

### 4.3 The CEO name (the only change beyond text)

For every message that names the CEO as a person (`ceo/*.ts`, `commands/agents.ts`, `chats.ts`, `desk.ts:589`,
`sharing.ts:415`, `governance/gates.ts:54`, `sessions/discovery.ts:254`) **and every error message with a hard-coded
"Ada"**:

| Where | Today | New |
|---|---|---|
| `ceo/key-chat.ts:107` (HttpError 429) | `` `at most ${limit} Ada messages per hour per key` `` | `` `at most ${limit} messages to ${name} per hour per key` `` (`name = await ceoName(ctx.pool, key.orgId)`; `details.limit: 'ada_messages_per_hour'` stays) |
| `ceo/key-chat.ts:151` | `'Ada is not switched on in this organization'` | `` `${name} is not switched on in this organization` `` (`ceoName(tx, key.orgId)`; code `ada_off` stays) |
| `ceo/commands.ts:233` | `` `Giving Ada more freedom needs your confirmation: …` `` | `` `Giving ${name} more freedom needs your confirmation: …` `` |
| `ceo/commands.ts:227` | `` `… change only in Settings > Ada: …` `` | `Settings > Ada` is the label the web shows today (`SettingsLayout.tsx:30`). If GWP-834 has merged and the label is the CEO's name, write `` `Settings > ${name}` ``; otherwise keep the label and list it in the handoff. |
| `commands/consultations.ts:555` | `"this group waits for Ada's approval; no turn runs before it"` | `` `this group waits for ${name}'s approval; no turn runs before it` `` |
| `commands/project-plan.ts:367` | `'Ada did not ask a question'` | `` `${name} did not ask a question` `` |
| `routes/public-api/read-ada.ts:28` | `'Ada’s report needs a key that covers every active project'` | `` `${name}’s report needs a key that covers every active project` `` (same owner request as key-chat; text only) |

```ts
import { ceoName } from '../push/ceo-name.ts';
if (!isOrgManager({ orgRole: role }))
  throw forbidden(`only the Owner and Admins can pause ${await ceoName(tx, orgId)}`);
```

- Use the CEO row already in scope when there is one (`a.name` at `agents.ts:887,945`) and add no query.
- `ceoName` runs only on the error path and catches its own failure (falls back to `DEFAULT_CEO_NAME`): it cannot turn a
  4xx into a 500. Never write a literal "Ada". Repeat the name instead of "she", "her" or "it".
- Say in the handoff that these sites gained one awaited lookup.

### 4.4 The guard (`apps/server/test/plain-words-notices.test.ts`)

GWP-838's export does not exist (assumption 4). Reuse the file's `OLD_WORDS` (one list) and add only what error
messages need:

1. **Lift, do not copy**: move `AGENT_FACING`, `depth`, `valueFrom`, `helperBody` and `clean` from the describe
   `every desk and push notice…` to module level. Both describes then use the same ones.
2. Add the scan as new `it`s **inside the existing describe `error messages the web shows use the plain words`**
   (line 115). Keep its `notFound('workstation not found` test.

```ts
/** Where the message is: the code comes first in badRequest/conflict/gone/unprocessable, second in notFound. */
const MESSAGE_ARG: Record<string, number> = {
  badRequest: 1, conflict: 1, gone: 1, unprocessable: 1, forbidden: 0, unauthorized: 0, notFound: 0, HttpError: 2,
};
/** Not in OLD_WORDS yet: the CEO named as a person, Agents as a page, and a hard-coded CEO name (the role CEO stays). */
const CEO_AND_TEAM = /\b(the|your|The|Your) CEO\b|\bCEO agent\b|\b(under|on|in|the) Agents\b|\bAda\b(?<!Settings > Ada)/;
const hasOldWord = (t: string) => OLD_WORDS.test(t) || CEO_AND_TEAM.test(t);
/** Shown by the Guildwise app on /api/runner routes, with the reason each one stays. */
const KEPT: Array<[text: string, why: string]> = [
  ['this workstation was unpaired', 'runnerOf(): runner route of card attachments; polish.spec reads it'],
  ['no such runner release', '/api/runner/release*'],
  // … the other routes/installer.ts /api/runner messages and refuseLegacy()
];
function errorMessages(src: string, resolve: (name: string) => string | undefined): string[] { … }
```

(`\bAda\b(?<!Settings > Ada)` lets the page label pass only while the web still calls the page "Ada"; drop the
lookbehind if `ceo/commands.ts:227` becomes `Settings > ${name}`.)

How `errorMessages` works:

1. Find `(?<![.\w])(new\s+HttpError|badRequest|conflict|gone|unprocessable|forbidden|unauthorized|notFound)\(`. Skip
   definitions (`function x(`).
2. Split the arguments with a quote-, template- and bracket-aware scanner. Take the argument at `MESSAGE_ARG`.
3. An `UPPER_CASE` identifier: resolve `export const NAME =` from `SRC` or `packages/shared/src` with `valueFrom`. A
   `name(...)` call: resolve with `helperBody`. Member expressions and locals are not resolved (appendix B).
4. Clean with `clean()`, then drop names and flags:
   `/[\w.]*-runner[\w.-]*|\brunner-[\w-]+|--[\w-]+|\b[\w-]+\.(tgz|sh|ps1|json|md)\b/g`. Keep only the quoted parts.
5. Files: every `.ts` under `SRC` except `AGENT_FACING`, minus the `KEPT` texts. Expect `[]`, so the failure lists
   each `file:line: text`.

Also add `'apps/server/src/sessions/offer.ts'` to `REASON_FILES` in the describe `the reason texts…`: its `prose()`
then checks the `runtimeProblem`/`harnessProblem` texts (comments and SQL are skipped already).

Fixture test (the negative case):

```ts
it('the error scan reads the message argument, not the code, and leaves commands alone', () => {
  const src = [
    "throw conflict('workstation_offline', 'this workstation is offline');",           // found
    "throw forbidden('only the owner of that workstation can answer');",               // found (1st argument)
    "throw notFound('agent not found', 'workstation_not_found');",                     // not found: the code
    "throw badRequest('x', `run \\`guildwise-runner approve\\` on ${ws.name}`);",      // not found: a command
    "throw conflict('builtin_agent', 'pause the CEO on the CEO page');",               // found
    "throw conflict('ada_off', 'Ada is not switched on');",                            // found: hard-coded name
    "throw conflict('runner_too_old', POST_AS);",                                      // found via the constant
  ].join('\n');
  const found = errorMessages(src, (n) => (n === 'POST_AS' ? "'update the runner'" : undefined)).filter(hasOldWord);
  expect(found).toHaveLength(5);
});
```

Run order: add the guard first on the unchanged code. It must fail and list about 175 messages. Then rewrite until it
passes. Only the runner-route texts of 2.4 belong in `KEPT`.

### 4.5 Order of work

1. Re-run the inventory: the guard's failure list **is** the inventory.
2. The guard and its fixture test (red).
3. Rewrite file by file, top files first (appendix A), running each area's server tests as you go.
4. `offer.ts`, the "Ada" sites, `NO_PROJECT_VAULT`, the checklist, the snapshot, the text tests, the web mocks.
5. The Guildwise app's command errors (4.7) and their runner tests.
6. Guard green, full server suite, runner suite, web suite, `pnpm format` / biome.

### 4.6 `sessions/offer.ts` (added by the owner, card thread)

`harnessProblem()` and `runtimeProblem()` build the reason a chosen model cannot run. It reaches people as the message
of `runtime_unavailable` (2.2). The `runtime_unavailable: ` prefix on stored turn errors is a code: keep it. Rewrite:

| Line | Today | New |
|---|---|---|
| 67 | `opencode has no provider key on this workstation: …` | `opencode has no provider key on this computer: …` |
| 69 | `the Gemini CLI is not signed in on this workstation (sign in with Google as the runner user, or add …)` | `the Gemini CLI is not signed in on this computer (sign in with Google inside the private space, or add …)` |
| 70 | `` `${short} is not signed in on this workstation: run \`codex login\` as the runner user` `` | `` `${short} is not signed in on this computer: run \`codex login\` inside the private space` `` |
| 71 | `` `${short} cannot run on this workstation: ${rt.sandboxReason ?? 'it is unavailable'}` `` | `` `${short} cannot run on this computer: …` `` (`rt.sandboxReason` comes from the Guildwise app: leave it) |
| 98, 114, 128 | `… is not set up on this workstation…` | `… is not set up on this computer…` |
| 104 | `` `${short} is not installed on this workstation (or its runner has to be restarted to find it)` `` | `` `${short} is not installed on this computer (or the Guildwise app has to be restarted to find it)` `` |
| 122 | `` `the ${choice.runtime} runtime is not available on this workstation (update its runner)` `` | `` `the ${choice.runtime} runtime is not available on this computer (update the Guildwise app)` `` |
| 130 | `` `${label} does not offer the model "${d.model}" on this workstation` `` | `` `… on this computer` `` |

Update `direct-model.test.ts:165,405,448` and `org-provider-keys.test.ts:1121` to "on this computer". Comments in the
file may stay (not shown); changing them is optional.

`commands/schedule-actions.ts:498`, named in the same thread comment, is already plain on `development`
(`'the computer of this schedule is gone'`): no change.

### 4.7 The Guildwise app's command errors (added by the CEO from backlog item 37ba460a)

These are errors the Guildwise app returns for a server command; the server stores or forwards them and the web shows
them (release page, new repository, integrations, git connection, environment settings). The card's "apps/runner is out
of scope" meant the runner-gateway and agent texts; the CEO added these people-facing errors explicitly. Same rules:
text only, no codes (`runner_signature_invalid` stays), commands in `cliHint(...)`/backticks stay.

| Where | Today | New |
|---|---|---|
| `runner.ts:7049` (release.prepare) | `` `repository ${id} has no clone on this workstation that the runner knows of` `` | `` `repository ${id} has no clone on this computer that the Guildwise app knows of` `` |
| `runner.ts:7085` | `` `refused: the runner signature does not hold (${why})` `` | `` `refused: the signature of the release does not hold (${why})` `` |
| `runner.ts:7090` | `'the runner was not prepared for this target on this workstation'` | `'the release was not prepared for this target on this computer'` |
| `runner.ts:7111` (release.sign) | `` `this workstation holds no signing key ${keyId}` `` | `` `this computer holds no signing key ${keyId}` `` |
| `runner.ts:7115` | `` `the artefact of release … is not on this workstation` `` | `` `… is not on this computer` `` |
| `integrations/poll.ts:110` | `` `no Jira credentials on this workstation: run \`${cliHint('jira-connect')}\`` `` | `` `no Jira credentials on this computer: run …` `` |
| `repo/create.ts:120` | `'gh is not installed on this workstation'` | `'gh is not installed on this computer'` |
| `repo/create.ts:157, 326` | `` `this workstation has no repository root: run … first` `` | `` `this computer has no repository root: run … first` `` |
| `repo/create.ts:172` | `` `gh is not logged in on this workstation (run \`gh auth login\`): …` `` | `` `gh is not logged in on this computer (…): …` `` |
| `repo/create.ts:343` | `'this runner has no git-host support configured'` | `'this Guildwise app has no git-host support set up'` |
| `repo/create.ts:354` | `` `this workstation is not connected to ${kind} (…)` `` | `` `this computer is not connected to ${kind} (…)` `` |
| `forge/ssh.ts:164` | `The ssh program is not installed on this workstation (install the OpenSSH client).` | `The ssh program is not installed on this computer (install the OpenSSH client).` |
| `forge/ssh.ts:169` | `… remove the ${host} line from the runner's secrets/known_hosts.` | `… remove the ${host} line from secrets/known_hosts in the Guildwise app's data folder.` |
| `forge/ssh.ts:301` | `` `${keyPath} does not exist on this workstation` `` | `` `${keyPath} does not exist on this computer` `` |
| `runs/text.ts:32` | `` `the env file must be an absolute path on this workstation: ${path}` `` | `` `the env file must be an absolute path on this computer: ${path}` `` |
| `runs/text.ts:48` | `` `the env file must be outside the repositories' worktrees and the runner's data folder: ${path}` `` | `` `… and the Guildwise app's data folder: ${path}` `` |

Keep, and list in the handoff:

- `browser/service.ts:104, 122, 155` ("the runner's browser…"): answers to the agent's browser tool over the shift's
  IPC, read by agents only (card constraint: texts for agents stay).
- `runner.ts:2096` (`'workstation offline: …'`) and `runner.ts:2985` (`'runner stopped'`): compared by the server
  (`sessions/turns.ts:65`, 2.5).
- Every other old word in `runner.ts` that the CEO did not list (protocol replies, logs, agent texts).

Tests that pin these texts and must follow (unit tests, the builder updates them): `apps/runner/test/
outbound-adapters.test.ts:90`, `repo-clone.test.ts:35`, `repo-create-forge.test.ts:40` (check the text), and any other
runner test that fails with the old wording; `apps/server/test/devops-setup.test.ts:131` (fake runner answer).

Guard: add `src/repo/create.ts`, `src/forge/ssh.ts`, `src/runs/text.ts` and `src/integrations/poll.ts` to
`PEOPLE_FILES` in `apps/runner/test/plain-words.test.ts` **only if** every quoted sentence in them is for people after
the rewrite (the `oldWordsIn` scan then guards them). If a file also holds agent or developer texts, add a focused `it`
that asserts `oldWordsIn(<message>)` is empty for the rewritten messages instead. Use the runner file's own `OLD_WORDS`
/ `oldWordsIn` (GWP-836's list for the app); add no new list. Do not add these to `ALLOWED`.

## 5. Risks

- **Swapping code and message** in `badRequest`/`conflict` (2.1). The guard reads by position, and the review checks
  that no first argument of those helpers changed (`git diff -U0 | grep -E "^\-.*(badRequest|conflict)\('"`).
- **Changing a runner-facing or compared text** (2.4, 2.5, 4.7 keep list). The KEPT list and the grep before each edit.
- **"the CEO" read as the role.** Keep "a CEO", "one CEO", "no CEO". Change only the CEO named as a person.
- **Labels that GWP-834 renames** (the CEO page, Settings > Ada). GWP-834 is in build. Use the label the web shows when
  the builder works; "{name}'s page" for the CEO page matches GWP-834's own wording.
- **Diff size**: about 300 changed lines over ~70 files in two apps. Already recorded as large.

## 6. Acceptance criteria → design

| AC | Covered by |
|---|---|
| 1. No error message to web or phone has an old word, except commands and file names | 2.2/2.3 inventory, 4.2 rules and rewrites, 4.3 CEO name, 4.6 offer.ts, 4.7 Guildwise app errors, guard 4.4 |
| 2. Natural sentences from the phrasebook, no blind replace | 2.8 words, 4.2/4.3/4.6/4.7 tables, review sample of at least 30 (all of `setup-checklist.ts`, `commands/agents.ts`, `commands/workstations.ts`) |
| 3. Codes, fields, status, routes unchanged | 2.1, 4.1 "no change" list, 4.3 (the one exception: the CEO name lookup), risk 1 check |
| 4. No code compares an old message text | 2.5: only `sessions/turns.ts:65` (runner texts, kept and listed) |
| 5. The checklist says "Add a computer"; tests updated | 2.7: `setup-checklist.ts:343,372`, `setup-steps.test.ts` snapshot |
| 6. The guard fails on an old word, passes when done | 4.4, with the fixture test, `REASON_FILES` + offer.ts, the red-first run; runner guard in 4.7 |
| 7. Runner routes, public API, runner-gateway and agent texts unchanged | 2.4, `AGENT_FACING` + `KEPT`; the only public-API change is the owner-requested CEO name (4.3) |
| 8. Server and web suites pass, biome clean | 4.5 step 6 (plus the runner suite for 4.7) |

## 7. Assumptions (checked on 2026-12-29, section 0)

1. `ceoName` / `DEFAULT_CEO_NAME`: hold.
2. The guard helpers exist (describe-scoped: lift them).
3. Inventory: 175 calls in 61 files plus the added scope (0).
4. GWP-838's export is not available: holds. GWP-838 later replaces `hasOldWord` with `findOldWords`.
5. GWP-834 (web labels) is in build and may land before or after this card (4.3, risk 4).

## 8. Left for others

- `sessions/turns.ts:65` and the two runner strings it compares: a later card should compare codes.
- `/api/runner/**` messages in `routes/installer.ts` and `routes/card-attachments.ts:67`.
- `browser/service.ts` texts for the agent's browser tool.
- `e2e/tests/ceo-chat.spec.ts:52`: the text there is the web's (GWP-834), not this card's.

## Appendix A. Inventory on `development` 986c97e56 (file: lines of helper calls whose message holds an old word)

Kept (2.4): `ceo/actions.ts:1183`, `routes/card-attachments.ts:67`, `routes/installer.ts:313, 335, 349, 356, 373, 392`.

- `auth/security-settings.ts`: 166, 185
- `ceo/chat-state.ts`: 31, 38, 111, 113
- `ceo/commands.ts`: 53, 74, 604 (plus the "Ada" texts at 227, 233)
- `ceo/corrections.ts`: 73, 80
- `ceo/decisions.ts`: 177, 311
- `ceo/home.ts`: 28, 35, 39, 73, 90, 104
- `ceo/key-chat.ts`: 107, 151 ("Ada")
- `ceo/orders.ts`: 205
- `commands/agents.ts`: 361, 470, 472, 764, 887, 945
- `commands/cards.ts`: 566
- `commands/chats.ts`: 157
- `commands/consultations.ts`: 555 ("Ada")
- `commands/deploy-targets.ts`: 109, 122, 128
- `commands/desk.ts`: 148, 553, 589, 693
- `commands/devops-cancel.ts`: 64
- `commands/devops.ts`: 852
- `commands/env-questions.ts`: 201, 230
- `commands/finalize.ts`: 307
- `commands/hygiene.ts`: 219, 226
- `commands/intake.ts`: 186
- `commands/integrations.ts`: 590, 614, 616, 624, 867, 869
- `commands/local-repo.ts`: 58
- `commands/mail-draft.ts`: 104
- `commands/mcp-servers.ts`: 130
- `commands/org-apps.ts`: 209, 211, 215, 409
- `commands/org-provider-keys.ts`: 114, 119, 337, 493
- `commands/pack-authoring.ts`: 184, 264, 380, 502
- `commands/pack-hire.ts`: 255, 690
- `commands/pack-holders.ts`: 112, 114, 134, 141, 148, 157, 339
- `commands/pack-team.ts`: 360
- `commands/packs.ts`: 414, 421, 427, 510, 514, 584
- `commands/passkeys.ts`: 142, 201, 257, 423, 430, 436, 441, 449
- `commands/pr-review-runs.ts`: 382
- `commands/project-plan.ts`: 367 ("Ada")
- `commands/projects.ts`: 917
- `commands/provider-keys.ts`: 77, 91, 146, 175, 305, 334, 354
- `commands/release-pr.ts`: 52
- `commands/repo-sync.ts`: 146
- `commands/runs.ts`: 575, 592, 634, 636, 649, 676, 956, 984, 995
- `commands/schedules.ts`: 361, 510, 627
- `commands/sessions.ts`: 175, 179, 183
- `commands/sharing.ts`: 375, 415, 452, 466, 480, 490, 732, 814
- `commands/storage-connections.ts`: 82, 84, 144
- `commands/target-secrets.ts`: 44
- `commands/update-check.ts`: 35, 45
- `commands/vaults.ts`: 317
- `commands/workstations.ts`: 368, 374, 501, 728, 734
- `delivery/admin.ts`: 144
- `delivery/recipes.ts`: 81 (`NO_PROJECT_VAULT`)
- `desk/decide.ts`: 146
- `governance/gates.ts`: 54, 71
- `hr/hr.ts`: 273
- `platform-team/pause.ts`: 75
- `platform-team/pins.ts`: 116, 119, 133
- `release/docs-prep.ts`: 396, 400
- `release/signing.ts`: 85, 101, 340, 352, 538, 543, 548, 553, 698, 703
- `routes/installer.ts`: 230
- `routes/platform-team.ts`: 99
- `routes/public-api/read-ada.ts`: 28 ("Ada")
- `sessions/discovery.ts`: 254
- `sessions/offer.ts`: 67, 69, 70, 71, 98, 104, 114, 122, 128, 130 (4.6)
- `sessions/persona-chat.ts`: 135, 152
- `sessions/playbooks.ts`: 545, 555, 560
- `sessions/turns.ts`: 279, 290, 294 (line 65 is the kept comparison)
- `simulation/demo.ts`: 82
- Guildwise app: section 4.7

Plain "agents" only (no change unless the same message also has an old word): `commands/agents.ts`, `agent-draft.ts`,
`cards.ts:171`, `mail-reply.ts`, `pack-authoring.ts`, `pack-hire.ts`, `pack-team.ts`, `sessions/delegate-grants.ts`,
`commands/sharing.ts`, `routes/sharing.ts`, `workstation-retire.ts`.

## Appendix B. Messages passed in a variable (trace by hand)

`commands/agents.ts` problem, `cards.ts`, `consultations.ts`, `dependency-decisions.ts`, `deploy-targets.ts`,
`design-gate.ts`, `devops-cancel.ts`, `env-questions.ts`, `finalize.ts`, `integrations.ts`, `needs-split.ts`,
`phases.ts`, `provider-keys.ts`, `setup-proposals.ts`, `workstations.ts`, `delivery/ci-checks.ts`, `ci-import.ts`,
`ci-log.ts`, `connect.ts`, `environments.ts`, `move.ts`, `probes.ts`, `recipe-review.ts`, `runs.ts`, `setup.ts`,
`desk/choices-guard.ts`, `platform-team/deploy.ts`, `provider-keys/caps.ts`, `release/approve.ts`, `docs-prep.ts`,
`manual.ts`, `ship.ts`, `signing.ts`, `routes/delivery.ts`, `sessions/board.ts`, `delegate-grants.ts`,
`persona-chat.ts`, `turns.ts` (`runtimeProblem`, now 4.6). For each, find the literal it comes from. Rewrite it if it is
in scope and not produced by the Guildwise app (`ws.error` and `rt.sandboxReason` come from the app and stay).

## Appendix C. The inventory scan

The scan reads the message argument by the position in 2.1, keeps the literal text without `${…}`, backticked commands,
`*-runner*` names, flags and file names, and matches
`/\b([Ww]orkstations?|[Rr]unners?|[Ii]nstallers?|[Ss]andbox(es|ed)?|dedicated users?|distros?)\b|\b[Cc]EO agent\b|\b[Yy]our CEO\b|\b[Tt]he CEO\b|\bAgents\b/`.
It is the same reader as the guard in 4.4. Once the guard exists, its failure list *is* the inventory.
