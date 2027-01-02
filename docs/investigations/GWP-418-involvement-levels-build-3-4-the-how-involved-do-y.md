# GWP-418: "How involved do you want to be?" in setup and the installers (involvement levels, build 3/4)

Status: design, checked again after GWP-416 landed. First written against working branch `177f59670`. Checked again against `cfd8efd59`, where GWP-416 has landed and GWP-417 has not.

Inputs read: GW2-07-INVOLVEMENT-LEVELS.md (sections 1, 1.1, 2, 7.1, 7.3, 8.1, 11 q3 and q8) and GW2-07-involvement-boards.html (inv-01, inv-01s, inv-02); the GWP-416 spec and its landed code; the planning note; the earlier designs GWP-235 (setup hub), GWP-245 (terminal installer), GWP-249 (setup passkey) and GWP-250 (A6 safety choice); the code listed in section 2.

## 0. Assumption review after GWP-416 landed

| # | Assumption | Verdict | What the landed code says |
|---|---|---|---|
| 1 | Names and shape in `packages/shared/src/ceo/policy.ts` | **Revised** | The names exist, but they live in `packages/shared/src/ceo/involvement-schema.ts`, which `@aom/shared` re-exports through `ceo/index.ts`. `policy.ts` only imports `InvolvementSchema` for `CeoPolicySchema.involvement` (optional). There are **eleven** kinds, not ten, because `sensitive_code` was added (open question 3 answered yes). `InvolvementLevel` is both a zod enum and a type. `SwitchValue = 'ada' \| 'owner'`. `InvolvementSchema` is `z.preprocess(fillKinds, z.object({...}).superRefine(...))` cast to a hand-written `interface Involvement`. Adding a field means changing **both** the object schema and the interface. The `superRefine` already refuses `kinds.release_production === 'ada'`. Labels exist: `INVOLVEMENT_LABEL` and `INVOLVEMENT_KIND_LABEL`. |
| 2 | Presets as a pure function `involvementPreset(level)` | Holds | `involvementPreset(level, goWithRecommendations = GO_WITH_RECOMMENDATIONS_PRESET[level])`, `INVOLVEMENT_PRESETS`, `GO_WITH_RECOMMENDATIONS_PRESET` and `NEW_ORG_INVOLVEMENT = involvementPreset('check_ins')`. The server helper `involvementOf(policy)` gives Hands-on when the block is absent. |
| 3 | Check-ins stored at org creation in `ceoProvisionEvents` | Holds | `ceoProvisionEvents(..., { newOrg: true })` writes `{ ...DEFAULT_CEO_POLICY, involvement: NEW_ORG_INVOLVEMENT }`. Only the invitation path (`commands/invitations.ts`) passes `newOrg`. The data migrations (`data-migrations/orgs.ts`, `ceo-builtin.ts`) write no block, so those organizations read as Hands-on and are never asked. |
| 4 | No "nobody chose yet" marker; this card adds `chosen` | Holds | GWP-416 has no marker field. `loadCeo` parses the stored policy with `CeoPolicySchema`, so `chosen: z.boolean().default(true)` reads stored blocks without the field as `true`. |
| 5 | Level stored only through `CeoPolicyChanged` like `updateCeoPolicy` | **Revised** (detail) | There is still no dedicated event or route. `updateCeoPolicy` now has two extra steps. First, it keeps the stored involvement block when the client sends none. Second, it refuses a loosening change (`involvementLoosening`) with 409 `involvement_unconfirmed` unless `confirmDelegation` is set, and records `confirmedInvolvement` in the event. The shared write helper has to carry both `confirmedDelegation` and `confirmedInvolvement`. The first setup answer records its loosening as confirmed (section 4.2). |
| 6 | Settings > Ada reads `policy.involvement.level`; words in one shared object | **Revised** | GWP-417 has **not** landed (it is queued; the group order is 416 → 417 → 418). There is no `INVOLVEMENT_WORDS` yet. Only GWP-416's labels exist. The stored level is available through `GET /api/ceo/policy` → `involvement: involvementOf(policy)` (landed in GWP-416), which Settings > Ada will read. If 417 lands first and creates the words object, this card extends it. If not, this card creates it, and it must **reuse** `INVOLVEMENT_LABEL` and `INVOLVEMENT_KIND_LABEL` instead of copying their strings (section 4.6). |

Everything else in the design stands. Edits below are marked "(revised)".

