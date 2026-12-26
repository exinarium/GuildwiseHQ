# GWP-261 (2.0 C1): Two levels for Desk items: design

## 1. Question

Give every Desk item a decision level, **Routine** or **Needs your passkey**, plus one sentence that says why. The
server works the level out from what it already stores about the item (kind, sub-kind, stored data). It never takes the
level, or anything that decides it, from a browser, phone or watch request. Web shows the level on computer and phone.
This card only classifies and shows. It changes no answer path, no step-up check and no passkey rule (GWP-31 stands).

Sources: GW2-01-SPEC section 3 (G5, G6), section 4 (words), section 5.9 (D1, D2), section 8 (owner decision 5); boards
w-04, w-05, w-06, w-09, p-03 (`docs/design/v2/GW2-02-SCREENS.md`); prototype `src/data.js` `TIER` and `src/work.js`
`deskItem` / `deskDetail` (in `GW2-prototype-source.zip`); owner answer on notices (ledger f8c75370).

## 2. Findings

### 2.1 What the Desk item model has today

- `packages/shared/src/events/desk.ts`: `DeskItemKind = question | approval | escalation | alert | rating`. Sub-kinds are
  free strings. Most are named in constant objects: `DESK_SUBKIND` (`shared/src/testing/index.ts`, about 60 values),
  `PLATFORM_DESK_SUBKIND`, `HR_DESK_SUBKIND`, `IMAGE_DESK_SUBKIND`, `PHASE_DESK_SUBKIND`, and many single
  `*_SUBKIND` exports from `@aom/shared`. Some exist only on the server: `BUDGET_DESK` (`commands/budgets.ts`),
  `CI_BLOCKED_SUBKIND` (`delivery/ci-gate.ts`), `DEPLOY_*_SUBKIND`, `RECIPE_APPROVAL_SUBKIND`,
  `CLAUDE_ACCOUNT_LOGIN_SUBKIND`, plus bare literals (`'devops'`, `'ship_release'`, `'submodule_pin'`,
  `'deploy_secret'`, `'taste_rule'`, `'standing_order'`, `'ceo_report'`, ...). In total there are about 130 sub-kinds,
  created in about 60 files.
- `apps/server/src/queries/desk.ts`: `toDeskDto(r, ...)` builds every DTO. `listDesk` and `getDeskDto` call it, and
  so does every route that returns an item. It already derives per-item fields on read and never stores them:
  `attention`, `holds` (`attentionOf`), `markReadable` / `restorable` (`readFlagsOf`). `dismissOnlyCloses(r)` (line
  174) is the server's own rule for "closing this item does nothing else": the owner's notice definition.
- Step-up today, for Desk items: `routes/desk.ts` `STEP_UP_APPROVALS = {'devops', 'platform_grant_request'}`
  (`requireStepUpToApprove`, also used by the one-tap `/api/m/desk/:token/apply`). `routes/devops.ts:60` (approving a
  DevOps request). `routes/release-signing.ts:38` (`release_signature` items). `routes/runs.ts:272` (target
  secrets, which `deploy_secret` items lead to). The other `requireStepUp` callers are settings pages (high-risk switch,
  providers, org, passkeys, ...) with no Desk item. They are passkey by meaning anyway: secrets, access, grants.
- Trusted list: GWP-242 (B2, in Test, not merged) adds `DeskItemKind 'tool'` with sub-kind `on_list` or `off_list` and
  `data.onList` / `data.needsPasskey`. The workstation's runner sets these from its own trusted list
  (`apps/runner/src/toolbox/trusted-list.ts`), and the server stores them. No server copy of the list exists, and
  none is needed (see 5.2).
- Web: `apps/web/src/pages/Desk.tsx`. `DeskCard` is the phone list row and `DeskItem` is the full item (desktop, and
  phone with `bare`). `ApprovalDeskItem` (`components/ApprovalDeskItem.tsx`) is rendered inside `DeskItem` (line
  828). Loading is `DeskSkeleton`, empty is `EmptyState` (`desk-empty`), and a failed load is the existing
  error-with-retry.

### 2.2 What the design set draws

