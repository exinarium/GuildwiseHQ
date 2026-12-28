# Core CI red on development: five failing test files

## Question

Core CI (run 52230555131 on 37e2af8e0, same on dc7e32c2e) fails 54 server tests and 2 runner tests in five files.
For each file: confirm the cause, then design a fix that skips, removes and weakens nothing and raises no limit. Also:
does the video scheduler pick a wrong slot on a Monday or around the turn of the year?

The test database (Postgres on 127.0.0.1:5433) cannot be reached from the design sandbox. Causes 1, 2 and 4 were
confirmed by reading the code. Cause 3 and the scheduler were checked by running the real modules (pack builder,
`topics.ts`, `packages/shared/src/video/schedule.ts`) in plain Node. For cause 5 the mechanism was traced in the code.
The builder must run each file before the change to record the CI failures (test plan step 1).

## Findings and design per cause

### 1. `apps/server/test/installer.test.ts` (5 tests)

**Cause, confirmed.** `linkFailedLines` (`apps/server/src/installer/render.ts:202`) now says
`Make a new one: http://aom.test/settings/computers > Add a computer, then run the new command.` (GWP-812, correct).
The test at line 209 still expects `http://aom.test/workstations`. That test moves the clock 31 minutes forward
(line 204) and only confirms the password again at its last line (222). It fails before that line, so the user's
step-up stays stale and the clock stays 31 minutes ahead. Every later test that calls `POST /api/workstations/installers`
with the shared `user` then gets a step-up refusal.

**Design.**
- Line 209: expect `'Make a new one: http://aom.test/settings/computers > Add a computer, then run the new command.'`
  (the full GWP-812 sentence) and add `expect(gone.body).not.toContain('/workstations')`. Line 215 (the bad-token script)
  gets the same `/settings/computers > Add a computer` expectation. That adds a check; it removes none.
- Per-test state at file level:
  - `beforeEach`: `t.clock.setOffset(0)` (or a saved base offset), then `user = await t.userSession(uniqueEmail('inst'))`.
    Each test gets a fresh login, so step-up is fresh.
  - `afterEach`: `t.clock.setOffset(0)`. Vitest runs it also when the test fails.
  - Keep the step-up line 222 as it is. It is a working assertion (the password step-up succeeds after the clock moved).
