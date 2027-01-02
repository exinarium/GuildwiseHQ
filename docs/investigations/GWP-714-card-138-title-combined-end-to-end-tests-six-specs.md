# Combined end-to-end suite: six specs fail on development (A11, B1, C13, D11, D3, E6)

Base: `1b4f44b10` (origin `development`). The combined suite was not run for this report (it cannot run in a shift). Each
verdict comes from reading the product code, its history and the existing unit/server tests that pin the behaviour.

## Question

Six scenarios of `pnpm -C e2e combined` fail on development (seen at d71658c1f and 333feeda5), and 14 tests after them never
run. For each one: is the test or the product wrong, which commit changed the behaviour, and what has to change?

## Summary of verdicts

| Spec | Verdict | Commit that changed the behaviour | Change |
|---|---|---|---|
| A11 `a-real-box.spec.ts:189` | Test harness out of date | `bc6a9a6f8` (2026-12-22) inlined `aom-cli.ts` into runner code; `8591ce5e8` (2026-12-22) fixed the product bundle with the build flag `__AOM_CLI_ENTRY__` | `e2e/combined/support/host.ts` `bundledHost()`: add `define: { __AOM_CLI_ENTRY__: 'false' }` to its esbuild call |
| B1 `b-approvals.spec.ts:77` | Test out of date | `ca80d6e57` (2026-12-02) held DevOps shifts are reported in `hello.heldShifts` and kept on reconnect; a held shift takes no slot and is never sent again | B1 asserts that after 10 minutes the request is still ONE shift, ONE hold naming that shift, not re-sent |
| C13 `c-authority.spec.ts:204` | Test out of date | `c7b1e734c` (2026-12-02) a setup re-run keeps the sealed Docker choice and its recorded shared-daemon acceptance, so it no longer asks for the record step | expect the root step `docker shared --docker-socket <sock> --accept-shared-daemon`; keep running `policy record-shared-docker` (already recorded) and check `acceptedAt` survived |
| D11 `d-patch.spec.ts:207` | Test out of date (product right) | `622c0ef4e` (2026-12-02, A24) a held item is a `workstation_hold` Desk item addressed to the owner, no longer a `workstation_local_step` notice; it cannot be dismissed (409 `decided_on_workstation`) | D11 waits for the `workstation_hold` item, Dismiss gets 409, hold unchanged, local yes runs it, the item closes by itself |
| D3 `d-quiet.spec.ts:119` | Test out of date (`cancelled` is the intended contract) | `51c58eb43` (2026-12-02) a local No (`shift.rejected {cancelled, refusedLocally}`) gives "the same state as a web cancel": `cancelled`, `cancel_source='workstation'` | expect `cancelled` (and `cancel_source`), keep the no-second-try checks; same fix in B2 and every `deny → waitRequest(TERMINAL)` |
| E6 `e-live.spec.ts:106` | Test out of date | `9bdba9b83` (2026-12-17, GWP-249) `localhost:<port>` answers on purpose: WebAuthn needs a host name, so the approval passkey routes answer on `localhost` alone | send a foreign host (421); check on `localhost` what answers without a session (sign-in + passkey routes) and that the passkey routes are 421 on `127.0.0.1` |

No product bug was found. The only product-side changes are the out-of-date security comment in
`apps/runner/src/window/server.ts` and two server tests that pin the behaviour the card asks about (D11, D3).

## Findings per spec

### A11: the bundled host prints `usage: aom…`

- `host.ts` `bundledHost()` bundles `e2e/combined/support/scripted-runner-host.ts` with esbuild into one `host.mjs`.
- `bc6a9a6f8` ("The CEO on every runtime … the direct-model aom tool") made `apps/runner/src/direct/tools.ts` import
  `runAom` from `src/aom/aom-cli.ts`, so the runner's own code graph (reached by the host through `RunnerHost`) now holds
  `aom-cli.ts`. That module ends with an entry check `import.meta.url === pathToFileURL(realpathSync(process.argv[1]))`.
  In a single-file bundle `import.meta.url` is the bundle itself, so the check is true and the bundle starts as the `aom`
  CLI (no verb: the usage line).