| Where | Routine | Needs your passkey |
| --- | --- | --- |
| Label (s4, D1) | `Routine` | `Needs your passkey` |
| Sentence (w-04, w-05, p-03 / w-06, w-09) | "Easy to undo and stays inside the sandbox." | "Changes your main code, your live site or what the team can reach." |
| Second clause on the boards | "Can be decided on: watch, phone or computer." | "Can be decided on: phone or computer, with a passkey." |
| List row (prototype `deskItem`) | watch icon, subtle | touch (fingerprint) icon, warning colour |
| Item footer (prototype `deskDetail`) | chip in the success tone, then the sentence | chip in the warning tone, then the sentence |

The boards draw no Desk loading state, no failed state and no "level unknown" state (same finding as GWP-255, ledger
4cdc9e53). The w-08 empty Desk belongs to GWP-255 (D3), not to this card.

Two word conflicts:
1. The routine sentence on the boards says "sandbox". Section 4 says the product word is **Private space**, and the
   acceptance criterion requires section 4 word for word. Use "Easy to undo and stays inside the private space."
2. "Can be decided on: ..." is not true yet. Watch answers come with C2/C6, and the phone passkey with C3 (GWP-259).
   Today most passkey items are approved with the password or code step-up, or on the computer. Leave that clause out
   until those cards ship it (section 6).

## 3. Options

**A. Classify in the web from `kind`/`subkind`.** Rejected: it breaks G5 and requirement 1. Web, phone and watch would
each decide differently.

**B. Store the level on the item at creation (a column or `data.level`).** Rejected: the card says to work it out again
on every read. A stored level would go stale when the table changes, and old rows would carry no level.

**C. One pure classifier in `packages/shared`, called by the server in `toDeskDto` on every read (recommended).** The
table, the level values, the reason codes and the words all live in one shared module. Only the server calls the
classifier, with facts it reads from its own row. Web reads `item.level` / `item.levelReason` / `item.levelText` and
never classifies. Nothing is stored. This is the same pattern as `attention` and `markReadable` today.

## 4. Recommendation: the design

### 4.1 Shared: `packages/shared/src/desk/levels.ts` (new, exported from the package index)

```ts
export const DeskLevel = z.enum(['routine', 'passkey']);
export type DeskLevel = z.infer<typeof DeskLevel>;

/** Why an item has its level. One code per row of the table; the words below are keyed by it. */
export const DeskLevelReason = z.enum([
  // routine (owner decision 5, plus notices: owner answer 2026-12-16)
  'question', 'plan', 'trusted_tool', 'retry', 'notice',
  // passkey
  'merge', 'release', 'secret_access', 'grant', 'spending', 'deletion', 'untrusted_tool', 'step_up',
  // fail safe
  'unlisted', 'unreadable',
]);
export type DeskLevelReason = z.infer<typeof DeskLevelReason>;

export const DESK_LEVEL_LABEL: Record<DeskLevel, string> = { routine: 'Routine', passkey: 'Needs your passkey' };

const ROUTINE_TEXT = 'Easy to undo and stays inside the private space.';           // w-04, w-05, p-03 (s4 word)
const PASSKEY_TEXT = 'Changes your main code, your live site or what the team can reach.'; // w-06, w-09
export const DESK_LEVEL_TEXT: Record<DeskLevelReason, string> = {
  question: ROUTINE_TEXT, plan: ROUTINE_TEXT, trusted_tool: ROUTINE_TEXT, retry: ROUTINE_TEXT,
  notice: 'For your information: marking it read changes nothing.',            // owner, verbatim
  merge: PASSKEY_TEXT, release: PASSKEY_TEXT, secret_access: PASSKEY_TEXT, grant: PASSKEY_TEXT, step_up: PASSKEY_TEXT,
  spending: 'Spends money or changes a budget.',                                 // not drawn
  deletion: 'Deletes something that cannot be brought back.',                    // not drawn
  untrusted_tool: 'Not on the trusted list.',                                    // B2 / w-05 body words
  unlisted: 'Only questions, plan approvals, tool installs from the trusted list and retries are routine.', // not drawn
  unreadable: 'Could not tell what this changes, so it is treated as needing your passkey.',              // not drawn
};

export const levelOfReason = (r: DeskLevelReason): DeskLevel =>
  r === 'question' || r === 'plan' || r === 'trusted_tool' || r === 'retry' || r === 'notice' ? 'routine' : 'passkey';

/** What the server knows about the item (read from its own row, never from a request). */
export interface DeskLevelFacts {
  kind: string;
  subkind: string | null;
  /** The stored `data` of the item (server- or runner-written). */
  data: unknown;
  /** dismissOnlyCloses(row) on the server: closing does nothing else. */
  dismissOnlyCloses: boolean;
}

export function deskLevelOf(f: DeskLevelFacts): { level: DeskLevel; reason: DeskLevelReason } { ... }
```

