# GWP-666 Build ahead: a stacked card must not loop, wait in silence or blame the wrong builder

Design for three follow-up fixes to build ahead (GWP-612) in GuildwiseHQ, target branch `development`, read against
base `c74b4403d` (GWP-613 merged).

## 1. The question

The GWP-612 review found three faults:

1. **Case 1: wrong builder blamed.** In the conflict build of a stacked card, the builder merges the base card's
   new head. The base card's tester specs then come into the branch and count as `builder_edited_e2e`.
2. **Case 2: silent wait.** When the base card of a stacked card is cancelled, the stacked card is held with no
   reason shown, and Ada is not woken.
3. **Case 3: conflict loop.** A restack onto the working branch of a branch that already holds a conflict-resolution
   merge replays the card's commits with `rebase --rebase-merges`. The resolution is lost and the same conflict comes
   back.

## 2. Findings

### 2.1 Case 1: the guard has no trusted base for a stacked shift

- `ShiftSupervisor.startBaseSha()` (`apps/runner/src/shifts/supervisor.ts:5473`): for a stacked card (`stack` set,
  not landed, `wt.stackedOn`), `s.baseSha` is the base card commit the branch is built on, and `s.baseFromOrigin`
  stays **false**. That is deliberate: the base card's commit is not on origin.
- `runGuard()` (`apps/runner/src/shifts/guard.ts:1066-1092`), the builder E2E rule:
  - `changed` is `startSha..HEAD` minus merge exemptions (`mergeExemptionsIn`, line 439). A merge is exempt only when
    its other parent is a `mainMergeShas` entry or an ancestor of a `baseTipShas` entry. Base tips are origin's tips
    of the base and working branch. The base card's new head is neither, so every path the merge brings in is in
    `changed`.
  - With `baseFromOrigin=false` and a remote, `sha` is `undefined`. `netChangedFromBase()` then warns "every changed
    end-to-end path counts" and returns all E2E paths. The tester's specs from the base card are flagged as the
    builder's work.
- The server already knows the trusted target. `claimStack()` (`apps/server/src/dispatcher/claim.ts:443-452`) sets
  `mergeOnto = cards.stack_conflict_onto` for the Build stage. That is the base card's reviewed head recorded by
  `RebaseConflict{stack.onto}`, or `'working'`. But `runner-gateway/brief.ts:1141` copies only `baseCardRef`,
  `baseBranch` and `baseSha` into `WorktreeSpec.stack`, so **the runner never receives the target**.
  (`packages/shared/src/protocol/runner.ts:397`, `WorktreeSpecSchema.stack`.)
- For a conflict build onto `'working'` (base landed), the builder merges `origin/<working>`. That tip is already in
  `baseTipShas` (`recordBaseTips`, which adds `originStartTips[working]` and later fetched tips), so that merge is
  already exempt. Only the **onto-card** conflict build is broken.
- The trusted history (`apps/runner/src/git/trusted-history.ts`) ingests any sha by upload-pack and re-hashes it, so a
  server-named sha can be read safely from the shared clone. A forged object cannot match it.

### 2.2 Case 2: GWP-613 already covers the main path; three silent cases remain

Since the card was written, **GWP-613 has merged** (`commands/dependency-decisions.ts`). `cancelCardIn()` calls
`dependentsDecisionEvents()`. For each open dependent card B with an edge to the cancelled card A, that call appends:

- `DependencyDecisionOpened`, which projects to a `dependency_decisions` row in state `open`. `decisionHoldSql` holds
  B at every stage and on every landing path.
- one pinned, non-blocking `QuestionRaised` (`subkind dependency_cancelled`) routed by `adaFirstRoute`. In
  `ceo/wakes.ts:516` a `QuestionRaised` routed to the manager makes **one** `question` wake. The wake source is a live
  subscription (`ctx.store.subscribe`) and does not replay events after a restart, so there is no second wake.
- a thread note.

The wait line (`queries/dependency-wait.ts`, `awaited: 'decision'`) then makes workability and the board say "Waiting
for a decision on cancelled GWP-A (Ada decides) …".

So a card stacked on A **with an edge to A** already meets most of Case 2. These cases are still silent:

| # | Situation | What happens today |
|---|---|---|
| S1 | B is stacked **directly** on A (`stack_base_card_id = A`) but has **no edge** to A (the edge was removed after stacking; removing an edge does not unstack). | `dependentsOf()` marks it `exclusionOnly`. The row is created as `superseded`, with only a thread note: no question and no wake. B stays held by GWP-612 (`restackTarget` gives null, `stacked_unlanded`), and no wait line is shown. |
| S2 | **Split** of A. Split re-points the edges to the children before it cancels A, but B's `stack_base_card_id` still names A. | Same as S1: exclusion-only, silent. |
| S3 | A was cancelled **before GWP-613 was deployed** (GWP-612 was live), or by any path that skips `cancelCardIn`. | There is no row. `landedSql` treats cancelled as landed, so no wait line shows, and B is held forever in silence. |

The wait text does not say that the cancelled card is **the base card this branch is built on**. The card asks for
that wording.

### 2.3 Case 3: the restack block in `rebaseInPrivate`

`apps/runner/src/git/rebase.ts:494-509`:

```ts
if (opts.restack) {
  ...
  const withMerges = own.stdout.trim() !== '0';
  if (withMerges && opts.restack.ontoSha) {          // onto the base card's head: merge
    ...
    return moved(['merge', '--no-edit', '--', target], 'merged', ...);
  }
  const args = withMerges
    ? ['rebase', '--rebase-merges', '--onto', target, from]   // onto origin/<working>: replays, loses resolutions
    : ['rebase', '--onto', target, from];
```

- `restackCard()` (`git/restack.ts`) passes `ontoSha` only for `onto.kind === 'card'`. Onto `'working'` (the base
  landed), a branch with merges is rebased with `--rebase-merges`. Git re-creates each merge without its manual
  resolution, so the same conflict returns. That conflict goes to `applyRestackResult` as `conflict`, which starts a
  new conflict build, and the loop begins.
