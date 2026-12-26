# GWP-417 Involvement levels, build 2/4: the Settings > Ada screen

Design for the "How involved you are" screen of GW2-07 section 8.2: the level, the per-kind switches, "Go with your recommendations", and the "Always yours" rows. Web, plus a few pure additions in `packages/shared`. Storage, the overlay and the API come from GWP-416. This card adds no server-side policy logic.

Sources read: `docs/design/v2/GW2-07-INVOLVEMENT-LEVELS.md` (sections 1, 2, 4.1, 5, 7, 8.2, 13), `GW2-07-involvement-boards.html` (inv-03, p-inv-03, inv-04, inv-05, inv-06), `GW2-06-ADA-POLICY-SCREENS.md` (ada-05, ada-06, ada-14, ada-17, ada-18), `apps/web/src/pages/Ceo.tsx`, `components/ceo/AuthorityTab.tsx`, `api/queries/ceo.ts`, `pages/settings/*`, `router.tsx`, `components/ui/Toast.tsx`, `components/ui/Chips.tsx`, `packages/shared/src/ceo/policy.ts`, `packages/shared/src/api/ceo.ts`, `apps/server/src/ceo/commands.ts` (`updateCeoPolicy`), `apps/server/src/routes/ceo.ts`, `apps/web/src/test/ceo-authority.test.tsx`, `e2e/tests/ceo-document-policy.spec.ts`, `help/articles/your-ceo.md`, `help/page-help-content.ts`.

Revision 2 (after GWP-416 landed, commit 46013d6e1) also read: `packages/shared/src/ceo/involvement-schema.ts`, `packages/shared/src/ceo/involvement.ts`, `packages/shared/test/ceo-involvement.test.ts`, the landed `updateCeoPolicy` / `resetCeoPolicy` and the `/api/ceo/policy` routes, and ledger entry bfda0274 (open question 3 answered).

## 0. Revision 2: what GWP-416 changed in this design

| # | Assumption | Result | What changes here |
| --- | --- | --- | --- |
| 1 | 416 exports `INVOLVEMENT_LEVELS`, `INVOLVEMENT_KINDS`, `InvolvementSchema`, optional `CeoPolicySchema.involvement` (absent = Hands-on) | **Partly wrong.** The names exist (`involvement-schema.ts`, re-exported from `@aom/shared` through `ceo/index.ts`). But there are **eleven** kinds: `sensitive_code` ("Changes to sensitive code") was added, because open question 3 was answered yes (ledger bfda0274: Ada at Hands-off, Ask me at Check-ins and Hands-on). 416's `INVOLVEMENT_KIND_LABEL` does **not** use the GW2-07 words. | The screen has **11 switch rows** (5.4). The "no 11th switch" rule is dropped. The labels come from the new words file, not from `INVOLVEMENT_KIND_LABEL`. Point `INVOLVEMENT_KIND_LABEL` at those words so the server's 409 message and the screen agree (5.1). |
| 2 | 416 exports the level presets, the reserved-key preset per level and the switch-to-key mapping | **Partly wrong.** Presets exist: `INVOLVEMENT_PRESETS[level]`, `GO_WITH_RECOMMENDATIONS_PRESET[level]`, `involvementPreset(level)`, `NEW_ORG_INVOLVEMENT`. The level-change rule exists: `changeLevel(cur, level, keepLooser)`. The comparison exists: `involvementLoosening(before, after)`. **Not exported:** the reserved-key mapping. It is inline in `applyInvolvement`: `finish_without` → `finalize_merge`, `hiring` → `definition_approval`, and level-only `completion_action` (not Hands-on), `outbound` and `taste_rules` (Hands-off). | `involvement-change.ts` reuses 416's presets, `changeLevel` and `involvementLoosening` and never copies them. Add only `INVOLVEMENT_GOVERNED_RESERVED`, the set of keys the overlay sets. A unit test probes `applyInvolvement` and asserts the set matches it (5.2). |
| 3 | Switch 10 is always stored as `'owner'`; its hand-over is `production_deploy`/`release_publish` in `delegated` | **Holds, with one detail.** The schema refuses `kinds.release_production = 'ada'`. The overlay never touches either key (`ALWAYS_YOURS_RESERVED`). But 416's `effectiveSwitch(p, 'release_production')` reads **only `release_publish`**. | Use 416's `effectiveSwitch` for the value every row shows. Do not write a second `switchValue`. |
| 4 | There is a hand-set marker for `goWithRecommendations` | **Wrong.** `handSet` holds kinds only. `changeLevel` always resets go-with to the new level's preset. | Add the optional `goWithRecommendationsSet?: boolean` to `InvolvementSchema` and the `Involvement` interface. `changeLevel` keeps the value when it is set (5.2). This is a shared schema and pure-function change, not server logic: the server stores what parses. |
| 5 | `PUT /api/ceo/policy` stores involvement with the owner check, the `CeoPolicyChanged` audit and the `confirmDelegation` rule | **Holds, with a new rule.** The server also refuses **any loosening** without `confirmDelegation: true`, with 409 `involvement_unconfirmed`. Loosening means a kind going from owner to Ada, go-with going on, or the level moving towards Hands-off. It records `confirmedInvolvement` on the event. A PUT without an `involvement` block keeps the stored one. Reset keeps involvement. The response also carries `involvement` and `effective`, which the `CeoPolicyDto` type does not declare. | Every save from this screen sends `confirmDelegation: true` exactly when `involvementLoosening(saved, next)` is non-empty or `delegated` gains a key (5.3). The dialogs on this screen are the confirmation. Read the involvement with `involvementOf(q.data.policy)`; no DTO change is needed. |
| 6 | `CeoPolicyDto` gets no "last changed by/at" | **Holds.** | No "Last changed by" line. |