## 1. The question

Where and how is the owner asked "How involved do you want to be?" once per organization, so that all of the following hold?

- The web Setup hub (`/start`), the desktop app's setup steps and the terminal installer all offer the question, or pass the answer through.
- The answer is stored for the organization with the CEO policy (card 1/4, GWP-416) and is what Settings > Ada (card 2/4, GWP-417) shows.
- Skipping, closing or an unattended install leaves the organization on Check-ins.
- An organization that already has a level is never asked again. That covers a level chosen in setup or Settings, and an organization that existed before involvement levels.
- No other setup step changes.

## 2. Findings

### 2.1 Where the level lives and who may write it

- The CEO policy is kept on the server, one per organization, and is created with the organization. With `newOrg`, `ceoProvisionEvents` (`apps/server/src/ceo/provision.ts`) appends `CeoEnabled` with `DEFAULT_CEO_POLICY` plus `involvement: NEW_ORG_INVOLVEMENT` (Check-ins).
- Writes go through `updateCeoPolicy` (`apps/server/src/ceo/commands.ts`): `requireOwner`, schema parse, keep the stored involvement when the client sends none, the checks for loosening and new delegations (409 unless confirmed), `version + 1`, then one `CeoPolicyChanged` event with `by`, optional `note`, `confirmedDelegation` and `confirmedInvolvement`. Route: `PUT /api/ceo/policy` (owner session only, `apps/server/src/routes/ceo.ts`). The GET, PUT and reset routes return `involvement: involvementOf(policy)`.
- GW2-07 7.1: `CeoPolicySchema.involvement` is optional, and an absent block reads as Hands-on (7.3: existing organizations, no migration). New organizations are created with Check-ins stored. So "has a level stored" does not mean "the owner chose". This card needs a "nobody has chosen yet" marker (section 4.1).

### 2.2 The web Setup hub

- `buildSetupHub(facts, viewer)` (`apps/server/src/queries/setup-hub.ts`) is pure. Its steps are `computer`, `ai`, `code` and `project` (required), and `devices` (optional, only when push is on). `resumeAt` is the first required step not done, else the first optional step not done. `SetupHubValuesSchema` is a strict object, so a new value needs a new field.
- `getSetupChecklist` (`apps/server/src/queries/setup-checklist.ts`) gathers the facts (`hubFacts`) and builds the hub. `HubViewer` has `manager` (owner or admin) but no `owner` flag.
- Web: `SetupHub.tsx` numbers every step except `devices`. `HubStepRow.tsx` renders a row as a link to `step.link`. The words live in `components/setup/hubCopy.ts` (`HUB_STEPS`, `HUB_COPY`). The heading is "Four steps to a working team".
- Existing tests: `apps/server/test/setup-hub.test.ts` asserts the exact id list `['computer','ai','code','project','devices']` and `resumeAt: 'devices'` / `null`, with fixtures that have no involvement fact. `e2e/tests/setup-hub.spec.ts` checks only `ids.slice(0, 4)` and the `data-current` of required steps. An optional step placed after `project`, added only when the facts carry it, keeps all of these green.

### 2.3 The desktop app

- The six drawn lines come from the shared grouping `SETUP_STEPS` (`packages/shared/src/preflight/steps.ts`, `PreflightStepId`). The same ids drive `installLines` and `STEP_OF` (`apps/desktop/src/core/installer.ts`), `stepTitle` and `stepSentence` (`words.ts`), and the connected words "Six checks passed." (`connectedWords`, drawn on fr-08). A new id there would touch all of these and the runner's doctor grouping.
- The A6 safety choice is built as an overlay on the view:
  - `safety-step.ts` (`AppSafetySchema`, `safetyViewOf`, `withSafety`);
  - `controller.ts` (`readSafety`, `chooseSafety`);
  - `app-api-client.ts` (`safety()`, `safetyChoose()`);
  - the renderer `SafetyChoice.tsx`.

  The runner side is `safetyService` (`apps/runner/src/setup/safety-service.ts`), routed in `apps/runner/src/app-api/server.ts` (`GET safety`, `POST safety/choose`) and wired in `apps/runner/src/cli.ts`, the same process that holds the live server connections (`running`). This is the pattern to copy.
- The desktop app has no owner web session. Anything it saves on the server has to go through the runner's own connection.

### 2.4 The terminal installer

