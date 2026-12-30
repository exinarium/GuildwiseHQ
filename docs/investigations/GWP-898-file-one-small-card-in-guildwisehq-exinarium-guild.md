# GWP-898: chat errors still say "workstation"

Base: `development` at `c3f123abf`. I got the hit lists by running the real checker read-only:
`node scripts/check-plain-words.mjs apps/runner/src/chat/chat.ts apps/runner/src/delegate/delegate.ts`. It found 22 old words: 16 in chat.ts and 6 in delegate.ts.

## 1. Question

Which texts in `apps/runner/src/chat/chat.ts` (and the `delegate/delegate.ts` texts they lead to) reach a person? How should they be reworded with the GWP-887 words, and how should the plain-words test guard them? Only the wording changes: behaviour, codes and the protocol stay the same.

## 2. Findings

### 2.1 Every `ChatManager.error` call site (chat.ts)

`ChatManager.error(msg, text)` sends `chat.error { error: text }`. The server stores it as the turn's failure reason, and the web shows it through `chatErrorText(reason)`. That function maps only exact codes and shows any other text as it is (`apps/web/src/lib/chatErrorText.ts`, `default: return reason`). So every text below is read by a person.

| Line | Caller | Text today | Old word | Action |
|---|---|---|---|---|
| 374 | `refuseStart` | `error` from runner.ts (`d.reason`, `boxBrokenText`, `held.reason`) | built in runner.ts / policy, which are already in SCOPE (GWP-887) | none here |
| 445 | `handleStart` catch | `err.message` of anything thrown | depends on the thrower | none here (see 2.5) |
| 919–922 | `runOwnerTurn` | ``runtime ${runtime} is not available for the CEO's full-power turns on this workstation`` | workstation, runtime | **reword** |
| 928–931 | `runOwnerTurn` | `a full-power turn never works in a card's folder (…)` | – | keep |
| 1269 | `readTurn` | `chat.stopReason`: `'cancelled'` (a code) or `TURN_DROPPED.*` (already plain) | – | keep |
| 1274–1279 | `readTurn` | ``The Claude login on this workstation has expired. On that machine run `claude`, then `/login`; …`` | workstation, machine | **reword + Settings hint** |
| 1281–1286 | `readTurn` | `The Claude usage limit on this workstation has been reached. …` | workstation | **reword** |
| 1288–1291 | `readTurn` | `exit.error ?? \`the ${runtime} process exited with code ${code}\`` | runtime id in prose | **reword the fallback** (`exit.error` comes from adapters, which are already in SCOPE) |
| 1342–1345 | `runSessionTurn` | ``runtime ${runtime} is not available for session turns on this workstation`` | workstation, runtime | **reword** |
| 1357–1360 | `runSessionTurn` | ``persona "${key}" was not found on this workstation`` | workstation | **reword** |
| 1452 | `runDirectChat` | ``runtime ${runtime} is not available for chat on this workstation`` | workstation, runtime | **reword** |
| 1503–1508 | `run` | `ceoFullPowerProblem(...)` (shared, already in SCOPE as `packages/shared/src/models`) or a profile code | – | keep |
| 1529 | `run` | ``runtime ${runtime} is not available for chat on this workstation`` | workstation, runtime | **reword** |
| 1546–1549 | `run` | `the card's working folder is not on this workstation, so the agent cannot work on it from a comment` | workstation | **reword** |

Also person-facing: `fenceEnd()` (line 1044) returns ``This turn/chat changed a card's folder, which it never may; the runner put it back …``. `readTurn` appends it with `withFence` to **both** `chat.error` and `chat.done.messageText`, so a person reads it. **Reword** "the runner" to "the Guildwise app".

Line 1083, `'the session is not on this workstation'`, only goes to `noResume()`, which writes a `log.warn`. Neither an agent nor the conversation reads it. **Reword** it (harmless, nothing compares it). That needs no ALLOW entry.

### 2.2 The other chat.ts hits are answers to the agent's `aom` commands (agent only)

All six are in `handlerFor().report/rpc` or in methods those call. They go back as the IPC answer to the agent's tool call and never reach `chat.error`:

