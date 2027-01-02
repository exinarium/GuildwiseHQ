# GWP-873: Last old words in delivery and integration errors, and one help page

Covers backlog items ea83cfdb (runner errors) and f0627fc1 (help path to Costs). Builds on GWP-838 (the shared
plain-words check), which has merged. Repository GuildwiseHQ, branch from `development`.

Revision 2 (assumption review after GWP-838 landed). Assumptions 1, 3 and 4 did not fully hold; assumption 2 and A5
held. Section 9 lists what changed. Everything below is checked against the landed code (merge `a458f3191`).

## 1. The question

1. Which texts in `send.ts`, `journey-webhook.ts` and `automated-app.ts` can people read and still say
   "workstation" (or another old word), and what do they become?
2. How do these files join the plain-words check (`SCOPE` in `packages/shared/src/plain-words/core-scope.ts`) so the
   old word cannot come back?
3. Can the "Guildwise runner" text exception be narrowed so prose such as "restart the Guildwise runner" is flagged,
   without false alarms?
4. What is the real 2.0 path to the Costs page, for `budgets-and-costs.md`?

## 2. How this was read

- Code read on the card branch after the GWP-838 merge.
- The plain-words check was run read-only three ways: as it is (`node scripts/check-plain-words.mjs`: ok, 1348
  files); with the three card files (plus `google-sheets.ts` and `whatsapp.ts`) added to `SCOPE` in memory; and with
  the "Guildwise runner" text exception removed in memory. The results are in 3.1 and 4.3.

### 2.1 How the landed check works (GWP-838)

- `packages/shared/src/plain-words/core-scope.ts` exports `SCOPE` (an object: `include` is a list of paths, each a
  string or `{ path, only: [functions] }`; `exclude`, `browser`, `extensions`) and `ALLOW` (file plus text plus
  reason, at most 10 entries, every entry must still be used).