- `runSetup` (`apps/runner/src/setup/setup.ts`), step 3 "the one screen": in guided mode with a keyboard (`opts.guided && !opts.yes && deps.prompter`) it asks the A6 question (`askSafetyLevel` in `trust.ts`, words from the shared `SAFETY_CHOICE_WORDS`). With `--yes` or without a keyboard, nothing is asked. Pairing happens before setup, so the server's offers are already on disk (`readAllOffers(dirs)`).
- `runSetup` writes only local files and does not talk to the server. The runner service sends things on `welcome`.

### 2.5 Channels between server and runner that already exist

- `welcome.setupOffers` and the pair response carry `SetupOffersWireSchema` (`packages/shared/src/protocol/security.ts`), built by `setupOffersFor` (`apps/server/src/commands/setup-offers.ts`). For each organization it gives the name, the user's role and the DevOps helper. The runner writes the offers to the pairing folder on pair and on every welcome (`runner.ts`, around line 1731). Offers "only name things".
- Precedent for a local choice the server applies: `devops.install.local` (the person at the computer chose "may install tools"; the server sets the workstation switch, `handlers.ts` around line 617). Precedent for a request with a result: `repo.commit.probe` / `.result`. `welcome.features` lets a runner see what the server understands.

### 2.6 Words

- The drawn words for the step are in GW2-07 section 1 and boards inv-01 and inv-02. The A6 precedent keeps drawn words in one shared object (`SAFETY_CHOICE_WORDS`, `packages/shared/src/safety.ts`) that the web, the desktop app and the runner all use. GWP-417 (Settings > Ada) needs the same level words.
- inv-02 (the setup sheet) uses short lines per kind ("Finish anyway, or keep the card open."), different from the long lines of section 2 used in Settings. inv-02 draws ten kinds. **(revised)** GWP-416 stores eleven: `sensitive_code` "Changes to sensitive code" was added after the board (open question 3). The sheet shows it too, using the GW2-07 open question 3 line, marked undrawn.

## 3. Options compared

| | A. Web hub only; installers show one line | B. Every flow asks; desktop and terminal relay the answer through the runner (**recommended**) | C. Desktop and terminal ask, then open the web page to save |
|---|---|---|---|
| Card AC1 (setup asks) | Yes | Yes | Yes |
| Card AC3 (installers ask or pass the answer through) | No (installers never ask) | Yes | Yes, but the owner answers twice |
| GW2-07 8.1 placement (after "Choose how careful to be") | No | Yes | Partly |
| Terminal installer on a machine with no screen | No | Yes | No (needs a browser) |
| New trust path | None | One: a runner relays the Owner's first answer (guarded, section 4.5) | None |
| Size | Small | Large | Medium |

B is the only option that meets AC3 and the design's placement. Its one new trust path is bounded: the server applies a relayed answer only once per organization, only while nobody has chosen, and only from a computer paired by the organization's Owner (section 4.5).

## 4. Design

### 4.1 Data: what "already chose" means

**(revised: location and the interface)** Add one field in `packages/shared/src/ceo/involvement-schema.ts`, in the inner `z.object` of `InvolvementSchema` **and** in `interface Involvement` (the schema is cast to the interface):

```ts
// in the z.object({...}) of InvolvementSchema
/** False only in the policy a new organization is created with: nobody has answered "How involved do you want to be?" yet. */
chosen: z.boolean().default(true),

// in interface Involvement
chosen: boolean;
```

- `involvementPreset` returns `chosen: true`, so `NEW_ORG_INVOLVEMENT` and `changeLevel` carry `true`.
- `ceoProvisionEvents` (newOrg branch) writes `involvement: { ...NEW_ORG_INVOLVEMENT, chosen: false }`. That branch is the only place `false` is written.
- Every other write is `true` by default: the setup answer (this card), a Settings save (GWP-417 sends a block without the field, or with `true`), a reset (which keeps the stored block).
- `applyInvolvement`, `involvementRoute` and `involvementLoosening` ignore the field. `loadCeo` parses through `CeoPolicySchema`, so blocks stored before this change read as `true`.
- The question is open for an organization when, and only when, `policy.involvement?.chosen === false`. Read the raw `policy.involvement`, not `involvementOf`, which fills in Hands-on. An organization with no `involvement` block (created before GWP-416, or by a data migration, read as Hands-on) is never asked (AC5, GW2-07 7.3).
- Skip, "Not now", closing the window or an unattended install change nothing, so the organization stays on the stored Check-ins (AC4). The hub keeps the optional step open until the Owner answers or changes the level in Settings.

