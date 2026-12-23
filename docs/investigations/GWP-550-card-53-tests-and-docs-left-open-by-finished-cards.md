# GWP-550: tests and docs left open by finished cards

Base: `081e77a82` (origin/development). One repository: GuildwiseHQ.

## The questions

1. Why does the team page reset-time test fail near midnight, and is the product's time formatting wrong?
2. Is the journey-waits "failed call retried" failure a fault in the test or in the product?
3. How should an e2e case replace a stored file document under the maintenance permission, and what step does the mock agent lack?
4. What should the user guide say about Idempotency-Key for webhook create and rotate-secret, and what does the operator-role comment in `write-cards.ts` get wrong?

## Short answers

| # | Answer | Who changes what |
| --- | --- | --- |
| 1 | The test is wrong. The product is right. | Builder: `apps/web/src/test/team-page.test.tsx` only |
| 2 | The test is wrong. The product is right, and the private-target guard is intended. | Tester: `e2e/tests/journey-waits.spec.ts`. Builder: one server unit test (evidence) |
| 3 | The mock DevOps engineer has no `aom maintenance vault-file` step. Add one, driven by a token in the request text. | Builder: `mock-agent.ts` and its unit test. Tester: a new spec, one support helper, one config entry |
| 4 | The exception is real and is already documented in `docs/api/events.md`. The guide should mirror that text. The comment says "always manager", which is wrong. | Builder: `docs/USER-GUIDE.md` and a comment in `write-cards.ts` |

---

## 1. Team page reset time (apps/web)

### Findings

- `team-page.test.tsx:479` builds the reset as `NOW + 1 h`, with `NOW = Date.now()` read from the real clock when the module loads (line 15). It then expects `/Work goes on by itself when it resets at \S+\./`.
- The panel renders `resetsAt(formatUntil(capacity.until, now))`. See `CapacityPanel.tsx:64`. `formatUntil` (`UsageLimitBanner.tsx:5`) is documented and tested (`usage-limit-banner.test.tsx:94`) to return `18:00` when the reset falls today and `Thu 22 Oct 18:00` when it falls on another day.
- **Reproduced.** I ran the test with `TZ=Etc/GMT-10`, which made the local time 23:06. It failed with: received `…when it resets at Thu 24 Dec 00:06.` The reset falls tomorrow, so the label correctly gains the day, and the `\S+` regex cannot match text with spaces.
- **Whole web suite at 23:xx.** With the same TZ, 377 files and 3468 tests ran. Only this one test failed. No other web test depends on the clock in this way.
- **Product verdict.** The formatting is right: a reset tomorrow is labelled with its day, so "today" and "tomorrow" cannot be confused. `words.ts` needs no change.

### Design (builder)

Give the whole file a fixed clock, and make the reset-time case run at three fixed times. Only `Date` is faked. `setTimeout` and promises stay real, so react-query, `waitFor` and `userEvent` behave as they do now. `boardroom.test.tsx:1076` and `discovery.test.tsx:979` already fake `Date` this way.

```ts
// Thu 15 Oct 2026, local time (no DST change near it in Europe or Pacific/Auckland)
const at = (h: number, m: number) => new Date(2026, 9, 15, h, m, 0, 0).getTime();
const NOW = at(12, 0);                       // was Date.now()

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });    // only Date: timers stay real
  vi.setSystemTime(NOW);
  // ...existing setup
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

// replaces 'says it is at the limit, with the reset time'
it.each([
  ['23:59', at(23, 59), 'Fri 16 Oct 00:59'], // the reset falls tomorrow: the day is named
  ['00:00', at(0, 0), '01:00'],
  ['12:00', at(12, 0), '13:00'],
])('says it is at the limit, with the reset time (clock at %s)', async (_l, clock, shown) => {
  vi.setSystemTime(clock);
  hrAgents = fullTeam();
  stations = [station(WS1, 'Olga PC', 'limited', new Date(clock + 3_600_000).toISOString())];
  mount();
  const cap = await screen.findByTestId('team-capacity');
  await waitFor(() => expect(cap).toHaveTextContent('At the limit of your AI plan'));
  expect(cap).toHaveTextContent(`Work goes on by itself when it resets at ${shown}.`);
  expect(await state()).toBe('limited');
});
```

Traps:

- `Team.tsx:36` reads `new Date()` once, when the page mounts (`useNow`). So call `setSystemTime` before `mount()`.
- If any other test in the file hangs on a frozen `Date`, use `{ toFake: ['Date'], shouldAdvanceTime: true }`. The few real seconds a test takes cannot move 23:59 + 1 h across a date boundary.
- Keep the expected strings literal. The label must not be computed by calling `formatUntil` in the test: that would hide a formatting bug.
- Leave `words.ts` and `formatUntil` unchanged.

Evidence for the handoff: run the file and the web suite with `TZ=UTC`, with `TZ=Pacific/Auckland`, and with a `TZ=Etc/GMT-N` chosen so that the real local time is about 23:xx. A fixed clock makes all three pass.

---

## 2. journey-waits "failed call retried": test fault, not product fault

### Evidence

1. **What the test does.** `journey-waits.spec.ts:157-158` starts the receiver on `127.0.0.1:<random port>`. Both outbound cases (lines 602 and 639) call `${receiverUrl}/flaky` and `${receiverUrl}/down`. The case expects the first try to end `pending`, with `attempts 1` and `lastHttpStatus 500` (line 606).
2. **What the runner does.** `JourneyWebhookCaller.send` checks `privateTarget(p.url)` before it fetches anything (`journey-webhook.ts:112`). `127.0.0.1` is loopback, so it is refused unless the workstation owner listed that exact `host:port` (R18-L). The result is `{ ok:false, error:'the address is on this workstation or its private network…', retryable:false }`, with no HTTP status. Nothing reaches the receiver.
3. **What the server does with that.** `applyJourneyWebhookResult` → `recordAttempt` (`apps/server/src/journeys/webhook-calls.ts:198-236`) does not retry a result with `retryable:false` and no status. It records one attempt, finishes the call as failed (`JourneyWebhookCallFinished ok:false attempts:1`) and follows the `failed` handoff. So the test's `attempts===1 && status==='pending'` never becomes true and the wait times out. The spec runs in serial mode, so the "keeps failing" case after it is skipped. That case would fail for the same reason.
4. **History.** The guard came in with `f2a76a56f` (2026-11-21, "Harden Guildwise core for 1.10.0"). That commit updated the runner unit test, which now lists its local server as an owner entry (`apps/runner/test/journey-webhook-call.test.ts:51-52`: "the local test server is a private target: listed by the 'owner' (R18-L)") and adds the case "a loopback, private or link-local target is refused unless the owner listed it, and nothing is sent" (line 138). The e2e spec was never updated.
5. **`retryRefused` is not involved.** It re-enters a step run whose status is `refused`, which means the card for the step could not be created (desk item `journey_step_refused`, swept at `journey-runtime.ts:490`). Outbound webhook calls never touch it. There is also no manual "retry call" for a failed webhook call. A failed call goes along the `failed` handoff, as designed.

**Verdict: the test is wrong.** Refusing an unlisted loopback or private target is the intended SSRF guard. A refusal is a final failure: it is not retried, because the same policy would refuse every retry. The failure is recorded with its reason and the journey goes on along the `failed` handoff. Leave the guard and the server unchanged.

### How the guard can let the test receiver through

The product already has the right way: the owner's private-endpoint allow-list. `PUT /api/workstations/:id/private-endpoints` (`routes/providers.ts:53`) queues the runner command `provider.endpoints.set`. The runner checks every entry again (`127.0.0.1:<port>` is a valid loopback entry, see `parsePrivateEndpoint`) and stores it in `private-endpoints.json`. `JourneyWebhookCaller` reads the list on every call (`runner.ts:1901`). This is a production feature, so no test-only switch is needed and nothing is weakened.

There is one constraint. `provider.endpoints.set` is in `ALWAYS_HELD` (`apps/runner/src/policy/gate.ts:95`), so it waits for the owner's local yes. In e2e that yes is `approveHeld(HOME, holdId)`, which refuses inside an agent session (`assertOwnerTerminal`). So the listed-target cases can only run outside a tester shift, like `storage-vault` and the DevOps specs (`test.skip(IN_AGENT_SESSION, LOCAL_APPROVAL_REASON)`).

### Design: spec change (tester, recorded with `aom e2e-change`)

In `e2e/tests/journey-waits.spec.ts`, after "setup: a paired mock workstation sends outbound calls":