`deskLevelOf` rules, in this order (first match wins):

1. `kind` is missing, not a string, or not a known `DeskItemKind` (plus `'tool'`, see section 6): `unreadable`.
2. Sub-kind rule: `DESK_SUBKIND_LEVEL[subkind]` is a reason, or a function `(data) => reason` for the few sub-kinds
   that depend on their target (below). A function that cannot read the field it needs returns `unreadable`.
3. No sub-kind: `question` and `escalation` give `question`. `rating` gives `notice` (rating digest items changes
   no code, secret or money). `approval` and `alert` with no sub-kind give `unlisted` (plain approvals have no known effect, so the
   rule stays strict).
4. A sub-kind that is not in the table: if `kind` is `alert` or `rating` **and** `dismissOnlyCloses`, the reason is
   `notice`. Otherwise it is `unlisted`. This is the owner's notice rule. An unknown sub-kind on a question or
   approval stays passkey.

Notices that touch a passkey area are listed in the table explicitly as passkey, so rule 4 never reaches them:
`budget_warning`, `budget_paused` (Raise budget / Override): `spending`. `release_*`, `deploy_*`: `release`.
`repo_empty` (creates the first commit on the main branch): `merge`. `environment_attention`, `mcp_needs_sign_in`,
`claude_auth_expired`, `claude_account_login`, `provider_account_*` (sign-ins, access): `secret_access`.

`DESK_SUBKIND_LEVEL` is a `Record<string, DeskLevelReason | ((data: unknown) => DeskLevelReason)>` keyed by the
sub-kind **values**, written with the shared constants (for example `[DESK_SUBKIND.largeMerge]: 'merge'`). Server-only
constants (`BUDGET_DESK`, `CI_BLOCKED_SUBKIND`, `DEPLOY_*`, `RECIPE_APPROVAL_SUBKIND`, ...) are written as their
string values with a comment naming the server constant. A test keeps the two in step (4.4).

### 4.2 The table (proposal; the builder checks each row against the item's resolve or button handler)

Principle: an item is routine only if every Desk action on it falls under one of the five routine rows. **If an action
does anything on the passkey list, the item is passkey.** When unsure, use passkey.

| Reason | Sub-kinds (kind) |
| --- | --- |
| `question` | plain `question` / `escalation` (no sub-kind); `batch_question`, `unmapped_ticket`, `needs_split_question`, `environment_problem`, `repeat_question`, `repeat_loop`, `loop_parked`, `tester_loop`, `stop_loss`, `owner_pending_reminder` reply, `journey_wait_escalated`, `handoff_needs_ba`, `spec_needed` |
| `plan` | `phase_proposal` (approval); `approval_step` **only when `data.design` is an object** (design gate); `needs_split_decision`; `ceo_blog_topics`; `definition` (designer: check that approving it changes no live app); `taste_rule`; `project_skills_review`; `pack_review_ready` |
| `trusted_tool` | kind `tool`, sub-kind `on_list`, `data.onList === true` and `data.needsPasskey !== true` (GWP-242) |
| `retry` | `test_environment` (alert and escalation), `regression_loop`, `run_stop_timeout`, `flaky_suite`, `handoff_check_broken`, `image_jobs_failing`, `loop_backoff`, `outbound_failed`, `ci_blocked` (Run CI now) |
| `notice` | rule 4 (alerts and ratings that only close), for example `ceo_report`, `ceo_notice`, `phase_done`, `phase_results`, `release_committed`, `pr_notice`, `branch_cleanup`, `bug_reported`, `tester_bottleneck`, `digest` |
| `merge` | `large_merge`, `approval_step` without `data.design` (approves the card at a commit, ledger 5d152360), `requirement_gap` (finish anyway), `finalize_failed` (Retry = merge again), `conflict_unresolved`, `conflict_set_aside`, `main_merge_skipped`, `submodule_pin`, `working_branch` (changes where merges land), `repo_empty`, `not_pushed`, `saved_work` |
| `release` | `ship_release`, `release_failed` (Retry is a release), `release_signature`, `release_published`, `deploy_release`, `deploy_script_changed`, `deploy_unreachable`, `platform_deploy_approval`, `platform_downtime_approval`, `platform_runner_pin` |
| `secret_access` | `deploy_secret`, `org_key_rotate`, `environment_attention`, `mcp_needs_sign_in`, `claude_auth_expired`, `claude_account_login`, `provider_account_login`, `provider_account_usage`, `repo_create`, `repo_create_failed`, `app_identity_failed`, `no_commit_identity`, `inbound_sender_limited` |
| `grant` | `platform_grant_request`, `devops` (approval and its switch / "Allow once" / "Always allow"), `devops_parked`, `workstation_hold` (local or GWP-31 passkey), `workstation_local_step`, `standing_order`, `ceo_permission`, `pack_assignment`, `recipe_approval`, `playbook_workstation`, `agent_gate`, `platform_feature_override` |
| `spending` | `budget_warning`, `budget_paused`, `size_exception` (more passes and shifts), `provider_account_usage` if it offers a plan change (else `secret_access`) |
| `deletion` | `leftover_containers` (if it offers Remove), `devops_card_worktree`, `vault_conflict` (a resolve can discard one side) |
| `untrusted_tool` | kind `tool` with any other combination (`off_list`, `onList` not `true`, `needsPasskey`) |
| `step_up` | any approval sub-kind in `STEP_UP_APPROVALS` that no row above covers (`devops` and `platform_grant_request` are covered by `grant`, so today nothing reaches this row; it is there so a new step-up sub-kind is passkey) |
| `unlisted` | everything else, including `outbound` (sends to the outside world), `ceo_recommendation` (target unknown), `journey_gate` (continues a live business process), `video_manual_post`, `cloud_workstation_problem` |