### 4.2 One server function for every flow

New file `apps/server/src/ceo/involvement-setup.ts`:

```ts
export type FirstInvolvement = {
  level: InvolvementLevel;
  /** "Change what comes to you": only kinds that differ from the level's preset need be sent. */
  kinds?: Partial<Record<InvolvementKind, SwitchValue>>;
  goWithRecommendations?: boolean;
};

/** The Owner's first answer. Applies only while nobody has chosen; otherwise returns the stored level unchanged. */
export async function chooseFirstInvolvement(
  ctx: Ctx,
  userId: string,
  orgId: string,
  answer: FirstInvolvement,
  via: { kind: 'web' } | { kind: 'computer'; workstationId: string; computerName: string },
): Promise<{ applied: boolean; level: InvolvementLevel }>;
```

Inside one `withAppendTx`, with the same ordering `updateCeoPolicy` uses for the policy stream:

1. Run `requireOwner(tx, userId, orgId)`. `loadCeo` must return an enabled CEO, otherwise `no_ceo`.
2. If `ceo.policy.involvement?.chosen !== false`, return `{ applied: false, level: involvementOf(ceo.policy).level }` and write nothing.
3. Validate. If `kinds.release_production === 'ada'`, return 400 `release_production_owner_only` **before** the parse. The `superRefine` of `InvolvementSchema` would refuse it anyway, but only as a generic `invalid_policy`. Unknown kinds fail the schema.
4. Build `involvement = { ...involvementPreset(level, answer.goWithRecommendations), kinds: { ...preset.kinds, ...answer.kinds }, handSet: <keys whose value differs from the preset>, chosen: true }`, then parse the whole next policy with `CeoPolicySchema`.
5. **(revised)** Append the same `CeoPolicyChanged` event as `updateCeoPolicy`: `version + 1`, `previousVersion`, the full policy, `by: userId`, and `note: 'chosen during setup'` or `'chosen during setup on <computer>'`. Also record `confirmedInvolvement: involvementLoosening(ceo.policy, next)`. Choosing Hands-off over the stored Check-ins is a loosening. The setup answer is the owner's explicit confirmation, so it is recorded, not refused with `involvement_unconfirmed`. `delegated` is not touched (the level is an overlay, GW2-07 7.1), so no delegation confirmation is involved.

**(revised)** Extract the append part of `updateCeoPolicy` into an internal `appendPolicyVersion(tx, ctx, ceo, next, { by, note?, confirmedDelegation?, confirmedInvolvement? })` that both functions use. `updateCeoPolicy` keeps its parse, its "keep the stored block" rule and its two 409 checks in front of the helper. `chooseFirstInvolvement` has its own ask-once guard in front of it. That keeps audit, versioning and history on one code path.

There is no passkey or "Confirm it's you" for this first answer. Like the A6 first choice, it is allowed once, before anything was chosen. Every later change goes through Settings (GWP-417, with its confirmation rules).

### 4.3 Web: the hub step and the page

**Shared** (`packages/shared/src/api/setup.ts`):
- `SETUP_HUB_STEP_IDS` gains `'involvement'` (after `project`, before `devices`).
- `SetupHubValuesSchema` gains `involvementLevel: InvolvementLevel.optional()`.
- No new `SetupHubReason`.

**Shared** (`packages/shared/src/api/ceo.ts`, next to `UpdateCeoPolicyRequestSchema`): the request `ChooseFirstInvolvementRequestSchema = { level, kinds?, goWithRecommendations? }` and the response `{ applied: boolean, level }`.

**Server**:
- `SetupHubFacts.involvement?: { level: InvolvementLevel; chosen: boolean }`. `hubFacts` fills it only for the Owner (`role === 'owner'`), from `loadCeo(...).policy.involvement`. An absent block becomes `{ level: 'hands_on', chosen: true }`. `HubViewer` gains `owner: boolean`.
- `buildSetupHub` adds the step only when `f.involvement` is present:
  `add('involvement', chosen ? { state: 'done', reason: null, values: { involvementLevel: level } } : { state: 'todo', reason: null, values: {} }, { optional: true })`.
  The step is optional, so the required count, `allRequiredDone`, `landOnStart` and the heading "Four steps to a working team" do not change. `HUB_LINKS.involvement = '/start/involvement'`.
