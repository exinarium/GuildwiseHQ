# GWP-900: Plain words in errors thrown during a chat turn

Revised on 2026-12-30 after GWP-898 landed (base `ea0d5b02d`). The section "Revision after GWP-898 landed" at the end
lists what changed and why; the design below already includes those changes.

## The question

`ChatManager.handleStart` (apps/runner/src/chat/chat.ts, the `try` at about line 466) runs `this.run(chat)` and, on any
throw, sends `err.message` as `chat.error`. The server stores that text and the web shows it as it is (the default
branch of `chatErrorText` returns an unknown reason verbatim). So a person can read internal words ("workstation",
"runner", "sandbox"), file paths and bare Node system errors (`ENOENT: no such file or directory, mkdir '/home/...'`).

The card asks for: an inventory of what can be thrown there; plain words (GWP-887/GWP-898 vocabulary) for every error a
person can act on; one fixed sentence for every other error, with the original message in the Guildwise app log; the
cancelled turn kept as it is; the throwing files added to the plain-words check; and no change to any code that the
server or the web compares.

Added by the owner on 2026-12-30 (backlog item 3db411fe, same kind of fault): the CEO refuse codes `full_power_off`,
`order_not_authorized` and `local_turn_required` reach the conversation as bare codes, because
`apps/web/src/lib/chatErrorText.ts` has no case for them. Give each a plain sentence in the web; the codes stay.

## How this was investigated

- First version: the organization's clone at `origin/development` of 2026-11-29 plus the code graph.
- Revision: the real base after GWP-898 (`ea0d5b02d`): `chat.ts`, `packages/shared/src/plain-words/*`,
  `apps/runner/test/plain-words.test.ts`, `packages/shared/test/plain-words.test.ts`, the adapters' throw sites,
  `packages/shared/src/protocol/runner.ts` (`TURN_DROPPED`), `apps/server/src/sessions/{turns,discovery}.ts`,
  `apps/server/src/chat/relay.ts`, `apps/web/src/lib/chatErrorText.ts`, `MessageList.tsx`, the help articles; and
  `node scripts/check-plain-words.mjs <the 8 files of D4>` run read-only on the base.

