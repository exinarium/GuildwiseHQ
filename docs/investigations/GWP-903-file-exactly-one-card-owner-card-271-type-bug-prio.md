# GWP-903: Core CI red on two tests after GWP-902

## Question

Core CI on `development` (c381d2c58) fails two tests:

- A. `apps/runner/test/runner-command-texts.test.ts` › "no text shows a runner command that does not work as shown".
- B. `apps/server/test/form-starts.test.ts` › "an archived journey: held as target_off" (no Desk notice, 0 instead of 1).

Make both green with the smallest change, three files only, no product change on the server.

## Findings

### A. The guard

Ran the guard on the base commit: exactly one hit,
`apps/web/src/lib/chatErrorText.ts:57: hand-written runner command: : 'guildwise-runner ceo turn';`.

`local_turn_required` (lines 53-59) uses `runnerCommandString(w, 'ceo turn')` when the CEO's computer reported a
command, and a hand-written `'guildwise-runner ceo turn'` when it did not (GWP-902 kept "today's text" for that case
on purpose). Rule 2 forbids that literal in `apps/web/src`.

The text next to it, the full-power line in `apps/web/src/components/ceo/CeoChatExtras.tsx:43`, solves the same
problem with the shared builders, and the existing test already compares the two:

```ts
`Full power is off on ${ws}: run \`${runnerCommandString(w, 'ceo full-power on')}\` there. ...${runnerCommandHelp(w)}`
```

- `runnerCommandString(w, sub)` (RunnerCommand.tsx) gives the reported command, or `<runner command> <sub>` when the
  computer reported none (or only the bare `guildwise-runner` an older runner sent as a fallback).
- `runnerCommandHelp(w)` (RunnerCommand.tsx) gives `''` when known, else `' ' + RUNNER_COMMAND_HELP` (how to find the
  command, and that Settings › Computers shows the exact one).

Both texts are shown as React text (`ChatPanel.tsx:312`, `MessageList.tsx:202` via `notAnsweredReason`), so the `<`
`>` of the placeholder are safe. No other unit or E2E test asserts the old `ceo turn` sentence (grep of
`apps/web/src/test`, `e2e`); only `chat-error-text.test.ts` does.

### B. The notice race

`processFormStart` (`apps/server/src/commands/form-starts.ts:363-493`) writes `status='held'` in its transaction and
calls `noticeHeld` after it (line 492, and line 487 for the error path). `settled()` in the test returns as soon as the
status leaves `pending`, so the test can read `desk_items` before `noticeHeld` → `upsertDeskNotice` has written the
notice. The same pattern is in three tests:

| Test | Read after `settled()` | Line |
|---|---|---|
| hourly limit | `notices` length 1 and `data.held === 2` | 267-271 |
| setter_left | one row for `form-start:<id>:setter_left` | 304-306 |
| archived journey | one row for `form-start:<id>:target_off` | 320-322 |

Two more effects of the same race (not yet seen in CI, fixed by the same wait):

- `upsertDeskNotice` (`apps/server/src/delivery/notices.ts:63`) is select-then-insert. In the hourly-limit and
  setter_left loops the next submission can start while the previous `noticeHeld` is still running, so two notices
  could be raised, or an older count (`held: 1`) could land after the newer one.
- So the wait belongs **inside the loop**, after each held submission, and waits for the expected count. Then every
  `noticeHeld` has finished before the next submission, and the final assertions are deterministic.

Other `desk_items` reads in the file are not form-start notices after `settled()`: line 127 checks that there is
**no** `journey_wait_link` item (an absence cannot be waited for, and it is a different notice), line 279 reads after
the synchronous `POST held-starts/start` request, line 190 is a table scan. Leave them.

The suite's wait helper is `until(fn, timeoutMs, what)` in `apps/server/test/helpers/world.ts:243` (already imported
by this file and used by `settled()`): polls every 25 ms, returns as soon as `fn` is truthy, bound
`max(timeoutMs, MIN_WAIT_MS = 30 s)`. That is the pattern to reuse.

## Options (A)

| | (a) Words only, point to Help › Your CEO › Full power | (b) Shared builder, as the full-power line |
|---|---|---|
| Shows a command that may not work | no | no (placeholder + help line) |
| Matches an existing pattern | `full_power_off` wording | `fullPowerText` in CeoChatExtras, same builders, same test file |
| Help really explains it | no: the Full power section only explains `ceo full-power on`, not how to open a turn, and the help article is outside the three files | yes: `RUNNER_COMMAND_HELP` says what the command is and where to find it |
| Known-computer branch | needs a second sentence shape | one sentence for both cases, the reported command unchanged |

## Recommendation

**A: option (b).** One sentence for both cases, built with `runnerCommandString` and `runnerCommandHelp`, exactly
like the full-power line. When the computer reported a command, the text is byte-for-byte what it is today.

**B:** a small `heldNotice(formId, cause, held)` helper in the test file on top of `until`, called after each held
`settled()` in the three tests; keep the existing final assertions.

## Design

### A. `apps/web/src/lib/chatErrorText.ts`

```ts
import { DEFAULT_CEO_NAME } from '@aom/shared';
import {
  type RunnerCliSource,
  runnerCommandHelp,
  runnerCommandString,
} from '../components/workstations/RunnerCommand.tsx';
...
    case 'local_turn_required':
      // the command of that computer, or the placeholder with the help line when it reported none (as the full-power line)
      return `${ceoName} did not carry out this standing order: a full-power turn has to be opened on the computer that runs ${ceoName} first, and none was open. Open one there with \`${runnerCommandString(w, 'ceo turn')}\` before the order comes up again.${runnerCommandHelp(w)}`;