- Route `POST /api/ceo/involvement/first` (owner only, in `routes/ceo.ts`) calls `chooseFirstInvolvement(..., { kind: 'web' })`. It answers 200 `{ applied, level }` in both cases; when `applied` is false the page shows the stored level.
- Make sure `CeoPolicyChanged` refreshes the live setup-checklist query (the hub follows live events), so an answer given in the desktop app or the terminal ticks the web row.

**Web**:
- `SetupHub.tsx`: the numbered list leaves out `devices` and `involvement`. The unnumbered list shows `involvement`, then `devices`. `HubStepRow` takes an icon for unnumbered rows (Watch for devices, a level or slider icon for involvement).
- `hubCopy.ts` `HUB_STEPS.involvement`:
  - title "How involved do you want to be?";
  - subtitle "You can change this at any time in Settings > Ada." (drawn);
  - eta undrawn;
  - done line: the level title (`INVOLVEMENT_LABEL[level]`, for example "Check-ins").
- New page `apps/web/src/pages/SetupInvolvement.tsx` at `/start/involvement`, inside `SetupFrame` (board inv-01 without its DevOps callout, see 4.7):
  - The title and sub-line, then the three level cards as a radio group, with **Check-ins preselected** and the chip "Most people start here".
  - Under the selected level (not Hands-on): "Ada asks you about: <kinds set to Ask me>" and the button "Change what comes to you". It opens the inv-02 list as a modal:
    - **(revised)** the eleven kinds, each with its short line and an "Ada" / "Ask me" toggle;
    - Release to production as the locked chip "Ask me 🔒";
    - the "Go with your recommendations" toggle;
    - the note "Never asked at Check-ins: ...";
    - the button "Done".

    Changing the level resets the kinds and the toggle to that level's preset.
  - The "Always yours" card (six locked lines, "whatever you choose").
  - "Continue" posts the answer, then goes back to `/start`. "Not now" (undrawn) goes back to `/start` and posts nothing.
  - When the hub says the step is done, or the POST answers `applied: false`, the page shows one line, "Involvement: <level> (set for <organization>). Change in Settings > Ada.", and no choice (AC5).
- Register the route in `router.tsx` next to `/start`. It is for the Owner only: other roles are sent back to `/start` (they do not get the step).

### 4.4 Desktop app (first computer of a new organization)

The step is a line that exists only in the app, between "Choose how careful to be" and "Create your approval passkey". It is **not** added to the shared `SETUP_STEPS`, so `PreflightStepId`, `installLines`, the doctor grouping and "Six checks passed." stay as they are.

- `apps/desktop/src/core/involvement-step.ts` (new, like `safety-step.ts`) holds:
  - `AppInvolvementSchema` (what the runner reports);
  - `InvolvementStepView = unknown | waiting-pairing | choose | saving | failed | set`;
  - `involvementViewOf`;
  - undrawn words (saving, failed, try again).

  `SetupView` gains `involvement: InvolvementLine | null`. `null` hides the line: an older runner or server, or nothing to show.
- `controller.ts` gains `readInvolvement` (next to `readSafety`) and `chooseInvolvement(answer)` (next to `chooseSafety`). While the line is in `choose`, the app does not switch to the connected screen (fr-08). "Not now" (undrawn) hides the line for this window and sends nothing. The line does not gate the passkey line or `connected` (no change to other steps).
- `app-api-client.ts` gains `involvement()` → `GET involvement` and `involvementChoose(answer)` → `POST involvement/choose`.
- Renderer `InvolvementChoice.tsx` (like `SafetyChoice.tsx`) shows the same three cards, preselection, kinds sheet and "Always yours" as the web page, from the shared words.
- The `set` state shows one line, "Involvement: Check-ins (set for Pawsome Studio). Change in Settings > Ada.". It appears on later computers, for organizations that already chose, and for Admins.

### 4.5 Runner: app API, terminal question and the relay

**Offers (server → runner)**: the organization entries of `SetupOffersWireSchema` gain
`involvement: z.object({ level: InvolvementLevel, ask: z.boolean() }).optional().catch(undefined)`.
The field-level `catch` keeps one bad value from dropping every offer. `setupOffersFor` fills it as follows:
- Owner: `{ level, ask: policy.involvement?.chosen === false }`;
- Admin: `{ level, ask: false }`;
- Member: absent.