- `8591ce5e8` fixed this for the shipped runner: `tsup.config.ts` defines `__AOM_CLI_ENTRY__: 'false'` for the runner
  bundle, and `aom-cli.ts:4180` skips the check when the flag is `false` (test `apps/runner/test/aom-cli-inlined.test.ts`).
  The harness's own esbuild call was not given the flag.
- Verdict: harness out of date. The product bundle is right; no change in `apps/runner/src/delivery/bundle.ts`.

Change (`e2e/combined/support/host.ts`, the `esbuild.buildSync` options, about line 97):

```ts
    // the runner code inlines src/aom/aom-cli.ts (the direct-model aom tool): its entry check must not start the CLI
    // here, exactly as in the runner's own bundle (tsup.config.ts)
    define: { __AOM_CLI_ENTRY__: 'false' },
```

### B1: the held request is not sent again after 10 minutes

- The test (written 2026-11-24, `c789cfe2e`) expected that after a 10-minute jump of the server clock "a shift nobody
  started is released and the request is sent again", and that the one hold is then updated rather than doubled (UAT
  finding 3).
- The re-send came from the reconnect path: the clock jump makes the reaper see the runner as stale; on the reconnect
  `reconcileDevops` ended every open DevOps shift the runner did not list as running (`lost`) and the request was queued
  again. A held shift is not running, so it was ended and re-sent.