1. **New case, runs everywhere (tester shifts too): "outbound webhook: a private target the owner has not listed is refused at once, recorded as failed with the reason, and follows the failed handoff".**
   - Create `callDef('/private')` and start an instance, then `tick()`.
   - Wait for `calls[0].status === 'failed'`. Expect `attempts === 1`, `lastHttpStatus === null` and `nextAttemptAt === null`.
   - Expect `lastError` to match `/private network/`. `lastError` is in the call row and shown at `InstanceWaitPanel.tsx:196`. If the waits DTO does not expose it, assert the text on the call card instead.
   - Expect `instanceAt(inst, 'manual', 'open')`, and that `received` has no `/private` entry.
   - Then `advance(2 * MIN)` and `tick()`. Expect still `attempts === 1`, `status === 'failed'` and the instance still at `manual`: no automatic retry, and the wait did not crash.
   - UI: the call card shows `failed`, `1 attempt` and the refusal text.
2. **New step, skipped in an agent session: "setup: the owner lists the test receiver as a private endpoint".**
   - `PUT /api/workstations/${workstationId}/private-endpoints` with `{ endpoints: ['127.0.0.1:<receiver port>'] }`, which returns 202.
   - Wait for the open hold: `SELECT hold_id FROM workstation_holds WHERE workstation_id=$1 AND kind='provider.endpoints' AND closed_at IS NULL`. Check the kind string on the first run: it is the `ALWAYS_HELD` value.
   - Run `approveHeld(HOME, holdId)`.
   - Wait until `GET /api/workstations/${workstationId}/providers` returns `privateEndpoints` containing the entry, or until the `runner_commands` row of type `provider.endpoints.set` is `done`.
3. **The two existing outbound cases** ("a failed call is retried…" and "a call that keeps failing…") stay as they are, plus `test.skip(IN_AGENT_SESSION, LOCAL_APPROVAL_REASON)`. They depend on step 2.
4. Update the header comment (lines 12-18) to say that an unlisted private target is refused, and that the retry cases list the receiver as the owner would.

Order matters, because the spec is serial: the refusal case runs **before** the listing step. The receiver's port is the listed one, so the refusal case uses the same port and is refused because nothing is listed yet. That is also the honest production default.

### Builder part (unit evidence for the verdict)

In `apps/server/test/journey-webhook-calls.test.ts`, add one case next to "a 4xx the runner calls final is not retried" (line 131): "a runner refusal (no HTTP status, not retryable: a private target) fails the call after one try, keeps the reason and follows the failed handoff; a later sweep sends nothing". Answer the dispatched call with `{ ok:false, error:'the address is on this workstation or its private network…', retryable:false }` and use the existing helpers of that file. Assert: `attempts 1`, `status failed`, `last_error` holds the reason, `last_http_status` is null, the instance is at the `failed` target, and no new `journey.webhook.call` runner command appears after advancing the clock 2 minutes and sweeping.

`apps/server/test/journey-waits.test.ts` has no webhook-call case and needs no change. The guard's production behaviour is covered by `apps/runner/test/journey-webhook-call.test.ts` "private targets (R18-L)". Run it and do not change it.

---

## 3. E2E: replace a stored file document under the maintenance permission

### Findings

- **The server side is finished and unit-tested (GWP-533).**
  - `maintenanceVaultFileBegin` finds the existing document by its derived file path `<project folder>/docs/files/<slug>.<ext>` (`maintenanceExisting`, `maintenance-documents.ts:178`).
  - `completeMaintenanceFile` stores the new bytes as version N+1 of the **same** document. The earlier bytes stay in `document_file_data`, see lines 282-308.
  - The server unit tests already cover this (`apps/server/test/maintenance-writes.test.ts:308` "a file stored without a fixed path is found at its derived path and replaced", and :356 for the permission switched off).
- **The runner side.** `aom maintenance vault-file --file <path> --project KEY --to docs/<name> [--title]` (`aom-cli.ts:3038`) goes to `supervisor.maintenanceVaultFile` (`supervisor.ts:4577`) and then to `maintenanceVaultFile` (`vault-file.ts`).
  - The grant is checked first. With the permission off, the call is refused and logged in the DevOps log (`action: 'vault.document.write'`, `result: 'refused'`), and nothing is sent.
  - The source file must lie inside the shift's roots, `[worktree, sandbox.scratch]` (`readFiledFile`).
  - The project's vault must be cloned on this computer (`withVault`).