The runner stores it with the offers (`writeOffers` and `readAllOffers` carry it).

**Choice record** (`apps/runner/src/setup/involvement-choice.ts`, new): `<pairingDir>/involvement-choice.json` holds `{ version: 1, choiceId, orgId, level, kinds?, goWithRecommendations?, createdAt }`.
- It is written atomically with mode 600 and sealed with the policy key, exactly like `window/devices.json` (`sealIfKeyed` / `checkSeal`).
- `assertNotAgentSession()` runs before every write.
- An unsealed or badly sealed file, or one older than 7 days, is deleted and ignored.
- It is written only when the stored offer for that organization says `ask: true`.

**Protocol** (`packages/shared/src/protocol/runner.ts`, additive):
- runner → server `involvement.choice { choiceId, orgId, level, kinds?, goWithRecommendations? }`;
- server → runner `involvement.choice.result { choiceId, applied, level }`.

The server announces `involvement-choice:1` in `welcome.features`. A runner sends only to a server that announced it.

**Sender** (runner service): on `welcome`, and on each heartbeat while a record exists, it sends that pairing's record. On the result, it deletes the record and updates the organization's stored offer (`ask: false`, `level`).

**Server handler** (`runner-gateway/handlers.ts`, case `involvement.choice` → `applyComputerInvolvementChoice` in `involvement-setup.ts`). It applies the choice only when all of these hold:
1. the workstation is active and not simulated;
2. it serves `orgId` (`workstation_org_serving.serving`);
3. its user (`workstations.user_id`) is the organization's Owner;
4. `chosen === false` (checked again inside the transaction by `chooseFirstInvolvement`).

Otherwise it answers `applied: false` with the stored level, never with an error that leaks why. When all hold, it calls `chooseFirstInvolvement(ctx, workstation.user_id, orgId, answer, { kind: 'computer', ... })`. The event's `by` is the Owner and the note names the computer. Duplicates are dropped by `choiceId` (through the inbox, as `vault.conflict` does).

**App API** (`app-api/server.ts`, wired in `cli.ts` beside `safetyService`):
- `GET involvement` returns `{ state: 'ask' | 'set' | 'none' | 'waiting-pairing', orgName?, level? }` from the stored offers: the first organization with `ask`, else the first with a level.
- `POST involvement/choose { orgId, level, kinds?, goWithRecommendations? }` returns 409 `closed` unless the stored offer says `ask`, and otherwise writes the record. If that pairing's client is connected and the server has the feature, it sends the record at once and waits up to 10 s for the result (`200 { applied, level }`). Otherwise it answers `202 { state: 'pending' }` and the record goes out on the next welcome.

**Terminal installer** (`setup.ts`, step 3, guided path only, right after `askSafetyLevel`):
- For each offered organization with `ask: true` (normally one), `askInvolvementLevel(prompter, say, orgName)` in `trust.ts` prints the question, the sub-line, the three levels numbered with their one-liners, and "Always yours". Then it prompts `Type 1, 2 or 3 (Enter: Check-ins):`.
- Enter accepts Check-ins (it is preselected). Anything else asks again.
- The answer is written to the choice record, and the service sends it once it runs. One line follows: "Involvement: <level> for <org>. Change what comes to you in Settings > Ada."
- Kinds are not edited in the terminal.
- With `--yes`, without a keyboard, or when not guided, nothing is asked and nothing is written. The organization stays on Check-ins and the install completes unattended as it does today.
- `screen.ts` (the non-guided `setup`) is unchanged.

### 4.6 Words in one place

**(revised)** New `packages/shared/src/ceo/involvement-words.ts` exports `INVOLVEMENT_WORDS`. If GWP-417 lands first and has created it, extend that object instead. It holds:
- the question and sub-line;
- for each level, the one-liner, the Settings help (section 1) and the chip "Most people start here";
- "Ada asks you about:" and "Change what comes to you";
- for each kind, the setup short line (inv-02) and the Settings line (section 2), with `sensitive_code`'s short line marked undrawn;
- "Go with your recommendations" and its line;
- the never-asked note;
- "Always yours", "whatever you choose" and the six lines;
- "Continue" and "Done";
- the one-line function `(level, org) => "Involvement: <Title> (set for <org>). Change in Settings > Ada."`.

