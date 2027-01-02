# Combined end-to-end tests: the last five failing specs (B1, D12, D7, D14, A11)

## Question

After the previous round of combined-suite repairs, `pnpm -C e2e combined` (devbox, outside a shift, at `faa088c51`) gave
45 passed, 5 failed and 8 not run. Every cause is in the tests. This design says what to change for each one. Only the
test code under `e2e/combined/**` changes: nothing under `apps/*/src` or `packages/*/src`. No assertion may be removed
or made looser.

## Findings and design, per failure

### 1. B1 (blocks B2, B3): `waitRequest` waits for a held shift that never ends

`e2e/combined/support/flow.ts:177-187`: after a request reaches done/failed/cancelled, `waitRequest` waits until
`count(shifts WHERE kind='devops' AND status<>'ended' AND workstation_id=…) = 0`. B1 holds the install shift for a local
yes on purpose (`shifts.local_hold_at` set; migration `3029_shift_local_hold.sql`; the server reads it the same way in
`apps/server/src/dispatcher/devops.ts:84`), so the count never reaches 0.

Change: add `AND local_hold_at IS NULL` to that query only. A shift that is not held is counted exactly as before, so all
12 specs and `support/host.ts` keep their current wait. Update the comment above the query: a shift held for a local
yes runs nothing, so it cannot sweep the next scenario into itself.

### 2. D12: `TERMINAL` lacks `cancelled`

| File | Line | Today | Change |
|---|---|---|---|
| `e2e/combined/specs/d-patch.spec.ts` | 35 | `done \|\| failed` | add `\|\| s === 'cancelled'` |
| `e2e/combined/specs/a-devops.spec.ts` | 67 | `done \|\| failed` (same gap) | same |
| `e2e/combined/specs/c-authority.spec.ts` | 37 | `done \|\| failed` (same gap) | same |

`b-approvals.spec.ts` and `d-quiet.spec.ts:38` already have it. This is the same contract the earlier round adopted
(a local No ends a request as `cancelled`, `51c58eb43`). It does not loosen anything: every call site that expects `done`
still has `.toBe('done')` after the wait, so a cancelled request now fails at once with a clear diff instead of timing
out. The builder should look at each call site that has no status check after it (a-devops 189, 236, 269, 323, 361;
c-authority 91, 124, 146) and confirm the next assertions still check the result. Do not add or remove any assertion there.
Report on the card: the gap was found in all three files and fixed in all three.

### 3. D7 (blocks D2): the d-quiet project has nothing for a yes to approve

Why it fails: since `326b7f3e7`, `holdEnvPlanned` (`apps/runner/src/runner.ts:5132-5193`) runs an `env.ensure` without
a hold when `envPlanHold(...).nothingToApprove`: the plan was made, `plan.actions` is empty, no folder, setup done
(`apps/runner/src/policy/env-plan.ts:130-136`). The d-quiet repository holds only `README.md`, so the plan is empty and
nothing asks. This is the intended product behaviour (GWP-667), not a fault.

What the fixture must need. Both halves of D7 have to prove something:
- *Without the tick:* the gate holds (`gateEnvEnsure`, `gate.ts:363-396`: installs on means wider access), and the plan
  must have at least one action, so `nothingToApprove` is false.
- *With the tick:* `gate.ts:394` lets only **checksum-verified tool downloads** run (`run, toolsOnly`). A dependency
  step, or a tool without a checksum, is deferred and held again (`heldEnvEnsure`). So **a dependency install cannot be
  the fixture**: the second half would ask, by design. The need must be a checksum-verified tool download only, with no
  dependency step.

Options compared:

| Need | Without tick | With tick | Network | Verdict |
|---|---|---|---|---|
| Dependency install (package.json + lock) | held | **held again** (deps never under the tick) | registry | no |
| Node/Go/Python/Ruby/PHP/Rust/.NET/Maven project | held | **held** (each stack adds a deps step when installs are on, `ensure.ts:362-379`) | release metadata | no |
| Gradle wrapper → JDK only | held | runs | adoptium.net metadata (`fetchText`) | works only with a stubbed installer in the test host |
| **Playwright suite → Playwright's Chromium** | held | runs | **none**: url and sha256 are pinned in code (`toolchain/pins.ts`, `playwrightChromiumUserInstall`) | **chosen** |

Playwright's Chromium is the one tool that is detected without a runtime stack (no root `package.json`, so no Node stack
and no `npm install` step), has no dependency step (`stacks.ts:322-328`) and is planned fully offline.

The tool manager matters here. Every current runner reports `tool-manager:1` (`runner.ts:3816`), so the server sends the
org's `toolPolicy` with `env.ensure` (`apps/server/src/commands/workstation-setup.ts:412-415`). Then:
- in planning, the Chromium `tool.install` moves to "runs without your yes (the tool manager installs it or asks on the
  Desk)" (`env-plan.ts:71-74`). The held actions are empty, but `plan.actions` is not, so `nothingToApprove` stays false
  and the hold stands: **one yes** without the tick;