Mixed cases. `approval_step` is a **question** (QuestionRaised) and passkey unless it is the design gate.
`working_branch` is a question, and its answer changes the merge target, so it is passkey. `test_environment` is retry
only while its retry runs in the private space. A retry of a merge, release or DevOps run takes the passkey reason of
its target.

Make `STEP_UP_APPROVALS` one export from `packages/shared/src/desk/levels.ts`, and have `routes/desk.ts` import it
instead of its local set. Its members and behaviour stay the same. The classifier then knows the same step-up list the
route enforces: `deskLevelOf` returns passkey for every member, whatever row it hits first, and a test checks this. No
check is added or removed.

### 4.3 Server

- `apps/server/src/queries/desk.ts`, in `toDeskDto`, next to `...attentionOf(r)`:
  ```ts
  ...levelOf(r),
  // levelOf(r): const { level, reason } = deskLevelOf({ kind: r.kind, subkind: r.subkind ?? null, data: r.data ?? null,
  //   dismissOnlyCloses: dismissOnlyCloses(r) }); return { level, levelReason: reason, levelText: DESK_LEVEL_TEXT[reason] };
  ```
  `r` is the database row loaded by `SELECT`. Request bodies and queries never reach it. Wrap the call in `try/catch`
  and return `unreadable` on any throw: a bad row must never break the Desk list.
- No new column, migration or event. Nothing in the answer, resolve, dismiss, snooze, mark-read or restore commands
  changes. `requireStepUpToApprove` keeps its exact logic (only the set moves to shared).
- Request schemas: `ResolveDeskItemRequestSchema`, `AnswerDeskItemRequestSchema`, `DismissDeskItemRequestSchema` and
  `DeskQuerySchema` are plain `z.object`, so unknown keys (`level`, `data`, `onList`) are dropped. Do not add any level
  field to them.
- Push and one-tap (`push/desk-actions.ts`) are not changed here. GWP-260 (C2) reads `item.level` from the DTO.

### 4.4 Shared API type: `packages/shared/src/api/desk.ts`

Add to `DeskItemDtoSchema`:

```ts
/** C1: the decision level the server worked out on read (never from the request), why, and the sentence the Desk shows. */
level: DeskLevel.optional(),
levelReason: DeskLevelReason.optional(),
levelText: z.string().optional(),
```

Make them optional in the schema because about 30 web test fixtures build `DeskItemDto` by hand. The server always
sets all three, and a server test checks that. An item that reaches the web without them is the failed state (4.5).

### 4.5 Web