- `starting over retires earlier unused codes` (line 244) counts **all** unused codes in the database. With a user per
  test and the clock put back, codes of other tests' users can still be open. Scope the count to the test's own user:
  `... WHERE user_id = $2 AND used_at IS NULL AND expires_at > $1`, `[t.clock.now(), user.id]`. This is what the test
  is about (the wizard retires the *same user's* earlier codes). The bound stays `<= 1`, so the assertion is no looser.
  Run alone, the old query and the new one return the same number.
- Do not change the installer text. Note the overlap: GWP-784, GWP-796 and GWP-797 (installer-wait) edit the same test
  file. Whichever lands second merges.

### 2. `apps/runner/test/doctor-checks.test.ts` (2 cases of one `it.each`)

**Cause, confirmed against the design.** `docs/investigations/GWP-785-uat-round-1-message-1-of-2-owner-card-200-reposito.md`,
option B.4 (lines 65-73) and the state rule at line 149: a legacy `warn` **with** a fix id maps to `needs_you`,
**without** a fix id to `warning`. The invariant at line 178 says no record is `needs_you` without a `fixId`. The code
does exactly this: `apps/runner/src/doctor/types.ts:23` `stateOfLegacy`, and `doctor/legacy.ts:175` passes
`pdfRepairable(st) ? 'install-pdf-renderer' : undefined`. GWP-795's note (its design, line 172: "State stays `warn`
(needs_you…)") was written before GWP-785's rule landed. The two met in the merge.

**Design.** Line 344: `expect(r?.state).toBe('warning')`. Change no doctor code. The other assertions in that case
(`fixId` undefined, the detail sentence) stay.

### 3. `apps/server/test/assistant-pack.test.ts` (1 test)

**Cause, confirmed by running the builder.** The topic file `apps/server/src/assistant/pack/topics/workstations-and-installer.md`
is **generated** by `buildTopicChunk(parseArticle(...))` from `apps/web/src/help/articles/workstations-and-installer.md`.
The committed copy equals the build byte for byte. It is 4640 characters, which is 1160 tokens (`approxTokens` = chars/4).
The test (line 113) needs `< TOPIC_LIMITS.budgetTokens / 2` = 1100. Each chunk line is a section heading plus the
**first paragraph** of that section, clipped to 290 characters.

**Options.**
- Split the topic into two articles. This changes `toHaveLength(45)` (line 112) and adds a help page. Rejected.
- Delete text from the article. This loses help content. Rejected.
- **GWP-331 technique (recommended):** split the lead paragraph of a few sections after their first sentence (insert a
  blank line). The in-app article keeps every word, heading and anchor. Only the chunk carries a shorter lead.

**Design.** In `apps/web/src/help/articles/workstations-and-installer.md`, insert a blank line (a paragraph break) at
these four places:

| Section | Break after | Saves |
| --- | --- | --- |
| The Guildwise app (`#desktop-app`) | "…looks after the runner on your computer, without a terminal." | 89 |
| Shifts at once (`#shifts-at-once`) | "…the runner's own value, a number or **Unlimited**." | 121 |
| Runner updates (`#runner-updates`) | "The runner on a workstation keeps itself up to date." (careful: the app section at line 103 starts with "The app keeps itself up to date.", so it is not unique; anchor on "runner on a workstation") | 105 |
| Signed runners (`#signed-runners`) | "…over its manifest, and the runner checks it before every update." | 129 |

Simulated with the real builder: **4640 → 4196 characters, 1160 → 1049 tokens** (51 tokens of headroom). Then
regenerate the pack: `pnpm --filter @aom/server assistant:pack`, and commit the topic file. The "files on disk match
the build" test checks that the copy is current.

Simulated `selectTopics` on all 19 questions in the test, with the new chunk: the selections are unchanged.
"How does the installer pair a workstation?" still puts `workstations-and-installer` first (18.56 against 18.23 for
install-troubleshooting; the test needs it in the first two).

**About "keep the GWP-812 path".** This article never contained `/settings/computers` or "Add a computer". It still
says "Add a workstation" and "Workstations". The GWP-812 wording in the help is in `install-troubleshooting.md` line 12
("Open Settings > Computers, click Add a computer…") and in its topic file. This change leaves both untouched. Renaming
the "Add a workstation" wording in this article is GWP-812 follow-up work and would add characters, so it is out of
scope here. It is filed as a backlog suggestion.

### 4. `apps/server/test/costs.test.ts`, `guests` (1 test)

**Cause, confirmed.** Line 570: `SELECT ref FROM cards LIMIT 1` has no project filter and no order. The test
`the scheduler starts no interest run…` (line 483) creates cards in a feed interest's hidden project, and line 443/528
rewrites card rows (`UPDATE cards SET status='cancelled'`), which moves rows in the heap. So the first row can be a card
of a project the guest does not belong to, and `ok()` fails on the 404. The `if (card[0])` guard also lets the
assertion silently not run.

**Design.** Make the card the test's own:
```ts
const c = await w.card({ title: 'seen by a guest' });
const ref = (await q('SELECT ref FROM cards WHERE id=$1 AND project_id=$2', [c.id, w.projectId]))[0]?.ref;
expect(ref).toBeTruthy();
const detail = await ok<any>(w.t.req('GET', `/api/cards/${ref}`, { cookie: guest.cookie }));
expect(detail.spend).toBeUndefined();
```
(Confirm the field name `w.card` returns; other tests use `.id`.) A paused budget gates dispatch, not card creation
(line 453 creates one while paused). The assertion now always runs, so it is stronger than before, not weaker.

### 5. `apps/server/test/video-youtube.test.ts` (47 tests)

**Product check: the scheduler is correct.** `nextFreeSlot` and `slotsFrom` were compared with a brute-force reference
(`isScheduleSlot` stepped every 15 minutes). The check covered 2016 cases: time zones Africa/Johannesburg,
America/New_York and Pacific/Auckland; times 10:00, 16:00 and 00:00; seven day sets (`mon`, `mon,tue`, `mon,tue,wed`,
`mon,wed,fri`, `sun`, `tue,thu`, all); starts every 6 hours from 26 Dec 2026 to 3 Jan 2027 (so every weekday,
31 Dec and 1 Jan); 3 h lead. **0 mismatches**, slots strictly increasing, 10 slots always found. Example: Monday
28 Dec 06:00Z with `days: ['mon']`, 10:00 SAST and a 3 h lead gives Monday 4 Jan 08:00Z. That is correct, because
today's 08:00Z slot is within the lead. `addDays` and `weekdayOf` use `Date.UTC`, so the year boundary is plain
calendar arithmetic. **No product change.**

**Cause in the tests (traced).**
1. *Day dependence.* `days(n)` ticks the **first n weekdays** (`mon…`), and the file's render lead is 168 h. With
   `days(1)` (Monday only), on a Monday between 05:00Z and 08:00Z (07:00 to 10:00 SAST) the next free long slot is
   next Monday 08:00Z. That is more than 168 h away, so `notBefore` is still in the future and `tick()` renders and
   uploads nothing. Shorts have a 1 h lead at 14:00Z, so the window there is Monday 13:00Z to 14:00Z. The test
   `the writer stops when the backlog reaches twice the weekly slots` (line 894) approves and ticks under `days(1, 1)`,
   expects the backlog to drop to 1 and fails. Its closing `days(7)` never runs, so the schedule **stays Monday-only**
   for every later test.
2. *Cascade.* Several tests move the clock and move it back only at their end (`advance(-x)` at lines 323, 1264,
   1663/1680, 1696, 1889, 1979, 2059, 2485, 2521). A test that fails in between leaves the clock days ahead. The super
   admin session is absolute 8 h (`auth/sessions.ts:17`) and is deleted when it is used after expiry, so every later API
   call gets a 404. Settings changed mid-test (schedule days, render lead, time zone) also leak.
3. *Real time mixed with the app clock.* The file uses `Date.now()` / `new Date()` (lines 957, 1290 `iso`, 1605, 1741,
   1811, 2006, 2017, 2033, 2057, 2059, 2184, 2202, 2312, 2442, 2501), SQL `now()` (about 30 statements: 238, 664, 687,
   704, 907, 952, 955, 1042, 1053, 1218-1237, 1551, 1599, 1728, 1740, 1907, 2068, 2069, 2084, 2266, 2280, 2284, 2343,
   2348, 2457, 2493, 2550) and real file times (line 1565 `fresh.mp4`). It holds only while the app clock equals real
   time. The server video code uses only `ctx.clock` (no SQL `now()` in `src/video`, `commands/video-posts.ts`).

**Design (test file only, plus one opt-in line in the app helper).**
- **A start-time knob.** In `apps/server/test/helpers/app.ts` `createTestApp`, right after `createClock()`: if
  `process.env.AOM_TEST_CLOCK_START` is set (an ISO instant), call `clock.setOffset(Date.parse(start) - Date.now())`.
  Unset (the default for every other file and in CI), nothing changes. The tester uses this knob for the day matrix.
  Reading `process.env` does not trip `test/file-groups.ts` (which flags only assignments).
- **A fixed default start for this file.** In `beforeAll`, after `createTestApp` and **before** `superAdminSession` and
  the settings PATCH: when the knob is unset, set the offset so the app clock starts at the **most recent Wednesday
  09:00 UTC at or before the real time**. The weekday and time of day are fixed; the offset is between -7 days and 0.
  A start in the past keeps real-time file times and database defaults "fresh" from the app's point of view. Save
  `BASE = t.clock.offsetMs`.
- **One clock for "now".** In this file, every "now" is `t.clock.now()`:
  - `Date.now()` becomes `t.clock.now().getTime()`, and `new Date()` becomes `t.clock.now()`.
  - SQL `now()` becomes a bound `$n::timestamptz` parameter with `t.clock.now()`. Example:
    `UPDATE video_posts SET created_at = $1::timestamptz - interval '9 days'`, `[t.clock.now()]`.
  - `fresh.mp4` gets `utimesSync(..., nowSec, nowSec)` from the clock, as `old.mp4.part` already does.
  - The `iso()` helper and the changelog "today" (`toISOString().slice(0, 10)` of the clock) also use the clock.
- **`days(n)` that does not depend on the weekday.** Tick the n consecutive weekdays that start with **tomorrow** in
  the schedule's zone (`localDate(t.clock.now() + 24 h, 'Africa/Johannesburg')`; `weekdayOfDate` / `addLocalDays`
  are exported from `schedule.ts`). Return them in week order (`WEEKDAYS.filter(...)`), so `days(7)` is still exactly
  `ALL_DAYS` (line 2412 compares with it). The first slot is then 14-38 h away: past the 3 h minimum lead and inside
  every render lead the file uses. The capacity tests only depend on how many days are ticked.
