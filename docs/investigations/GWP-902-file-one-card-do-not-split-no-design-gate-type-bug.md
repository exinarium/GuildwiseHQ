# Two leftovers of the plain-words and form-start work (design)

Base: `development` at 370d44cf2 (the plain-words chat-start work is merged). Three small changes in one repository.
Nothing else changes: no other text, error code or behaviour.

## The question

1. The runner refuses a full-power turn whose folder is inside the card worktrees, and the refusal sentence it sends
   as `chat.error` carries the folder path. That sentence reaches the server and the conversation.
2. The web text for the `local_turn_required` error always names `guildwise-runner ceo turn`, even on a computer
   whose runner is a named instance (`guildwise-runner-uat`), where that command does not work.
3. A doc comment in `shift-prompt.ts` ended up above the wrong constant.

## Findings

### 1. Runner: `apps/runner/src/chat/chat.ts`, `runOwnerTurn` (lines 954–962)

```ts
const inCards = [msg.cwd, ...(msg.addDirs ?? [])].find(
  (d): d is string => typeof d === 'string' && insideDir(paths.worktrees, d),
);
if (inCards)
  return this.error(
    msg,
    `a full-power turn never works in a card's folder (${inCards}); ask the card's own agents, or read it from elsewhere`,
  );
```

- `this.error` (line 415) sends `chat.error` with the text through `this.deps.send`. The text goes to the server and the
  conversation, so the path leaks out of the computer today.
- The runner's local logger is `this.log` (`deps.log ?? nullLogger`, type `Logger` in `apps/runner/src/log.ts`). It
  writes to stderr and `logs/runner.log` on the computer. Other lines in the same file already log paths with it
  (`this.log.warn(\`chat ${chatId.slice(0, 8)}: …\`)`).
- The other fixed chat-error texts live in `CHAT_ERROR_TEXT` (line 281) and are checked by
  `apps/runner/test/plain-words.test.ts` ("the chat errors a person reads hold no old word, no runtime and no machine",
  line 407). This sentence is an inline template, so no test pins it.
- Existing test: `apps/runner/test/chat-card-fence.test.ts:76-85` triggers the refusal through the harness (both `cwd`
  and `addDirs` inside a card worktree) and only checks `/never works in a card's folder/`.
- The plain-words `NAMES` filter strips paths before it looks for old words, so no test would notice the path in the
  sentence. That is why it was missed.

### 2. Web: `apps/web/src/lib/chatErrorText.ts`

- `chatErrorText(reason, ceoName = DEFAULT_CEO_NAME)` has no way to know the CEO's computer. `local_turn_required`
  returns a fixed string with `` `guildwise-runner ceo turn` ``.
- Reference: `CeoChatExtras.tsx` `fullPowerText(fp, ceoName, w: RunnerCliSource = null)` builds
  `runnerCommandString(w, 'ceo full-power on')`, and `FullPowerLine` gets `w` from
  `useWorkstationCli(ceoState.workstation?.id ?? null)` (ChatPanel line 254–258).
- `runnerCommandString(w, sub)` = `runnerCommandText(w?.localAuthority, sub).text`. With no known prefix it returns
  `<runner command> ceo turn`, not `guildwise-runner ceo turn`. A computer counts as known when
  `runnerCliPrefix(w?.localAuthority)` is not null: a valid `shortCli` (`guildwise-runner`, `guildwise-runner-uat`) or a
  full `cli` form other than the bare `guildwise-runner`.
- Callers of `chatErrorText`:
  - `ChatPanel.tsx:309`: the live error callout, `chatErrorText(error, ceoName)`.
  - `chat/MessageList.tsx:55-58`: `notAnsweredReason(reason, ceoName)` → `chatErrorText`. It is used at line 194 for
    the "not answered" marker of stored messages. `MessageList` is rendered only by `ChatPanel` (line 271).
  - `ChatPanel.tsx:28` re-exports `chatErrorText`. Tests call it with one or two arguments: `chat.test.tsx`,
    `project-pause.test.tsx`, `ceo-name-texts.test.tsx`, `chat-error-text.test.ts`, and `chat-not-answered.test.tsx`
    for `notAnsweredReason`.
- `lib/` already imports from `components/` (`lib/workstations.ts`, `lib/relay.ts`, …), so `chatErrorText.ts` may import
  `runnerCommandString` / `RunnerCliSource` from `components/workstations/RunnerCommand.tsx`.

### 3. Shared: `packages/shared/src/prompt/shift-prompt.ts` lines 62–67

```ts
/** Handoffs kept in full in the prompt; older ones collapse to one line each. */
/** The one fixed sentence in the brief of a card made by a filled-in form. Constant text: no form content. */
export const FORM_MADE_CARD_NOTE =
  '…';

export const HANDOFFS_FULL = 4;
```