Level titles and kind labels are **not repeated**: the object reads `INVOLVEMENT_LABEL` and `INVOLVEMENT_KIND_LABEL` from `involvement-schema.ts`, which GWP-416 already uses in its messages. Undrawn words are marked as such (as `safetyWords` does). The web page, the desktop renderer, the runner terminal and GWP-417's Settings tab all read from this object.

### 4.7 Left out on purpose

- The inv-01 DevOps callout ("Because you chose Check-ins, DevOps on this PC starts what the website asks without asking you ...") and the inv-01s Strict note describe the link to safety row 2 (GW2-07 8.1). That link changes the safety step, which the card's constraints forbid ("No change to other setup steps"). Without the link the callout would be false, so it is not shown. A follow-up is suggested on the backlog.
- The passkey line's drawn sentence change in inv-01 ("... signs your approvals and this choice.") is another step's text, and the local passkey does not sign the server-side choice. It stays unchanged.

## 5. Acceptance criteria → design

| AC | How it is met |
|---|---|
| 1. A new owner in setup is asked, three levels, Check-ins preselected | The hub step `involvement` (todo while `chosen === false`) leads to `/start/involvement`. The desktop line comes after the safety choice. The terminal asks in guided mode. Check-ins is preselected in all three (4.3, 4.4, 4.5). |
| 2. Stored for the organization, shown in Settings > Ada | `chooseFirstInvolvement` writes `policy.involvement` through a `CeoPolicyChanged` version. `GET /api/ceo/policy` returns `involvement` (landed in GWP-416), which GWP-417's Settings > Ada reads. |
| 3. Installer flows ask the same question and store the same value | The desktop app and the terminal ask with the same words and send the answer through the runner to the same server function (4.5). |
| 4. Skipping or not answering leaves Check-ins | The organization is created with Check-ins (`chosen: false`). Skip, Not now, closing and unattended installs write nothing. |
| 5. An organization that already has a level is not asked again | The question is asked only while `chosen === false`. Organizations created before GWP-416 have no block and are never asked. The server checks again inside the transaction, so a second answer from any flow changes nothing and returns the stored level. |
| 6. Tests cover each answer in each flow | Section 6. |

## 6. Tests

**Server (unit, `apps/server/test`)**
- `setup-hub.test.ts`:
  - no `involvement` fact → no step (existing assertions unchanged);
  - `chosen: false` → optional `todo`, and `resumeAt` reaches it after the required steps and before `devices`;
  - `chosen: true` → `done` with `involvementLevel`;
  - the required count and `allRequiredDone` are unchanged.
- `involvement-setup.test.ts` (DB):
  - each level stores its preset with `chosen: true` and one new policy version by the Owner;
  - a kinds override sets `handSet`;
  - **(revised)** Hands-off records `confirmedInvolvement` and is not refused;
  - `release_production: 'ada'` → 400 `release_production_owner_only`;
  - a second call → `applied: false`, and the first answer is kept;
  - an organization without involvement → `applied: false`, nothing written;
  - a non-owner → 403;
  - the route `POST /api/ceo/involvement/first` is owner-only.
- **(revised)** `updateCeoPolicy` regression: the existing `involvement_unconfirmed` and `delegation_unconfirmed` tests stay green after the helper is extracted.
- Gateway handler:
  - applies for the Owner's serving workstation;
  - refused, with no write, for an Admin's workstation, a workstation not serving the organization, a simulated workstation, and after a choice;
  - a duplicate `choiceId` is applied once.
- `setupOffersFor`: the Owner gets `ask: true` until a choice is made, an Admin gets the level only, a Member gets nothing.
- New organization: `ceoProvisionEvents({ newOrg: true })` writes Check-ins with `chosen: false`. The migration paths (no `newOrg`) write no block.
- **(revised)** Shared (`packages/shared/test/ceo-involvement.test.ts`): a block without `chosen` parses as `true`; `involvementPreset` and `changeLevel` return `chosen: true`.

**Web (component, `apps/web/src/test`)**
- The hub renders `involvement` unnumbered, before `devices`. The done line names the level.
- `SetupInvolvement`:
  - Check-ins is preselected;
  - Continue with each of the three levels posts the right body;
  - a kinds edit posts only the changed kinds;
  - release to production cannot be switched;
  - the sheet lists eleven kinds;
  - Not now posts nothing;
  - `applied: false` and the already-done state show the one line and no choice.