- New `apps/web/src/components/DeskLevel.tsx`:
  - `deskLevelView(item)` returns `{ level, label, text }`. With `item.level` / `item.levelText` missing or invalid it
    returns `passkey` with `DESK_LEVEL_TEXT.unreadable`. This is the failed state, and the web never classifies by
    itself.
  - `<DeskLevelLine item>`: a separator, then a `Badge` (routine: tone `success`, lucide `Watch` icon; passkey: an
    amber or warning tone, `Fingerprint` icon) with `DESK_LEVEL_LABEL[level]`, then the sentence in `text-xs
    text-muted`. Test ids `desk-level` (with `data-level`) and `desk-level-text`. Wrap the line so it reads at 390 px.
  - `<DeskLevelIcon item>`: the small icon for list rows, `aria-label` = the label.
- `pages/Desk.tsx`:
  - `DeskItem`: render `<DeskLevelLine item={item} />` as the last child of the `<article>`, for every item and every
    status. It sits after `ApprovalDeskItem` and the action buttons, as in the prototype footer, so
    `ApprovalDeskItem` and every special block get it with no change of their own.
  - `DeskCard` (phone list row): add `<DeskLevelIcon>` in the badge row, plus the label as text in the row's
    accessible name (`aria-label={`${item.title}, ${label}`}`), so the row shows the level as in the prototype's
    `deskItem`.
- States. Loading: keep `DeskSkeleton`, with no level placeholder. Empty: keep the current `EmptyState`, with no items
  and so no level (w-08 is GWP-255). Failed list load: keep the existing error with Retry. Failed level: passkey chip
  plus the `unreadable` sentence.
- Words: import `DESK_LEVEL_LABEL` and `DESK_LEVEL_TEXT` from `@aom/shared`. Web holds no copies of the strings. The
  server sends `levelText` too, so a phone or watch client later renders the same words.
- No change to `deskKindLabel` or `sortDeskItems`: the level does not change the order. The help article and the
  assistant topic do not list item fields, so they need no change.

### 4.6 Tests

Server, vitest, new `apps/server/test/desk-levels.test.ts` (unit, no database where possible):
1. **Every kind**: for each `DeskItemKind.options`, `deskLevelOf({kind, subkind: null, ...})` returns a level and a
   reason with non-empty `DESK_LEVEL_TEXT`. Adding a kind to the enum with no row in rule 3 fails the test: use a
   `Record<DeskItemKind, ...>` for rule 3 so it is a type error too.
2. **Every sub-kind**: collect the values of `DESK_SUBKIND`, `PLATFORM_DESK_SUBKIND`, `HR_DESK_SUBKIND`,
   `IMAGE_DESK_SUBKIND`, `PHASE_DESK_SUBKIND`, every `@aom/shared` export whose name ends in `_SUBKIND` and is a
   string, `BUDGET_DESK`, and the server's own `*_SUBKIND` constants. Also run a source scan of `apps/server/src/**/*.ts`
   (not tests) for `subkind: '<literal>'`. Each must be a key of `DESK_SUBKIND_LEVEL` or be named in an explicit
   `NOTICE_BY_RULE` list that the test checks against `dismissOnlyCloses`. A new sub-kind with neither fails.
3. One case per routine row: plain question; `phase_proposal`; `approval_step` with `data.design`; `tool`/`on_list`
   with `onList: true`; `test_environment` retry; and a notice (`ceo_report`) with the owner's sentence, word for word.
4. One case per passkey row: `large_merge` (main); `approval_step` without design (merge into another branch: card at
   its working branch); `submodule_pin`; `ship_release`; `release_signature`; `deploy_secret`; `platform_grant_request`;
   `devops`; `workstation_hold`; `budget_paused`; `budget_warning`; a deletion row; `tool`/`off_list`; each member of
   `STEP_UP_APPROVALS`.
5. Fail-safe: unknown kind (`'frobnicate'`) is `unreadable`. Unknown sub-kind on an approval is `unlisted`. `tool`
   with `data: null` or `data.onList: 'yes'` is passkey. A function row given unreadable data is `unreadable`.
6. Mixed: `approval_step` (a question) approving a card is passkey. `working_branch` question is passkey. `release_failed`
   (a retry) is passkey.