Two smaller things the landed code settles:

- **Board inv-05 versus 416's `changeLevel`.** `changeLevel` drops a hand-set kind from `handSet` when it equals the new preset. Only a stricter one, or a looser one the owner keeps, stays. This card follows 416. The sheet's "These stay as you set them:" lists only the hand-set "Ask me" switches whose new preset is "Ada decides", which is the 7.2 wording "stricter hand-set switches". The component test changed accordingly (section 7).
- **New organizations start at Check-ins** (`NEW_ORG_INVOLVEMENT` in provisioning). Only an organization without an `involvement` block shows Hands-on with the 7.3 line.

## 1. The question

Where does the screen live in today's code, how does it save, and how does a level change turn into one policy save that follows GW2-07 section 7.2, without redefining what GWP-416 provides?

## 2. Findings

1. **The planning note's premise is wrong.** `AuthorityTab.tsx` has **no sub-tabs**. It is one page of four panels with **one page-wide draft and one Save button** (`draft` state, `ceo-policy-save`). The tabs "What Ada may do / Limits / Only you decide" are the GW2-06 design, which is not built yet.
2. **Settings > Ada can exist now.** The 2.0 Settings frame is built: `pages/settings/SettingsLayout.tsx` has `SETTINGS_NAV` (Overview, Computers, AI accounts, Code hosting, Tools, Phones and watches, Organization), routed in `router.tsx` under `/settings`. Board inv-03 draws **"Ada" between "Phones and watches" and "Organization"**. GWP-418's setup line ("You can change this at any time in Settings > Ada.") depends on that place existing.
3. **A per-change save does not fit inside AuthorityTab.** GW2-07 8.2 says each change saves on its own, with 30 seconds of Undo. AuthorityTab keeps a whole-policy draft. If the new controls lived on the same page, each per-change save would either carry the unsaved draft along or be wiped out by it.
4. **API (as landed).** `PUT /api/ceo/policy` (`useSaveCeoPolicy`) takes `{ policy, confirmDelegation?, note? }`. It is owner only, and the server sets `version = stored + 1`. There is **no optimistic-concurrency check**: the last write wins. A newly added `delegated` key needs `confirmDelegation: true` (409 `delegation_unconfirmed`), and **so does any involvement loosening** (409 `involvement_unconfirmed`). `GET /api/ceo/policy` needs at least admin and returns `{ policy, defaults, canEdit, involvement, effective }`. Members get 403. It returns 404 when there is no CEO.
5. **Toasts** (`components/ui/Toast.tsx`) dismiss after a hard-coded 5000 ms. The design needs 30 s of Undo.
6. **`Segmented`** (`ui/Chips.tsx`) is the existing two-way control (`role="radiogroup"`, buttons with `aria-pressed`). It has no `disabled` prop.
7. **"Confirm it's you"** (step-up) is server-driven: a `step_up_required` 403 triggers it. The CEO policy PUT does not require it. GW2-06 question 4 (passkey for loosening) has no owner answer in the ledger.
8. **GW2-07 open question 3 is answered** (ledger bfda0274): the eleventh switch "Changes to sensitive code" exists. The other open questions have no owner answer.
9. **Tests**: `apps/web/src/test/ceo-fixtures.tsx` has `stubApi(role, routes)` and `wrap(node, path)`. E2E: `e2e/tests/ceo-document-policy.spec.ts` is the pattern. No existing spec covers involvement.
10. **416's labels differ from GW2-07.** Examples: "Finishing a card without a requirement" against "Finish without a requirement"; "Extra passes when a card hits its cap" against "More attempts for a stuck card"; "New roles and hiring" against "Hiring and new roles". Only `apps/server/src/ceo/commands.ts` uses `INVOLVEMENT_KIND_LABEL`, in the 409 message.