```

- `runnerCliPrefix` is then unused in this file: drop it from the import (Biome flags unused imports).
- The block braces `{ }` of the case are no longer needed.
- No change to `RunnerCommand.tsx` or `packages/shared`.

Resulting texts:

- reported `shortCli: 'guildwise-runner-uat'` → `` ...Open one there with `guildwise-runner-uat ceo turn` before the order comes up again. `` (unchanged)
- nothing reported → `` ...Open one there with `<runner command> ceo turn` before the order comes up again. The command is guildwise-runner (guildwise-runner-<name> for a named install) on ... Settings › Computers shows the exact command of each computer. ``

### A. `apps/web/src/test/chat-error-text.test.ts`

- Replace the `TODAY_LOCAL_TURN` constant (it holds the old literal) by a builder from the shared parts, for example:

  ```ts
  const localTurn = (cmd: string, help = '') =>
    `Grace did not carry out this standing order: a full-power turn has to be opened on the computer that runs Grace first, and none was open. Open one there with \`${cmd}\` before the order comes up again.${help}`;
  ```

- "the CEO's refused standing orders" (line 41): `chatErrorText('local_turn_required', 'Grace')` is now
  `localTurn('<runner command> ceo turn', \` ${RUNNER_COMMAND_HELP}\`)` (import `RUNNER_COMMAND_HELP` from
  `@aom/shared`, or compare with `anyRunnerCommand('ceo turn')`).
- "names the command of a named instance" (line 46): keep; replace the `TODAY_LOCAL_TURN.replace(...)` by
  `localTurn('guildwise-runner-uat ceo turn')` and add `expect(text).not.toContain(RUNNER_COMMAND_HELP)`.
- "names the full form a computer reported" (line 61): keep as is, add that the help line is absent.
- The unknown case (line 67), renamed for example "local_turn_required shows the placeholder and the help line when
  the command of the computer is not known": for `null`, `undefined`, `{ localAuthority: null }` and
  `{ localAuthority: { cli: 'guildwise-runner' } }`:
  - the text contains `` `<runner command> ceo turn` `` and `RUNNER_COMMAND_HELP`;
  - **no hand-written command**: the text does not match
    `/(?<![\w/.$<-])guildwise-runner(?:-[a-z0-9-]+)? +ceo\b/` (the help line names `guildwise-runner (` and
    `guildwise-runner-<name>` but never followed by a verb, so this holds), and does not contain
    `` `guildwise-runner ceo turn` ``;
  - `notAnsweredReason('local_turn_required', 'Grace')` gives the same text.

### B. `apps/server/test/form-starts.test.ts` (test only)

Next to `settled()`:

```ts
/** The Desk notice of a held start is written right after the commit: wait until it counts `held` submissions. */
const heldNotice = (formId: string, cause: string, held: number) =>
  until(
    async () =>
      ((await q(`SELECT * FROM desk_items WHERE subject_key=$1 AND status='open'`, [
        `form-start:${formId}:${cause}`,
      ])) as any[]).find((r) => r.data?.held === held) ?? false,
    5000,
    `${cause} notice`,
  );
```

- Hourly limit: in the loop keep a `held` counter; `const r = await settled(s.sid); if (r.status === 'held') await heldNotice(formId, 'limit', ++held);`. Keep every assertion after the loop (rows, 1 notice, `data.held === 2`, the start-later part).
- setter_left: in the loop, after `expect((await settled(s.sid)).status).toBe('held')`, add `await heldNotice(formId, 'setter_left', i + 1);`. Keep the final "one row" assertion (it now proves there is still only one notice).
- archived journey: after the `settled` line, `await heldNotice(formId, 'target_off', 1);`; keep the "one row" assertion.
- No change in `apps/server/src`.

## Acceptance criteria → design

| Criterion | Covered by |
|---|---|
| Guard passes, guard file unchanged | the literal at line 57 goes; the only hit today (checked) |
| No hand-written runner command in chatErrorText.ts | text built with `runnerCommandString` / `runnerCommandHelp` only |
| No-command case uses the shared unknown-computer builder | placeholder + `RUNNER_COMMAND_HELP`, same as the full-power line |
| Reported command shown as before | same sentence, `runnerCommandString(w, 'ceo turn')`, help '' when known; tests at lines 46 and 61 |
| chat-error-text.test.ts covers both cases | adapted known cases + new unknown-case assertions incl. the no-hand-written-command regex |
| The three notice reads wait with a bounded retry | `heldNotice` on `until` (25 ms polling, suite bound) |
| form-starts passes 5 runs in a row | the builder runs it 5 times and records the results |
| No server product change | only the test file in `apps/server` |
| Only the three files change | plus this report under docs/investigations |

## Risks

- **Wording change in the unknown case.** The CEO chat on a computer with an older runner now shows the placeholder and
  the help line instead of `guildwise-runner ceo turn`. This is what the card asks for and what the full-power line
  already shows on the same screen.
- **`until` bound.** The suite's floor is 30 s; the wait ends at the first poll that sees the notice, so a green run is
  as fast as before. A real product failure (notice never written) now shows as "timed out waiting for target_off
  notice" instead of "expected 1, got 0".
- **Out-of-order counts** in the hourly-limit test are prevented by waiting inside the loop; the product race itself
  (two near-simultaneous held starts) is outside this card.

## Test plan for the builder

1. `pnpm --dir apps/runner exec vitest run test/runner-command-texts.test.ts`
2. `pnpm --dir apps/web exec vitest run src/test/chat-error-text.test.ts src/test/ceo-name-texts.test.tsx` plus the
   chat tests that import the text (`chat-not-answered`, `chat.test`).
3. `apps/server` `test/form-starts.test.ts` five times in a row (it needs the test database the server suite uses);
   record the five results.
4. `git diff --stat` against the base: only the three files.