- **A file-level `afterEach` that always runs**, in this order:
  1. `t.clock.setOffset(BASE)`.
  2. If `(await api('GET', '/api/platform/video/status')).status !== 200`, the session expired during the failed test:
     `sa = await t.superAdminSession()`.
  3. Put the schedule back to the file baseline with one PATCH: `{ timezone: 'Africa/Johannesburg', long: { days:
     ALL_DAYS, time: '10:00', destinations: ['youtube'], renderLeadHours: 168 }, short: { days: ALL_DAYS, time:
     '16:00', destinations: ['youtube'], renderLeadHours: 168 } }`.

  Do not snapshot and restore the whole settings row. Tests 2 and 3 of the file deliberately leave `enabled: true` and a
  connected channel for the rest of the file. The schedule is the only setting every test already returns to that
  baseline itself. One difference: after the settings test (line 2384) the zone used to stay `Europe/Amsterdam`. It is
  now Johannesburg again, which is what the later tests were written for. Keep the tests' own `advance(-x)`, `days(7)`
  and the `finally` blocks; they are now redundant but harmless.
- The scheduler unit tests in `packages/shared` need no change. The acceptance criterion that asks for a product test
  applies only if a product bug is found, and none was. A builder who wants to lock this in may add a case to the
  existing shared schedule test (Monday before the slot and the 31 Dec to 1 Jan walk). That is optional; it is not a fix.