The first comment belongs to `HANDOFFS_FULL`.

## Options and decisions

**1. Runner sentence.** Options: (a) delete `(${inCards})` from the inline template; (b) move the sentence into
`CHAT_ERROR_TEXT` as a fixed constant and log the path locally. **Choose (b).** A fixed constant has no slot for a path,
and the existing plain-words chat-error test can check it like its neighbours. The path is still useful when someone
asks why a turn was refused, so it goes to `this.log` only.

**2. How `chatErrorText` gets the computer.** Options: (a) a third optional parameter `w: RunnerCliSource = null`,
the same shape as `fullPowerText`; (b) pass a ready command string; (c) a hook inside the lib. **Choose (a).** It
matches `fullPowerText`, keeps the function pure, and every existing call with one or two arguments keeps working
unchanged. Do not use the `<runner command>` placeholder form for the unknown case: the card requires today's text
byte for byte.

**3.** Move the comment line. Nothing to choose.

## Design

### 1. `apps/runner/src/chat/chat.ts`

Add to `CHAT_ERROR_TEXT` (after `cardFolderNotHere`):

```ts
  cardFolderRefused:
    "a full-power turn never works in a card's folder; ask the card's own agents, or read it from elsewhere",
```

The wording is today's sentence without ` (${inCards})`. In `runOwnerTurn`:

```ts
if (inCards) {
  this.log.warn(`chat ${msg.chatId.slice(0, 8)}: full-power turn refused, its folder is in a card folder: ${inCards}`);
  return this.error(msg, CHAT_ERROR_TEXT.cardFolderRefused);
}
```

- Keep the `this.log.warn(` call and its template on one line if it fits the 110-column limit, or shorten the wording so
  it does. The plain-words scanners skip `log.` lines, and a template that wraps onto its own line would be scanned as
  a sentence a person reads. Do not use the words "workstation", "runner" or "machine" in it. Run the plain-words test.
- Nothing else in `runOwnerTurn` changes. The `inCards` check, the order of checks and the early return stay as they are.

### 2. `apps/web/src/lib/chatErrorText.ts`

```ts
import { DEFAULT_CEO_NAME, runnerCliPrefix } from '@aom/shared';
import { type RunnerCliSource, runnerCommandString } from '../components/workstations/RunnerCommand.tsx';

export function chatErrorText(
  reason: string,
  ceoName: string = DEFAULT_CEO_NAME,
  /** The CEO's workstation (what it reported), for its own runner command. */
  w: RunnerCliSource = null,
): string {
  …
    case 'local_turn_required': {
      // the command of that computer when it reported one, else today's text (never the placeholder form)
      const turn = runnerCliPrefix(w?.localAuthority) ? runnerCommandString(w, 'ceo turn') : 'guildwise-runner ceo turn';
      return `${ceoName} did not carry out this standing order: a full-power turn has to be opened on the computer that runs ${ceoName} first, and none was open. Open one there with \`${turn}\` before the order comes up again.`;
    }
```

(Builder's choice: check "known" with `runnerCommandText(w?.localAuthority, 'ceo turn').known` instead of
`runnerCliPrefix`. The result is the same. Keep `runnerCommandString` for the text, as the card asks.) No other case changes.

Callers:

- `apps/web/src/components/ChatPanel.tsx`: after `const ceoState = useCeoChatState(...)` (line 186) add
  `const ceoCli = useWorkstationCli(isCeo ? (ceoState?.workstation?.id ?? null) : null);` (import `useWorkstationCli`
  from `./workstations/RunnerCommand.tsx`). Call the hook every render, never conditionally. With a null id the query is
  disabled and it returns null. Line 309: `chatErrorText(error, ceoName, ceoCli)`. Pass `ceoCli={ceoCli}` to
  `<MessageList>`. This reuses the same `useWorkstations` query that `FullPowerLine` reads, so it adds no request.
- `apps/web/src/components/chat/MessageList.tsx`: `notAnsweredReason(reason, ceoName?, w: RunnerCliSource = null)`
  passes `w` on. Add an optional prop `ceoCli?: RunnerCliSource` and use it at line 194:
  `notAnsweredReason(notAnswered.get(m.id), ceoName, ceoCli)`.
- Leave the `ChatPanel.tsx:28` re-export as it is.

### 3. `packages/shared/src/prompt/shift-prompt.ts`

Move line 62 (`/** Handoffs kept in full in the prompt; older ones collapse to one line each. */`) to the line directly
above `export const HANDOFFS_FULL = 4;`. Keep the blank line after `FORM_MADE_CARD_NOTE`:

```ts
/** The one fixed sentence in the brief of a card made by a filled-in form. Constant text: no form content. */
export const FORM_MADE_CARD_NOTE =
  '…';