| Line | Text | Who reads it |
|---|---|---|
| 601 | `… Commands that leave this workstation stay blocked in a chat; …` | DevOps agent, the answer to `aom devops-approval` in a chat |
| 695 | `the organization graph is not available on this workstation` | CEO agent, the answer to `aom ceo route` |
| 735 | `the code graph is not available on this workstation` | agent, the answer to `aom graph …` |
| 757 | ``… cannot read the runner's logs.`` | agent, the refusal of `aom runner status\|logs` |
| 814 | `this runner cannot reach the server for files` | agent, the answer to `aom card attach` / `card.attachments` |
| 867 | `this runner has no ticket adapters` | agent, the answer to `aom source read` |

The card says to leave these unchanged, each with a reason (2.6).

### 2.3 delegate.ts: what reaches a person

A delegate's `error` follows two paths:

1. It is returned to the calling **agent** as the `aom delegate` answer (agent only).
2. In `DelegateRunner.run`, once the server has begun the delegate, `this.book(…, summary)` sends `delegate.cost { summary }`. The server stores it on `DelegateCompleted.summary` (`apps/server/src/sessions/delegate.ts:434`). The web then shows it in the conversation as the sub-step result (`apps/web/src/components/delegation/DelegationSteps.tsx:44`, `data-testid="delegation-summary"`). **A person reads it.**

So these are people texts:

| Line | Text | Action |
|---|---|---|
| 529 | `the Claude login on this workstation has expired` | **reword** + short Settings hint |
| 531 | `the Claude usage limit on this workstation has been reached` | **reword** |
| 532 | `` `the ${runtime} process exited with code ${code}` `` | **reword** like chat.ts (no old word from the list, but the runtime id is not a plain name) |
| 519/522/525, 563/569 | turn cap, timeout, stopped (`the turn ended`, `cancelled`, `the shift ended`), `the delegate failed` | no old word, keep |