- **What is missing.** The mock DevOps engineer (`devopsMain`, `mock-agent.ts:689`) has no way to call `aom maintenance vault-file`. Every DevOps request ends in `devops-done`, `devops-approval` or a scan.
- **Trap: the working directory.** The mock runtime has no safety box, so a mock DevOps shift runs `outside` after the owner's local yes. Its working directory is then `<sandbox root>/devops/<requestId>` (`supervisor.ts:2420`), which is **not** one of the roots `vault-file` accepts. The mock must write its file under `process.env.AOM_SCRATCH`, which `sandboxEnv` sets (`sandbox.ts:400`), not under `process.cwd()`.
- **Switching the permission on.** It can only be switched on the computer: `guildwise-runner maintenance on <org-id>` (`policy/cli.ts:722`). The server learns it from the runner's report, which `GET /api/org/maintenance` shows. The server checks the reported state again (`workstationMaintenanceOn`).

### Design: mock agent step (builder)

A new token in the DevOps request text, handled in `devopsMain` **after** the `[crash]`/`[hang]`/`[no_report]` handling and the two scan branches, and **before** `[edit_worktree:…]` and the default `needsApproval` branch:

```
[vault_file:<PROJECT KEY>:<to>]      e.g.  "replace the handbook [vault_file:MVF:docs/files/handbook.html]"
```

Behaviour:

1. Parse the token with a small exported pure helper, for example `vaultFileStep(summary): { project: string; to: string } | null`. The pattern is `/\[vault_file:([A-Za-z0-9]{2,10}):([^\]\s]+)\]/`. Export the helper so it can be unit-tested without a shift.
2. Write a fixed, known file at `join(process.env.AOM_SCRATCH ?? process.cwd(), '.guildwise-mock', basename(to))`. Use the extension of `to`: the server refuses a name whose type differs from the path. For `.html`, write `<!doctype html>\n<html><body><h1>Replaced by the DevOps engineer</h1></body></html>\n`. For `.md`, write `# Replaced by the DevOps engineer\n`. For any other type, write a small text body.
3. Run `aom(['maintenance', 'vault-file', '--file', <absolute path>, '--project', project, '--to', to, '--title', <stem of to>])`.
4. Report with `aom(['devops-done', '--summary', \`mock: ${code === 0 ? out : 'maintenance refused: ' + (err || out)}\`.slice(0, 300), '--command', \`aom maintenance vault-file --project ${project} --to ${to}\`])` and emit a `final` line with the same text. A refusal still ends the request as done: the refusal itself is in the DevOps log and in the summary.

Unit test, in `apps/runner/test/` (for example `mock-agent-vault-file.test.ts`, or in `mock-adapter.test.ts`):

- `vaultFileStep` parses `[vault_file:MVF:docs/files/handbook.html]`.
- It returns `null` without the token and for a malformed one.
- If the harness in `mock-adapter.test.ts` can run a DevOps shift cheaply, also assert that the `aom` call is made with those arguments. Otherwise the parser test plus the e2e run are enough.
- Run the existing `mock-adapter.test.ts` to show the other mock flows still work.

### Design: new spec (tester's normal work, outside agent sessions)

`e2e/tests/maintenance-vault-file.spec.ts`. It is standalone and serial. It needs a vault clone, the DevOps grant, the maintenance switch and a local yes for the request, so add `test.skip(IN_AGENT_SESSION, LOCAL_APPROVAL_REASON)` at the top. Model it on `devops.spec.ts:80-168` and `storage-vault.spec.ts`:

1. **Setup.**
   - Own owner (`inviteAndAccept`) and project `MVF` with `vaultFolder: 'projects/mvf'`.
   - A project vault from `makeVault('mvf', …)` registered with `POST /api/vaults` (`kind: 'project'`), then `approveVaultsBeforeStart(HOME, …)`.
   - Pair `HOME = paths.runnerHome('maint-vault-file')`, then `ownerSetupBeforeStart(HOME, { setupDone: true })`.
   - `grantDevops(HOME, { orgId, agentId })` for the auto-hired DevOps engineer, `startRunner({}, HOME)`.
   - Wait until the vault is cloned on the workstation and the engineer runs on `mock`.
2. **File a document.**
   - `POST /api/documents/upload?name=handbook.html&projectId=<id>&kind=file&title=Handbook` with body `<html>first</html>`. An owner upload is stored `approved` with no fixed path.
   - Read `id` and `slug` (from the response or `documents`). Expect `currentVersion 1`.