- in every real run (and even with installs off, `ensure.ts:1230-1266`) the manager decides. On this Strict computer
  (no `trustProfile`, `toolLevel()` = strict) an off-list tool (`playwright-chromium` is not in `TRUSTED_TOOLS`) would
  **ask**: a `tool.request` on the Desk plus a local `tool.approve` hold (`runner.ts:4539-4560`). That extra local item
  would break D1 ("nothing ever waits") if the files existed from D1. It would also break D2 (`waiting.length === 1`).

Design for D7:
1. Do **not** change the D1 seed (`makeRemote('d-quiet', { 'README.md': … })`). The clone's own prepare would then meet the
   tool and raise a `tool.approve` hold in D1.
2. At the start of D7, before `base` is read:
   a. Set the organization's tool policy to **Never install**: `PUT /api/tools/policy` `{ policy: 'never' }` as the owner
      (route `apps/server/src/routes/tools.ts:18`; expect < 300). With `never` the manager refuses with no Desk item and
      no local hold (`manager.ts:69`, `ensure.ts:1246-1252`), so the only local question left is the `env.ensure` hold
      under test. Add a comment that this isolates the row-8 gate from the tool manager's own questions. Do not set it
      back afterwards: D2 runs after D7, and any later prepare must not raise a `tool.approve` item.
   b. Give the project a Playwright suite pinned to a version the runner pins. Push it with `pushToMain` (or two calls):
      `playwright.config.ts` (any minimal content) and a `pnpm-lock.yaml` naming `'@playwright/test@1.65.0'` (the pinned
      version key is `1.65` → revision 1254 in `PLAYWRIGHT_CHROMIUM.versions`; read `pins.ts` and use a version that is
      listed for `linux-x64`). Then bring the runner's clone up to date:
      `git(remote.clone, 'pull', '-q', '--ff-only', 'origin', 'main')`. Detection reads the clone's files and nothing
      fetches before `env.ensure`.
3. Half one, as today: Install on (passkey), then an environment check, then wait for the `env.ensure` hold, approve it,
   then wait until `prepared() >= base + 1`. The approved run ends with the tool "Not installed: … Never install". That
   still writes an `EnvironmentPrepared` (`workstation-setup.ts:463-500` appends it for every result).
4. Half two, as today: tick row 8, Docker on, a second check, wait until `prepared() >= base + 2` with no `env.ensure`
   asking. The tool is still missing, so the second plan still holds a download, and without the tick the gate would
   hold it. The tick is what keeps it quiet. No repository change is needed between the halves.