## 3. Options for the home of the screen

| Option | For | Against |
| --- | --- | --- |
| A. New first sub-tab inside AuthorityTab (planning note) | Close to today's policy UI | The sub-tabs do not exist. It mixes per-change saves with the page draft (finding 3). |
| B. New top-level CEO page tab `?tab=involvement` | No draft clash | Not "Settings > Ada". The setup line in GWP-418 would point nowhere. |
| **C. New `/settings/ada` section in the 2.0 Settings frame (recommended)** | Matches GW2-07 8.2 and board inv-03. The setup text becomes true. It is its own page, so there is no draft clash. | Adds one nav entry and one route, which is small. |

**Recommendation: C.** Also add one line at the top of AuthorityTab pointing there (5.6).

## 4. What is used from GWP-416 (landed)

From `@aom/shared` (`packages/shared/src/ceo/involvement-schema.ts` and `involvement.ts`). Never redefine any of these:

- Schema and types: `INVOLVEMENT_LEVELS`, `InvolvementLevel`, `INVOLVEMENT_KINDS` (11), `InvolvementKind`, `SwitchValue`, `InvolvementSchema`, `Involvement`.
- Presets: `INVOLVEMENT_PRESETS`, `GO_WITH_RECOMMENDATIONS_PRESET`, `involvementPreset(level)`.
- Reading: `involvementOf(policy)` (absent = Hands-on preset), `effectiveSwitch(policy, kind)` (switch 10 = `release_publish` delegated), `switchBasis(policy, kind)`.
- Changing: `changeLevel(cur, level, keepLooser)` and `involvementLoosening(before, after)`.
- The overlay: `applyInvolvement(policy)`. Used only in a unit test, to prove `INVOLVEMENT_GOVERNED_RESERVED`.
- `ALWAYS_YOURS_RESERVED` (the keys the overlay never touches).

## 5. Design

### 5.1 Files