- `ca80d6e57` ("A DevOps request held on the workstation no longer blocks unrelated requests") added
  `shifts.local_hold_at`, `hello.heldShifts` (runner `approvals.heldShiftIds()`, `runner.ts:3687`) and
  `reconcileDevops(conn, known ∪ helloHeldShiftIds)` (`handlers.ts:1655`). A held shift now survives a reconnect, takes
  no slot (`devopsLane`, `heldLocally`), and nothing on the server ends it on a timer. It waits for the local yes (the
  runner's held item expires after 24 h, `HELD_TTL_MS`, and the reaper closes the hold with it).
- Verdict: test out of date. Today nothing re-sends a held request, which is a stronger form of "the hold is not
  doubled".

New B1 body (keep the title's purpose: ONE local hold that time passing does not double):

1. Send the install request, wait for one hold, record `first = shiftsOfRequest(installReq)[0]` and that the hold names
   it (unchanged).
2. `advanceClock(10 * 60_000)`.
3. Sentinel to prove the dispatcher ran after the jump (the same technique the next B1 test uses): send an unrelated
   request (`'check memory'`). It passes the held one (ca80d6e57), so wait until `waiting` has 2 items.
4. Assert: `shiftsOfRequest(installReq)` is still exactly `[first]`. That shift is not ended and has
   `local_hold_at IS NOT NULL`. Exactly one waiting item names `first` (filter by `detail.includes(first)`), and the
   install request is still `running`. `deskItemsOpenAbout('install the toy tools [scn:switchblock]')` is `<= 1` (kept).
5. Deny the sentinel's hold and wait for it to end (`cancelled`, see D3), then wait until `waiting` is back to 1. The
   next B1 test expects one held item.

### C13: setup no longer prints `policy record-shared-docker`

- `apps/runner/src/setup/setup.ts:616`: the record line is printed only when
  `written.docker === 'shared' && !(keep && written.sharedDocker)`. `keep` (line 351) is a re-run that does not ask for a
  different Docker choice. C13 runs setup again with the same shared socket over a sealed policy that already holds
  `sharedDocker` for it, so `keep` is true. The sealed `docker`, `dockerHost` and `sharedDocker` (with `acceptedAt`) stay
  untouched, and the root step comes from `dockerAdminArgs` (`docker-env.ts:165`):
  `guildwise-admin … docker shared --docker-socket <sock> --accept-shared-daemon`.
- Commit: `c7b1e734c` ("Keep the workstation's Docker choice on setup re-runs and policy changes"), tested by
  `apps/runner/test/docker-choice-keep.test.ts`.
- Verdict: test out of date.

Change at `c-authority.spec.ts:242`:

```ts
    // a re-run with the same shared socket keeps the sealed choice and its recorded acceptance (c7b1e734c): it only
    // repeats the root step, and asks for no record step
    expect(setup.out).toContain(`docker shared --docker-socket ${sock} --accept-shared-daemon`);
    expect(setup.out).not.toContain('policy record-shared-docker');
```

Keep the explicit `policy record-shared-docker` call and its "already recorded" check (lines 244-246). After the restart,
also assert that the acceptance survived the re-run: `expect(after.out).toContain('"acceptedAt": "2026-11-26T08:00:00.000Z"')`.
Check the exact JSON spacing against `runnerCli(h, ['policy'])` output, the same way the `"socket"` line is matched.

### D11: no `workstation_local_step` Desk notice for a held request

- Before `622c0ef4e`, `RunnerHandlers.syncLocalSteps` turned every held item with a command into a
  `workstation_local_step` notice keyed `local_step:<ws>:held:<id>`. D11 was written against that.
- `622c0ef4e` ("Show workstation approval holds on the Desk, nav badge, workstation rows, card page, push and daily
  report", A24) removed held items from `syncLocalSteps` on purpose. Each held item is now ONE `workstation_hold` Desk item
  (`commands/workstation-holds.ts` `syncWorkstationHolds`): `kind: 'alert'`, pinned, addressed to the workstation's
  owner, `data.key = hold:<ws>:<holdId>`, `data.holdId`, and linked to the DevOps request (`workstation_holds.devops_request_id`).
  Such an item cannot be dismissed or answered (`commands/desk.ts:146` and `:545`, 409 `decided_on_workstation`). It
  closes by itself when the runner stops reporting the hold.
- The intent is pinned by server tests: `gate-fixes-5-local-step-deny.test.ts` ("A24: a held item is no local-step
  notice any more"), `workstation-holds.test.ts` ("a new hold gets one … item addressed to the owner", "the Desk offers no
  way to resolve, dismiss or answer a hold").
- The owner does learn on the Desk that something waits on the computer, through `workstation_hold`, which is the
  dedicated, richer item (push, nav badge, card page). The card's wish for a `workstation_local_step` notice would
  re-create the double Desk item A24 removed.
- Verdict: test out of date; product right. Requirement 3 allowed for this ("unless the investigation shows
  otherwise"). Acceptance criterion D11 is met in substance with `workstation_hold` instead of `workstation_local_step`
  (see "Deviations").

New D11 (same purpose: an action on the Desk item never changes the local hold, and a local yes runs it):

1. `setBoxState(host, 'none')`, send the request, wait for one hold (`id`, `version`) (unchanged).
2. Wait for the Desk item: `deskItems('workstation_hold')` filtered on `status === 'open' && x.data.holdId === id`
   (or `String(x.data.key).endsWith(\`:${id}\`)`), exactly one.
3. Also assert there is no `workstation_local_step` item for it (no second Desk item).
4. `POST /api/desk/<item>/dismiss` returns 409 and the body contains `decided_on_workstation`.
5. After the 10 s wait: the hold is exactly `[[id, version]]`, the raw held file is `held`, the request is not
   `failed`, and the `workstation_hold` item is still open, exactly one (it is not doubled by the re-reports).
6. `page.approve(id)` → request `done` (unchanged). Then wait until the `workstation_hold` item is no longer open
   (closed by itself once the hold is gone).

### D3: a local No leaves the request `cancelled`, the test expects `failed`

- `51c58eb43` ("Cancel and retry a DevOps request …") added to `applyShiftRejected` (`commands/shifts.ts:1859`): "The
  person at the computer denied a held DevOps request: the same state as a web cancel". It calls `cancelDevopsRequestIn`
  with source `workstation`, so the status is `cancelled`, `cancel_source = 'workstation'` and `cancelled_by_name` is set.
  The held shift ends with outcome `stopped` (`devops-cancel.ts`, ShiftEnded in `cancelDevopsRequestIn`). The request's
  Desk items close, and the owner may Retry it by hand (a new attempt; nothing approved).
- Pinned by `apps/server/test/devops-cancel.test.ts` "the terminal deny". On the runner side, `devops-no-loop.test.ts`
  ("a local no … so the server ends the request"; "Rework 2: a new shift of a request refused here is refused at once").
- No second try: the dispatcher only takes `status = 'queued'` (`dispatcher/devops.ts` `devopsPass`), and `cancelled`
  is final unless a person presses Retry. Nothing re-queues a cancelled request.
- Verdict: test out of date; `cancelled` is the intended contract. Reason: a local No is a decision by the owner, the
  same as Cancel on the website. `failed` means the work went wrong and offers different Desk wording and follow-up.
  No change to `packages/shared` events.
- The same out-of-date expectation sits in specs that run after the failures and so were never reached:
  - `b-approvals.spec.ts` B2 (lines ~174-176 and ~191): expects `failed` and shift outcome `rejected`. Now `cancelled`
    and `stopped`.
  - Every `page.deny(...)` followed by `waitRequest(x, 'refused', TERMINAL)` with `TERMINAL = done|failed`:
    `b-approvals.spec.ts:141`, `:193`; `d-quiet.spec.ts:160`; `d-patch.spec.ts:294`. These would time out.
  - `flow.ts` `waitRequest` only waits for the DevOps shifts to end when the status is `done`/`failed`. Include
    `cancelled`, so the next scenario does not start under a shift still ending.

Change: in `b-approvals`, `d-patch` and `d-quiet`, let `TERMINAL` accept `cancelled`
(`s === 'done' || s === 'failed' || s === 'cancelled'`). Successful paths still assert `.toBe('done')` explicitly. In D3:

```ts
  // a local No ends the request the way a Cancel on the website does (51c58eb43): cancelled, by the workstation
  expect((await waitRequest(req, 'refused', (x) => TERMINAL(x?.status), 60_000))?.status).toBe('cancelled');
  expect((await q<{ cancel_source: string }>(`SELECT cancel_source FROM devops_requests WHERE id=$1`, [req]))[0]?.cancel_source).toBe('workstation');
```

Keep the rest of D3 (clock jump, sentinel, shift count unchanged). B2 gets the same change, plus outcome `stopped` and
the later `status` check `cancelled`.

### E6: `localhost:<port>` gets 200, the test expects 421

- `9bdba9b83` ("Approval passkey for the local Approvals page … localhost sign-in", GWP-249) made the Host check accept
  `127.0.0.1:<port>` and `localhost:<port>` (`window/server.ts:371-376`). WebAuthn takes no IP address as relying party
  id, so the approval passkey routes `/api/passkey/*` answer on `localhost:<port>` alone (`:453-456`, 421 on
  `127.0.0.1`). Non-GET requests need `Origin: http://<the Host used>`. Pinned by
  `apps/runner/test/window-server.test.ts:177` and `window-passkey.test.ts:295`.
- On `localhost`, the session routes (`/api/state`, `/api/change`) answer with a valid session, exactly as on
  `127.0.0.1`. That is required: a passkey sign-in happens on `localhost` and that page then reads `/api/state` and
  sends `held.deny` through `/api/change` there. So "on localhost only the sign-in and passkey routes answer" holds
  **without a session**: the sign-in page and its calls (`/`, `/api/hello`, `/api/challenge`, `/api/session`,
  `/api/pair`) and the passkey routes answer, and everything else is 401. Refusing the session routes on `localhost`
  would break the approval passkey flow. That would be a product regression, not a fix.
- Verdict: test out of date.

New checks in E6 (replace the `localhost` rebind block at lines 155-171; keep the form-post and pairing checks):

```ts
  const raw = (hostHeader: string, path: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) =>
    new Promise<number>((resolve, reject) => {
      const r = httpRequest(
        { host: '127.0.0.1', port: host.approvalsPort, path, method: init.method ?? 'GET',
          headers: { host: hostHeader, ...(init.headers ?? {}) } },
        (res) => { res.resume(); resolve(res.statusCode ?? 0); },
      );
      r.once('error', reject);
      r.end(init.body);
    });
  const port = host.approvalsPort;
  // a foreign host name (DNS rebinding), and the right names on another port, are refused
  for (const h of [`rebind.example:${port}`, `127.0.0.1.nip.io:${port}`, `localhost:${port + 1}`])
    expect(await raw(h, '/api/hello'), h).toBe(421);
  // localhost is allowed on purpose (the approval passkey: WebAuthn needs a host name). Without a session only the
  // sign-in page and calls and the passkey routes answer there; the rest of the page is refused
  const lh = `localhost:${port}`;
  expect(await raw(lh, '/api/hello')).toBe(200);
  expect(await raw(lh, '/api/state')).toBe(401);
  const json = (h: string) => ({ method: 'POST', body: '{}', headers: { origin: `http://${h}`, 'content-type': 'application/json' } });
  expect(await raw(lh, '/api/change', json(lh))).toBe(401);
  expect(await raw(lh, '/api/passkey/session-challenge', json(lh))).toBe(200);
  // the passkey routes answer on localhost alone
  expect(await raw(`127.0.0.1:${port}`, '/api/passkey/session-challenge', json(`127.0.0.1:${port}`))).toBe(421);
```

(`127.0.0.1.nip.io` never resolves here: the raw request goes to 127.0.0.1 and only the Host header carries the name.)

### Comment at `apps/runner/src/window/server.ts:67`

The security contract says "Host exactly `127.0.0.1:<port>` (421 otherwise, `localhost` too)" and "Origin
`http://127.0.0.1:<port>`". Both are wrong since `9bdba9b83`. Replace lines 67-68 with:

```ts
 * - Every request: Host exactly `127.0.0.1:<port>` or `localhost:<port>` (421 otherwise). `localhost` is for the approval
 *   passkey (WebAuthn takes no IP address as relying party id): the `/api/passkey/*` routes answer there alone (421 on
 *   `127.0.0.1`). Non-GET: Origin `http://<that Host>`, Sec-Fetch-Site same-origin when sent, Content-Type
 *   application/json (403 otherwise).
```

Comment only: no behaviour change, so no new runner test (the behaviour is pinned by `window-server.test.ts:177` and
`window-passkey.test.ts:295`).

## Design: who changes what

### Builder (product side; no file under `e2e/**`)

1. `apps/runner/src/window/server.ts`: the comment above (lines 66-68).
2. Server test, D3 "no second try": in `apps/server/test/devops-cancel.test.ts`, `describe('the terminal deny')`, add a
   case after the existing one. Local deny (`r.rejected(shift, 'internal', { refusedLocally: true, cancelled: true,
   requestId })`) → `cancelled`. Then advance the test clock by 10 minutes and trigger the dispatcher (use the pattern the
   file and `devops-queue.test.ts` already use). Assert that no new DevOps `shift.start` reached the fake runner for that
   request after the deny, the request is still `cancelled` with the same `attempt`, and it has exactly one shift.
3. Server test, D11: in `apps/server/test/workstation-holds.test.ts` (or `devops-cancel.test.ts`, whichever has the
   DevOps request setup at hand), add a case. A DevOps request whose shift is held (`approvals.held` with an item of kind
   `devops.request` and `shiftId` = the request's shift) gives exactly one open `workstation_hold` Desk item, addressed to
   the owner. Its `workstation_holds.devops_request_id` is the request, and there is no `workstation_local_step` item for
   it. `devops-cancel.test.ts:135-186` already does this for a grouped hold; reuse its setup.
4. Run: `pnpm -C apps/server typecheck`, lint, and the two server test files. `pnpm -C apps/runner typecheck` and lint
   (comment only).

### Tester (`e2e/**`, recorded with `aom e2e-change`)

- `e2e/combined/support/host.ts`: A11 `define`.
- `e2e/combined/support/flow.ts`: `waitRequest` also waits for the shifts to end on `cancelled`.
- `e2e/combined/specs/b-approvals.spec.ts`: B1 (held, not re-sent), B2 and the sentinels (`cancelled`, `stopped`),
  `TERMINAL`.
- `e2e/combined/specs/c-authority.spec.ts`: C13 expected setup line, `acceptedAt` kept.
- `e2e/combined/specs/d-patch.spec.ts`: D11 on `workstation_hold`, `TERMINAL` for D12's deny.
- `e2e/combined/specs/d-quiet.spec.ts`: D3 `cancelled` + `cancel_source`, `TERMINAL`.
- `e2e/combined/specs/e-live.spec.ts`: E6 host checks.
- Then `pnpm -C e2e typecheck` and the e2e lint.

`a-real-box.spec.ts` itself needs no change (A11 is fixed in `host.ts`).

## Acceptance criteria mapping

| Criterion | Where it is met |
|---|---|
| One result per spec with verdict, commit and change | The verdict table and the per-spec sections above; posted on the card. |
| Out-of-date specs assert today's behaviour, no assertion just deleted | B1 (re-send → "not re-sent, still one hold"), C13 (record line → root step + record still run + `acceptedAt`), D11 (local_step → workstation_hold, Dismiss → 409), D3/B2 (`failed` → `cancelled` + `cancel_source`), E6 (localhost 421 → foreign hosts 421 + localhost scope). Every replaced assertion has a current equivalent. |
| E6 foreign host 421; localhost limited | E6 block above. "Only sign-in and passkey routes" holds without a session (see Deviations). |
| D11 Desk notice for a held DevOps request + server test | `workstation_hold` (not `workstation_local_step`, see Deviations); builder item 3. |
| D3 terminal, not dispatched again, test | `cancelled` (documented intended state, 51c58eb43); builder item 2. |
| Comment at server.ts:67 | Builder item 1. |
| Typecheck/lint e2e; typecheck/lint/unit for changed apps | Tester runs e2e typecheck/lint; builder runs server and runner checks. |
| Full combined suite on devbox (follow-up) | After merge, outside a shift. Also note E7 (reported failing on its own); file a bug if it still fails. |

## Deviations from the card's wording (for the Design gate)

1. **D11**: the card expects a `workstation_local_step` notice. Since A24 (`622c0ef4e`) the intended Desk item for a held
   request is `workstation_hold`, which server tests pin. Raising a local-step notice as well would bring back the double
   Desk item A24 removed. No product change; the test and a new server test use `workstation_hold`.
2. **D3**: the final state is `cancelled` (the intended contract), not `failed`. Reason recorded above. Requirement 3
   allows this.
3. **E6**: "on localhost only the sign-in and passkey routes answer" is true for requests **without a session**. With a
   valid session the page routes answer on `localhost` as on `127.0.0.1`, because the approval passkey sign-in lives on
   `localhost` and its page needs `/api/state` and `/api/change`. Restricting them would break the passkey flow, so the
   product is not changed.

## Risks

- B1's new assertions depend on the sentinel being dispatched past the held request (`BEHIND_LOCAL_HOLD_SQL` lets an
  unrelated request pass). The sentinel must have no card and no `job_ref`; a plain `sendDevopsRequest` has neither.
- B2's shift outcome `stopped` is read from `cancelDevopsRequestIn`. If the runner's own `shift.ended` for that shift
  landed first, the outcome could differ. Check it on the devbox run; if it varies, assert "ended, not re-sent" instead
  of the exact outcome.
- The combined suite can only be verified on devbox outside a shift, so the e2e edits are checked by typecheck and lint
  in the shift. Specs after the six (the 14 that never ran) may hold further out-of-date expectations. The `deny →
  TERMINAL` ones are listed above; anything else shows up in the follow-up run.
- Overlap: GWP-715 changes `applyShiftRejected` (stop after rejection). This card changes no product code there; the D3
  server test only reads its result. If GWP-715 lands first, run the new test against it.
