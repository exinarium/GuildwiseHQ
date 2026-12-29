# GWP-876: old word "workstation" in the Google Sheets and WhatsApp status and in the delivery history

## 1. Question

People can still read "workstation" in four places:

- the Integrations status for Google Sheets and WhatsApp when nothing is saved (runner),
- the run history of an automation that sends through a computer (WhatsApp, Google Sheet),
- the call history of a journey webhook step.

The card asks to:

1. reword these texts with "computer",
2. put the files (or only their functions) in `SCOPE`,
3. sweep the rest of `apps/runner/src` and `apps/server/src` outside `SCOPE` for texts with "workstation" or "runner" that people read. Fix them if there are about 40 or fewer. If there are clearly more, list them and stop for a decision.

## 2. Findings

### 2.1 The texts of the card (base `development` at 277c7d85a)

| # | File:line | Function | Current text | Where a person reads it |
|---|---|---|---|---|
| 1 | `apps/runner/src/integrations/google-sheets.ts:46` | `GoogleSheetsIntegration.status` | `No service account key is saved for this account on this workstation.` | Integrations page, status detail of a Google Sheets account |
| 2 | `apps/runner/src/integrations/whatsapp.ts:45` | `WhatsappIntegration.status` | `No WhatsApp access token is saved for this phone number on this workstation.` | Integrations page, status detail of a WhatsApp number |
| 3 | `apps/server/src/commands/schedule-delivery.ts:198` | `dispatchToRunner` | `` `the workstation ${ws?.name ?? ''} did not answer (offline?)` `` | Schedules page, run history (`schedule_runs.error`) |
| 4 | `apps/server/src/commands/schedule-delivery.ts:202` | `dispatchToRunner` | `the workstation of this destination is not available: choose another one` | same |
| 5 | `apps/server/src/commands/schedule-delivery.ts:320` | `applyDeliverySendResult` | `the workstation answered something unexpected` | same |
| 6 | `apps/server/src/journeys/webhook-calls.ts:127` | `tryOnce` | `the workstation did not answer (offline?)` | Journey webhook call history (`journey_webhook_calls.last_error`, attempt events) |
| 7 | `apps/server/src/journeys/webhook-calls.ts:138` | `tryOnce` | `the workstation of this step is not available: choose another one` | same |
| 8 | `apps/server/src/journeys/webhook-calls.ts:269` | `applyJourneyWebhookResult` | `the workstation answered something unexpected` | same |

Texts of the same kind in these files that **GWP-873 already rewords** (checked on its branch `guildwise/gwp-873-…`, commit 205f3dbc3):

- `schedule-delivery.ts:315` and `webhook-calls.ts:262`: `the workstation could not send` becomes `the computer could not send`.
- `google-sheets.ts:29` and `whatsapp.ts:28`: `this runner cannot encrypt local secrets` becomes `the Guildwise app cannot encrypt local secrets on this computer`.

This card does not touch them again. They do matter for the SCOPE choice (2.3).

### 2.2 What stays

These keep the old word: stored values, protocol and code. None of them is a text a person reads, and the checker already skips them.

- The scope value `'workstation'` (`kind()` and `baseStatus(…, 'workstation', …)`): a lone lowercase literal, a stored code value.
- `kind: 'runner'` and `delivery.kind === 'runner'`: code values.
- The SQL strings (`runner_commands`, `workstations`, `last_error='no answer'`): SQL is skipped.
- `RUNNER_DISPATCH_MS`, `dispatchToRunner`, `workstationId`, `enqueueRunnerCommand`: identifiers.
- The comments and JSDoc in the four files: the checker does not read comments. They may stay. Rewording them is optional and outside the acceptance criteria.

Nothing in the code reads or matches these texts, so changing them changes no behaviour. `grep` for `offline?)`, `not available: choose` and `answered something` over `apps/web/src`, `apps/desktop/src`, `packages/shared/src`, `apps/server/src` and `apps/runner/src` finds only the producers.

Rows already stored (old `schedule_runs.error`, old `journey_webhook_calls.last_error`) keep their old text. There is no migration: the card says stored contents stay.

### 2.3 SCOPE: whole files, not `only`

`core-scope.ts` supports both whole files and `{ path, only: [...] }`. The card asks for the narrower form "without leaving a text out". The planning note suggested `only` lists (`GoogleSheetsIntegration.status`, `WhatsappIntegration.status`, `dispatchToRunner` + `applyDeliverySendResult`, `tryOnce` + `applyJourneyWebhookResult`).