- The word list and the text exceptions are **not** in core-scope.ts. They are in
  `packages/shared/src/plain-words/words.ts`: `PLAIN_WORDS` and `TEXT_EXCEPTIONS` ("the same in every
  repository"). Each exception has a `pattern`, a `reason` and an `example`; a unit test checks that each example is
  not flagged.
- `extract.ts` `humanTexts()` reads string literals (kind `literal`) and the static parts of template literals (kind
  `prose`), and skips comments, imports, object keys, comparisons, ignored properties (`code`, `id`, `type`, ...)
  and ignored calls (`log.*`, `logger.*`, `header`, ...). `findOldWords()` skips a lone lowercase literal such as
  `'workstation'`.
- The check itself runs as `node scripts/check-plain-words.mjs`: in `pnpm lint` (root `package.json`),
  `pnpm check:plain-words`, and the CI step "Lint, format and plain-words check". It is not a vitest test. Its own
  tests are `pnpm test:plain-words` (`scripts/check-plain-words.test.mjs`, fixtures) and
  `packages/shared/test/plain-words.test.ts` (word list, exceptions, scope paths exist).
- `blankTextExceptions()` is also used by `apps/web/src/test/help.test.tsx` (help articles, page help, glossary;
  code spans are dropped there before the check).

## 3. Findings

### 3.1 People-facing texts with an old word (still there, the guard confirms)

With the three files added to `SCOPE`, the check flags exactly these texts and nothing else (no log line, header,
code or the stored `'workstation'` scope value):

| File:line, function | Today | Reaches people through |
|---|---|---|
| `outbound-delivery/send.ts:46` `OutboundDelivery.run` | `'the workstation could not send'` | `DeliverySendResult.error` -> run history ("failed: ...") |
| `send.ts:59` `dispatch` | `'WhatsApp is not connected on this workstation'` | same |
| `send.ts:70` `dispatch` | `'Google Sheets is not connected on this workstation'` | same |
| `outbound-delivery/journey-webhook.ts:66` `privateTarget` | `'the address is on this workstation or its private network, which webhooks may not reach unless the workstation owner allowed it'` | journey webhook call history |
| `journey-webhook.ts:72` `run` | `'the workstation could not send'` | same |
| `journey-webhook.ts:89` `send` | `` `the credential "${c.credential}" is not stored on this workstation` `` | same |
| `journey-webhook.ts:105` `send` | `` `the signing secret "${p.signWith}" is not stored on this workstation` `` | same |
| `integrations/automated-app.ts:50` `broker` | `'this runner cannot encrypt local secrets'` | `verifyStored` calls `broker()`; `AppCommands.handle` returns `err.message` to the web |
| `automated-app.ts:85` `status` | `detail: 'This app is not connected on this workstation.'` | Integrations status detail |
| `automated-app.ts:149` `verifyStored` | `message: 'This app is not connected on this workstation.'` | `app.test` / `app.adopt` result |

Not people-facing, stay as they are: log lines (`delivery.send channel=...`, `journey.webhook.call call=...`),
doc comments, header names, file names, the `scopeOf()` return value `'workstation'` and the
`baseStatus(..., 'workstation', ...)` argument (stored `IntegrationScope` values; the check already skips them as
lone lowercase literals, so **no ALLOW entry is needed**), error codes, import paths.

### 3.2 The same sentences elsewhere

| File | Text | Decision |
|---|---|---|
| `apps/runner/src/apps/broker.ts:69`, `access-check.ts:58, :117` | `This app is not connected on this computer.` | **Already done** by the earlier plain-words cards, and already checked: `apps/runner/src/apps` is in `SCOPE` as a folder. No change, no new SCOPE entry. |
| `apps/runner/src/external/jira.ts` | `Jira is not connected on this computer ...` | **Already done** and in SCOPE (GWP-838). No change. |
| `apps/runner/src/integrations/google-sheets.ts:29`, `whatsapp.ts:28` | `'this runner cannot encrypt local secrets'` | **Change** to the same new sentence as `automated-app.ts` (one fault, one sentence). Not added to SCOPE: these files also hold the status details `No service account key is saved for this account on this workstation.` and `No WhatsApp access token is saved for this phone number on this workstation.`, which this card does not cover (backlog suggestion filed). |
| `apps/server/src/commands/schedule-delivery.ts:315`, `apps/server/src/journeys/webhook-calls.ts:262` | fallback `error ?? 'the workstation could not send'` | **Change** to `'the computer could not send'` (same message, same history, used when the Guildwise app gave no reason). The other "workstation" texts in these two server files (`did not answer (offline?)`, `is not available`, `answered something unexpected`) are out of this card (same backlog suggestion). |

### 3.3 Tests and E2E that hold the old texts

- `apps/runner/test/outbound-delivery.test.ts:205`: `error: 'WhatsApp is not connected on this workstation'`.
- `apps/runner/test/journey-webhook-call.test.ts:148`: `stringMatching(/private network/)` (still matches).
- `apps/runner/test/app-commands.test.ts`: no message assertion today (`workstationId` is a field name: leave it).
- `apps/runner/test/plain-words.test.ts` (GWP-836 guard): has its own name list and no leftover entry for these
  files. No change.
- `apps/server/test/journey-webhook-calls.test.ts:142` uses the old privateTarget sentence as a fixture value (what
  the Guildwise app reports); it asserts only `toContain('private network')`. Update the fixture to the new sentence
  so the fixture matches what the app now sends; the assertion stays.
- **E2E** `e2e/tests/schedules.spec.ts` lines 861, 870, 882 (WhatsApp) and 977, 986, 996 (Google Sheets) assert
  `... is not connected on this workstation`. Builders do not edit E2E: recorded for the tester (`aom e2e-change`).

### 3.4 The Costs path (f0627fc1)

- `apps/web/src/components/shell/nav-config.ts` builds Costs as a *moved* entry (`id: 'costs'`, `to: '/costs'`,
  only when `canManage`, `group: 'organization'`). `MOVED_GROUP_LABEL.organization` is `'Organization'`.
  `apps/web/src/components/settings/MorePagesPanel.tsx` lists the moved entries by group; `SettingsLayout.tsx`
  has the **More pages** entry (`/settings/more`). So the path is **Settings > More pages > Costs** (group
  Organization; Owner and Admin only). Search (Ctrl K) also finds it.
- `getting-started.md` writes this path as "Settings > More pages" (lines 58 and 96).
- `budgets-and-costs.md` has the old path twice: line 24 `Open it from **Costs** in the sidebar.` and line 57
  `Go to **Costs** (sidebar: Organization; Owner and Admin).` Fix both. Line 65 ("Open it from **Costs**") is the
  builder benchmark on the Costs page and is correct.

## 4. Options

### 4.1 Wording

| Old | New |
|---|---|
| `the workstation could not send` | `the computer could not send` |
| `WhatsApp is not connected on this workstation` | `WhatsApp is not connected on this computer` |
| `Google Sheets is not connected on this workstation` | `Google Sheets is not connected on this computer` |
| `the credential "X" is not stored on this workstation` | `the credential "X" is not stored on this computer` |
| `the signing secret "X" is not stored on this workstation` | `the signing secret "X" is not stored on this computer` |
| `the address is on this workstation or its private network, which webhooks may not reach unless the workstation owner allowed it` | `the address is on this computer or its private network, which webhooks may not reach unless the owner of the computer allowed it` |
| `This app is not connected on this workstation.` | `This app is not connected on this computer.` (same sentence as broker.ts and access-check.ts) |
| `this runner cannot encrypt local secrets` | `the Guildwise app cannot encrypt local secrets on this computer` |

### 4.2 SCOPE entries

Whole files, in the "the Guildwise app" block of `SCOPE.include`, next to the other runner entries:

```ts
'apps/runner/src/outbound-delivery/send.ts',
'apps/runner/src/outbound-delivery/journey-webhook.ts',
'apps/runner/src/integrations/automated-app.ts',
```

Checked: after the rewording these files have no other text the check flags (the in-memory run in 2 found only the
texts of 3.1). No ALLOW entry is needed for the `'workstation'` scope value. Template literals are read, so the two
"not stored" messages are protected too. `broker.ts` and `access-check.ts` are already covered by
`'apps/runner/src/apps'`.

### 4.3 The "Guildwise runner" text exception

Where it is: `packages/shared/src/plain-words/words.ts`, `TEXT_EXCEPTIONS`:

```ts
{
  pattern: /\bGuildwise HQ runner\b|\bGuildwise runner\b/g,
  reason: 'The Windows task, system account and unit names, shown as the system shows them',
  example: 'Open Task Scheduler and find Guildwise HQ runner',
},
```

It blanks both names anywhere in any text the check reads, so "restart the Guildwise runner" passes today.

Decision procedure, run: with the exception removed, the check over the whole current SCOPE finds exactly two hits:

| Hit | Kind | Narrowed pattern passes it? |
|---|---|---|
| `apps/web/src/lib/installer-guide.ts:114` `... adds a start-up task named "Guildwise HQ runner" so Ubuntu stays running ...` | name in quotes | yes |
| `apps/web/src/components/workstations/uninstall-words.ts:18` `export const RUNNER_TASK = 'Guildwise HQ runner';` | the bare task name as a constant (the page shows it in a code box) | no: one ALLOW entry |

The help articles already show the task name in code spans (`workstations-and-installer.md` lines 34 and 398,
What's new 2026-10-10), which the check blanks anyway. The system account and unit texts (`Description=Guildwise
runner`, git author `Guildwise runner`, owner marker files) are outside this SCOPE; the GWP-836 runner guard has its
own name list for them. `apps/web/src/test/help.test.tsx` drops code spans before it calls `blankTextExceptions`,
so it is not affected. The cloud repository does not use the plain-words module yet.

**Decision: narrow it.** No false alarm remains once the constant gets one ALLOW entry.

```ts
// words.ts, TEXT_EXCEPTIONS
{
  pattern: /["'“‘]Guildwise (?:HQ )?runner["'”’]/g,
  reason: 'The Windows task, system account and unit names, shown as names (quoted); in prose it is the Guildwise app',
  example: 'Open Task Scheduler and find "Guildwise HQ runner"',
},
```

```ts
// core-scope.ts, ALLOW (5 entries after this, limit 10)
{
  file: 'apps/web/src/components/workstations/uninstall-words.ts',
  text: 'Guildwise HQ runner',
  reason: 'The Windows task name as the system shows it; the page shows it in a code box',
},
```

Backticks need no pattern: `blankCodeTokens` already blanks code spans. Do not keep a bare `\bGuildwise HQ
runner\b` alternative: that would let "find Guildwise HQ runner in Task Scheduler" pass as prose again.

If the builder finds another hit that the probe did not (for example a file added on `development` since), apply
the same rule: a quoted name passes, a bare name constant gets an ALLOW entry if the ALLOW list stays at 10 or less,
prose is reworded when it is in a file already in SCOPE and at most 3 such texts; otherwise keep the old exception
and write the conflicting texts in the handoff.

## 5. Recommendation and design

### 5.1 Files to change

1. `apps/runner/src/outbound-delivery/send.ts`: the 3 strings from 4.1.
2. `apps/runner/src/outbound-delivery/journey-webhook.ts`: the 4 strings from 4.1. Log line and comments stay.
3. `apps/runner/src/integrations/automated-app.ts`: `broker()` throw, `status()` detail, `verifyStored()` message.
   Keep `scopeOf()` and every `baseStatus(..., 'workstation', ...)` argument.
4. `apps/runner/src/integrations/google-sheets.ts`, `whatsapp.ts`: only the `cannot encrypt` sentence.
5. `apps/server/src/commands/schedule-delivery.ts:315`, `apps/server/src/journeys/webhook-calls.ts:262`: the fallback
   `'the computer could not send'`.
6. `packages/shared/src/plain-words/core-scope.ts`: the 3 SCOPE entries (4.2) and the one ALLOW entry (4.3).
7. `packages/shared/src/plain-words/words.ts`: the narrowed "Guildwise runner" exception (4.3).
8. `apps/web/src/help/articles/budgets-and-costs.md`:
   - line 24: `Open it from **Costs** in the sidebar.` becomes
     `Open it from **Settings** > **More pages** > **Costs** (under Organization; Owner and Admin), or search for it (Ctrl K).`
   - line 57: `Go to **Costs** (sidebar: Organization; Owner and Admin).` becomes
     `Go to **Costs** (**Settings** > **More pages**, under Organization; Owner and Admin).`
   - Keep the `>` separator style of getting-started.md.
9. Tests (section 6).

No data model, API, protocol, error-code or behaviour change.

### 5.2 Risks

- **Code that compares a message.** Nothing compares these strings except tests, one server test fixture and the
  e2e spec. The server stores `error` as text (sliced to 500); the web shows it as is.
- **Shared exception list.** `TEXT_EXCEPTIONS` is meant to be the same in every repository. Today only this
  repository uses it, so narrowing it has no effect elsewhere.
- **The e2e spec fails until the tester updates it**: recorded for the tester.
- **Help path**: confirm it in the running web app as Owner (manual step).

## 6. Tests

| Test | Change | AC |
|---|---|---|
| `apps/runner/test/outbound-delivery.test.ts:205` | expects `'WhatsApp is not connected on this computer'`. Same strictness. | AC1, AC7 |
| `apps/runner/test/journey-webhook-call.test.ts` | tighten `/private network/` to `/on this computer or its private network/`; in the "credential not stored" test add `toContain('is not stored on this computer')`. | AC1, AC7 |
| `apps/runner/test/app-commands.test.ts` | where a test runs `app.test` on an unknown or removed instance, assert `message: 'This app is not connected on this computer.'`; if none exists, add one small case. | AC1, AC7 |
| `apps/server/test/journey-webhook-calls.test.ts:142` | fixture sentence updated to the new wording; assertion unchanged. | AC7 |
| `packages/shared/test/plain-words.test.ts` | the exception example test runs on the new example. Add: `findOldWords('restart the Guildwise runner')`, `'The Guildwise runner is offline'` and `'Open Task Scheduler and find Guildwise HQ runner'` each give one `runner` hit; `'adds a start-up task named "Guildwise HQ runner"'` and `'find “Guildwise HQ runner” in Task Scheduler'` give none. | AC5 |
| Plain-words check | `pnpm check:plain-words` passes (with the 3 files in SCOPE and the ALLOW entry used); `pnpm test:plain-words` passes. | AC3, AC5 |
| Manual mutation | put `this workstation` back into one message (for example `send.ts:59`), run `pnpm check:plain-words`, see it fail with file, line and "workstation" -> "computer", revert. Say so in the handoff. (Checked in design: with the files in SCOPE the check flags every message of 3.1.) | AC4 |
| apps/web | `help.test.tsx` and the other web unit tests pass; `budgets-and-costs.md` has no `sidebar: Organization` and no `in the sidebar` for Costs. | AC6 |
| `e2e/tests/schedules.spec.ts` | tester: lines 861, 870, 882, 977, 986, 996 now end in `on this computer`. | - |
| Typecheck, `pnpm lint` (biome and the plain-words check), unit tests of apps/runner, packages/shared, apps/web, apps/server | run. | AC8 |

## 7. Acceptance criteria mapping

| AC | Met by |
|---|---|
| 1 No people-facing "workstation" in the three files | 5.1 items 1-3, table 4.1; the check flags none after the change |
| 2 Codes, identifiers, stored values unchanged | Only message strings change; `scopeOf`, `baseStatus` scope argument, codes, log lines and comments untouched |
| 3 Files in SCOPE, check passes | 4.2, `pnpm check:plain-words` |
| 4 Reverting one message fails the check | manual mutation, stated in the handoff |
| 5 "Guildwise runner" narrowed or reasoned | 4.3: narrowed, with tests and one ALLOW entry |
| 6 Help path real and working | 3.4, 5.1 item 8, manual check in the app |
| 7 Old-text tests updated, none weakened | section 6 |
| 8 Typecheck, lint, unit tests pass | section 6 last row |

## 8. Size

About 16 changed string lines in product code, 6 lines in core-scope.ts, 4 in words.ts, about 25 test lines, 2 help
lines. Well under 200 lines. Not a large card.

## 9. Assumption review (after GWP-838 landed)

| # | Assumption | Result |
|---|---|---|
| A1 | core-scope.ts exports SCOPE and TEXT_EXCEPTION with a "Guildwise runner" entry, checked by a unit-stage guard test | **Revised.** SCOPE is `SCOPE.include` (string or `{ path, only }`) and core-scope.ts also has `ALLOW` (file + text). The text exceptions are `TEXT_EXCEPTIONS` in `words.ts`. The check is `scripts/check-plain-words.mjs`, run in `pnpm lint` / CI, with its own node tests and the shared vitest file. |
| A2 | The guard reads string and template literals, skips comments and lone literals like `'workstation'` | **Holds.** Confirmed by running the check with the files in SCOPE: only the texts in 3.1 are flagged. No ALLOW entry for the scope value. |
| A3 | The exception is a text-level pattern for task, service and program names, applied in every SCOPE file | **Revised.** It is a text-level pattern in `words.ts`, applied to every text, and it hides any "Guildwise (HQ) runner", prose too. The 4.3 procedure was run: two hits, so the exception is narrowed to quoted names plus one ALLOW entry. |
| A4 | Earlier cards did not reword these runner messages | **Revised in part.** The three card files, google-sheets.ts/whatsapp.ts and the two server fallbacks are unchanged. `broker.ts` and `access-check.ts` (and `jira.ts`) are already reworded and already in SCOPE (`apps/runner/src/apps` folder): no change there and no new SCOPE entry for them. |
| A5 | Costs is a moved entry under Settings > More pages (Organization, Owner and Admin) | **Holds.** The separator style is `>` as in getting-started.md. |