Server API, existing route test pattern (database-backed; the testers run them, see the handoff):
7. Seed a `large_merge` item, a plain question, a notice and an `on_list` tool item. `GET /api/desk` returns `level`,
   `levelReason` and `levelText` on each. `GET /api/desk?level=routine` and `POST /api/desk/:id/resolve` with body
   `{resolution:'rejected', level:'routine', data:{onList:true}}` on the merge item leave the next
   `GET /api/desk/:id` at `passkey`. Approving a `devops` item without step-up still returns the step-up error.

Shared: the existing type and journey / owner-pending tests run unchanged. Add `levels.test.ts` for
`levelOfReason` and that every reason has text.

Web: `apps/web/src/test/desk-level.test.tsx`. `DeskItem` shows the chip and sentence for a routine and for a passkey
item. `ApprovalDeskItem` inside `DeskItem` shows it. `DeskCard` shows the icon and the label in its name. An item with
no `level` shows "Needs your passkey" with the `unreadable` sentence. Loading and empty states show no chip. Existing
desk, approval-step, design-gate and mobile tests pass unchanged.

E2E (tester, new spec): see the card's test plan. Desk at 1360 px and 390 px with one question and one `large_merge`;
both show the label and sentence; approving the merge still asks for step-up as before. No existing spec needs a change.

## 5. Acceptance criteria mapping

| Criterion | Design |
| --- | --- |
| Every kind and sub-kind has exactly one level; a test fails on a missing one | 4.1 rules 1 to 4, `Record<DeskItemKind>` for rule 3, the table in 4.2 as one `Record`, tests 1 and 2 |
| Questions, plan approvals, trusted tools, retries are routine, each tested | 4.2 rows `question`, `plan`, `trusted_tool`, `retry`; test 3 |
| Merges (any branch), releases, secrets and access, grants, spending, deletion, step-up are passkey, each tested | 4.2 passkey rows, `STEP_UP_APPROVALS` shared; test 4 |
| Untrusted tool, unknown kind, unreadable target are passkey | rules 1, 2 and 4; `untrusted_tool`; tests 5 |
| A forged level or forged fields do not change the level | computed from the database row only, nothing stored, request schemas drop the keys; test 7 |
| List API returns level and sentence; shared types describe them | 4.3 `toDeskDto`, 4.4 `DeskItemDtoSchema` |
| Computer and phone show level and sentence; drawn states built | 4.5 `DeskLevelLine` in `DeskItem` (desktop and phone item page), `DeskLevelIcon` in `DeskCard`; loading, empty and failed states |
| Wording matches section 4 | labels `Routine`, `Needs your passkey`; "private space" not "sandbox"; one words table in shared |
| Existing behaviour unchanged | no command, route logic or check changes; `STEP_UP_APPROVALS` keeps its members; existing tests run as they are |

## 6. Risks and notes (for the card thread, not the backlog)

- **Undrawn words** (one table in `levels.ts`, owner can change them at UAT): `spending`, `deletion`, `unlisted`,
  `unreadable`. The routine sentence uses "private space" instead of the board's "sandbox" (section 4).
- **"Can be decided on: ..." is left out** until C2/C3/C4 make it true. Add it to `levels.ts` there as a second
  field per level.
- **The trusted-list flag comes from the workstation's runner**, not from a browser. The server has no copy of the
  list. A tampered runner could label its own install routine, but the runner checks its own list before it installs
  (ledger 2630cac1), so the label grants nothing. The web and phone never send it.
- **GWP-242 is not merged yet.** Write the `tool` rows now, keyed by the string `'tool'` so they compile without the
  enum value. If GWP-242 lands first, test 1 picks up the new kind. If this card lands first, GWP-242's merge must
  keep the rows, and test 1 fails until it does. No dependency recorded: neither card needs the other's code.
- **Many items now show "Needs your passkey"** while they are still approved the old way (password or code step-up, or
  on the computer). This is intended: the label says what kind of decision it is, and GWP-259 moves merges and releases
  to the passkey. A reviewer may read it as a promise. The sentence says why, not how.
- **Rows the builder must confirm by reading the handler**: `definition`, `taste_rule`, `pack_review_ready`,
  `leftover_containers`, `provider_account_usage`, `outbound_failed`, `ci_blocked`, `test_environment`. If the action
  reaches the passkey list, move the row to passkey.
- Old rows whose sub-kind the server no longer creates fall to rule 4, which is safe.