The F3 table is still a first inventory for the adapter rows: GWP-887 reworded several adapter texts (for example "on
this computer", "the DevOps safety box", the Bedrock and Vertex AI start failures). The builder checks it on the base
(recipe in D5) and updates the table before the PR. The design keys on codes and error classes, not on wording, so it
does not depend on the exact texts.

## Findings

### F1. What the catch does today (unchanged by GWP-898)

```ts
try {
  await this.run(chat);
} catch (err) {
  this.log.error(`chat ${msg.chatId} failed unexpectedly`, err);   // Logger writes err.stack to logs/runner.log
  this.error(msg, err instanceof Error ? err.message : String(err)); // raw text -> chat.error -> conversation
} finally { ... cleanup: noteOutside(-1), revoke, endCaller, removeTurnDir, sealConversationDir, releases, cleanAgentTmp }
```

The Guildwise app log (`createLogger`, `logs/runner.log`) already gets the stack, because `safeJson(err)` writes
`err.stack`. The only problem is the second line.

### F2. Codes that the server and the web compare (stay exactly as they are)

| Who compares | Where | Value |
|---|---|---|
| Server, chat relay | `apps/server/src/chat/relay.ts` `applyError`, `applyCeoError` | `msg.error === 'cancelled'` (stopped vs crashed) |
| Server, session turns | `apps/server/src/sessions/turns.ts` `isTransientTurnError` | `startsWith(TURN_DROPPED.offline)` = `'computer offline'`, `startsWith(TURN_DROPPED_BEFORE.offline)` = `'workstation offline'`, `=== TURN_DROPPED.stopped` = `'the Guildwise app stopped'`, `=== TURN_DROPPED_BEFORE.stopped` = `'runner stopped'` (the turn is retried) |
| Server, discovery | `apps/server/src/sessions/discovery.ts` `isFinalFailure` | `/^(cancel\|runner_too_old\|codex_role_refused\|runtime_role_refused\|provider_cap_reached)/i` |
| Web | `apps/web/src/lib/chatErrorText.ts` | `workstation_offline`, `simulation_workstation`, `busy`, `project_paused`, `provider_cap_reached`, `account_unavailable`, `unknown_thread`, `cancelled`, `ba_reports_retired`; anything else is shown verbatim |
| Web | `MessageList.tsx` `notAnsweredReason` | `cancelled` (no reason shown), else `chatErrorText` |

The stop reasons the runner sends today come from `TURN_DROPPED` in `packages/shared/src/protocol/runner.ts`
(`runner.ts` calls `cancelAll(`${TURN_DROPPED.offline}: ...`)` and `cancelAll(TURN_DROPPED.stopped)`; `handleCancel`
sets `'cancelled'`). The server still accepts the older `TURN_DROPPED_BEFORE` values.

What follows for this card:

- `cancelled`, `computer offline: ...` and `the Guildwise app stopped` are the chat's **stop reasons**
  (`chat.stopReason`). If the turn was stopped, the catch sends the stop reason unchanged.
- `runtime_role_refused: ...` and `codex_role_refused: ...` are thrown by the AI tool adapters during a chat start. The
  code before the colon stays; only the text after it changes (discovery matches the start only).
- Nothing else that can be thrown inside `run` is compared anywhere (no server or web code matches `account_missing`,
  "sandbox is unavailable", "not signed in", ENOENT and so on in `chat.error`). The builder repeats this grep on the base
  and records the result in the inventory (AC 2).

### F3. What can be thrown inside the try (inventory; adapter rows to re-check on the base)

Most of the card-named modules do not throw their own texts: they throw Node system errors from `mkdir`, `writeFile`,
`rename`, `rm` (ENOENT, EACCES, EPERM, ENOSPC, EEXIST), whose message holds a path. The texts a person can act on come
from the AI tool adapters' `startChat` / `startOwnerTurn`, which `run`, `runSessionTurn`, `runDirectChat` and
`runOwnerTurn` all reach.

| # | Thrower | File | Text today | New text / reason it stays |
|---|---|---|---|---|
| 1 | `ensureSandbox` (mkdir, writeFile .gitconfig, shared caches, pnpm lock dirs) | sandbox/sandbox.ts | Node system error with a path | Unknown sentence (U); ENOSPC -> Disk full (K1) |
| 2 | `holdAgentTmp`, `agentTmpHeld` | sandbox/sandbox.ts | never throw | nothing to do |
| 3 | `cleanAgentTmp` | sandbox/sandbox.ts | never throws (and runs in `finally`) | nothing to do |
| 4 | `sandboxEnv` | sandbox/sandbox.ts | no throw of its own | nothing to do |
| 5 | `mkdirSync(cardAttachmentsDir)` | chat/chat.ts `run` | Node system error | U / K1 |
| 6 | `chatWorktree`, `existsSync` | chat/chat.ts | no throw | nothing to do |
| 7 | `holdWorktree` | adapters/sandbox-placeholders.ts | Node system error (placeholder files) | U / K1 |
| 8 | `writerStart` | git/pushable-tips.ts | catches its own errors (`startLocked` logs "push records: ...") | not reachable; no change |
| 9 | `resolveCommitIdentity(paths.root)` | git/identity.ts | no `postAs` in chat, so no AppIdentityError; git failures return null | not reachable |
| 10 | `resolveReadRepos`, `resolveOrgFolderRepos` | read-repos.ts | Node system error at most | U |
| 11 | `readVaultContexts` | vaults/context.ts | Node system error at most | U |
| 12 | `selectChatProfile` | ceo/profile.ts | does not throw; returns refuse codes `full_power_off`, `order_not_authorized`, `local_turn_required` that go through `this.error` | codes stay; web text added in D6 (owner's addition) |
| 13 | `writeTurnFiles`, `turnDirOf`, `removeTurnDir` | ceo/turn-files.ts | Node system error with the turn folder path | U / K1 (`removeTurnDir` runs in `finally`) |
| 14 | `openConversationDir`, `ensureRealDir` (via `claimConversation`) | ceo/conversation-dir.ts | builder to read: a "not a real folder" text or a system error, with a path | U (or K, if the text says something a person can fix) |
| 15 | `sealConversationDir` | ceo/conversation-dir.ts | runs in `finally`, not in the try | outside the catch; no change |
| 16 | `noteOutside` | toolchain/ensure-lock.ts | counter, no throw; runs before the try and in `finally` | nothing to do |
| 17 | `issueCredential` (`ipc.register`, env file write) | chat/chat.ts | Node system error | U |
| 18 | `fenceStart` | chat/chat.ts | catches and logs | not reachable |
| 19 | `adapter.writeInstructions` | adapters/*.ts | Node system error | U / K1 |
| 20 | `jiraSkill`, `delegates.nativeSubagents` | chat/chat.ts, delegate/ | builder to check | U unless a person can act on it |
| 21 | `readTurn` / `finishTurn` (stream read after start) | chat/chat.ts | any error while reading the stream | stop reason if stopped (C), else U |
| 22 | Claude Code `startChat`/`startOwnerTurn`: `RealClaudeBlockedError` | adapters/claude-code.ts | "refusing to start a real Claude Code session: AOM_RUNNER_MOCK=1 ..." | U: only possible in a test environment; log only |
| 23 | Claude Code `assertCanRun` | adapters/claude-code.ts:1058 | "the Claude Code sandbox is unavailable: {reason}" | K2 Private space |
| 24 | Claude Code `assertBox` (DevOps) | adapters/claude-code.ts:1113, 1963-1967, 2338 | "the safety box for DevOps cannot start on this computer: {missing}" / "the DevOps safety box cannot start on this computer: {reason}" | K2 (DevOps wording: see D1 `privateSpace`) |
| 25 | Claude Code `startOwnerTurn` box | adapters/claude-code.ts:3394 | "the safety box for a full-power turn cannot start on this computer: {missing}" | K2 |
| 26 | Claude Code credential | adapters/claude-code.ts:1717, 3263, 3396 | `NEEDS_API_KEY` | K4 Needs an API key |
| 27 | Claude Code `account()` | adapters/claude-code.ts:982 | `account_missing:{key}` | K5 AI account missing (code not compared in chat.error) |
| 28 | Claude Code role | adapters/claude-code.ts:1661, 1809, 1938, 2936, 2999, 3007 | `runtime_role_refused: {problem}` | K6: code kept, text after the colon replaced |
| 29 | Claude Code `backendSession` credentials and backend starts | adapters/claude-code.ts:1664, 1711, 1732, 1739, 1752, 1770 | not set up / no account / "could not start ... on Vertex AI / Bedrock: ..." | K3 for "not set up / no account"; the backend start failures are U unless the builder finds a code-able cause a person can fix |
| 30 | Claude Code `boxedBin` (owner turn) | adapters/claude-code.ts:1898 | "could not start claude-code: {reason}" (reason holds a path) | U: the log has the path |
| 31 | Codex role | adapters/codex.ts:1513, 1632, 2295 | `runtime_role_refused: ...`, `codex_role_refused: ...` | K6 |
| 32 | Codex private space | adapters/codex.ts:1703, 2241, 1500 | "the Codex sandbox is unavailable: {reason}", "the safety box for DevOps cannot start on this computer: no OpenAI key" | K2 (1500: K4) |
| 33 | Codex sign-in | adapters/codex.ts:1646, 1654, 1705, 1741, 2244, 2247, 2285 | not signed in / account not set up on this computer / no API key / `sel.reason` | K3 (no API key: K4) |
| 34 | Gemini `startChat` | adapters/gemini.ts | `runtime_role_refused: ...`, "the Gemini CLI sandbox is unavailable: {reason}", `sel.reason` | K6 / K2 / K3 |
| 35 | OpenCode `startChat` | adapters/opencode.ts | `runtime_role_refused: ...`, "the opencode sandbox is unavailable: {reason}" | K6 / K2 |
| 36 | direct-model `startChat` | adapters/direct-model.ts | builder to check (its "cannot work cards" text is for shifts) | U unless actionable |
| 37 | stop during start (cancel, dropped connection, the app stopping) | chat/chat.ts | whatever the interrupted step throws | C: the stop reason, unchanged |

Not reachable from a chat start and left alone: `codex.ts:167` (TOML writer), the DevOps guard texts of
`startBoxedSession`/`startMacBoxedSession` that are not on a chat path, `assertScanSandbox`, `TipStoreUnreadable`
(caught), `AppIdentityError`, the account provisioning texts.

### F4. Observation (no change)

A throw in the `finally` of `handleStart` (for example `sealConversationDir`) is not caught there; the callers use
`void this.chat.handleStart(msg)`. The card says not to change cleanup, so this stays. The turn already sent its
`chat.done`/`chat.error` before `finally` runs.

### F5. The plain-words check on the files of D4 (run on the base)

`node scripts/check-plain-words.mjs` on the 8 existing files of D4 finds 4 old words in 3 files:

| File:line | Text | Who reads it | What to do |
|---|---|---|---|
| adapters/sandbox-placeholders.ts:163 | `` `runner:${what}:${++runnerOps}` `` | nobody: a hold tag compared in code | ALLOW, reason "hold tag of the app's own git work, compared in code, never shown" |
| sandbox/sandbox.ts:181 | "pnpm lock folder ... not added to the sandbox write list: ..." | the Guildwise app log only | ALLOW, reason "log line in the Guildwise app log" (or reword it: "private space write list") |
| read-repos.ts:113, 125 | `checkOrgSourceFolder` errors ("the runner's data directory", "the runner's repoRoots") | **a person**: `orgFolderStates` / `setOrgSourceFolder` send them to the web, `OrgSourceFolder.tsx` shows them under Computers | not a chat-start text: scope read-repos.ts with `only: ['resolveReadRepos', 'resolveOrgFolderRepos', 'openable']` (the functions a chat start reaches), and file the settings texts as a follow-up |

The other five files (turn-files.ts, conversation-dir.ts, profile.ts, ensure-lock.ts, vaults/context.ts) have no hits.

`packages/shared/test/plain-words.test.ts` caps `ALLOW` at 16 ("a short allow-list"), and GWP-898 filled it to
exactly 16 (c619a54ae trimmed it for that). Every new `ALLOW` entry needs the cap raised in the same commit, with the
comment updated to say what the new entries are for. Prefer rewording a log line over an ALLOW entry where the line is
the app's own (sandbox.ts:181), so the cap grows by at most 2.

## Options compared

| Option | What | For | Against |
|---|---|---|---|
| A. Rewrite every thrown message | Change the text at each throw site | Simple to read | The same adapter texts are read by shifts, logs and agents; dozens of sites; a path can still leak from any Node error; new throwers slip through |
| B. Decide at the catch, on message text | Regex on `err.message` in `handleStart` | One place | Matching on wording is exactly the coupling the card warns about; breaks when a text is reworded |
| **C. Decide at the catch, on codes and classes** | Adapters add a `code` to the errors a person can act on (message unchanged); `handleStart` maps code -> plain text, everything else -> one fixed sentence; the original goes to the log | One place for every text a person reads; nothing unknown can leak; adapter messages stay for shifts and logs; tests can list every case | Small edits in four adapter files (a code property only) |

**Recommendation: option C.**

## Design

### D1. New module `apps/runner/src/chat/start-error.ts`

Pure, no I/O, fully unit tested. It holds every text a person can read when a chat turn start throws. It imports
`RUNTIME_LABEL` from `@aom/shared` (where GWP-898's `runtimeName` gets it, `packages/shared/src/models/choices.ts`) and
must not import from `chat.ts` (chat.ts imports start-error.ts; avoid the cycle). Use the same fallback as chat.ts:
`RUNTIME_LABEL[runtime] ?? runtime`.

Vocabulary, as GWP-898 and the word list landed it: "this computer" / "the computer that runs this conversation",
"the Guildwise app", "AI account", **"Settings > AI accounts in Guildwise ... on that computer"** (the form of
`CHAT_ERROR_TEXT.signInExpired`), and **"private space"** for the agent's sandbox (`words.ts`: "Sandbox becomes Private
space"; "safety box" is only the DevOps term, see the comment on the `box` word).

```ts
import { RUNTIME_LABEL } from '@aom/shared';
import { START_FAILURE } from '../adapters/start-failure.ts';

const toolName = (runtime: string): string => RUNTIME_LABEL[runtime] ?? runtime;

/** Codes the server compares in chat.error (sessions/discovery.ts isFinalFailure): the code stays, the text after it is ours. */
export const COMPARED_CODES = ['runtime_role_refused', 'codex_role_refused', 'runner_too_old', 'provider_cap_reached'] as const;

export const START_ERROR_TEXT = {
  unknown:
    'Something went wrong on the computer that runs this conversation, so the agent could not answer. ' +
    "The details are in the Guildwise app's log on that computer. Send your message again; if it happens again, restart the Guildwise app there.",
  diskFull:
    'The computer that runs this conversation has run out of disk space, so the agent could not start. ' +
    'Free some space on that computer, then send your message again.',
  privateSpace: (tool: string) =>
    `The private space that keeps ${tool} apart from the rest of the computer cannot start on the computer that runs this conversation. ` +
    "The Guildwise app's log on that computer says what is missing; once that is fixed, send your message again.",
  signIn: (tool: string) =>
    `${tool} is not signed in on the computer that runs this conversation. ` +
    'To fix it, open Settings > AI accounts in Guildwise and sign in on that computer, then send your message again.',
  apiKey:
    'This conversation needs an API key on the computer that runs it, and none was found there. ' +
    'Add one under Settings > AI accounts in Guildwise for that computer, then send your message again.',
  accountMissing:
    'The AI account this conversation should use is not set up on the computer that runs it. ' +
    'Set it up under Settings > AI accounts in Guildwise for that computer, then send your message again.',
  roleRefused: (tool: string) =>
    `This agent cannot hold this conversation with ${tool}. Choose another AI tool for the agent, then send your message again.`,
} as const;

export type StartErrorVerdict =
  | { kind: 'stopped'; text: string }      // the stop reason, unchanged (C)
  | { kind: 'known'; text: string }        // K1..K6
  | { kind: 'unknown'; text: string };     // U

/** What the conversation shows when a chat turn start throws. Never a path, a system error code or a stack. */
export function startErrorOf(err: unknown, o: { stopReason?: string; runtime: string }): StartErrorVerdict
```

The builder checks every place named in a text against the web on the base: `Settings > AI accounts` is
`/settings/ai` (`SettingsLayout.tsx`), and its "API keys and cloud accounts" section is where a key is added; the
Guildwise app log is named in `help/articles/troubleshooting.md`. If the API key of a backend (Bedrock, Vertex AI, a
gateway) is set elsewhere (Computers > Model providers), name that place in `apiKey` instead.

Rules, in this order:

1. **C, stopped.** `o.stopReason` is set -> `{ kind: 'stopped', text: o.stopReason }`. This keeps `cancelled`,
   `computer offline: ...` and `the Guildwise app stopped` (and the older values) exactly as the server compares them,
   and it is what `readTurn` already sends for a stopped turn (the web turns `cancelled` into its plain words).
2. **K6, compared code.** The message starts with `<code>:` and `<code>` is in `COMPARED_CODES` ->
   `` `${code}: ${START_ERROR_TEXT.roleRefused(tool)}` `` for the two role codes. (`runner_too_old` and
   `provider_cap_reached` are not thrown here today; if they ever are, keep the code and use the unknown sentence after
   it, so discovery still classifies the turn.)
3. **K1, disk full.** `(err as NodeJS.ErrnoException).code === 'ENOSPC'` -> `diskFull`.
4. **K2-K5, adapter codes.** `err.code` is one of `START_FAILURE` -> the matching text (`privateSpace`, `signIn`,
   `apiKey`, `accountMissing`), with `tool = toolName(o.runtime)`.
5. **U, everything else** (ENOENT, EACCES, EPERM, any other Error, a thrown string) -> `unknown`.

`account_missing:{key}` gets the code property from the adapter (D2), so `startErrorOf` keys on codes only.

### D2. Adapter codes: `apps/runner/src/adapters/start-failure.ts`

```ts
export const START_FAILURE = {
  privateSpace: 'private_space_unavailable',
  signIn: 'ai_not_signed_in',
  apiKey: 'api_key_missing',
  accountMissing: 'account_missing',
} as const;
export type StartFailureCode = (typeof START_FAILURE)[keyof typeof START_FAILURE];

/** An Error whose message stays as it is (shifts, logs and agents read it) and whose code says what a person can do. */
export const startFailure = (code: StartFailureCode, message: string): Error =>
  Object.assign(new Error(message), { code });
```

Same pattern as `identity.ts` (`Object.assign(new Error(...), { code: 'runner_too_old' })`). At each throw site of F3
rows 23-27, 29 (the "not set up / no account" ones) and 32-35, replace `throw new Error(text)` with
`throw startFailure(START_FAILURE.x, text)`. **The message does not change**, so shift reports, `runtime.problem`
texts and any test that reads the message keep working. The `*_role_refused` throws stay as they are (their code is
already in the message and the server compares it).

### D3. `handleStart` catch (chat.ts)

```ts
} catch (err) {
  const original = err instanceof Error ? err.message : String(err);
  const v = startErrorOf(err, { runtime: msg.agent.runtime, ...(chat.stopReason ? { stopReason: chat.stopReason } : {}) });
  if (v.kind === 'unknown') this.log.error(`chat ${msg.chatId} failed unexpectedly: ${original}`, err);
  else this.log.warn(`chat ${msg.chatId} ended while starting (${v.kind}): ${original}`, err);
  this.error(msg, v.text);
}
```

- The original message is in the first argument of the log call (easy to assert) and the stack in the second (`safeJson`
  writes `err.stack`). The logger already runs `redact` over the line.
- Nothing else in the catch, the `try` or the `finally` changes (constraint: no behaviour change to cleanup, sealing,
  cancel). GWP-898 did not touch this catch.
- `refuseStart` and the `this.error(...)` calls inside `run` keep the GWP-898 texts (`CHAT_ERROR_TEXT`); this card does
  not touch them.

### D4. Plain-words check scope

GWP-898 landed `chat.ts` and `delegate.ts` as whole-file entries in `SCOPE.include` of
`packages/shared/src/plain-words/core-scope.ts` (under the comment "the Guildwise app: chat errors and delegate results
shown in a conversation"), one `ALLOW` entry per agent-only text with a reason, and both files in `MESSAGE_FILES` of
`apps/runner/test/plain-words.test.ts`. Do the same, under one new comment line ("the Guildwise app: what a chat turn
start can throw"), for:

- `apps/runner/src/chat/start-error.ts` (new; no ALLOW entries: every text in it is for a person)
- `apps/runner/src/adapters/start-failure.ts` (new; its codes hold no old word)
- `apps/runner/src/sandbox/sandbox.ts` (1 hit, F5: reword the log line or ALLOW it)
- `apps/runner/src/adapters/sandbox-placeholders.ts` (1 hit, F5: ALLOW the `runner:` hold tag)
- `apps/runner/src/ceo/turn-files.ts`
- `apps/runner/src/ceo/conversation-dir.ts`
- `apps/runner/src/ceo/profile.ts`
- `apps/runner/src/toolchain/ensure-lock.ts`
- `{ path: 'apps/runner/src/read-repos.ts', only: ['resolveReadRepos', 'resolveOrgFolderRepos', 'openable'] }` (F5:
  `checkOrgSourceFolder` texts are a settings screen's, not a chat start's; follow-up)
- `apps/runner/src/vaults/context.ts`

Raise the `ALLOW.length` cap in `packages/shared/test/plain-words.test.ts` by the number of entries added (at most 2)
and extend its comment. Run `node scripts/check-plain-words.mjs` and the shared and runner plain-words tests after.

The AI tool adapters (claude-code.ts, codex.ts, gemini.ts, opencode.ts) are **not** added: their thrown texts no longer
reach a person from a chat start (D3 maps them; the log keeps them), and their many other texts belong to shifts. Record
this in the inventory and in a comment next to the new scope entries: "adapter texts thrown during a chat start reach the
conversation only through start-error.ts". The boundary test (T6) is what guarantees it.

### D5. Inventory: how to finish it

On the base:

1. Read `run`, `runOwnerTurn`, `runSessionTurn`, `runDirectChat`, `claimConversation`, `fenceStart`, `issueCredential`,
   `resumeFor`, `turnMessage` and every function they await; list each `throw` and each call that can reject.
2. `grep -n "throw "` in the card-named files and the adapters' `startChat`/`startOwnerTurn`/`backendSession`/
   `assertCanRun`/`assertBox`/`boxedBin`/`runHarness`/`authSelection` paths (the line numbers in F3 are from
   `ea0d5b02d`).
3. Grep the server and web for every code and text you find (`chat.error`, `msg.error`, `turn.error`, `chatErrorText`,
   `notAnsweredReason`, `isTransientTurnError`, `isFinalFailure`) and note in F2 what is compared.
4. Update the F3 table in this document (thrower, file, text today, new text or reason). Commit it with the change and
   link it from the PR description (AC 1).

### D6. Web texts for the CEO refuse codes (owner's addition, backlog item 3db411fe)

`selectChatProfile` (apps/runner/src/ceo/profile.ts) refuses an **order turn** (`ceoMode === 'order'`: the CEO carrying
out one of the owner's standing orders with full power, started by an event, not by a person typing) with
`order_not_authorized`, `full_power_off` or `local_turn_required`; `run` sends the code as `chat.error`. The server
records it on the CEO turn (`applyCeoError`: `turnFinished(..., 'failed', msg.error)` and its summary) and returns it
as the terminal reason; the web shows it through `chatErrorText` (ChatPanel, MessageList), today verbatim. No person
started such a turn, so a person reads the text only where the CEO's turns and that thread are shown; the owner asked
for a text anyway. (`full_power_runtime` never reaches the web as a code: `run` sends the `ceoFullPowerProblem` text
instead. Out of scope.)

In `apps/web/src/lib/chatErrorText.ts`, add three cases (the codes stay exactly as they are). Words from the help
("Full power", "standing order", the Ledger; `help/articles/your-ceo.md`) and from `CeoChatExtras.tsx` ("Full power is
off on ...: run `...ceo full-power on` there"):

```ts
case 'order_not_authorized':
  return `${ceoName} did not carry out this standing order with full power: it is not marked as yours, or its wording changed after you marked it. Mark it again on the Ledger to give it full power.`;
case 'full_power_off':
  return `${ceoName} did not carry out this standing order: full power is off on the computer that runs ${ceoName}. Turn it on there (see Help, Your CEO, Full power) for its next turn.`;
case 'local_turn_required':
  return `${ceoName} did not carry out this standing order: a full-power turn has to be opened on the computer that runs ${ceoName} first, and none was open. Open one there for its next turn.`;
```

The builder checks each claim against the code before writing it (what "Open one there" is: `guildwise-runner ceo
turn` or the tray, `apps/runner/src/policy/authority.ts` `takeOwnerTurn` / `cli.ts` `ceo turn`; whether an order runs
again at its next event) and adjusts the wording to what is true. Keep to what happened and what the person can do.

Export the list of codes the function knows, so a test can prove none falls through:

```ts
export const CHAT_ERROR_CODES = ['workstation_offline', ..., 'order_not_authorized', 'full_power_off', 'local_turn_required'] as const;
```

`apps/web/src/lib` is inside the plain-words scope (`apps/web/src`), so the new texts must pass the check.

## Tests (map to the acceptance criteria)

Unit tests, apps/runner, next to the existing chat tests (`test/chat.test.ts` uses `startHarness`, `FakeChatAdapter`
from `owner-helpers.ts`, and `h.server.waitFor('chat.error', ...)`).

- **T1 `test/start-error.test.ts` (pure).** One case per row kind: stopped (`cancelled`, `` `${TURN_DROPPED.offline}: x` ``,
  `TURN_DROPPED.stopped`, and the `TURN_DROPPED_BEFORE` values come back unchanged), each `START_FAILURE` code, ENOSPC,
  `runtime_role_refused: x` and `codex_role_refused: x` keep their code and get the role text, ENOENT/EACCES/plain
  Error/string -> `unknown`. Exact text asserted for each.
- **T2 known error in the conversation (AC 3).** Harness + `FakeChatAdapter` whose `startChat` throws
  `startFailure(START_FAILURE.privateSpace, 'the Claude Code sandbox is unavailable: bwrap missing')`; assert
  `chat.error` `.error` equals `START_ERROR_TEXT.privateSpace(<label of the fake adapter's runtime>)` exactly.
- **T3 unknown system error (AC 4, AC 5).** `startChat` throws
  `Object.assign(new Error("ENOENT: no such file or directory, open '/home/x/.aom-runner/agents/a/claude/settings.json'"), { code: 'ENOENT' })`.
  Assert `.error === START_ERROR_TEXT.unknown`, and that it does not match `/\/|\\|ENOENT|E[A-Z]{3,}|\n\s+at /`. Spy on the
  manager's logger (`vi.spyOn((h.runner.chat as unknown as { log: Logger }).log, 'error')`) and assert one call whose
  first argument contains the original message and whose second argument is the error.
- **T4 cancelled during start (AC 6).** `startChat` waits on a promise; the test sends `chat.cancel`, then rejects the
  promise with a plain Error; assert `.error === 'cancelled'` and not the unknown sentence. Keep the existing
  "chat.cancel stops the reply and reports error \"cancelled\"" test green (normal cancel path).
- **T5 codes unchanged (AC 2).** In T1: assert `COMPARED_CODES` equals the list that `isFinalFailure` matches, and that
  the stopped verdict passes every `TURN_DROPPED` and `TURN_DROPPED_BEFORE` value and `cancelled` through byte for
  byte. The F2 table names the web codes that were checked; the existing web test "turns known error reasons into text
  and passes others through" (`apps/web/src/test/chat.test.tsx`) stays green.
- **T6 plain words (AC 7, AC 8).** In `apps/runner/test/plain-words.test.ts`: add the runner files of D4 to
  `MESSAGE_FILES`; add a test that runs every text of `START_ERROR_TEXT` (functions called with each `RUNTIME_LABEL`
  value and an unknown id) through `oldWordsIn` and asserts none, and asserts no `/`, `\`, `E[A-Z]+` code or stack line
  in them, and no `runtime|machine|workstation` (as GWP-898's test does for `CHAT_ERROR_TEXT`). Add one "an old word put
  back is found" case for start-error.ts in the GWP-898 `it.each` style. The existing "each allow-list entry of these
  files has a reason and is still needed" test covers the new ALLOW entries. Raise the cap in
  `packages/shared/test/plain-words.test.ts` (F5).
- **T7 adapter messages unchanged.** Existing adapter tests that read the thrown messages keep passing; add one
  assertion per adapter that the thrown error now has the expected `code` (for example Codex not signed in ->
  `ai_not_signed_in`).
- **T8 web refuse codes (D6, owner's addition).** In `apps/web/src/test/chat.test.tsx` (next to "turns known error
  reasons into text"): the three codes give their exact texts (with the default CEO name and a custom one); and for
  every code in `CHAT_ERROR_CODES`, `chatErrorText(code) !== code` (no code falls through to the default).
- **AC 9.** `pnpm lint`, `pnpm typecheck` (or the repo's equivalents), `node scripts/check-plain-words.mjs`, and the
  runner, shared, server and web unit tests.

## Acceptance criteria -> design

| AC | Where |
|---|---|
| Inventory linked from the PR | F3 + D5; the committed doc is linked in the PR description |
| Compared codes unchanged, shown by test or inventory | F2, rules 1 and 2 of D1, T5 |
| Known error -> plain text, exact assertion | D1 K1-K6, D2, T2 |
| Unknown system error -> fixed sentence, no path/code/stack | D1 rule 5, D3, T3 |
| Original message in the app log | D3 (`log.error` with the original in the first argument), T3 |
| Cancelled turn shows its text, not the unknown sentence | D1 rule 1, T4 |
| Check covers the throwing files, reasons recorded | D4, F5, T6 |
| No person-readable text with workstation/runner/sandbox/worktree/path/system error | D1 (all texts in one file), T6 |
| Lint, type checks, unit tests pass | AC 9 |
| Owner's addition: the three CEO refuse codes have a plain text; none falls through | D6, T8 |

## Risks

- **A person-actionable error ends in the unknown sentence** because its adapter throw was missed. Mitigation: D5 step 2
  and T7; the log still has the full text.
- **A place named in a text is not where the fix is** (for example a backend key under Computers > Model providers
  rather than Settings > AI accounts, or the way to open a full-power turn). The builder checks each against the web and
  the CLI on the base and names the real one.
- **ALLOW cap.** GWP-898 filled the cap of 16; forgetting to raise it fails the shared tests (F5).
- **Second terminal frame.** If `readTurn` already sent `chat.done` and something after it throws, the catch sends a
  `chat.error` too. This is today's behaviour; not changed here (constraint).
- **Size**: a new module, adapter codes in four files, scope entries, three web cases and about eight test groups,
  across the runner, shared and web packages.

## As built (inventory re-checked on `ea0d5b02d`)

Every row of F3 that ends in U shows `START_ERROR_TEXT.unknown` and logs the original with `log.error`; the rows below
got a code at the throw (message unchanged) and show the named text.

| Thrower | File | Text today (unchanged) | Code | Conversation text |
|---|---|---|---|---|
| `account()` | adapters/claude-code.ts | `account_missing:{key}` | `account_missing` | `accountMissing` |
| `assertClaudeSignIn` | adapters/claude-code.ts | `claude_not_signed_in: this computer has no Claude sign-in; ...` | `ai_not_signed_in` | `signIn(tool)` |
| `assertCanRun` | adapters/claude-code.ts | the Claude Code sandbox is unavailable: {reason} | `private_space_unavailable` | `privateSpace(tool)` |
| `assertBox`, boxed DevOps starts (bwrap, harness, devops box, macOS box) | adapters/claude-code.ts | the safety box for DevOps / the DevOps safety box cannot start on this computer: {reason} | `private_space_unavailable` | `privateSpace(tool)` |
| `startOwnerTurn` box | adapters/claude-code.ts | the safety box for a full-power turn cannot start on this computer: {missing} | `private_space_unavailable` | `privateSpace(tool)` |
| `NEEDS_API_KEY` (box credential, read box, owner turn) | adapters/claude-code.ts | needs an API key for DevOps on this computer (...) | `api_key_missing` | `apiKey` |
| `backendSession` no credential | adapters/claude-code.ts | {backend} is not set up on this computer / has no account {a} on this computer | `api_key_missing` / `account_missing` | `apiKey` / `accountMissing` |
| DevOps key | adapters/codex.ts, gemini.ts | the safety box for DevOps cannot start on this computer: no OpenAI / Google Gemini key | `api_key_missing` | `apiKey` |
| `assertCanRun`, `runHarness` private space | adapters/codex.ts | the Codex sandbox is unavailable: {reason} | `private_space_unavailable` | `privateSpace(tool)` |
| `assertCanRun` login expired, `authSelection` none | adapters/codex.ts | Codex is not signed in / account not signed in / has no API key | `ai_not_signed_in` (`api_key_missing` in API key mode) | `signIn(tool)` / `apiKey` |
| account removed during start | adapters/codex.ts, gemini.ts | {Tool} account {a} is not set up on this computer | `account_missing` | `accountMissing` |
| sandbox, `authSelection` none | adapters/gemini.ts | the Gemini CLI sandbox is unavailable / `sel.reason` | `private_space_unavailable` / `ai_not_signed_in` (`api_key_missing` in API key mode) | as named |
| `startChat` sandbox, `providerOf` | adapters/opencode.ts | the opencode sandbox is unavailable / {provider} is not set up on this computer | `private_space_unavailable` / `api_key_missing` | as named |
| `*_role_refused` (all adapters) | adapters/*.ts | `runtime_role_refused: ...`, `codex_role_refused: ...` | code in the message (compared by discovery) | `<code>: roleRefused(tool)` |
| Node system errors (ENOSPC) | any file of F3 | system message with a path | `code` ENOSPC | `diskFull` |
| Everything else (ENOENT, EACCES, `could not start ...`, `RealClaudeBlockedError`, backend start failures) | F3 | as in F3 | none | `unknown` |

Codes checked (AC 2): the server's `applyError`/`applyCeoError` (`cancelled`), `isTransientTurnError` (`TURN_DROPPED`,
`TURN_DROPPED_BEFORE`), `isFinalFailure` (`cancel`, `runner_too_old`, `codex_role_refused`, `runtime_role_refused`,
`provider_cap_reached`; the test in `apps/runner/test/start-error.test.ts` reads this regex and compares it with
`COMPARED_CODES`), the web's `chatErrorText` (now `CHAT_ERROR_CODES`) and `MessageList` (`cancelled`). None changed;
`account_missing` is compared only in a shift's `runtime_unavailable` detail, which this card does not touch.

Scope (D4): `turn-files.ts` keeps an `only:` entry, now with `turnDirOf`, `writeTurnFiles` and `removeTurnDir` added:
`floorDenies`/`floorSpellings` hold permission patterns (`*aom-runner*`) that no person reads. Two ALLOW entries: the
`runner:` hold tag (sandbox-placeholders.ts) and the pnpm lock log line (sandbox.ts, existing tests read it); cap 18.

## Follow-ups (outside this card)

- `checkOrgSourceFolder` (apps/runner/src/read-repos.ts) sends "the runner's data directory" and "the runner's
  repoRoots" to the Computers screen (`OrgSourceFolder.tsx`). Plain words there, and bring the whole file into scope.

## Revision after GWP-898 landed (2026-12-30)

Assumptions checked against `ea0d5b02d`:

1. **Held.** `CHAT_ERROR_TEXT` is exported from `apps/runner/src/chat/chat.ts`; `RUNTIME_LABEL` is exported from
   `@aom/shared` (`packages/shared/src/models/choices.ts`) and chat.ts uses it through a local `runtimeName`. D1 now says
   to import it from `@aom/shared`, not from chat.ts (import cycle).
2. **Held.** chat.ts and delegate.ts are whole-file `SCOPE.include` entries with reasoned `ALLOW` entries and are in
   `MESSAGE_FILES`. New facts added to D4/F5: the `ALLOW` cap of 16 is full, `read-repos.ts` needs an `only:` entry
   (its other texts are a settings screen's), and the check finds 4 hits in the D4 files.
3. **Did not hold.** "Settings, AI accounts" is written `Settings > AI accounts in Guildwise ... on that computer` in
   GWP-898's text; and the agent's sandbox is "private space" in the word list, while "safety box" is only the DevOps
   term. `START_ERROR_TEXT.safetyBox` became `privateSpace`, `START_FAILURE.safetyBox` became
   `privateSpace: 'private_space_unavailable'`, and the Settings place uses GWP-898's form.
4. **Held.** GWP-898 did not change the catch of `handleStart` or the stop reasons.

Base facts that changed since the first version (not GWP-898): the stop reasons are now `TURN_DROPPED` (`computer
offline`, `the Guildwise app stopped`), with `TURN_DROPPED_BEFORE` still accepted by the server; F2, D1 rule 1, T1 and
T5 use the constants. F3 gained line numbers from the base and the backend start failures of claude-code.ts.

Owner's addition (comment of 2026-12-30): D6 and T8 add web texts for `full_power_off`, `order_not_authorized` and
`local_turn_required`.