3. **Without the permission (default off): refused, no new version.**
   - `POST /api/devops/requests { workstationId, summary: 'replace the handbook [vault_file:MVF:docs/files/<slug>.html]' }`, then approve its hold (the `approveHold` pattern of `devops.spec.ts:200`). Wait for the request to be `done`.
   - Expect a DevOps log row (`devops_audit`, `kind='maintenance'`, `maintenance->>'action'='vault.document.write'`, `maintenance->>'result'='refused'`).
   - Expect `documents.current_version` still 1, exactly one `document_file_data` row for the id, and no `document_uploads` row with `purpose='maintenance_file'`.
4. **Switch on, then replace.**
   - Run the new helper `maintenanceSwitch(HOME, 'on', orgId)`. Wait until `GET /api/org/maintenance` reports `on: true` for the workstation.
   - Send the same request with a new summary text: summaries are matched, so add `(second try)`. Approve the hold and wait for `done`.
   - Expect the **same document id** with `currentVersion 2`.
   - `GET /api/documents/:id/versions/1/file` returns `<html>first</html>`: the earlier version is still readable.
   - `GET /api/documents/:id/versions/2/file` (and `/file`) contains `Replaced by the DevOps engineer`.
   - The DevOps log has a row with `result 'queued'`, `fromVersion 1` and `toVersion 2`.
5. Add `afterAll` with `killRunner('SIGTERM', HOME)`.

Changes to existing e2e files (tester, recorded with `aom e2e-change`):

- `e2e/support/runner.ts`: add `maintenanceSwitch(home, on|off, orgId)` modelled on `grantDevops`: `assertOwnerTerminal()`, then `node <runnerBin> maintenance on|off <orgId>`.
- `e2e/playwright.config.ts`: add `{ name: 'maintenance-vault-file', testMatch: 'maintenance-vault-file.spec.ts', dependencies: ['auth'] }`, and exclude it wherever `storage-vault` is excluded (for example under `AOM_E2E_NO_DOCKER=1`).

---

## 4. Docs and the comment

### USER-GUIDE Idempotency-Key

**Verified in code.** `finishIdempotency` (`apps/server/src/api-keys/idempotency.ts:124-147`) never stores a response that carries a secret (`whsec_…` or a key), and it drops the idempotency row instead. `webhooks.create` returns the new signing secret and `webhooks.rotate` returns the new secret (`routes/public-api-events.ts:160-208`). So a repeat with the same key and body runs again: no 422 and no replay.

Rotation moves the current secret to "previous" for 24 hours (`webhooks.ts:216`, `86_400_000`). So the card's text "the earlier new secret stops working" is **not exact**. After a repeated rotate, the secret from the first rotate keeps working for its 24-hour overlap, and the secret before it stops at once. Use the exact wording, consistent with `docs/api/events.md:70-73`.

Append to the paragraph at `docs/USER-GUIDE.md:2233`, after "…it is `409 idempotency_in_progress`.":

> Two writes are not replayed: creating a webhook (`POST /webhooks`) and rotating its secret (`POST /webhooks/{id}/rotate-secret`). Their answer carries a secret, which is never stored, so repeating either with the same key runs it again: a repeated create makes a second webhook, and a repeated rotate makes another new secret (the one from the first rotate keeps working only for its 24-hour overlap). After a timeout, list your webhooks before you create one again.

Then keep the "Errors have one shape:" sentence as it is, after the inserted text, so the JSON block still follows it. `packages/shared/src/release/user-guide.ts` and its tests do not check this paragraph. I found no reference to "Sending requests" or Idempotency in them. Still, run `packages/shared` `user-guide.test.ts`, `guide-path.test.ts`, `role-runtime-docs.test.ts` and `non-code-paths.test.ts`, and the root `pnpm test:guide` (`node --test docs/guide/*.test.mjs`), to show they pass.

### write-cards.ts operator-role comment (comment only)

Line 100 says: "The key's card access is the rule here (the operator's project role is always manager)." That is wrong:

- The operator's project role is **owner** for card access `all` and **manager** for `own`. It is set when the key is created (`projections/api-keys.ts:36-41`).
- The decision here is `keyMayChangeCard` (line 92: `all` may change any card, `own` only cards whose owner is the operator). Then `patchCard(…, { keyMayChange: true })` loads the card through `loadVisibleCard` instead of `loadManageable` (`commands/cards.ts:200-203`). So the operator only needs to see the card, and its project role does not decide.