I checked every string literal in the four files that holds any old word (workstation, runner, installer, sandbox, …). After GWP-873 and this card, every such literal is either:

- one of the reworded texts, or
- a code value the checker skips (lone lowercase literal, SQL, `kind`, identifiers).

None of these files holds texts for agents. That is the only reason `only` lists exist (see `docs/investigations/GWP-838-…` §4.3).

So an `only` list would not exclude a single false alarm. It would only leave people's texts unguarded:

- `GoogleSheetsIntegration.store` / `WhatsappIntegration.store`: the "cannot encrypt" errors GWP-873 rewords.
- `connect()`: "Nothing was saved…" and similar.
- `postWebhook`, `sendMail`, "this destination no longer exists on the automation", "the card is gone" in `schedule-delivery.ts`.
- The render and refusal texts and desk alerts in `webhook-calls.ts`.

**Whole files are the narrowest form that leaves no text out.** This also matches what GWP-873 did for `automated-app.ts`, `send.ts` and `journey-webhook.ts`, and the existing whole-file entry `apps/runner/src/integrations/poll.ts`.

Fallback, if review insists on `only` (it leaves the texts above out, so it is not recommended):

- `google-sheets.ts`: `['GoogleSheetsIntegration.status', 'GoogleSheetsIntegration.store']`
- `whatsapp.ts`: `['WhatsappIntegration.status', 'WhatsappIntegration.store']`
- `schedule-delivery.ts`: `['dispatchToRunner', 'applyDeliverySendResult']`
- `webhook-calls.ts`: `['tryOnce', 'applyJourneyWebhookResult']`

### 2.4 The sweep (requirement 5): clearly more than 40, so it stops for a decision

**Method.** Read-only, on the checkout of `development`:

1. Grep `apps/runner/src` and `apps/server/src` (`*.ts`, no tests, no comment lines) for a quoted string that holds `workstation(s)` or `runner(s)` with a space in it. Result: **1014 lines**.
2. Keep the lines that hand the text to a person-facing slot (`error:`, `detail:`, `reason:`, `message:`, `summary:`, `title:`, `body:`, `note:`, `why:`, `fail(`, `new …Error(`), outside SCOPE (including GWP-873's additions). Result: **276 lines**.

I could not run the real extractor over the folders: the checkout has no `node_modules` and the sandbox blocked an inline script. The grep also misses ternaries and multi-line strings; for example `apps/server/src/commands/integrations.ts:247, 249, 359` are not in the 276. So the true count is higher, not lower.

**Result.** After removing false positives and the texts that only agents read, about **150 texts that people read** remain, in about 60 files. That is clearly more than 40. As the card says, none of them is changed in this card. Items 1–4 still ship.

The full list is in Appendix A, grouped by where a person sees it (file:line and text). Appendix B lists what I counted as agent-facing or false positive, so the manager can check the line I drew.

Recommendation for the decision (one non-blocking question to the manager): split the sweep into follow-up cards by area, each adding its files to SCOPE:

- (a) Integrations page: runner `integrations/*` and server `commands/integrations.ts`, about 30 texts.
- (b) Storage: about 23.
- (c) Capability packs: about 19.
- (d) AI accounts and keys (`direct/*`, `provider-keys.ts`): about 13.
- (e) Delivery, deploy, PR review and size checks, plus `schedule-triggers.ts:543/545`: about 25.
- (f) Repositories and vaults: about 20.
- (g) The rest: about 20.

Group (e) holds the two identical schedule texts in `schedule-triggers.ts`. It is the natural next card.

## 3. Options compared

| Option | Pro | Con |
|---|---|---|
| A. Reword the 8 texts, whole files in SCOPE, sweep listed (recommended) | Every text in the 4 files is guarded; no false alarms (checked); same as GWP-873 | None found |
| B. Same, with `only` lists | Literally "function-level" | Leaves the `store()`, `connect()`, other delivery-kind and journey-alert texts unguarded |
| C. Also fix the ~150 sweep texts here | One card | The card forbids it above about 40; it touches about 60 files across many areas; too large for a small bug card |

## 4. Design (what the builder changes)

### 4.1 Product texts (8 lines)

| File:line | New text |
|---|---|
| `google-sheets.ts:46` | `No service account key is saved for this account on this computer.` |
| `whatsapp.ts:45` | `No WhatsApp access token is saved for this phone number on this computer.` |
| `schedule-delivery.ts:198` | `` `the computer ${ws?.name ?? ''} did not answer (offline?)`.replace('  ', ' ') `` (same structure; only the word changes) |
| `schedule-delivery.ts:202` | `the computer for this destination is not available: choose another one` |
| `schedule-delivery.ts:320` | `the computer answered something unexpected` |
| `webhook-calls.ts:127` | `the computer did not answer (offline?)` |
| `webhook-calls.ts:138` | `the computer for this step is not available: choose another one` |
| `webhook-calls.ts:269` | `the computer answered something unexpected` |

"of this destination" becomes "for this destination" because it reads more naturally with "computer". The rest of each sentence stays, so substring checks such as `did not answer (offline?)` and `did not answer` still match.

Do not change `ok`/`retryable`/`durationMs`, the `'no answer'` value of `runner_commands.last_error`, or any SQL.

Optional, same commit: the JSDoc and comments in these files that say "the workstation answered…" may say "the computer". Not required.

### 4.2 `packages/shared/src/plain-words/core-scope.ts`

Add four whole-file entries. Put the runner ones right after `'apps/runner/src/integrations/poll.ts'`, so they don't touch GWP-873's hunk after `'apps/runner/src/apps'`:

```ts
    'apps/runner/src/integrations/poll.ts',
    'apps/runner/src/integrations/google-sheets.ts',
    'apps/runner/src/integrations/whatsapp.ts',
```

Put the server ones in the server block, after the `ceo/orders.ts` entry, with a comment in the file's style:

```ts
    // server: the run history of an automation and the call history of a journey webhook step
    'apps/server/src/commands/schedule-delivery.ts',
    'apps/server/src/journeys/webhook-calls.ts',
```

No ALLOW entries. Do not change `words.ts`.

### 4.3 Tests

**Runner**, `apps/runner/test/outbound-delivery.test.ts`, describe block with the WhatsApp/Sheets integration tests (around line 241). Add one test, or extend the two existing ones:

- `new WhatsappIntegration(env(d), …).status('106540352242922')` on an empty secrets dir: expect `state: 'not_connected'`, `detail` to be exactly the new WhatsApp text, `detail` not to contain `workstation`, and `scope` still `'workstation'` (the stored code value is unchanged; `baseStatus` in `apps/runner/src/integrations/types.ts:122` returns `{ kind, instance, scope, state, checkedAt, …extra }`).
- The same for `GoogleSheetsIntegration.status('x@p.iam.gserviceaccount.com')` with the new Sheets text.
- This covers AC1 and AC2.

**Server, journey webhook**, `apps/server/test/journey-webhook-calls.test.ts`:

- Line 180 (offline case): change `toContain('did not answer')` to `toBe('the computer did not answer (offline?)')`.
- Add the two missing cases:
  - Unavailable: set the step's computer to `status <> 'active'` with `UPDATE workstations SET status='unlinked' WHERE id=$1` (the value the server uses when a computer is unlinked) before the first tick. Expect `last_error` to be `the computer for this step is not available: choose another one`, the call `failed`, and `attempts: 1`.
  - Unexpected answer: `applyJourneyWebhookResult(ctx(), { callId, attempt: 1 }, true, { nonsense: 1 }, undefined)`. Expect `last_error` to be `the computer answered something unexpected` and the call `pending` (retryable).
- In all three cases also assert `not.toContain('workstation')`, and for the offline case that the command's `last_error` is still `'no answer'` (stored value unchanged).
- This covers AC4 and AC7.

**Server, schedule delivery**: there is no server test of the computer-delivery path today; the e2e test covers it. Add `apps/server/test/schedule-runner-delivery.test.ts`, modelled on `journey-webhook-calls.test.ts` (`createWorld`, test clock, `q`):

1. Insert `workstation_integrations (workstation_id, kind='whatsapp', instance='106540352242922', status='{"state":"connected"}')` for `w.workstationId`. Check the column list in the migrations or in `apps/server/test/integrations.test.ts`. This is needed because `schedules.ts:630` requires a connected integration.
2. Create a schedule with a deliver-output action that has one `whatsapp` destination on `w.workstationId`, the same body e2e `schedules.spec.ts` uses for "Result to WhatsApp". Then call `POST /api/schedules/:id/test`.
3. Cases:
   - **Offline**: advance the clock past `RUNNER_DISPATCH_MS` (exported) and run the attempt again through the scheduler tick or `attemptDelivery(ctx, runId)`. Expect the run `error` to be `` `the computer ${name} did not answer (offline?)` `` and `runner_commands.last_error` to be `'no answer'`.
   - **Unavailable**: set the workstation status to non-active, then trigger a new attempt. Expect `error` to be `the computer for this destination is not available: choose another one`.
   - **Unexpected**: `applyDeliverySendResult(ctx, { runId, attempt: 1, test: true }, true, { bogus: true }, undefined)`. Expect `error` to be `the computer answered something unexpected`.
   - Each case: `not.toContain('workstation')`, and the run's stored `delivery` still `{ kind: 'runner', … }`.

If step 1 or 2 turns out to need too much setup, insert the `schedules` and `schedule_runs` rows directly and call `attemptDelivery` and `applyDeliverySendResult`. The assertions stay the same. This covers AC3 and AC7.

**Shared**: `packages/shared/test/plain-words.test.ts` needs no change ("every scope path exists" covers the new entries). Run it, `pnpm check:plain-words` and `pnpm test:plain-words`. Mutation check before handoff: put one old text back, see `pnpm check:plain-words` fail on that file and line, then revert. This covers AC5.

**Web**: no web test or mock holds these texts (`grep` over `apps/web/src`). Nothing to update. Run the web suite once.

**E2E** (tester; builders don't edit e2e), `e2e/tests/schedules.spec.ts:1125` and `:1140`:

- The substring `did not answer (offline?)` still matches, so the spec keeps passing.
- Recorded with `aom e2e-change`, to keep it as strict as the card asks: tighten `failed.error` to `/^the computer .+ did not answer \(offline\?\)$/` (or `toContain('the computer')`), add `expect(failed.error).not.toContain('workstation')`, and filter the history row by `hasText: 'the computer'` as well.
- GWP-873 already changes lines 858–996 of the same spec. There is no overlap with 1125/1140.

### 4.4 Acceptance criteria to design

| AC | Covered by |
|---|---|
| Sheets status says computer | 4.1 row 1; runner test 4.3 |
| WhatsApp status says computer | 4.1 row 2; runner test 4.3 |
| Run history, 3 cases | 4.1 rows 3–5; new `schedule-runner-delivery.test.ts`; e2e 1125/1140 |
| Webhook call history, 3 cases | 4.1 rows 6–8; `journey-webhook-calls.test.ts` |
| Files in SCOPE, plain-words test passes | 4.2 (whole files, see 2.3); `plain-words.test.ts`, `pnpm check:plain-words` |
| Sweep recorded with count | 2.4 and Appendices A and B: 1014 raw lines, 276 candidates, about 150 people-facing. More than 40, so the texts are listed and not changed |
| Codes, stored values, protocol unchanged | 2.2; tests assert the `'no answer'` command error, `kind: 'runner'` and the `'workstation'` scope value |
| Tests updated, suites green | 4.3: runner, server, shared, web suites. The e2e spec is for the tester (`aom e2e-change` recorded) |

### 4.5 Risks

- **Merge with GWP-873.** Both cards edit `core-scope.ts`, `schedule-delivery.ts`, `webhook-calls.ts`, `google-sheets.ts`, `whatsapp.ts` and `schedules.spec.ts`. The lines differ (873: 29/28, 315, 262 and the outbound/apps scope hunk; this card: 46/45, 198, 202, 320, 127, 138, 269 and a hunk after `poll.ts`). Build after GWP-873 has merged and start from that `development`.
- **Old rows** keep the old words (2.2). This is accepted by the card.
- **The "of" → "for" change** in the "not available" texts means any test or doc quoting the old sentence must change. `grep` found none outside the producers.

## 5. Assumptions about unlanded dependencies (GWP-873)

1. GWP-873 lands as on its branch: `schedule-delivery.ts:315` and `webhook-calls.ts:262` say `the computer could not send`, and the `store()` errors in `google-sheets.ts` and `whatsapp.ts` say `the Guildwise app cannot encrypt local secrets on this computer`. **If not**, whole-file SCOPE (4.2) fails the check on those lines. The builder then rewords them here as well, the same way.
2. GWP-873 adds `send.ts`, `journey-webhook.ts` and `automated-app.ts` to SCOPE after `'apps/runner/src/apps'`, and narrows the "Guildwise runner" exception. **If not**, those three files return to the sweep list. Nothing in this card's design changes.
3. GWP-873 changes `e2e/tests/schedules.spec.ts` only at lines 858–996. **If it also changed 1125/1140**, the e2e change request here is adjusted by the tester.

## Appendix A: people-facing texts outside SCOPE (sweep, not changed in this card)

Line numbers are on `development` at 277c7d85a. "ws" means the old word workstation; "runner" means the old word runner.

### A1. Integrations page: status, connect and sign-in errors (Integrations page of a computer)

- `apps/runner/src/integrations/index.ts:229` This command is not supported by this runner version.
- `…/integrations/index.ts:380` Two sign-ins are already running on this workstation. Finish one first.
- `…/integrations/index.ts:502` This runner cannot install it from the app.
- `…/integrations/github.ts:155` The GitHub CLI (gh) is not installed on this workstation: …
- `…/integrations/github.ts:282` … Run `gh auth logout …` on the workstation.
- `…/integrations/login-runtimes.ts:175` This runner cannot manage ${label} sign-ins: update it.
- `…/integrations/login-runtimes.ts:190` The account ${instance} is not set up on this workstation yet. Sign in to set it up.
- `…/integrations/login-runtimes.ts:321` The runner could not make its own Codex folder: …
- `…/integrations/login-runtimes.ts:328` This runner cannot install ${label} from the app.
- `…/integrations/login-runtimes.ts:347` This runner cannot manage ${label} sign-ins.
- `…/integrations/login-runtimes.ts:350` ${label} is not installed on this workstation.
- `…/integrations/login-runtimes.ts:397` This runner cannot manage ${label} sign-ins.
- `…/integrations/login-runtimes.ts:401` ${label} is not installed on this workstation. Install it, then restart the runner.
- `…/integrations/login-runtimes.ts:437` Sign-in did not finish. Run ${hint} on the workstation.
- `…/integrations/mcp.ts:71` This server is not installed or its plugin is disabled on this workstation.
- `…/integrations/mcp.ts:103` This server is not installed on this workstation.
- `…/integrations/mcp.ts:130` This server is not installed on this workstation.
- `…/integrations/mcp.ts:134` Claude Code could not sign out of ${server}. Run `claude mcp logout …` on the workstation.
- `…/integrations/claude-code.ts:217` Claude Code is not installed on this workstation.
- `…/integrations/claude-code.ts:252` The account ${key} is not set up on this workstation yet. Sign in to set it up.
- `…/integrations/claude-code.ts:371` This runner cannot install Claude Code from the app.
- `…/integrations/claude-code.ts:470` This runner cannot manage additional accounts.
- `…/integrations/claude-code.ts:583` This credential is in the runner config.json, not in the secrets folder. …
- `…/integrations/jira.ts:46` No Jira credentials are saved on this workstation.
- `apps/server/src/commands/integrations.ts:247` the workstation could not do this
- `…/commands/integrations.ts:249` the workstation sent an answer this server could not read
- `…/commands/integrations.ts:359` The workstation did not pick this up in time. Try again. (`integration_requests.error`)
- `apps/runner/src/forge/github.ts:145` Run `gh auth login --web …` … on this workstation.

### A2. Storage (Storage settings, file uploads and removals)

- `apps/runner/src/storage/local.ts:20` The folder must be an absolute path on the workstation.
- `…/storage/local.ts:27` This folder is used by the runner itself: choose another.
- `…/storage/local.ts:126` The storage folder is not reachable on this workstation.
- `…/storage/errors.ts:49` This workstation may not write to the folder.
- `…/storage/errors.ts:53` The folder was not found on this workstation.
- `…/storage/service.ts:266, 305, 479, 692, 729, 798, 1168, 1328` This storage is not set up on this workstation. (8 places)
- `…/storage/service.ts:273` This runner has no sign-in app configured for this storage.
- `…/storage/service.ts:361` This command is not supported by this runner version.
- `…/storage/vault.ts:45` The vault is not set up on this workstation.
- `apps/server/src/storage-relay/direct.ts:207` The workstation did not answer in time.
- `…/storage-relay/hub.ts:207` The workstation disconnected during the upload.
- `…/storage-relay/hub.ts:243` The workstation did not accept the upload in time.
- `…/storage-relay/hub.ts:316` The workstation returned an unexpected receipt.
- `…/storage-relay/hub.ts:460` The workstation disconnected during the removal.
- `apps/server/src/commands/storage-connections.ts:129` The workstation is offline.

### A3. Capability packs (My capabilities, pack authoring, hire from a pack)

- `apps/runner/src/capabilities/registry.ts:464` the capability registry is not available on this workstation
- `…/capabilities/pack-credentials.ts:103` the credential was sealed for another runner key: enter it again
- `…/capabilities/packs.ts:766` the pack is not on this workstation yet
- `…/capabilities/packs.ts:811` this runner cannot open sealed values
- `…/capabilities/packs.ts:825` this pack is not an authored pack on this workstation
- `…/capabilities/packs.ts:829` the files were sealed for another runner key: reload the page and save again
- `…/capabilities/packs.ts:904` this pack is not on this workstation
- `…/capabilities/packs.ts:925` the pack is not on this workstation
- `…/capabilities/packs.ts:928` the pack is not approved or its files changed on this workstation
- `…/capabilities/packs.ts:938` this workstation does not hold that revision
- `…/capabilities/packs.ts:941` the files changed on this workstation
- `…/capabilities/packs.ts:955` this workstation does not hold that pack
- `…/capabilities/packs.ts:957` sealed for another runner key
- `apps/server/src/commands/pack-hire.ts:339` that workstation does not hold the pack
- `…/pack-hire.ts:342` the workstation could not read the persona
- `…/pack-hire.ts:722` the workstation did not answer in time: try again
- `…/pack-holders.ts:484` the workstation could not store the credential
- `…/pack-authoring.ts:318` the workstation could not save the pack
- `…/pack-authoring.ts:419` the workstation could not read the pack

### A4. AI accounts and keys (AI accounts, provider keys, office key)

- `apps/runner/src/direct/store.ts:418` a named account holds the workstation's own key, not the organization's
- `…/direct/store.ts:423` a workstation keeps at most ${MAX} named accounts
- `…/direct/store.ts:428` the key was encrypted for another runner key (the runner key changed): enter it again
- `…/direct/store.ts:908` this runner cannot seal keys: update it
- `…/direct/store.ts:1036` this workstation does not hold the organization key
- `…/direct/store.ts:1055` the approval is for another key or workstation
- `…/direct/store.ts:1067` the target workstation's public key is not valid
- `…/direct/store.ts:1074` the target workstation's key is not the one that was approved
- `…/direct/store.ts:1075` the target is this workstation
- `…/direct/backend-cli.ts:55` this runner cannot seal keys: update it
- `…/direct/office-key.ts:106` This runner cannot seal keys: update it.
- `apps/runner/src/secrets/targets.ts:69` the value was encrypted for another key (the runner key changed): enter it again
- `apps/server/src/commands/provider-keys.ts:254` the workstation could not store the key
- `…/provider-keys.ts:389` the workstation could not do it
- `apps/runner/src/runner.ts:3725`, `apps/runner/src/adapters/claude-main-swap.ts:71`, `apps/runner/src/adapters/login-accounts.ts:530` there is no account ${key} on this workstation
- `apps/runner/src/adapters/claude-main-swap.ts:86` agents are working on this workstation: wait until they are done, then try again
- `apps/runner/src/adapters/claude-account-provision.ts:398` Could not set the account up: … On the workstation run: …

### A5. Delivery, deploys, PR review and size checks, schedules (history and status pages)

- `apps/server/src/commands/schedule-triggers.ts:543` the workstation could not poll (schedule run history)
- `…/schedule-triggers.ts:545` the workstation answered something unexpected (schedule run history)
- `apps/server/src/delivery/runs.ts:1579` the workstation did not answer in a form the server understands
- `…/delivery/runs.ts:1686` the workstation did not collect the deploy in time
- `…/delivery/commit-probe.ts:144` the workstation could not read the commit
- `…/delivery/ci-checks.ts:151` and `…/delivery/recipes.ts:124` no workstation can read the project vault
- `…/delivery/setup.ts:654` … copying the signed runner release belongs to a place that takes only signed runners …
- `apps/runner/src/delivery/exec.ts:148` interrupted: the runner restarted while this deploy was running; it was not run again
- `…/delivery/exec.ts:163` the deploy runner failed: …
- `…/delivery/commit-probe.ts:43` this workstation has no clone of the repository
- `apps/server/src/commands/pr-replays.ts:172` the workstation did not answer properly
- `…/pr-replays.ts:420` the workstation did not answer the review properly
- `…/pr-replays.ts:443` the workstation reviewed nothing
- `…/pr-size-status.ts:392` and `…/pr-size-check.ts:658` the workstation did not answer properly
- `…/pr-review-runs.ts:903` the workstation did not answer the review properly
- `…/pr-review-runs.ts:1052` the workstation did not answer the post properly
- `apps/runner/src/review/run.ts:246` no reviewer token is saved for this repository on this workstation
- `…/review/run.ts:252` the sandbox is not enforced on this workstation, so no review can run
- `…/review/run.ts:257` this workstation has no clone of the repository
- `…/review/run.ts:495` the Claude login on this workstation has expired
- `…/review/post.ts:71` this workstation cannot post commit comments
- `…/review/pr-review-commands.ts:189` ${runtime} is not set up on this workstation
- `…/review/pr-review-commands.ts:201` this workstation has no clone of the repository
- `apps/runner/src/forge/commit-status.ts:17` this workstation has no clone of the repository
- `apps/server/src/commands/update-check.ts:89` the runner gave no usable answer (Check for updates)
- `apps/runner/src/runner.ts:7261` and `apps/runner/src/host.ts:229` this runner has no updater (Check for updates)

### A6. Repositories, releases and vaults (Repositories page, release page, knowledge vault)

- `apps/runner/src/repo/clone.ts:211` this workstation has no repository folder: run `…` and try again
- `…/repo/clone.ts:243` … the runner does not use it. Move it away …, then press Check again.
- `…/repo/clone.ts:354` this workstation cannot reach ${url}: … Log in on the workstation …, then retry.
- `…/repo/access.ts:49` No clone of this repository on this workstation.
- `…/repo/local.ts:66` this runner has no folder for local repositories
- `…/repo/local.ts:71` this workstation has no repository root: run `…` first
- `apps/runner/src/git/empty-repo.ts:151` … Check that this workstation may push to the repository
- `…/git/sync-service.ts:140` no local clone on this workstation (also `:142`, per the planning note)
- `…/git/release-facts.ts:376` no clone of ${repo} on this workstation (release page)
- `…/git/ci-sources.ts:51` this workstation has no clone of the repository
- `…/git/release-format.ts:205` this runner cannot run programs for the release commit
- `…/git/release-format.ts:209` … does not run on Windows runners yet
- `…/git/release-format.ts:224` … are not approved on this workstation, so the formatter did not run …
- `apps/runner/src/runner.ts:4758` this workstation has no clone of the repository
- `apps/runner/src/vaults/manager.ts:148, 353, 386, 404, 438, 505, 535, 566` vault ${id} is not configured on this workstation (8 places)

### A7. Other places people read (Computers page, chat, toolchains, environments, desk)

- `apps/runner/src/toolchain/extras.ts:188` … install it as the runner user: …
- `…/toolchain/extras.ts:226` ${p}: the runner uses only ${own}; remove this copy …
- `…/toolchain/registry.ts:637` toolchains are not available on this runner
- `…/toolchain/playwright.ts:232` Playwright … has no checksum for: update the runner, or keep … a version this runner knows …
- `…/toolchain/playwright.ts:323` playwright-core … has no pinned Chromium build in this runner version
- `apps/runner/src/transcript/fetch.ts:56` transcript tool missing: yt-dlp (install it as the runner user: …)
- `apps/runner/src/box/bwrap.ts:48` … or move the runner to a newer system
- `apps/runner/src/runner.ts:4712` … into the runner's own folder (never system-wide). (tool approval desk item)
- `apps/runner/src/runner.ts:2541` could not write the runner config: …
- `apps/runner/src/runs/manager.ts:1123` this workstation does not know the environment (any more): start it again
- `…/runs/manager.ts:1342, 2890` this environment does not exist (any more) on this workstation
- `…/runs/manager.ts:1359` the runner is replaying the saved plan; wait until it has finished or failed
- `apps/runner/src/delegate/delegate.ts:998` no runtime is available on this workstation to run a delegate
- `apps/runner/src/sessions/registry.ts:137` this workstation has no record of that session
- `apps/runner/src/relay/config.ts:30` this workstation does not serve ${id}
- `apps/runner/src/external/outbound.ts:94` this workstation has no adapter for ${system}
- `apps/runner/src/adapters/gemini.ts:1826`, `…/codex.ts:1739` ${Runtime} account ${account} is not set up on this workstation
- `apps/server/src/chat/ceo-turns.ts:370` the workstation is offline (CEO chat)
- `apps/server/src/sessions/turns.ts:597` the workstation went offline (chat)
- `apps/server/src/ceo/actions.ts:805` Stop sent to the runner. / The runner is not connected; the shift will be reaped.
- `…/ceo/actions.ts:820` The runner is not connected.
- `…/ceo/actions15.ts:267` no DevOps engineer is available on the workstation
- `apps/server/src/queries/misc.ts:869` The runner could not check the rights.
- `apps/server/src/commands/devops-cancel.ts:236` Cancelled. The workstation drops it.
- `apps/server/src/commands/agent-test-runs.ts:64` the card has no workstation
- `…/agent-test-runs.ts:275` no answer from the workstation; run it again
- `apps/server/src/commands/phase-followups.ts:269` no workstation with a DevOps engineer is available
- `…/phase-followups.ts:278` no workstation has a DevOps engineer of this organization to deploy
- `apps/server/src/projections/platform-audit.ts:788` … unsigned workstation(s) unlinked (platform audit log)
- `apps/runner/src/checks/post-merge-images.ts:468` compose services are not built by this runner yet: …
- `apps/runner/src/checks/agent-test-run.ts:78` the test service is not available on this workstation: …
- `apps/runner/src/health/role-smoke.ts:256` the runner did not receive the expected report from aom

## Appendix B: lines of the 276 counted as agent-facing or false positive (not people-facing)

- **Agent tool answers, prompts and shift rules** (`aom` replies inside a shift; the card threads show them second-hand):
  - `git/update-branch.ts:198`, `git/architect-git.ts:142`, `git/git.ts:464`, `git/release-docs-prep.ts:751`, `git/verdict-head.ts:47`, `git/merge-repo.ts:121, 226`
  - `direct/office-tools.ts:36`, `direct/tools.ts:44`, `chat/chat.ts:695, 735, 769, 814, 867`
  - `runner.ts:2328, 2357, 5400, 7869`, `box/restore-points.ts:343`, `adapters/claude-policy.ts:1681, 1698`, `adapters/direct-model.ts:296`
  - `adapters/codex.ts:1646, 2283, 2469` (error codes with text), `toolchain/registry.ts:113`, `signing/release-prepare.ts:187`, `shifts/repo-snapshot.ts:638`
  - `shifts/supervisor.ts:3544, 4833, 4923, 5114, 5191, 5220, 5368, 5407, 5469, 5491, 5518, 5627, 7778, 8355, 8504`, `shifts/guard.ts:1028`
  - `runs/manager.ts:624, 2811`, `testing/tester-env.ts:50`, `browser/note.ts:60`, `ci/run-jobs.ts:282, 332`, `aom/aom-cli.ts:875, 2652`
  - `devops/devops-git.ts:96`, `devops/conflict-ff.ts:229`, `devops/broker-origin.ts:356`, `devops/repair/actions/reinstall-packages.ts:273`
  - `attachments/index.ts:148`, `checks/run.ts:1060`, `review/benchmark/run.ts:429`
  - server `ceo/brief.ts:501`, `ceo/actions.ts:957`, `commands/shifts.ts:706, 737, 1995`, `commands/question-flow.ts:362`, `commands/ba-finalize.ts:242`, `commands/conflict-result.ts:31`
- **Card-thread notes the owner may read**, borderline; for the manager to decide: `shifts/supervisor.ts:6241, 6307, 6373, 7370, 7405` ("The runner put back / could not put back / reset …").
- **False positives** (the old word is only a variable name or flag, a log line, internal, or a code token):
  - `commands/provider-account-notices.ts:113–148` and `commands/claude-account-notices.ts:75–162` (`${workstation}` is the computer's name; the text itself already says "computer" or "Guildwise app")
  - `ceo/compensation.ts:308`, `runner-gateway/signed-sweep.ts:193` (log), `simulation/host.ts:250`, `app-api/server.ts:180, 257`, `adapters/harness-box.ts:18` (`runner-managed`)
  - the card's own texts, and GWP-873's texts in `google-sheets.ts:29`, `whatsapp.ts:28`, `schedule-delivery.ts:315`, `webhook-calls.ts:262`