| File | Change |
| --- | --- |
| `packages/shared/src/ceo/involvement-words.ts` (new; export from `ceo/index.ts`) | Every GW2-07 screen word in one place, so GWP-418 reuses it. It holds: the level titles, one-lines and "What this means" help (section 1); the question title and sub-line; the six "Always yours" rows (section 1); the **11** switch labels and one-lines in `INVOLVEMENT_KINDS` order (section 2, and the line 67 proposal for `sensitive_code`); the values `'Ada decides'` / `'Ask me'`; the go-with title and line (4.1); the section 13 glossary; the sheet words (7.2, inv-05); and the undrawn words of 5.8, each marked `// not drawn`. Switch labels are typed `Record<InvolvementKind, { label: string; line: string }>`, so a 12th kind fails to compile. |
| `packages/shared/src/ceo/involvement-schema.ts` | (a) `INVOLVEMENT_KIND_LABEL` takes its values from the words file, so the 409 text uses the same words. Import from the words file, which has no schema import, so there is no cycle. (b) Add `goWithRecommendationsSet: z.boolean().optional()` to the object and `goWithRecommendationsSet?: boolean` to `interface Involvement`. Nothing else changes. |
| `packages/shared/src/ceo/involvement.ts` | `changeLevel`: when `old.goWithRecommendationsSet` is true, keep `old.goWithRecommendations` and the flag on the result. That is the only change; the existing tests stay green. |
| `packages/shared/src/ceo/involvement-change.ts` (new) | Pure helpers for the screen (5.2), built on 416's functions. |
| `packages/shared/test/involvement-change.test.ts` (new) | Unit tests of 5.2, plus one `changeLevel` go-with test. |
| `apps/web/src/pages/settings/SettingsLayout.tsx` | Add `{ to: '/settings/ada', label: 'Ada', icon: <UserCog/> }` between "Phones and watches" and "Organization". Hide it when the active org role is `member` (ada-18). Filter `SETTINGS_NAV` at render with `useActiveOrgRole()`. |
| `apps/web/src/router.tsx` | `{ path: '/settings/ada', element: <SettingsAda /> }` inside the `/settings` children. |
| `apps/web/src/components/shell/Breadcrumbs.tsx` | `['/settings/ada', () => [{ label: 'Settings', to: '/settings' }, { label: 'Ada' }]]`. |
| `apps/web/src/pages/settings/SettingsAda.tsx` (new) | Page: header "Ada", sub "What Ada does on her own, what she asks you first, and her limits." (inv-03). Role gate. Hosts `InvolvementTab`. |
| `apps/web/src/components/ceo/InvolvementTab.tsx` (new) | The screen (5.4). |
| `apps/web/src/components/ceo/LevelChangeDialog.tsx` (new) | The inv-05 sheet (5.5). |
| `apps/web/src/components/ui/Toast.tsx` | Optional third argument `{ durationMs }` on `success`/`info` (default 5000), so Undo toasts can last 30 000 ms. Backward compatible. |
| `apps/web/src/components/ceo/AuthorityTab.tsx` | Only a `Callout` at the top with a link to `/settings/ada` (5.6). |
| `apps/web/src/help/articles/your-ceo.md` | New section `## How involved you are {#involvement}` (5.7). Add `involvement` to `keywords`. One sentence in `#authority` that points to it. |
| `apps/web/src/help/page-help-content.ts` | A `'/settings/ada'` entry (title "Ada", intro; controls: level, What comes to you, Go with your recommendations, Always yours; `article: 'your-ceo#involvement'`). |
| `apps/web/src/test/settings-ada-involvement.test.tsx` (new) | Component tests (section 7). |
| `e2e/tests/settings-ada-involvement.spec.ts` (new; the tester's work) | E2E (section 7). |

No change to `api/queries/ceo.ts`: `useCeoPolicy` and `useSaveCeoPolicy` cover it. `useResetCeoPolicy` is **not** used (choosing a level is the reset, 8.2). No server code.

### 5.2 Shared logic (`involvement-change.ts`)

```ts
import {
  type CeoPolicy, type Involvement, type InvolvementKind, type InvolvementLevel, type OwnerReservedKey,
  DEFAULT_CEO_POLICY, INVOLVEMENT_KINDS, INVOLVEMENT_PRESETS,
  changeLevel, effectiveSwitch, involvementLoosening, involvementOf,
} from '...';

/** Reserved keys the overlay sets from a switch or a level (mirror of applyInvolvement; a test probes it). */
export const INVOLVEMENT_GOVERNED_RESERVED: readonly OwnerReservedKey[] =
  ['finalize_merge', 'definition_approval', 'completion_action', 'outbound', 'taste_rules'];

/** "Changed by you": hand-set and different from the current level's preset. */
export const changedByYou = (inv: Involvement, k: InvolvementKind) =>
  inv.handSet.includes(k) && inv.kinds[k] !== INVOLVEMENT_PRESETS[inv.level][k];

/** One switch: value set, kind added to handSet (kept unique). Throws for 'release_production'. */
export function setSwitch(p: CeoPolicy, k: InvolvementKind, v: 'ada' | 'owner'): CeoPolicy;

/** Go with your recommendations: value set, goWithRecommendationsSet = true. */
export function setGoWith(p: CeoPolicy, on: boolean): CeoPolicy;

/** The confirmDelegation flag the server needs for this save (finding 4). */
export const needsConfirm = (saved: CeoPolicy, next: CeoPolicy) =>
  involvementLoosening(saved, next).length > 0 || next.delegated.some((k) => !saved.delegated.includes(k));

export interface LevelChangePlan {
  nowAskYou: InvolvementKind[];       // effective 'ada' -> 'owner'
  nowAdaDecides: InvolvementKind[];   // effective 'owner' -> 'ada'
  staySet: InvolvementKind[];         // hand-set 'owner' whose new preset is 'ada'
  keepChoices: Array<{ kind: InvolvementKind } | { reserved: OwnerReservedKey }>; // Keep off by default
  goWith: { from: boolean; to: boolean };
  moreFreedom: boolean;               // involvementLoosening(saved, apply([]).policy).length > 0
  apply(keep: Array<InvolvementKind | OwnerReservedKey>): { policy: CeoPolicy; confirmDelegation: boolean };
}
export function planLevelChange(p: CeoPolicy, to: InvolvementLevel): LevelChangePlan;
```

Every helper starts from `involvementOf(p)`. Writing any helper's result stores an `involvement` block. That is right: an absent block is Hands-on, and saving makes it explicit.

`planLevelChange` rules (GW2-07 7.2), built on 416's `changeLevel`:

- **Kinds:** `involvement = changeLevel(involvementOf(p), to, keptKinds)`. 416 already implements the rule: preset, stricter hand-sets kept, looser hand-sets reverted unless kept. Do not reimplement it.
- **`staySet`** = old `handSet` kinds stored as `'owner'` whose `INVOLVEMENT_PRESETS[to]` is `'ada'`.
- **`keepChoices` (kinds)** = old `handSet` kinds stored as `'ada'` whose new preset is `'owner'`. `release_production` can never appear, because the schema forbids `'ada'`.
- **Go-with:** with the `changeLevel` change of 5.1, a hand-set value is kept. Otherwise it becomes the new level's preset.
- **`keepChoices` (own hand-overs):** keys in the stored `policy.delegated` that are not in `INVOLVEMENT_GOVERNED_RESERVED` and not in `DEFAULT_CEO_POLICY.delegated`. Examples: `production_deploy`, `release_publish`, `mass_cancel`, `devops_destructive`, `repo_create`. The overlay never writes into the stored `delegated`, so whatever is there beyond the defaults is the owner's own. A governed key the owner once delegated by hand is overridden by the switch anyway at any non-default level, so it is not listed. Unticked, the key is removed from `delegated`. Show `production_deploy` and `release_publish` as one row, "Release to production" (both keys together), when both are present.
- **`apply(keep)`** returns the policy with the new `involvement` and the filtered `delegated`. `confirmDelegation = needsConfirm(p, policy)`. That is true for any move towards Hands-off and for Keep on a looser kind, and the sheet is that confirmation.
- `nowAskYou` / `nowAdaDecides` compare `effectiveSwitch` before and after, for all 11 kinds. Switch 10 changes only through a removed `release_publish`.
- Moving to the same level is a no-op: no dialog, no save.
- The function never changes `classes`, `desk`, `minConfidence` or `limits` (7.2: "Kept in every case").

**Hard guarantees, asserted by tests:**

- No helper ever produces `kinds.release_production === 'ada'` (`InvolvementSchema.parse` of the result succeeds).
- No helper adds a `delegated` key. `apply` only keeps or removes existing ones.
- `INVOLVEMENT_GOVERNED_RESERVED` equals the set of keys whose effective delegation differs between `applyInvolvement` of an all-`'ada'` Hands-off policy and an all-`'owner'` Check-ins policy, each with `delegated` set to all `OWNER_RESERVED_KEYS` and then to `[]`. The test fails if 416's overlay mapping changes.
- `planLevelChange(p, 'hands_on').apply([])` with nothing hand-set gives `involvementOf(result)` deep-equal to `involvementPreset('hands_on')`.

### 5.3 Saving

One helper in `InvolvementTab`:

```ts
const save = useSaveCeoPolicy();
function commit(next: CeoPolicy, opts: { toast: string; undo: CeoPolicy | null }) {
  const saved = q.data!.policy;
  save.mutate({ policy: next, confirmDelegation: needsConfirm(saved, next) || undefined, note: 'involvement' }, {
    onSuccess: () => toast.success(opts.toast, opts.undo
      ? { label: 'Undo', onClick: () => save.mutate({ policy: opts.undo!, confirmDelegation: true, note: 'involvement undo' }) }
      : undefined, { durationMs: 30_000 }),
  });
}
```

- Always build `next` from **`q.data.policy` (the last saved policy)**, never from a local draft. Every control renders straight from `q.data`. While `save.isPending`, disable the controls so two changes do not race.
- `confirmDelegation` is sent **only** when the change gives freedom (`needsConfirm`), and only after the screen's own confirmation (switch dialog, go-with dialog, level sheet). Taking freedom away never sends it. A test asserts both directions.
- **Undo** puts back the previous saved policy's `involvement` and `delegated`, merged into the latest saved policy. It sends `confirmDelegation: true`: an Undo of a tightening re-loosens, and the server would refuse it otherwise (409 `involvement_unconfirmed`). The owner had that state seconds ago, so Undo shows no confirmation.
- Errors: `<ErrorBox error={save.error} />` under the cards. A 409 `involvement_unconfirmed` or `delegation_unconfirmed` means a bug in `needsConfirm`, and the box shows the server's text.
- No conflict UI (GW2-06 ada-07): the API has no version check.

### 5.4 The screen (`InvolvementTab`, board inv-03)

Data: `useCeoPolicy()`. `inv = involvementOf(q.data.policy)`. Owner check: `q.data.canEdit`. Five blocks, each a `Panel`:

1. **"How involved do you want to be?"** A radio group (`role="radiogroup"`, `aria-label="How involved do you want to be?"`) with three rows. Each row has a native radio (`name="involvement-level"`), the title in bold (Hands-off / Check-ins / Hands-on) and the one-line. Below sits a `Disclosure` "What this means" with the selected level's longer help. When `q.data.policy.involvement` is absent (7.3), Hands-on is checked and "This is how Guildwise has worked for you so far." shows under it. Selecting another level opens `LevelChangeDialog`. Nothing saves before its confirm. `data-testid="involvement-level"`.
2. **"What comes to you"**, sub 'Ada asks you first about "Ask me". Everything else is in her daily report.' **Eleven rows in `INVOLVEMENT_KINDS` order** (switch 10 "Release to production", then "Changes to sensitive code"). Each row has the GW2-07 label, the "Changed by you" `Badge` when `changedByYou`, the one-line, and a `Segmented` with `Ada decides` / `Ask me` (`label` = the switch label). The value is `effectiveSwitch(policy, k)`. `data-testid="involvement-kind-<kind>"`.
   - **Switch 10 "Release to production"** has no `Segmented`. It shows a `Badge` with the value ("Ask me", or "Ada decides" when `release_publish` is delegated) and a `ButtonLink` "Hand to Ada..." to `/org/ceo?tab=authority#reserved`. When it is already handed over, the link reads "Change...". There is no second hand-over path and no passkey step. Test id `involvement-kind-release_production`; the test asserts there is no radiogroup inside it.
   - **Switch 11 "Changes to sensitive code"** is a normal switch, like 1 to 9.
   - Clicking "Ask me" saves at once (rule G6). Toast: "Saved. Ada now asks you first: <label>." with Undo.
   - Clicking "Ada decides" opens a `ConfirmDialog`: title "Let Ada decide this on her own?", body "<label>: <one-line>" followed by "From now on Ada decides this without asking you. Each decision is in her daily report, where you can correct it.", confirm "Let Ada decide", cancel "Back". On confirm it saves with `confirmDelegation: true`. Toast: "Saved. Ada now decides: <label>." with Undo.
3. **"Go with your recommendations"**, with the 4.1 line ("When Ada would only suggest something, she does it instead of waiting for you. Everything she does this way is in her daily report, where you can correct it."). A `Segmented` `On` / `Off`. Turning it on confirms first: title "Go with Ada's recommendations?", body = the 4.1 line plus "She never does this for what can't be undone or what you set to "Ask me".", confirm "Turn on", cancel "Back". Turning it off saves at once. Either way `setGoWith` marks it hand-set. Toasts: "Saved. Ada now goes with her recommendations." / "Saved. Ada now waits for you on her recommendations." with Undo. `data-testid="involvement-go-with"`.
4. **"Always yours"**, sub "No level or switch can hand these to Ada." Static rows from the words file, each with a `Lock` icon and a neutral `Badge` "Always yours". **No control of any kind.** Show the five rows drawn on inv-03. The sixth section 1 row ("Releases to your live site, unless you hand them to Ada") is represented by switch 10. `data-testid="involvement-always-yours"`.
5. **Footer note** (inv-03): "Never asked at Hands-off and Check-ins: red CI, flaky tests, pin bumps, rebases and merges into the working branch. The team handles them; Ada's daily report lists them under "Handled by the team"." Hidden at Hands-on. It is followed by a link "See what Ada did" to `/org/ceo?tab=activity`. There is **no reset button** and no "Last changed by" line.

**Read-only (admin, `canEdit === false`, ada-17):** a `Callout tone="info"` "Only the owner can change how involved you are. You can read it here." (`data-testid="involvement-readonly"`). The level shows as text and every switch value as a `Badge`: no radio, `Segmented` or button. Do not add `disabled` to `Segmented`; render a badge instead.

**Member (ada-18):** `SettingsAda` checks `useActiveOrgRole()`. A member gets `EmptyState` with title "Ada's settings are for owners and admins", description "Ask the owner if something Ada does needs to change." and a `ButtonLink` "Back to Settings". The policy is never fetched.

**No CEO yet:** if `useCeoStatus()` says `!hired`, show "Your CEO is being set up." and no controls.

### 5.5 The level-change sheet (`LevelChangeDialog`, board inv-05)

`plan = planLevelChange(q.data.policy, to)`. A `ConfirmDialog` (or `Dialog`, if `ConfirmDialog` cannot hold tick boxes) with:

- **Title:** `Change to <Title>?`.
- **Hands-on only**, under the title: "Guildwise will ask you as it does today."
- **"These now ask you:"**: the labels in `plan.nowAskYou`. When moving to Hands-on, add "Red CI, flaky tests, pin bumps, rebases and merges".
- **Towards more freedom:** "Ada will decide these without asking you: <labels of nowAdaDecides>." It is followed by '"Go with your recommendations" turns on.' when go-with goes from off to on, and by "Release to production stays yours." unless it is handed over.
- **"These stay as you set them:"**: `<label>: Ask me` for each item in `plan.staySet`.
- **"You handed these to Ada yourself. Keep them?":** one tick box per `keepChoices` item, off by default. The label is the switch label or `OWNER_RESERVED_LABEL[key]`.
- **Closing line:** "Ada's past decisions and the rules you taught her stay as they are."
- **Buttons:** `Change to <Title>` (primary) and "Cancel". Cancel sends nothing; the radio renders from `q.data`.
- **Confirm:** `const { policy } = plan.apply(keep)`, then `commit(policy, { toast: 'Saved. You are on <Title>.', undo: saved })`. `commit` derives `confirmDelegation` from `needsConfirm`.
- **The sheet is the confirmation for giving Ada more freedom.** No passkey: GW2-06 Q4 is unanswered. Leave a code comment saying the passkey would be added in this confirm, the one place.

### 5.6 AuthorityTab pointer

At the top of `AuthorityTab`: `Callout tone="info"` "How much comes to you, and what Ada decides for you, is set in Settings > Ada." with a link "Open Settings > Ada" to `/settings/ada`. Nothing else changes. The inv-04 chips are out of scope (section 9).

### 5.7 Help text (`your-ceo.md`, new section after `#authority`)

> ## How involved you are {#involvement}
>
> In **Settings > Ada** you choose how much comes to you. **Hands-off**: Ada and the team decide everything except what only you can do. You get a daily report and can undo. **Check-ins**: like hands-off, but Ada asks you first about the kinds of decision you pick. **Hands-on**: Guildwise asks you as it does today. Ada handles only what you have already let her handle.
>
> Under **What comes to you** each of eleven kinds of decision is set to **Ada decides** or **Ask me**. Choosing a level sets them all. A switch you change yourself shows **Changed by you**. When you change the level later, a switch you set to Ask me yourself stays, and things you handed to Ada yourself are listed so you can keep them. **Release to production** is never set by a level: only handing it to Ada yourself changes it. **Changes to sensitive code** covers merging cards that touch sign-in, permissions, secrets, data or billing. **Go with your recommendations**: Ada acts on what she would have suggested, except what can't be undone and what you keep. **Always yours** lists what no level or switch can hand to Ada: secrets, sign-ins and provider keys; billing and budgets; who is in your organization and what they may do; this choice itself; deleting projects or data; releases to your live site, unless you hand them to Ada. Each change saves at once, with Undo for 30 seconds. Giving Ada more freedom asks you to confirm first. Only the owner can change it; admins can read it.

Add to `#authority`: "How involved you are, set in **Settings > Ada**, decides some of these rows for you."

### 5.8 Words not drawn in GW2-07 (in `involvement-words.ts`, marked `// not drawn`)

- Read-only callout: "Only the owner can change how involved you are. You can read it here."
- Member empty state: "Ask the owner if something Ada does needs to change."
- Switch confirm: "Let Ada decide this on her own?", "From now on Ada decides this without asking you. Each decision is in her daily report, where you can correct it.", "Let Ada decide", "Back".
- Go-with confirm: "Go with Ada's recommendations?", "Turn on".
- Toasts: "Saved. Ada now decides: <label>.", "Saved. Ada now asks you first: <label>.", the go-with toasts of 5.4, and "Saved. You are on <Title>."
- Switch 10 when handed over: "Ada decides" and "Change...".
- AuthorityTab pointer: "How much comes to you, and what Ada decides for you, is set in Settings > Ada.", "Open Settings > Ada".
- Switch 11 label and line: from the GW2-07 line 67 proposal, which the owner's answer adopted. "Changes to sensitive code" / "Merging a card that touches sign-in, permissions, secrets, data or billing (owner approval for high-risk cards)."

## 6. Risks

1. **Two label sets.** If the screen used 416's `INVOLVEMENT_KIND_LABEL`, it would break the "words exactly as GW2-07" constraint. Mitigation: one words file, and the label map reads from it (5.1).
2. **Missing `confirmDelegation`.** A loosening without it is refused with 409. Mitigation: `needsConfirm` is used in one place, and tests cover both directions.
3. **Last write wins.** This is the same as today's Authority tab. Always saving from the freshest `q.data` keeps the window small.
4. **Loosening without a passkey.** The same as today's Delegate flow. The dialogs are the confirmation, and there is one hook point (5.5).
5. **Level change revoking the owner's own hand-overs.** This follows 7.2: they are listed, unticked by default, and revoking is the safe direction.
6. **Overlay mapping drift.** `INVOLVEMENT_GOVERNED_RESERVED` mirrors `applyInvolvement`. The probing test fails when 416's mapping changes.
7. **Schema addition** (`goWithRecommendationsSet`). It is optional, so old stored blocks still parse. GWP-419 reads only `goWithRecommendations` and is not affected.

## 7. Acceptance criteria mapped to the design and tests

| Criterion | Design | Test |
| --- | --- | --- |
| Settings > Ada shows level, every switch and go-with with GW2-07 words | 5.1 route and nav, 5.4 blocks 1 to 3, words file | Component: render `/settings/ada` with a Check-ins policy. Assert the three level titles and one-lines verbatim, Check-ins checked, all **11** labels and one-lines, each value, and the go-with line. Absent involvement: Hands-on checked plus the 7.3 line. |
| A change saves through the CEO policy API and shows after reload | 5.3 | Component, `it.each` over the **10 switchable kinds** (all but `release_production`): click the opposite value (confirm when needed). The PUT body has `involvement.kinds[k]` flipped and `k` in `handSet`, with other fields unchanged. "Ada decides" sends `confirmDelegation: true`; "Ask me" sends no dialog and no `confirmDelegation`. Go-with on (after confirm, with `confirmDelegation: true` and `goWithRecommendationsSet: true`) and off (no flag). Level: pick Hands-off and confirm; the PUT has `level: 'hands_off'`, the preset kinds and `confirmDelegation: true`. E2E covers the reload. |
| Owner-reserved items listed as always the owner's, not switchable | 5.4 block 4, switch 10 without a toggle | Component: `involvement-always-yours` has 5 rows, each "Always yours", and finds no `radio`, `radiogroup`, `checkbox` or `button`. Switch 10 has no radiogroup, and "Hand to Ada..." links to the Authority tab. |
| Changing the level updates switches as GW2-07 describes | 5.2, 5.5 | Shared unit tests: every pair of levels; a hand-set Ask me kept (staySet); a hand-set Ada listed and reverted unless kept; an own hand-over (`production_deploy` + `release_publish`) listed and removed unless kept; go-with preset only when not hand-set (the `changeLevel` change); switch 10 never 'ada'; classes, desk and limits untouched; same level is a no-op; the `INVOLVEMENT_GOVERNED_RESERVED` probe. Component: start at Hands-off with `environment_problem` hand-set to owner, choose Check-ins; the sheet shows "These now ask you: Design approval, Hiring and new roles, Changes to sensitive code" and "These stay as you set them: Environment problems: Ask me", and no `confirmDelegation`. Start at Check-ins with `release_publish` delegated, choose Hands-on, tick Keep; the PUT keeps it. Cancel sends nothing. |
| A non-owner cannot change the setting | 5.4 read-only and member gate; the server is owner-only | Component: admin (`canEdit: false`) sees the callout and no radio, `Segmented` or button. Member: the empty state, no `GET /api/ceo/policy`, and no "Ada" in the Settings nav. |
| Component and e2e tests cover each switch | Section 7 | Component as above. E2E: new spec `e2e/tests/settings-ada-involvement.spec.ts` (tester). |

E2E spec outline (tester, new file):

1. API: put the policy at Hands-on (`PUT /api/ceo/policy` with `involvement: involvementPreset('hands_on')`), then the reset (`POST /api/ceo/policy/reset`). The reset keeps involvement, so it cannot set the level on its own.
2. Open `/settings/ada`, choose Hands-off and confirm the sheet.
3. Set "Environment problems" to "Ask me".
4. Reload. Check that Hands-off is checked, Environment problems is "Ask me" with "Changed by you", and the other kinds show "Ada decides" except Release to production.
5. `GET /api/ceo/policy`: `involvement.level === 'hands_off'`, `kinds.environment_problem === 'owner'`, and `handSet` includes it.
6. Admin read-only: only if the fixtures have a non-owner admin; otherwise leave it to the component tests.
7. Afterwards, put the policy back at Hands-on with `involvement` set to the Hands-on preset, as in step 1, so other CEO specs keep their defaults.

The spec runs only where Playwright's browser exists. If it cannot run, report it as not run.

## 8. Order and grouping

- GWP-416 has merged; the build can start.
- GWP-418 reuses `involvement-words.ts` and 416's presets. Whoever builds first creates the words file.
- GWP-419 reads `goWithRecommendations`. This card only toggles it and adds the optional hand-set flag.

## 9. Out of scope

- No server code, migrations or API changes. The shared schema gains only the optional `goWithRecommendationsSet`.
- No passkey step.
- No new hand-over path for switch 10.
- No conflict sheet (ada-07).
- No "Last changed by".
- No phone-specific layout beyond the stacked responsive panels.
- No inv-04 chips on the Authority rows.
- No change to existing E2E specs.