Replacement for line 100:

```ts
// The key's card access decides (keyMayChangeCard above); with keyMayChange the operator only needs to see the card,
// so its project role (owner for card access 'all', manager for 'own') is not what allows this change.
```

Line 30 ("the key's operator") is correct and stays. Make no other change in the file. `git diff` must show comment lines only.

---

## Files to change

| File | Who | Change |
| --- | --- | --- |
| `apps/web/src/test/team-page.test.tsx` | builder | Fixed clock for the file. The reset-time case runs at 23:59, 00:00 and 12:00 |
| `apps/server/test/journey-webhook-calls.test.ts` | builder | One case: a runner refusal is final, keeps its reason and follows `failed` |
| `apps/runner/src/adapters/mock-agent.ts` | builder | `[vault_file:KEY:to]` DevOps step and the exported `vaultFileStep` parser |
| `apps/runner/test/mock-agent-vault-file.test.ts` (new) or `mock-adapter.test.ts` | builder | Parser test. Existing mock-adapter flows still pass |
| `docs/USER-GUIDE.md` | builder | Idempotency exception paragraph |
| `apps/server/src/routes/public-api/write-cards.ts` | builder | Comment at line 100 only |
| `e2e/tests/journey-waits.spec.ts` | tester (e2e-change) | Refusal case, owner listing step, skip the two listed-target cases in agent sessions |
| `e2e/tests/maintenance-vault-file.spec.ts` (new) | tester | Granted and refused replacement |
| `e2e/support/runner.ts`, `e2e/playwright.config.ts` | tester (e2e-change) | `maintenanceSwitch` helper and project entry |

No product behaviour changes: no change to `journey-webhook.ts`, `journey-runtime.ts`, `webhook-calls.ts`, `words.ts`, `formatUntil` or the idempotency code.

## Risks

- **E2E that needs the owner's local yes cannot run in a tester shift.** Ledger items f3c459b0, 754dbbc7 and b1c13ec4 also record that Chromium is missing and that the sandbox denies loopback there. The new spec and the two listed-target journey cases skip in agent sessions by design. "Passes three times in a row" for them needs a run outside the sandbox: the owner or DevOps on the host. The tester should say this plainly, and run the refusal case and the rest of journey-waits where possible.
- **Frozen `Date` in the team page file.** If a test relies on time moving, use `shouldAdvanceTime: true`, as explained in section 1.
- **The mock step's file location.** It must be under `AOM_SCRATCH`, as explained in section 3. A file in the request folder is refused as outside the shift's folders.
- **GWP-548** touches runner maintenance restore points. It does not touch `mock-agent.ts` or `vault-file.ts`. If it merges first, re-run the mock-adapter tests.

## Acceptance criteria → design

| Criterion | Where it is met |
| --- | --- |
| Web suite passes at 23:59, 00:00 and midday, without the real clock | Section 1: a fixed clock for the whole file, three parametrised times. Check with `TZ=UTC`, `Pacific/Auckland` and `Etc/GMT-N` |
| Handoff states test or product fault, with evidence | Section 2 "Evidence" (test fault). Copy it into the handoff |
| journey-waits passes 3×; the guard still refuses in production | Section 2 spec design. Guard unchanged; `journey-webhook-call.test.ts` "private targets (R18-L)" plus the new server unit test |
| New e2e case: new version of the same document, earlier version readable; refused without the permission, no version added | Section 3 spec, steps 3-4 |
| The mock agent has the step; existing mock flows work | Section 3 mock step and unit test; `mock-adapter.test.ts` re-run |
| USER-GUIDE names the create and rotate exception; guide checks pass | Section 4 text, guide tests listed |
| Operator comment matches the code; no behaviour change | Section 4 replacement comment |
| Typecheck, lint, unit tests of shared, runner, server and web | Builder runs `pnpm typecheck`, `pnpm lint` and each package's unit suite (no integration suites) |
| Other e2e and unit suites keep passing | Only the files above change; the tester runs the e2e suite where it can and names the skipped specs |
| Backlog items released with this card | No second card; the four items map to sections 1-4 and the GWP-497/505 follow-ups to the last two rows |