**Out of scope, noted.** Line 1895 depends on an audit row made by an earlier test ("the locked upload of an earlier
test"). That is order dependence of another kind. It does not cascade from a failure, so leave it and file it as a
bug if wanted.

## Acceptance criteria → design

| Criterion | Where |
| --- | --- |
| Five files pass on development | §1-§5. The builder runs each file alone, then the runner, server and shared suites |
| Pass with the clock starting on each weekday, 31 Dec and 1 Jan | Knob `AOM_TEST_CLOCK_START` (helpers/app.ts) + one clock in video-youtube + weekday-independent `days()`. Installer: clock restored per test. Costs guest: no clock use. doctor-checks and assistant-pack read no clock (pure). Matrix: `2026-12-28T06:00:00Z` (the red Monday window), 29, 30, 31 Dec, 1, 2, 3 Jan 2027 at 06:00Z, plus 31 Dec 23:30Z |
| installer expects the GWP-812 text, not /workstations | §1 |
| doctor-checks expects the GWP-785 state | §2: `warning`; design checked: GWP-785 investigation, rule line 149 / option B.4 |
| Topic ≤ 1100, limit unchanged, GWP-812 path kept | §3: 1049 tokens, limit untouched, install-troubleshooting keeps the path |
| Costs guest uses its own project's card | §4 |
| A failing test does not fail later tests | §1 `beforeEach`/`afterEach`; §5 `afterEach` (clock, session, schedule). Test plan step 4: temporarily break the first installer test and an early video test (e.g. line 894), then revert |
| Nothing skipped, removed, weakened; no limit raised | Only one count is narrowed (§1, scoped to its subject, same bound); §4 removes a silent `if` |
| Scheduler product bug? | Checked (2016 cases), correct; no product change; card says so |
| Core CI green on the merged commit | Run the runner, server and shared jobs; note the run on the card |

## Risks

- **Clock offset versus things the app does not own.** With the app clock up to 7 days behind real time, anything
  verified with real time could see a token as expired: a library using `Date.now()` on a value the app minted with
  `ctx.clock`. Nothing like this was found in the video path (`media-proxy` and sessions use the app clock), but the
  test database could not be reached here. If the matrix shows such a spot, bind it to the clock in the test. Never
  move the product to real time.
- **Overlap.** The installer-wait cards (GWP-784, GWP-796, GWP-797) edit `installer.test.ts`. Expect a merge, not a
  conflict in intent.
- **Size.** The video file edit touches about 50 lines spread across a 2781-line file. It is mechanical but wide. The
  card is already marked large.