**An extra assertion in D7 is out of date (found while designing).** `d-quiet.spec.ts:382`
`expect(mine?.summary).toMatch(/with installs/)` cannot pass on today's runner. Since `9c1259181` (grouped approvals,
2026-12-02) the held summary is `groupSummary(...)` (`held-groups.ts:112-164`). With the tool under the manager it reads
`Set up d-quiet: check the environment (nothing to install); runs without your yes: N steps`. The old text
`prepare … with installs` is now only the gate's `base.summary`, which is not shown. D7 never got this far after that
change, so the failure stayed hidden. Replace it with assertions that keep the intent ("this is the prepare with
installs on, and it covers the download"), and make them stricter rather than looser:
```ts
expect(mine?.detail, 'the held prepare has installs on').toMatch(/installs\s+yes/i);
expect(mine?.detail, 'the held prepare covers the Chromium download').toMatch(/Chromium/);
```
(`base.detail` is appended to the held detail, `env-plan.ts:126`. `line('installs', 'yes')` matches as in D3's
`/installs\s+yes/i`.) Report this on the card as an out-of-date assertion, with its cause.

Observation for the owner, not a fault: on a runner with the tool manager (all current ones), the row-8 tick only
decides whether the `env.ensure` itself waits for a local yes. The download is then always the tool manager's call: the
org policy and the computer level. On a Strict computer an off-list tool still asks, on the Desk and locally. That is
consistent with the code comments, but row 8 may read as "tool downloads never ask". If the owner wants otherwise, it
is a product card, not part of this one.

If D7 still fails on devbox because no `env.ensure` hold appears (the plan has no Chromium action), report it as a
possible product fault with the runner log lines `env.ensure <project>: nothing to approve` and the held detail. Do not
change product code.

### 4. D14: the intake is filed while the runner is reconnecting

`d-hands-off-repair.spec.ts:58-91` `fileAndBreak` posts `/api/intakes` at once. D13's operator passes advance the test
clock. The server then closes the runner's socket (4408), and the intake is refused `409 ba_offline`
(`apps/server/src/commands/intake.ts:184-187`, from `runners.isOnline(workstation_id)`, the live socket). The runner
reconnects with backoff of at most 30 s (`DEFAULT_BACKOFF` in `apps/runner/src/connection/client.ts:24`).

Change in `fileAndBreak`, before the POST:
1. `waitFor('the workstation is connected again', …SELECT connected FROM workstations WHERE id=$1 [host.workstationId]…,
   r => r[0]?.connected === true, 60_000)`. This is the same query and budget as `launch()` in `support/host.ts:241-249`.
   Better: export a small `waitConnected(h: Host, ms = 60_000)` from `host.ts` and use it in `launch()` too, with no
   change in behaviour.
2. The `connected` column follows the `WorkstationConnected`/`Disconnected` events. Right after the clock jump it can
   still say `true` before the close is recorded, so step 1 alone can pass too early. So also send the POST through a
   bounded `waitFor` (60 000 ms): post, and retry only while the answer is `409` with `ba_offline` in the body. Any other
   status ends the wait and fails the existing `expect(res.status(), …).toBeLessThan(300)` as today. On timeout the
   message must say "the BA's workstation did not come back online after the clock jump". A refused intake writes no
   event, so `introSeq` (read after the successful POST) and AC4 are unchanged.

### 5. A11 (a) and (b): `settings.json` is read after the session removed it

`a-real-box.spec.ts:316-329` reads `<agentDir>/config/<level>/<requestId>/settings.json` after the request is done. Since
`ae6a0fabc` the Claude Code adapter removes that file when the session ends.

Change: capture the file while the session runs, through the spec's own fake model API. Both the stand-in and the real
Claude Code send their model requests to it while the session is alive, and the session waits for each answer.
- `e2e/combined/support/fake-model-api.ts`: add an optional `onRequest?(body: Record<string, unknown>): void` to
  `FakeApiScript`. Call it synchronously in the request handler right after `bodies.push(body)` and before anything is
  answered, wrapped in try/catch so a hook error never breaks the API.
- `a-real-box.spec.ts`: keep a `Map<string, string>` keyed `"<level>/<requestId>"`. In `onRequest`, for each
  `host.home/agents/*/config/{inner,outer}/*/settings.json` that exists, read it (`readFileSync`, ignore ENOENT races) and
  store the text, the first copy kept. Glob over all ids, so a request that comes before `sendDevopsRequest` returns is
  not missed. In `runAndCheck`, parse the stored copy for `${level}/${id}` instead of reading the file. If no copy
  exists, fail with `expect(copy, '<level> settings.json seen while the session ran').toBeDefined()`. The existing
  `additionalDirectories` assertions stay exactly as they are.
- `a-real-sandbox.spec.ts:136` only writes a `settings.json`. It does not read one after a run: no change.

## Acceptance criteria → design

| Criterion | Where |
|---|---|
| B1 passes, B2/B3 run; held shifts excluded, others unchanged | §1, `flow.ts` query only |
| D12 passes; a-devops / c-authority checked | §2, all three files have the gap; fixed the same way |
| D7 passes, D2 runs; a real need; one yes without the tick, none with it | §3: Playwright Chromium fixture added in D7, tool policy Never, out-of-date summary assertion replaced by stricter detail assertions |
| D14 passes; waits for connection, no 409 | §4 |
| A11 (a)(b) pass with stand-in and real Claude Code | §5, capture through the fake API while the session runs |
| No assertion deleted/weakened | only the D7 summary regex is replaced (out of date since `9c1259181`), by two stricter checks; report it on the card |
| No `apps/*/src`, `packages/*/src` change | all changes under `e2e/combined/**` |
| Type check and lint | `pnpm -C e2e exec tsc --noEmit` (or the repo's `typecheck`) and `pnpm lint` (biome) |
| Full combined run on devbox | from outside, after the build |

## Risks

- D7 depends on `linux-x64` (Chromium builds are pinned per platform). On another arch `chromiumRequestFor` says
  "skip", the plan is empty and D7 would not ask. devbox is x64. Add an explicit precondition so the cause is clear on
  other machines (an `expect` with a message, not a skip).
- D7 pulls into the runner's clone. It must be on `main` with a clean tree, which earlier d-quiet tests leave as they
  found it. Use `--ff-only` so a surprise fails loudly.
- §4 retry: only `409 ba_offline` is retried. Everything else fails as before.
- Files to change: `e2e/combined/support/flow.ts`, `e2e/combined/support/host.ts` (optional `waitConnected`),
  `e2e/combined/support/fake-model-api.ts`, `e2e/combined/specs/{d-patch,a-devops,c-authority,d-quiet,d-hands-off-repair,a-real-box}.spec.ts`.
  These are E2E files only. Small diff (roughly 80 to 120 lines).