/** Handoffs kept in full in the prompt; older ones collapse to one line each. */
export const HANDOFFS_FULL = 4;
```

`git diff` of this file must show only the comment line moving.

## Tests

Runner (`apps/runner`):

- `test/plain-words.test.ts`, the chat-errors case (line 407): add `CHAT_ERROR_TEXT.cardFolderRefused` to `texts`. Add a
  new `it('the refusal of a full-power turn in a card folder names no path', …)` that checks it `toBe` the exact
  sentence above, has no `/` or `\\`, has no `~`, and still contains `never works in a card's folder`.
- `test/chat-card-fence.test.ts:76-85` (existing harness case, both `cwd` and `addDirs`): add
  `expect(String(err?.error)).toBe(CHAT_ERROR_TEXT.cardFolderRefused)` and `not.toContain(wt)`. This proves the real
  sent `chat.error` carries no path. Optionally assert the path went to the local log only. One way is a direct
  `ChatManager` unit, as `runner-v3-units.test.ts:483` builds one, with a spy `log`, a `send` collector, a
  `FakeChatAdapter` under `mock`, and a folder under `paths.worktrees`, calling the private `runOwnerTurn` through a
  cast. If that wiring turns out heavy, the two checks above are enough for the acceptance criteria.

Web (`apps/web`):

- `src/test/chat-error-text.test.ts`, new case "local_turn_required names the command of a named instance":
  - `w = { localAuthority: { shortCli: 'guildwise-runner-uat' } }`: `chatErrorText('local_turn_required', 'Grace', w)`
    contains `` `guildwise-runner-uat ceo turn` `` and `runnerCommandString(w, 'ceo turn')`, and does not contain
    `` `guildwise-runner ceo turn` ``.
  - Same computer as CeoChatExtras: `fullPowerText({ state: 'off', workstationName: 'uat', … }, 'Grace', w)` contains
    `guildwise-runner-uat ceo full-power on`. Use the `CeoChatStateDto['fullPower']` shape from an existing test.
  - A full-form computer (`{ localAuthority: { cli: 'sudo -u guildwise-runner-uat -H /var/guildwise-runner-uat/.local/bin/guildwise-runner' } }`)
    shows that full form + ` ceo turn`.
  - Unknown: `null`, `{ localAuthority: null }` and `{ localAuthority: { cli: 'guildwise-runner' } }` each give exactly
    today's string (the one at line 35–37). The existing exact assertion at line 35 stays unchanged.
- Optional: in `chat-not-answered.test.tsx`, `notAnsweredReason('local_turn_required', 'Grace', w)` contains the
  instance command.

Shared: run the `packages/shared` suite (`form-made-card-note.test.ts`, shift-prompt tests) to confirm the output is the same.

Run unit suites only, each with a `timeout`: shared, runner (plain-words, chat-card-fence), web. Also run the plain-words
scan and the linter (`biome`) on the changed files.

## Acceptance criteria → design

| Criterion | Where it is met |
|---|---|
| The full-power sentence has no path and still says a turn never works in a card's folder | `CHAT_ERROR_TEXT.cardFolderRefused`, used in `runOwnerTurn` |
| The path only in the local log | `this.log.warn(...)` before `this.error`; `chat.error` carries the constant |
| Named instance → `runnerCommandString` command, same as CeoChatExtras | `chatErrorText(…, w)`; ChatPanel/MessageList pass `useWorkstationCli(ceoState.workstation.id)`, the same source as `FullPowerLine` |
| Unknown instance → exactly today's text | `runnerCliPrefix` null → literal `guildwise-runner ceo turn`; existing test line 35 |
| Comment above `HANDOFFS_FULL`, no code line changes | Move one comment line in `shift-prompt.ts` |
| New runner test (no path), new web test (named instance), existing pass | plain-words + chat-card-fence; chat-error-text |
| Nothing else changes | Only the three files plus two callers (needed to pass the workstation in) and tests |

## Risks

- **Hook order in ChatPanel.** `useWorkstationCli` must be called unconditionally, at the top level, next to the other
  hooks.
- **`notAnsweredReason` on a non-CEO chat.** `ceoCli` is null there, so the text stays as today. `local_turn_required`
  only comes from CEO order turns anyway.
- **Full-form command contains a path** (`sudo -u … /home/…/guildwise-runner ceo turn`). This is the web text for the
  owner on their own computer, and the same text CeoChatExtras already shows. The "no path" rule of this card is about
  the runner's `chat.error` sentence.
- **Local log readable on request.** The runner's log can be fetched by its owner (runner logs). That is "the local log
  on the computer", which the card allows.
- **Plain-words scan of the new log line.** Keep it on one `log.` line with no old words (see above).