Agent only (the error comes from `resolveTarget` and returns at line 347, **before** `delegate.begin`, so nothing is booked; `nativeSubagents` drops `!ok` results; `renderDelegateInstructions` is the child agent's prompt):

| Line | Text | Reason to keep |
|---|---|---|
| 931 | `… is not offered on this workstation. Offered: …` | `resolveTarget` refusal, only the calling agent reads it. `delegate.test.ts:609/643/707` assert it. |
| 998 | `no runtime is available on this workstation to run a delegate` | `resolveTarget` refusal, only the calling agent reads it |
| 1119 | `… within the limits of your sandbox. You cannot commit, push or change branches; …` | the delegate agent's own instructions |
| 1121 | `… within the limits of your sandbox. You cannot run builds, commit or push.` | the delegate agent's own instructions |

`handleCancel` → `stopDelegate`/`endCaller` only set the stop reasons (`cancelled`, `the turn ended`), which have no old word.

### 2.4 Nothing compares the texts that change (test plan step 1)

I searched `apps/server/src`, `apps/web/src`, `packages/shared/src` and `apps/runner/src` for each text and for its key parts: `has expired`, `usage limit`, `not available for chat`, `for session turns`, `full-power turns`, `was not found on`, `working folder is not`, `process exited with code`, `put it back`.

| Place | What it compares | Affected? |
|---|---|---|
| `apps/web/src/lib/chatErrorText.ts` | exact codes only (`workstation_offline`, `busy`, `cancelled`, …); default shows the text | No |
| `MessageList.notAnsweredReason` | `reason === 'cancelled'`, then `chatErrorText` | No |
| `ChatRelay.applyError` / `applyCeoError` (`apps/server/src/chat/relay.ts:1040,1066,1488,1496,1499`) | `msg.error === 'cancelled'` | No |
| `SessionTurns` `isTransientTurnError` (`apps/server/src/sessions/turns.ts:70`) | `TURN_DROPPED[_BEFORE]` prefixes | No (not a chat.ts text) |
| `RunnerHandlers.handle` (runner-gateway) | relays `chat.error` | No |
| `claude-usage-limit.ts` `isUsageLimitText` / `detectUsageLimit` | Claude CLI **output** (`LIMIT_PATTERNS`), called from `claude-code.ts` and `claude-stream-parser.ts`, never on chat.ts texts. The new usage-limit sentence does not match `LIMIT_PATTERNS` (neither does today's), so nothing loops back. | No |
| server/web tests (`chat-relay`, `chat-turn-retry`, `sessions`, `chat-not-answered`, `ceo-name-texts`) | their own literal strings (`claude exited with code 1`, codes) | No |

**Runner tests that assert the old wording** (these must be updated or must keep matching):

| Test | Assertion | After the change |
|---|---|---|
| `apps/runner/test/chat.test.ts:143,161,188,195` | `/not available for chat/` | still matches if the new text keeps "is not available for chat" (it does, see 4.2) |
| `apps/runner/test/chat.test.ts:603` | `/working folder is not on this workstation/` | **update** to `/working folder is not on this computer/` |
| `apps/runner/test/session-turn.test.ts:186` | `'"ghost-persona" was not found on this workstation'` | **update** to `… on this computer` |
| `apps/runner/test/chat-card-fence.test.ts:101,152,153` | `/changed a card's folder.*put it back/`, `/usage limit/` | still match |
| `apps/runner/test/graph-route.test.ts:269`, `graph-brief.test.ts:154` | `/organization graph is not available/`, `/code graph is not available/` | unchanged (agent-only texts kept) |
| `apps/runner/test/delegate.test.ts:609,643,707` | `is not offered on this workstation` | unchanged (agent-only, ALLOW) |

`claude-usage-limit.test.ts` and `runner-login-copies.test.ts` assert nothing from chat.ts. `direct-ceo-tool.test.ts` and `runner-v3-units.test.ts` have no matches. The web tests `ceo-name-texts.test.tsx` and `chat-not-answered.test.tsx` use codes and their own strings. They must still pass, but nothing in them changes.

**No code before a colon is involved**: none of the changing texts starts with `code: …`.

### 2.5 Outside this card (noted, not changed)

- `handleStart`'s catch shows `err.message` of anything thrown during a turn (sandbox, worktree and turn-file helpers). Those modules are not in plain-words SCOPE. That is a wider sweep, so I suggest it as a backlog item and do not do it here.
- `run()` can pass a bare profile code (`order_not_authorized`, `full_power_off`, `local_turn_required`) to `chat.error`. Only order turns (background) get these, and codes stay as they are.

### 2.6 How the plain-words guard works today

- `apps/runner/test/plain-words.test.ts` → `MESSAGE_FILES` (line 270) runs `scanFile(ts, rel, code, SCOPE, ALLOW)` on each file. It requires each file to be in `SCOPE` (`scopeEntryFor`), and requires every `ALLOW` entry of those files to have a reason and still be used.
- `SCOPE` and `ALLOW` live in `packages/shared/src/plain-words/core-scope.ts`. The same lists drive `pnpm lint` (`scripts/check-plain-words.mjs`), so adding a file to SCOPE guards it in CI too.
- An ALLOW entry matches when the extracted text piece `includes(a.text)`. For a template, each piece between `${}` is its own text.
- The word list (`PLAIN_WORDS`) has **no** `runtime` or `machine`, so the scanner cannot catch those words. The card forbids a second word list, so a focused unit test pins the people texts instead (4.4).

## 3. Options

**A. How to bring chat.ts and delegate.ts into the guard**

| Option | Pro | Con |
|---|---|---|
| A1. Whole-file SCOPE entries for both files, with ALLOW entries (each with a reason) for the 10 agent-only texts (**recommended**) | Matches the card's wording exactly ("each text that stays gets a written reason in the test exceptions"). Every new text added to either file later is guarded. Same mechanism as runner.ts/runs/manager.ts in GWP-887. | 10 ALLOW entries (6 + 4) |
| A2. `only` entries (`ChatManager.readTurn`, `run`, `runDirectChat`, …; `DelegateRunner.run`) | No ALLOW entries | Agent texts are skipped silently, with no written reason (AC5/AC6 want reasons). The `only` list must follow every refactor. New people texts in other methods (`fenceEnd`) slip through. |
| A3. Reword the agent texts too | No exceptions | Against the card ("leave texts that only an agent reads unchanged") |

**B. Pinning the words the list does not have (runtime, machine)**

| Option | Pro | Con |
|---|---|---|
| B1. Export the people texts of chat.ts as one small object and test it directly (**recommended**) | One place for the texts. The test checks every variant for `oldWordsIn` **and** `/\b(runtime|machine)\b/`, plus the Settings hint. No second word list (this is an assertion on specific texts, not a list used by the checker). | A small refactor of 9 call sites |
| B2. Assert each text only through the harness tests (`chat.test.ts`, …) | No refactor | The CEO and session variants and the sign-in text have no harness test today. Adding harness cases for each is slow and fragile (`authFailed` needs a scripted adapter). |

## 4. Design

### 4.1 Files

| File | Change |
|---|---|
| `apps/runner/src/chat/chat.ts` | new exported `CHAT_ERROR_TEXT`; the 9 people texts + fence note + noResume log reworded (4.2) |
| `apps/runner/src/delegate/delegate.ts` | lines 528–532 reworded (4.3) |
| `packages/shared/src/plain-words/core-scope.ts` | SCOPE: add the 2 files; ALLOW: 10 entries (4.4) |
| `apps/runner/test/plain-words.test.ts` | MESSAGE_FILES + 2 files; new test of `CHAT_ERROR_TEXT`; "put back" check for chat.ts (4.5) |
| `apps/runner/test/chat.test.ts`, `session-turn.test.ts` | expectations to the new words; new cases (4.5) |
| `apps/runner/test/delegate.test.ts` | new case for the login/limit summary (4.5) |
| `docs/RUNNER.md:5483` | the quoted chat sentence, to the new words (a developer doc that quotes it word for word). `docs/USER-GUIDE.md` 4.24 does **not** quote it, so it does not change. |

### 4.2 chat.ts

Add `RUNTIME_LABEL` to the existing `@aom/shared` import (`packages/shared/src/models/choices.ts:81`: `claude-code → Claude Code`, `codex → Codex`, `gemini → Gemini CLI`, `opencode`, `direct → Direct API`, `mock → Mock`). Add the object near the top-level helpers (for example just above `chatWorktree`), following the `UNPAIRED_MESSAGE` / `belowFloor()` convention of exported people texts:

```ts
const runtimeName = (runtime: string): string => RUNTIME_LABEL[runtime] ?? runtime;

/** The texts a person reads when a chat turn fails (`chat.error`, shown as they are in the conversation). */
export const CHAT_ERROR_TEXT = {
  signInExpired:
    'The Claude sign-in on this computer has expired. To fix it, open Settings > AI accounts in Guildwise and sign in again on that computer (or, on that computer, run `claude` in a Terminal, then `/login`). This conversation works again once you have.',
  usageLimit: (at: string) =>
    `The Claude usage limit on this computer has been reached. Conversations and agents work again at ${at}; nothing is lost, please try again then.`,
  notAvailable: (runtime: string, use: 'chat' | 'ceo' | 'session') =>
    `${runtimeName(runtime)} is not available ${
      use === 'chat' ? 'for chat' : use === 'ceo' ? "for the CEO's full-power turns" : 'for Discovery and Boardroom sessions'
    } on this computer`,
  personaNotFound: (name: string) => `persona "${name}" was not found on this computer`,
  cardFolderNotHere:
    "the card's working folder is not on this computer, so the agent cannot work on it from a comment",
  exited: (runtime: string, code: number | null) => `${runtimeName(runtime)} exited with code ${code}`,
} as const;
```

Call sites:

- 919–922 → `this.error(msg, CHAT_ERROR_TEXT.notAvailable(msg.agent.runtime, 'ceo'))`
- 1277 → `withFence(CHAT_ERROR_TEXT.signInExpired)`
- 1284 → `withFence(CHAT_ERROR_TEXT.usageLimit(formatLimitTime(new Date(exit.usageLimit.until))))`
- 1290 → `withFence(exit.error ?? CHAT_ERROR_TEXT.exited(msg.agent.runtime, exit.code))`
- 1344 → `notAvailable(…, 'session')`; 1359 → `personaNotFound(session.speaker.personaKey ?? session.speaker.name)`
- 1452 and 1529 → `notAvailable(…, 'chat')`
- 1548 → `CHAT_ERROR_TEXT.cardFolderNotHere`
- 1044 (fenceEnd): `…, which it never may; the Guildwise app ${all ? 'put it back' : 'put back what it could (check it)'}: …`. Keep "changed a card's folder" and "put it back" (`chat-card-fence.test.ts:101` matches them).
- 1083: `this.noResume(chat, 'the session is not on this computer')` (log only).

Wording notes:
- "is not available for chat" stays word for word, because four `chat.test.ts` cases match it.
- "persona" stays: it is a product word (Discovery/Boardroom personas on the web).
- The sign-in text must contain "Settings > AI accounts" (the `SettingsLayout` label; the server already writes "Settings > AI accounts > Model keys") and "on that computer". The Terminal command is only the bracketed second option. Commands stay in backticks.
- Leave the doc comments ("this workstation" in JSDoc) alone: they are not texts people read, and the scanner skips comments.

### 4.3 delegate.ts (lines 527–532)

```ts
error = r.exit.authFailed
  ? 'the Claude sign-in on this computer has expired (sign in again under Settings > AI accounts, on that computer)'
  : r.exit.usageLimit
    ? 'the Claude usage limit on this computer has been reached'
    : (r.exit.error ?? `${RUNTIME_LABEL[resolved.choice.runtime] ?? resolved.choice.runtime} exited with code ${r.exit.code}`);
```

(Add `RUNTIME_LABEL` to its `@aom/shared` import. Do not import from chat.ts: chat.ts already imports delegate.ts.) The summary is cut at 400 characters in `book()`, and these fit. Leave lines 931, 998, 1119 and 1121 unchanged (ALLOW).

### 4.4 core-scope.ts

SCOPE, in the runner block after `'apps/runner/src/checks/post-merge-images.ts'`, under a short comment ("the Guildwise app: chat errors and delegate results shown in a conversation"):

```ts
'apps/runner/src/chat/chat.ts',
'apps/runner/src/delegate/delegate.ts',
```

Check first that no broader entry already covers `apps/runner/src/chat` or `apps/runner/src/delegate` (none does today). Whole-file entries are used on purpose, see 3.A.

ALLOW, appended (the `text` values are pieces of the extracted texts, so the builder should check each one is matched with the scanner):

| file | text | reason |
|---|---|---|
| chat.ts | `Commands that leave this workstation stay blocked in a chat` | Answer to the DevOps engineer's `aom devops-approval` in a chat: only the agent reads it |
| chat.ts | `the organization graph is not available on this workstation` | Answer to the CEO's `aom ceo route`: only the agent reads it |
| chat.ts | `the code graph is not available on this workstation` | Answer to an agent's `aom graph` command: only the agent reads it |
| chat.ts | `cannot read the runner's logs` | Refusal of an agent's `aom runner status\|logs`: only the agent reads it |
| chat.ts | `this runner cannot reach the server for files` | Answer to an agent's `aom card attach` or attachments request: only the agent reads it |
| chat.ts | `this runner has no ticket adapters` | Answer to an agent's `aom source read`: only the agent reads it |
| delegate.ts | `is not offered on this workstation` | Refusal of `aom delegate` before the delegate starts (nothing is booked): only the calling agent reads it |
| delegate.ts | `no runtime is available on this workstation to run a delegate` | Refusal of `aom delegate` before the delegate starts (nothing is booked): only the calling agent reads it |
| delegate.ts | `run commands within the limits of your sandbox` | The delegate agent's own instructions: only that agent reads them |
| delegate.ts | `edit files within the limits of your sandbox` | The delegate agent's own instructions: only that agent reads them |

The last two must not overlap: line 1119 is "read, edit files and run commands within the limits of your sandbox" and line 1121 is "read and edit files within the limits of your sandbox". `includes('edit files within the limits of your sandbox')` matches only 1121, and `includes('run commands within the limits of your sandbox')` matches only 1119, so each entry is used exactly once. The test "each allow-list entry … is still needed" needs exactly that.

After this, `node scripts/check-plain-words.mjs apps/runner/src/chat/chat.ts apps/runner/src/delegate/delegate.ts` must print no finding, and so must the full `pnpm lint`.

### 4.5 Tests

`apps/runner/test/plain-words.test.ts`:
1. Append `'chat/chat.ts'` and `'delegate/delegate.ts'` to `MESSAGE_FILES`. The existing `it.each` (no old word outside ALLOW), the scope test and the ALLOW-reason/used test then cover both files (AC1, AC5, AC6).
2. New `it('an old word put back into a chat error is found')`, like the vaults/manager case: replace `'is not available for chat on this computer'` with `'… on this workstation'` in chat.ts's code, then expect `findings` to contain `workstation` (AC1: "fails if an old word is put back"). Do the same for delegate.ts with `'the Claude usage limit on this computer'`.
3. New `it('the chat errors a person reads')` that imports `CHAT_ERROR_TEXT` from `../src/chat/chat.ts` and builds every variant: `signInExpired`, `usageLimit('18:00 (UTC)')`, `notAvailable` × {chat, ceo, session} × {`claude-code`, `codex`, `some-new-runtime`}, `personaNotFound('Ghost')`, `cardFolderNotHere`, `exited('codex', 1)`. Expect `flatMap(oldWordsIn)` to equal `[]` and no text to match `/\b(?:runtimes?|machines?|workstations?)\b/i`. The `notAvailable` case with an unknown id must use an id without those words. Also expect the sign-in text to match `/Settings > AI accounts/` and `/on that computer/`, and its index of `Settings` to come before its index of `/login` (AC3, AC4).

`apps/runner/test/chat.test.ts`:
- Line 603: `/working folder is not on this computer/`.
- Add a case for `authFailed`, using the existing scripted adapter pattern (as `chat-card-fence.test.ts:130` does for `usageLimit`, with an exit event `{ kind: 'exit', code: 1, authFailed: true }` on a plain chat): `chat.error` contains `Settings > AI accounts` and `on that computer`, and does not contain `workstation`.
- Line 143 ("a runtime this workstation does not have", codex): additionally `expect(err.error).toBe('Codex is not available for chat on this computer')`.

`apps/runner/test/session-turn.test.ts:186`: `'"ghost-persona" was not found on this computer'`.

`apps/runner/test/delegate.test.ts`: one case where the scripted child exits with `authFailed` (and one with `usageLimit`). The booked `delegate.cost` summary (the test's rpc spy) has the new words and no `workstation`. If the file's fake makes this costly, one case for `authFailed` is enough.

Regression (unchanged, must pass): `claude-usage-limit.test.ts`, `runner-login-copies.test.ts`, `chat-card-fence.test.ts`, `graph-route.test.ts`, `graph-brief.test.ts`, `delegate.test.ts` (the `not offered` cases), the web `ceo-name-texts.test.tsx` and `chat-not-answered.test.tsx`, and the server `chat-relay` / `chat-turn-retry` / `sessions` tests.

### 4.6 Risks

- **The scanner's text pieces**: ALLOW matches by `includes` on extracted pieces, so the builder runs the checker once and adjusts any ALLOW `text` that does not match.
- **Old runners and servers**: no protocol change, and no server or web code reads these texts. An old runner keeps sending the old words, which is acceptable.
- **`RUNTIME_LABEL` for an unknown runtime** falls back to the id, so that case behaves as today.
- **Lint formatting**: Biome may reflow the long literals. Run `pnpm lint` (it includes the plain-words check) and the type check.

## 5. Acceptance criteria → design

| AC | Where |
|---|---|
| plain-words test covers chat.ts and fails on a planted old word | 4.4 SCOPE, 4.5 items 1–2 |
| no old word in chat.ts texts that reach `ChatManager.error`; no runtime, no runner in prose | 4.2 (all 9 sites + fence note), 4.5 item 3 (runtime/machine/workstation regex) |
| the five examples use plain words | 4.2: `signInExpired`, `usageLimit`, `cardFolderNotHere`, `notAvailable` × 3, `personaNotFound` |
| sign-in names Settings, AI accounts, on that computer; Terminal only as extra | 4.2 `signInExpired`, 4.3, tests in 4.5 |
| delegate.ts people texts plain; agent-only kept with reasons | 4.3, ALLOW in 4.4 |
| every chat.ts exception has an agent-only reason | ALLOW in 4.4 (6 entries) |
| codes unchanged; every matcher still works | 2.4 (no matcher touches these texts; `cancelled` and `TURN_DROPPED` unchanged), 4.5 regression list |
| runner, server and web suites, lint and type checks pass | builder runs `pnpm -r test` for runner/server/web (unit only), `pnpm lint`, `pnpm typecheck` |

## 6. Recommendation

Build A1 + B1 as in section 4. Size: about 120 changed lines in 6 files (2 source, 1 shared scope list, 3 tests) plus one line in `docs/RUNNER.md`. This is not a large card.

Follow-up (backlog suggestion, not this card): the thrown-error texts that reach `handleStart`'s catch come from modules outside plain-words SCOPE.