- `rebuildWithout()` (`git/rebuild.ts`, GWP-613, `card.rebuild`) **also calls `restackCard()` with onto working**.
  For a rebuild, a merge would *keep* the cancelled commit `withoutSha` in the branch, and the merge path moves the
  card branch before `rebuildWithout` can fall back. Its own test, `rebuild.test.ts:103` ("a branch with a merge of its
  own (which a restack would merge, keeping A's commit) starts again instead"), depends on the current rebase
  behaviour. **The rebuild must keep today's path.**
- The other callers of `rebaseOntoBase` do not pass `restack`: `executeCompletion`, `dropLocalOnlyCommits`,
  `RunManager.rebaseCardBranch`. They never reach this block.
- Server side: `applyRestackResult` (`commands/stack.ts:166`) treats every `ok: true` outcome the same.
  `CardRestackResultSchema.outcome` already allows `'merged'`. Onto working, `CardRestacked{onto:{working}}` unstacks
  the card. If the tree changed it goes back to Build (a free build pass: no `RebaseConflict`, no rework round). **No
  server change is needed.**

## 3. Options

### Case 1

| Option | For | Against |
|---|---|---|
| A. Add the stack target to `baseTipShas` (merge exemptions) | Reuses the merge-exemption rule | `baseTips` also feeds `originTipsFor` (shas "origin had") and the internal-ref boundary. The target is not on origin, so this widens several rules. |
| **B. New guard input `stackTargetSha`, used only as the trusted base of the E2E net-change check** | Only `builder_edited_e2e` changes. Content is compared against `merge-base(target, HEAD)`, so only content reachable from the recorded target is trusted. A builder edit on top of it differs and is flagged. | One more field through protocol, brief and supervisor |
| C. Runner reads the target from the server by RPC | No protocol field | An extra round trip and a failure mode at guard time. The claim already has the value. |

**Chosen: B.** The target goes in the build payload. This answers the planner's open question: send it with the
build, don't read it from the server.

### Case 2

| Option | For | Against |
|---|---|---|
| A. New wake channel or a stacked-specific flag | None | The card forbids a new channel |
| **B. Reuse GWP-613's decision (row, question, wake). Close S1 and S2 in `dependentsOf()`. Add a small reconcile pass for S3. Sharpen the wait-line text.** | One mechanism. The wake is a single `QuestionRaised`. Idempotency comes from the `dependency_decisions` row. **No migration.** | A pass in the dispatcher loop |
| C. Only fix the text | Small | Ada is never woken for S1, S2 or S3 |

**Chosen: B.**

### Case 3

| Option | For | Against |
|---|---|---|
| **A. Onto working with merges: merge the working tip (like onto-card). Rebuild opts out with a flag.** | Resolutions are kept. Same path as onto-card. Rebuild is unchanged. | The branch keeps the landed base card's pre-landing commits as ancestors. Their content is the same as the landed content, and this is the same trade-off onto-card already accepts. |
| B. `rebase --rebase-merges` with rerere | Linear history | No recorded resolutions exist in the private repository, so nothing changes |

**Chosen: A.**

## 4. Design

### 4.1 Case 1: trusted E2E base in a stacked conflict build

**Shared** (`packages/shared/src/protocol/runner.ts`, `WorktreeSpecSchema.stack`):

```ts
/** The conflict build of a stacked card: the base card's recorded head the builder merges (its content is trusted for
 *  the builder E2E rule). Absent: not a conflict build, its target is the working branch, or an older server. */
mergeOnto: z.string().regex(/^[0-9a-f]{40,64}$/).optional(),
```

The object stays non-strict, so an older runner ignores the field and keeps today's behaviour.

**Server** (`apps/server/src/runner-gateway/brief.ts:1141`): copy `claim.worktree.stack.mergeOnto` into the spec
**only when it is a full sha** (`/^[0-9a-f]{40,64}$/`). Never copy `'working'`: that merge is already exempt through
the base tips. Nothing else in the server changes. `claimStack` already computes the value.

**Runner guard** (`apps/runner/src/shifts/guard.ts`):

- `GuardInput` gets `stackTargetSha?: string`. Docstring: "GWP-666: the conflict build of a stacked card, the base
  card's head recorded by the server that the builder merges. Used only as the trusted base of the builder E2E rule,
  and only when `baseFromOrigin` is not set."
- In the builder E2E block (line 1066):

```ts
const stackTarget = !input.baseFromOrigin ? input.stackTargetSha : undefined;
const local = e2e.length > 0 && !input.baseFromOrigin && !stackTarget && !!input.baseBranch
  && !(await hasRemote(input.worktree));
const clone = local ? await cloneRootOf(input.worktree) : null;
const sha = input.baseFromOrigin
  ? input.baseSha
  : stackTarget
    ?? (clone && input.baseBranch ? ((await trustedLocalBase(clone, input.baseBranch)) ?? undefined) : undefined);
```

  `netChangedFromBase` is unchanged. It reads `merge-base(stackTarget, HEAD)` and the blobs there in the private
  repository (ingesting `stackTarget` from the clone, re-hashed).
  - After the merge, the merge-base is the target. The base card's specs equal the target's blobs, so they are not a
    net change and the guard passes (AC1).
  - A spec the builder edits, adds or deletes on top differs from the target, so it is flagged as today (AC2). A spec
    edited inside the merge commit is flagged too. Content from a newer, unreviewed head of the base card differs from
    the target and is flagged, so only content reachable from the recorded target is trusted.
  - If the target cannot be read, `netChangedFromBase` already fails closed (all paths count, with a warning).
- Without `stackTargetSha`, the code path is exactly today's (AC3).
- Do not put the target into `baseTipShas`, `originTips` or the internal-ref boundary.

**Runner supervisor** (`ShiftSupervisor.guardInput()`, `supervisor.ts:5951`): add

```ts
...(msg.worktree?.stack?.mergeOnto && !msg.worktree.stack.landed ? { stackTargetSha: msg.worktree.stack.mergeOnto } : {}),
```

`s.msg` is persisted in the shift record, so a resumed shift keeps the value. Check this when building.
`routeRefusedE2eEdit` (`e2e-change-apply.ts`) re-runs `runGuard` with the same input, so it follows automatically.

### 4.2 Case 2: base card cancelled

**(a) S1 and S2: a card stacked directly on the cancelled card always gets a decision**
(`commands/dependency-decisions.ts`, `dependentsOf()`):

```ts
// built directly on the cancelled card's branch: it needs a decision even without an edge (removed edge, split)
exclusionOnly: !b.has_edge && b.stack_base_card_id !== a.id,
```

`kind` stays `dependencyKindOf(b.dep_kind)`, which gives `'code'` when there is no edge. Chain-only carriers
(`A ∈ stack_chain`, `via` set) stay exclusion-only. They follow their base card's decision, as GWP-613 designed.
`dependencyCancelledAnswered()` already handles a missing edge (`hasEdge` false: no `CardUpdated`). `drop` is not
offered for a carrier. `rebuild` triggers `card.rebuild` because `direct` is true. Update the docstring of
`dependentsOf` and the `Dependent.exclusionOnly` comment.

**(b) S3: reconcile pass** (new, in `commands/dependency-decisions.ts`, run in `Dispatcher.pass()` right after
`stackPass`, using `this.safely('stack-cancelled', …, 0)`):

```ts
/**
 * A stacked card whose base card is cancelled and that has no open or taken decision on it (the base was cancelled
 * before decisions existed, or by a path that opened none): opens the decision now, exactly as a cancel does, so the
 * card shows why it waits and Ada is woken once. Idempotent: the decision row is the record; each card is re-read
 * under a row lock.
 */
export async function stackCancelledPass(ctx: Ctx): Promise<number>
```

- Candidates (`LIMIT 20`, `ORDER BY c.number`): `cards c JOIN cards sb ON sb.id = c.stack_base_card_id JOIN projects p`,
  with
  - `c.status NOT IN ('done','cancelled')` and `sb.status = 'cancelled'` and `sb.merged_into_working_at IS NULL`
    (the same "already landed, nothing to decide" rule as `dependentsDecisionEvents`)
  - `p.status = 'active'` and `p.paused_at IS NULL`. A paused project would swallow the wake (`isProjectPaused` in
    `wakes.ts`), so the pass waits until the project is resumed.
  - `NOT EXISTS (SELECT 1 FROM dependency_decisions x WHERE x.card_id = c.id AND x.cancelled_card_id = sb.id AND
    x.state IN ('open','decided'))`. A `superseded` exclusion-only row left by S1 before this fix does not count, so
    such cards are picked up too. `card_closed` and `reopened` rows cannot match: the card is closed, or A is no longer
    cancelled.
- For each one: `withAppendTx`, `SELECT * FROM cards WHERE id=$1 FOR UPDATE SKIP LOCKED`, then check the same
  conditions again inside the transaction. Build the `Dependent` with the same helpers (`carriedCommit`, edge lookup
  for `kind`/`has_edge`) and append the events of **one** dependent.
- Refactor: extract the loop body of `dependentsDecisionEvents()` into `decisionEventsFor(ctx, tx, a, d: Dependent)`
  and call it from both places, so the cancel path and the pass emit the same events and the same words. The
  projector inserts the row inside the append transaction (`cancelCardIn` already relies on this). The next pass sees
  it, so there is no second question and no second wake.
- The pass appends only the decision and the question. It never moves, merges or restacks anything: the card stays
  held (`decisionHoldSql`, plus GWP-612's `stacked_unlanded`).

**(c) The reason names the base card** (`packages/shared/src/cards/dependency-wait.ts`):

- `DependencyWaitLineSchema` gets `builtOn: z.boolean().optional()`: "`decision` only: the cancelled card is the base
  card this card's branch is built on".
- `dependencyWaitLineText`, for `decision` with `builtOn`:
  - `a decision on ${ref}: the base card this branch is built on was cancelled (Ada decides)`
  - with `rebuildFailed`: `… was cancelled and the branch rebuild failed (the owner decides)`

  Without `builtOn` the text is unchanged.
- `queries/dependency-wait.ts` `dependencyWaits()`: also select `x.built_on_sha, x.via_card_id`. Set
  `builtOn: true` when `built_on_sha IS NOT NULL AND via_card_id IS NULL`.
- The public API DTO (`routes/public-api/project-dto.ts`) maps fields one by one, so the new flag does not leak and
  `openapi.json` does not change. Only the `reason` string carries the new words. The web `DependenciesPanel` already
  renders through `dependencyWaitLineText`, so it picks up the new text without changes.

**Wake.** No change to `wakes.ts`. One `QuestionRaised` routed to the manager gives one `question` wake. A restart does
not replay events, and the pass never raises a second question for the same (card, base).

### 4.3 Case 3: restack onto working of a branch with merges

`apps/runner/src/git/rebase.ts`:

- `RebaseOpts.restack` becomes `{ from: string; ontoSha?: string; noMerge?: boolean }`. Doc for `noMerge`:
  "`card.rebuild`: the branch must end without `from`. A branch with merges is rebased with them, never merged (a
  merge keeps `from`)."
- Restack block: `if (withMerges && (opts.restack.ontoSha || !opts.restack.noMerge))` takes the existing merge path
  (`refuseDirty` + `moved(['merge', '--no-edit', '--', target], 'merged', { ...renv, ...authorEnv(renv) })`).
  Onto working, `target` is the Rule-B sha of origin's working tip. The `up_to_date` check above it still returns
  first when the branch already contains the tip. Update the block comment ("…is merged onto the base card's commit
  or onto origin's working tip; a rebuild rebases it with its merges").
- A real conflict while merging goes through the existing `failAndRecord`: it becomes `RebaseConflictError`, then
  `restackCard` returns `{conflict}`, then `applyRestackResult` produces one `RebaseConflict{stack:{onto:'working'}}`.
  That is one conflict build. `stackPass` skips the card while it is in Build with `stack_conflict_onto = 'working'`.

`apps/runner/src/git/restack.ts`: `RestackInput` gets `noMerge?: boolean`, passed as `restack: { from, ontoSha?,
noMerge? }`.
`apps/runner/src/git/rebuild.ts`: `rebuildWithout` calls `restackCard({ …, noMerge: true })`.

Branches without merges keep `rebase --onto target from` exactly (AC7). The non-restack paths (lines 510-524) and the
other callers of `rebaseOntoBase` do not change. Nothing pushes or touches the working branch: the result moves only
the card branch by compare-and-swap, as today.

### 4.4 Files to change

| Area | File | Change |
|---|---|---|
| shared | `packages/shared/src/protocol/runner.ts` | `WorktreeSpecSchema.stack.mergeOnto` |
| shared | `packages/shared/src/cards/dependency-wait.ts` | `builtOn` on the line, text |
| server | `apps/server/src/runner-gateway/brief.ts` | pass `mergeOnto` (sha only) |
| server | `apps/server/src/commands/dependency-decisions.ts` | `exclusionOnly` rule, `decisionEventsFor` extraction, `stackCancelledPass` |
| server | `apps/server/src/dispatcher/dispatcher.ts` | call the pass after `stackPass` |
| server | `apps/server/src/queries/dependency-wait.ts` | `builtOn` |
| runner | `apps/runner/src/shifts/guard.ts` | `stackTargetSha` in the E2E block |
| runner | `apps/runner/src/shifts/supervisor.ts` | `guardInput()` passes it |
| runner | `apps/runner/src/git/rebase.ts`, `restack.ts`, `rebuild.ts` | merge onto working; `noMerge` for rebuild |

No migration and no new event type.

## 5. Tests and mapping to the acceptance criteria

| AC | Test |
|---|---|
| C1-1: a conflict build that merges the base card head with its tester specs passes | `apps/runner/test/builder-e2e-base.test.ts`, new `describe('stacked conflict build')`. Use the `guard-stacked.test.ts` setup: A's branch with `e2e/a.spec.ts`, B cut from A at `reviewed`. A gets a new commit with `e2e/a2.spec.ts` (tester), recorded as a tip. B merges it. Run `runGuard` with `baseSha: reviewed`, no `baseFromOrigin`, `stackTargetSha: next`. Expect no `builder_edited_e2e`. |
| C1-2: a builder spec edit on top is still flagged | Same setup, then commit an edit to `e2e/a2.spec.ts` (and, separately, a new `e2e/b.spec.ts`). Expect `builder_edited_e2e` with those paths. Also: merging a newer, unrecorded A commit with a different spec, with `stackTargetSha` at the older target, is flagged. |
| C1-3: no stack target behaves as before | Same merge without `stackTargetSha`: expect the violation exactly as today (documents the old behaviour). The existing tests in `builder-e2e-base.test.ts` and `guard-stacked.test.ts` must stay green. |
| C1 wiring | `apps/server/test/build-ahead-restack.test.ts` (or the brief test that covers stack): after a conflict onto A's head, the claimed brief's `worktree.stack.mergeOnto` is that sha. After a conflict onto `'working'` it is absent. A shared schema test: `mergeOnto` accepts a 40-hex sha and refuses `'working'`. |
| C2-1: held, and the reason names the base | `apps/server/test/build-ahead-stack.test.ts` or a new `build-ahead-cancel.test.ts`. Stack B on A **with** an edge, cancel A through `cancelCardIn`. B is held (not claimable, landing refused), and `workability(B).reason` contains "GWP-A: the base card this branch is built on was cancelled". Repeat with the edge removed before the cancel (S1) and with a split of A (S2). |
| C2-2: exactly one wake, also after passes and a restart | CEO active. Cancel A, then count `ceo_wakes` with `reason='question'` for the decision's desk item: 1. Run `dispatcher.pass()` / `stackCancelledPass` twice and start a new wake source (a restart): still 1. S3: set A to `cancelled` with no decision row (legacy) and run the pass: 1 decision, 1 question, 1 wake. A second pass adds nothing. In a paused project, nothing until it is resumed, then exactly one. |
| C3-1: merge keeps the resolution, no new conflict build | `apps/runner/test/restack.test.ts`: B and A both change `shared.txt`. B merges A's new head and resolves (a merge commit). A then lands on main by squash with the same content, and main gets one more unrelated commit. `restackCard(onto working, from = A's merged head)` returns `{ok:true, outcome:'merged'}`, the resolved `shared.txt` content is kept, and there is no conflict. Server: `build-ahead-restack.test.ts` `applyRestackResult` with `outcome:'merged'` onto working: B unstacked, back to Build if the tree changed, **no `RebaseConflict`**, `rework_round` unchanged. |
| C3-2: a branch without merges rebases as before | The existing `restack.test.ts:125` ("moves B onto the working branch after A landed") still expects `outcome:'rebased'` and `HEAD~1 = landed`. |
| C3-3: a real new conflict is reported once | `restack.test.ts`: a branch with a merge commit, then main gets a conflicting change to a file B changed. Expect `{ok:false, conflict:true, conflictedFiles:[…]}`, the branch unchanged and clean. `build-ahead-restack.test.ts:179` already covers the one conflict build. |
| Rebuild unchanged | `rebuild.test.ts:103` (branch with a merge starts again without A's commit) stays green with `noMerge`. |
| Existing suites | `build-ahead-stack.test.ts`, `build-ahead-restack.test.ts`, `dependency-decisions.test.ts`, `dependency-wait.test.ts` (server); `builder-e2e-base.test.ts`, `guard-stacked.test.ts`, `restack.test.ts`, `rebuild.test.ts`, `rebase.test.ts` (runner); `packages/shared/test/dependency-wait.test.ts`; `apps/web/src/test/dependencies-panel.test.tsx`. |

Run the runner, server and shared unit suites per touched file, then the full unit suite of each package, plus
typecheck and lint. Server DB tests run only where the sandbox database is available; name in the handoff any that were
left for CI.

## 6. Risks and traps

- **Do not merge in `card.rebuild`.** Without `noMerge`, `rebuildWithout` would get a merged branch that still
  carries the cancelled commit, and the branch would already have moved. Keep `rebuild.test.ts` green.
- **Do not widen the guard.** `stackTargetSha` is used only as the `netChangedFromBase` base, never as a base tip,
  origin tip or exemption. It is ignored when `baseFromOrigin` is set.
- **Existing tests that cancel the base card with raw SQL** (`build-ahead-stack.test.ts:74`,
  `build-ahead-restack.test.ts:256`). If they run the full dispatcher pass, the new reconcile pass now opens a decision
  for them. That is intended. Adjust any assertion that counted thread messages or desk items, and say so in the
  handoff.
- **History after a merge onto working.** The branch keeps the landed base card's pre-landing commits as ancestors
  (as onto-card already does). Their content is identical, so the review diff (merge-base with working) shows only the
  card's own change. No later check refuses them: they are not local-only commits of the working branch, and they are
  not cancelled.
- **`stack.landed` is never sent** by `brief.ts` (an existing gap, not in scope). The supervisor condition still
  works because `mergeOnto` is only sent for a sha target.
- **Overlap.** GWP-661 touches `ceo/operator*.ts`, not `wakes.ts` or the dispatcher pass. There is no shared code.

## 7. Recommendation

Build the three fixes in one card, in this order, one commit each with its tests:

1. Case 3. It is the smallest and has the highest value: it ends the conflict loop.
2. Case 1. Protocol field, brief, guard and supervisor.
3. Case 2. The `exclusionOnly` rule, the extraction, the reconcile pass and the wait text.

The size is about 250 to 350 changed lines with tests, across shared, server and runner, so a senior builder should
take it.