**Desktop (unit, vitest)**
- `involvement-step.ts` gives the right view for each runner answer.
- `controller.chooseInvolvement` for each level: saving → set; a failure → failed, with Try again.
- Not now sends nothing and does not block the connected screen.
- An older runner (404) → the line is hidden.
- `set` shows the one line.

**Runner (unit)**
- `involvement-choice.ts`: the write is sealed, refused in an agent session, and ignored when unsealed or older than 7 days.
- App API:
  - `GET involvement` returns each state;
  - `POST involvement/choose` returns 409 when the offer does not ask, writes the record, and sends and returns the result when connected.
- Sender: sends on welcome only to a server with `involvement-choice:1`, and deletes the record on the result.
- `runSetup` guided:
  - answers 1, 2, 3 and Enter (Check-ins) write the matching record;
  - `--yes`, no prompter and non-guided runs ask nothing and write nothing;
  - no organization with `ask` → no question.

**E2E (tester, new spec; agents do not run it)**: a fresh organization signs in, opens `/start`, opens "How involved do you want to be?", picks Hands-off and presses Continue. The hub row shows Hands-off, and Settings > Ada shows Hands-off. `e2e/tests/setup-hub.spec.ts` needs no change (it checks only the first four ids and the required rows). **(revised)** If Settings > Ada (GWP-417) has not landed when the spec is written, the last check reads `GET /api/ceo/policy` → `involvement.level === 'hands_off'` instead.

## 7. Risks

1. **New trust path: a runner relays the Owner's first answer.** It is bounded in several ways:
   - it works once per organization, only while `chosen === false`;
   - it is accepted only from an active, non-simulated workstation that serves the organization and whose user is the Owner;
   - the runner takes it only from the app API (the app link) or from the setup CLI run at the keyboard, never from an agent session;
   - the record is sealed with the policy key;
   - it cannot change a level the Owner already set, the always-yours list, or release to production.

   If the owner prefers no server write from a computer, the fallback is option C: the desktop app and the terminal show the choice and open `/start/involvement?level=...` for the Owner to confirm in the browser.
2. **GWP-417 lands after this card.** **(revised)** In that case there is no Settings > Ada screen yet. The stored level is already returned by `GET /api/ceo/policy`, and the words object is created here; GWP-417 then extends it.
3. **The hub step appears for every Owner of an existing organization**: they see one more row, already done ("Hands-on"). This is harmless and informative, and it never asks them.
4. **Words drift between setup and Settings**: avoided by the one shared words object, which reuses GWP-416's labels (4.6).

## 8. Assumptions about GWP-416 (checked after it landed; see section 0)

1. **Revised.** `INVOLVEMENT_LEVELS`, `INVOLVEMENT_KINDS` (eleven, including `sensitive_code`), `InvolvementLevel`, `InvolvementKind`, `SwitchValue`, `InvolvementSchema` and `interface Involvement` live in `packages/shared/src/ceo/involvement-schema.ts` and are exported from `@aom/shared`. `CeoPolicySchema.involvement` is optional, and absent means Hands-on (`involvementOf`).
2. Holds: `involvementPreset(level, goWithRecommendations?)`.
3. Holds: `ceoProvisionEvents({ newOrg: true })` writes `NEW_ORG_INVOLVEMENT` (Check-ins). This card adds `chosen: false` there.
4. Holds: there is no marker, so this card adds `chosen` (schema and interface).
5. **Revised.** There is still only `CeoPolicyChanged` through `updateCeoPolicy`, which now also checks loosening (`involvement_unconfirmed`, `confirmedInvolvement`). The shared append helper carries both confirmation lists, and the first setup answer records its loosening as confirmed.
6. **Revised.** GWP-417 has not landed. The level is read through `GET /api/ceo/policy` → `involvement`. There is no words object yet: this card creates `INVOLVEMENT_WORDS` on top of GWP-416's `INVOLVEMENT_LABEL` and `INVOLVEMENT_KIND_LABEL`, or extends it if GWP-417 created it first.

## 9. Size

Large (already recorded as the card's risk tier):
- shared: the schema field, the API and protocol schemas, the words;
- server: the function, the route, the gateway handler, the offers, the hub;
- web: the hub row, the page, the modal;
- desktop: the step, the controller, the client, the renderer;
- runner: the record, the app API, the sender, the terminal question;
- tests in five packages.
