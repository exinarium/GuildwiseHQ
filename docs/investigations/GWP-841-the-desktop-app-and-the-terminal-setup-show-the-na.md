# GWP-841: the desktop app and the terminal setup show the CEO's chosen name

Base: `development` at 82702fe70 (GWP-834 and GWP-837 merged).

## 1. Question

After GWP-834 the web shows the CEO's configured name (the `agents.name` of the organization's CEO agent, or "Ada"
when there is none). The desktop app and the terminal setup still say "Ada". The computer never learns the name:
the server's setup offers carry none, so neither the runner's `setup-offers.json` nor its app API
(`GET /app/v1/involvement`) can report it. How do we carry the name to the computer, keep every version pairing
working, and render it?

## 2. Findings (read in the code)

### 2.1 Where the name comes from (server)

- `apps/server/src/push/ceo-name.ts`: `ceoName(db, orgId)` reads `agents.name` through `ceo_settings.agent_id`,
  trims it and returns `DEFAULT_CEO_NAME` ("Ada") when there is none or the query fails. This is the one source
  (it is already used by about 50 server texts; `commands/agents.ts` imports it from `commands/`).
- `apps/server/src/orgs/summary.ts` (`orgCeoName`) uses the same join for `ActiveOrg.ceoName` (the web).
- There is **no rename action for the CEO today**. `AgentChangesSchema` (`packages/shared/src/events/agent.ts`) has
  no `name`, and there is no `AgentRenamed` event. A CEO gets its name when it is provisioned
  (`ceo/provision.ts`: a name from `suggestNames`, so nearly every organization has a non-"Ada" name). The name
  changes when the CEO agent is replaced (`CeoEnabled` with another agent) or disappears (`CeoDisabled` sets
  `agent_id` to NULL, so the name becomes "Ada"). The tests will simulate a rename by changing `agents.name`
  directly.
- Agent names are 1 to 60 characters at hire (`HireAgentRequestSchema`).

### 2.2 How the offers reach the computer

- `apps/server/src/commands/setup-offers.ts` `setupOffersFor(db, workstationId)` builds `SetupOffersWire`. It is sent
  in the pair response (`commands/workstations.ts`, `pairRunner`) and in every `welcome`
  (`runner-gateway/handlers.ts`, `hello`). It filters each org entry through `SetupOffersWireSchema` and keeps the
  entries that pass.
- `packages/shared/src/protocol/security.ts` `SetupOffersWireSchema`: a plain `z.object` (not strict), so an
  **older runner strips an unknown `ceoName` key and keeps working**. But in `welcome` and the pair response the
  whole field is `SetupOffersWireSchema.optional().catch(undefined)` (`protocol/runner.ts:3174`,
  `api/workstations.ts:389`). **One bad org entry drops the whole offer.** So the new field must have its own
  `.optional().catch(undefined)`, as `involvement` has.
- Runner: `apps/runner/src/setup/offers.ts`. `SetupOfferSchema` is a plain `z.object`. The file is read leniently,
  entry by entry. `writeOffers` **replaces the whole file** with what the server sent (pair, `welcome`). So a
  renamed or cleared name replaces the stored one with no extra code. An older file without the field parses as
  before.
- There is no server-to-runner push of the offers. The org name, the role, the DevOps helper and the involvement
  level are also refreshed only on the next `hello`. A capability-gated push pattern does exist (`disk.limits`:
  `enqueueRunnerCommand` and `deliverPending`, gated on `workstation_capabilities`).

### 2.3 Runner app API and terminal

- `apps/runner/src/setup/involvement-choice.ts` `involvementStateOf` reports **one** organization (the first one
  asked, else the first with a stored level) as `{state, orgId, orgName, level}`.
  `involvement-service.ts` adds `devopsOffer` and `rows`. Served at `GET /app/v1/involvement`
  (`app-api/server.ts:243`).
- `apps/runner/src/setup/safety-service.ts` `maintenanceView` reports `{orgId, orgName, on}` for each offered org
  (`GET /app/v1/safety`, `maintenance`).
- Terminal texts that say "Ada", all from the shared `INVOLVEMENT_WORDS`:
  - `trust.ts` `involvementQuestionLines(orgName)`: `subline` ("…in Settings > Ada."), `levels[*].line`
    ("Ada and the team…", "…Ada asks you first…", "…Ada handles only…") and `alwaysYoursLines`
    ("…unless you hand them to Ada").
  - `setup.ts:299` `words.strictNote` ("…Ada can only recommend…"), inside the per-org loop.
  - The other `setup.ts` lines already say "Settings for your CEO" (GWP-836) and do not name Ada. They stay.
  - `first-choice.ts:152` is a comment.

### 2.4 Desktop texts that say "Ada"

- `renderer/InvolvementChoice.tsx`, through `INVOLVEMENT_WORDS as W`: `W.subline`, `W.levels[l].line`,
  `W.asksYouAbout`, `W.nothingAsked`, `W.alwaysYoursLines`, `W.ada` (the switch button in the kinds sheet),
  `W.devopsOffer.strictNote`, and `involvementSetLine` → `W.setLine(level, orgName)`
  ("…Change in Settings > Ada.").
- `core/involvement-step.ts:122` `involvementFailure('closed')`: "…Change it in Settings > Ada."
- `renderer/MaintenanceNote.tsx`: `MAINTENANCE_WORDS.line` (shared `safety.ts`): "…It also lets Ada run a named
  repair…". This is a desktop text that says Ada, so it is in scope. It lists several organizations.
- There are no other "Ada" strings in `apps/desktop/src`. `AppInvolvementSchema` and `AppSafetySchema` are plain
  `z.object`s: a new runner's extra field is stripped by an older app.

### 2.5 Traps

1. **Org names can contain "Ada"** ("Ada Labs"). `withCeoName` replaces the whole word wherever it is. Never pass
   an assembled string that already holds `orgName` (or any server-supplied name) through `withCeoName`. Name the
   constant first, then insert the org name.
2. **The web still says "Ada" in Settings.** The Settings nav entry (`SettingsLayout.tsx:30`
   `label: 'Ada'`), the breadcrumb (`Breadcrumbs.tsx:151`), the web setup involvement page
   (`SetupInvolvement.tsx`) and Settings > Ada itself do not use `useCeoName`. After this card the desktop says
   "Change it in Settings > Max", but the web nav entry says "Ada". The card's AC asks for "Max" on the computer,
   so we follow it. Fixing the web is a follow-up (see section 7): it needs E2E spec changes
   (`e2e/tests/involvement.spec.ts:429,621` look up the link named "Ada").
3. The offer filter in `setupOffersFor` returns the **original** object, not the parsed one. An invalid name would
   be caught by `.catch(undefined)` in the check, yet still be sent. The server must add `ceoName` only when it
   passes `PlainNameSchema`.
4. `controller.ts` `chooseInvolvement` rebuilds the view as `{state:'saving', orgId, orgName, level}` and then
   `failed`. Without care the name is lost while the answer is saving or after a failure.
5. `maintenance.test.ts:286` compares `maintenanceView` with `toEqual`. Add the key only when there is a name, with a
   conditional spread, so entries without a name keep their exact shape.

## 3. Options

### 3.1 Rename propagation

| Option | What | For | Against |
|---|---|---|---|
| **A. Refresh on every `hello` (recommended)** | The name rides in the offers that pairing and every `welcome` already send. `writeOffers` replaces the file. | No new protocol message. Works with every runner that stores offers. Same latency the org name, role and involvement level already have. Rename and clear need no extra code. | A connected computer sees a change only after its next reconnect. |
| B. Push on change | New command `setup.offers` (payload `SetupOffersWire`), gated on a new runner capability, enqueued for each connected serving workstation when the CEO changes. | Changes arrive in seconds. | There is no single "CEO renamed" event to hook (CEO replaced through provisioning, `CeoEnabled`, `CeoDisabled`, `AgentRetired`). It adds a protocol command, a capability, a server hook and a runner handler (about 150 lines) for something that today happens only when the CEO is replaced. It would also be the right place to push org renames and level changes, which is a separate feature. |
| C. The runner pulls | The runner asks the server for the offers on a timer. | Bounded latency. | There is no such endpoint. It adds load and a new API for the same rare change. |

**Decision: A.** How long a rename takes: the desktop app shows the new name on its next refresh of
`GET /app/v1/involvement` or `/safety` after the runner's next `hello`. The terminal setup shows it the next time it
runs after that `hello`. A `hello` happens whenever the Guildwise app starts or restarts (also after an update), the
connection drops and comes back, or the server restarts or is deployed. There is no upper bound while one
connection stays open. Pairing again is never needed. This meets the AC ("at the latest after the next runner
reconnect"). B goes to the backlog together with a CEO rename action, if one is added (section 7).

### 3.2 Rendering

| Option | For | Against |
|---|---|---|
| **Wrap each shared constant with `withCeoName` where it is rendered (recommended)** | The convention GWP-834 set (`renderDecidedMarkdown`: `const w = (s) => withCeoName(s, ceoName)`). One renderer. Easy to review. | About 15 call sites. |
| A deep-mapped copy of `INVOLVEMENT_WORDS` | One call. | Function members (`setLine`, `callout`) make it fiddly. It hides where org names are inserted (trap 1). |

For `INVOLVEMENT_WORDS.setLine(level, orgName)`, which builds a sentence with the org name inside, add an optional
third parameter, `ceoName = DEFAULT_CEO_NAME`, and build the line as
`withCeoName(\`…(set for \${orgName}). Change in Settings > Ada.\`)` with the template applied **before** `orgName` is
put in (see 4.1). This follows `chipText(e, ceoName)` in `decided-for-you.ts`, and the web's call
(`W.setLine(level, 'your organization')`) does not change.

## 4. Design

### 4.1 `packages/shared`

- `protocol/security.ts`, inside the org object of `SetupOffersWireSchema`:
  ```ts
  /** The name the organization gave its CEO; absent: none (shown as Ada). Additive: a bad value is dropped, not the offer. */
  ceoName: PlainNameSchema.optional().catch(undefined),
  ```
  `null` parses to `undefined` through the catch. Do not use `.nullable()`, because the runner type stays
  `string | undefined`.
- `ceo/involvement-words.ts`: `setLine` gets an optional third parameter and names the CEO in the constant part
  only:
  ```ts
  setLine: (level: InvolvementLevel, orgName: string, ceoName: string = DEFAULT_CEO_NAME): string =>
    `Involvement: ${INVOLVEMENT_LEVEL_WORDS[level].title} (set for ${orgName}). ${withCeoName('Change in Settings > Ada.', ceoName)}`,
  ```
  `involvement-words.ts` must stay free of run-time imports: its header says the schema file reads labels from it.
  `decided-for-you.ts` pulls in zod and `compensation.ts`. So move `DEFAULT_CEO_NAME` and `withCeoName` unchanged
  into a new, dependency-free `packages/shared/src/ceo/ceo-name.ts`. Re-export both from `decided-for-you.ts`, so
  every existing import keeps working, and import them from `./ceo-name.ts` in `involvement-words.ts`. The function
  is not duplicated.
- No other change to the shared texts. They stay written with "Ada".

### 4.2 `apps/server`

`commands/setup-offers.ts` `setupOffersFor`:

```ts
import { ceoName as orgCeoName, DEFAULT_CEO_NAME } from '../push/ceo-name.ts';
…
const ceoNames = new Map<string, string>();
for (const o of orgs) {
  const n = await orgCeoName(db, o.org_id);            // the one source; trims, falls back to Ada
  if (n !== DEFAULT_CEO_NAME && PlainNameSchema.safeParse(n).success) ceoNames.set(o.org_id, n);
}
… orgs.map((o) => ({ …, ...(ceoNames.has(o.org_id) ? { ceoName: ceoNames.get(o.org_id) } : {}) }))
```

- Every serving org gets the name, whatever the user's role. The web shows it to members too (GWP-834).
- The name is never sent as "Ada". A missing or failing query leaves the field out.
- No change in `workstations.ts` or `handlers.ts`: both already send `setupOffersFor`.

### 4.3 `apps/runner`

- `setup/offers.ts` `SetupOfferSchema`: add `ceoName: PlainNameSchema.optional().catch(undefined)` (the same as
  the wire). The file name and the keys do not change. Old files read as "no name". `writeOffers` replaces the name
  on every write, so a rename or a clear needs no new code. `recordSetupOffer` placeholders carry no name.
- `setup/involvement-choice.ts`: add `ceoName?: string` to the `ask`, `saving` and `set` variants of
  `InvolvementState`. Look the name up by `orgId` in **all** offers (not the involvement-filtered list), so `saving`
  has it too. Add it only when present (`...(name ? { ceoName: name } : {})`).
  `involvement-service.ts` spreads `st`, so the field passes through to `GET /app/v1/involvement` unchanged.
- `setup/safety-service.ts` `maintenanceView`: add `...(o.ceoName ? { ceoName: o.ceoName } : {})` to each entry.
  Extend the `MaintenanceView` type.
- `setup/trust.ts`:
  - `involvementQuestionLines(orgName, ceoName = DEFAULT_CEO_NAME)`: `const t = (s: string) => withCeoName(s, ceoName)`.
    Apply `t` to `w.question`, `w.subline`, `w.levels[l].line`, `w.alwaysYours`, `w.alwaysYoursNote` and each of
    `w.alwaysYoursLines` **before** they are joined with `orgName`.
  - `askInvolvementLevel(p, say, orgName, ceoName?)` passes it on.
- `setup/setup.ts` per-org loop (around line 287): `askInvolvementLevel(deps.prompter, say, o.orgName, o.ceoName)`
  and `say(withCeoName(words.strictNote, o.ceoName ?? DEFAULT_CEO_NAME))`. Each org's prompts use only that org's
  name.

### 4.4 `apps/desktop`

- `core/involvement-step.ts`:
  - `AppInvolvementSchema`: `ceoName: z.string().max(200).optional().catch(undefined)` (the same bound as
    `orgName`. The catch keeps one bad value from failing the whole report).
  - `InvolvementStepView`: add `ceoName?: string` to `choose`, `saving`, `failed` and `set`.
    `involvementViewOf` puts `s.ceoName` into `base` (only when present).
  - `involvementSetLine(v)` → `INVOLVEMENT_WORDS.setLine(v.level, v.orgName, v.ceoName || DEFAULT_CEO_NAME)`.
  - `involvementFailure(reason, detail?, ceoName = DEFAULT_CEO_NAME)`: wrap only its own `closed` string with
    `withCeoName`. Never the runner's `detail`.
- `core/controller.ts`: `chooseInvolvement` keeps `ceoName` from `cur` in the `saving` and `failed` views (trap 4).
  Both `involvementFailure` calls pass `cur.ceoName`.
- `renderer/InvolvementChoice.tsx`: `const t = (s: string) => withCeoName(s, view.ceoName || DEFAULT_CEO_NAME)`.
  Use `t(...)` for `W.subline`, `W.levels[l].line`, `W.asksYouAbout`, `W.nothingAsked`, each of
  `W.alwaysYoursLines`, `W.ada`, `W.devopsOffer.strictNote` and `view.detail || W.failed` (the detail is already
  named, and `W.failed` has no Ada). Org names are not passed through it.
- `core/safety-step.ts`: the `maintenance` item schema gets `ceoName: z.string().max(200).optional().catch(undefined)`.
- `renderer/MaintenanceNote.tsx`: the line is shared by every listed organization. Name each organization's own
  CEO, in list order, without repeats, "Ada" for those with no name, joined with " or ":
  `withCeoName(W.line, names.join(' or '))`. With one organization (the usual case), or several with the same
  name, it is just that name. A small pure helper (`ceoNamesOf(maintenance)`) in `core/safety-step.ts` keeps it
  testable. The per-org list items (`m.orgName: on/off`) are not passed through `withCeoName`.
- React renders the name as a text node, so no markup is possible. The length is bounded by the schemas.

### 4.5 Unchanged (AC 7)

`setup-offers.json`, `involvement-choice.json`, the app API paths (`/app/v1/involvement`, `/app/v1/safety`),
command names, CLI flags, settings keys, the `/settings/ada` route, `INVOLVEMENT_PAGE_TITLE`, switch values
(`'ada'`) and every identifier. Only rendered text changes.

### 4.6 Compatibility matrix

| Pairing | Result |
|---|---|
| Old runner, new server | The old `z.object` strips `ceoName`. Offers, pairing and `hello` work. Texts say Ada. |
| New runner, old server | No field. `ceoName` is undefined. Texts say Ada. Old `setup-offers.json` reads fine. |
| New server sends an invalid name | The server leaves it out (4.2). A runner that still sees one drops only that field (`.catch`). |
| Old app, new runner | The old `AppInvolvementSchema` strips `ceoName`. The app works. It says Ada. |
| New app, old runner | No field. It says Ada. |
| Downgraded runner reads a new file | Unknown key stripped. Works. |

## 5. Acceptance criteria → design → tests

| AC | Design | Tests (builder writes; file) |
|---|---|---|
| 1 Max shown everywhere | 4.2–4.4 | shared: wire parses `ceoName`; `setLine(…, 'Max')` ends "Settings > Max."; an org "Ada Labs" stays "Ada Labs" in `setLine`. runner `involvement-choice.test.ts`: `involvementQuestionLines('Acme', 'Max')` has "Settings > Max", "Max and the team", "hand them to Max" and no "Ada"; `askInvolvementLevel` with a prompter fake. runner `setup-guided` (or `involvement-devops-offer.test.ts`): the strict note says Max. desktop `involvement-step.test.ts`: `renderToStaticMarkup` of `choose` and `set` with `ceoName:'Max'` → "Settings > Max", no "Ada"; `involvementFailure('closed', undefined, 'Max')`. desktop `safety-step.test.ts`: `ceoNamesOf` and the MaintenanceNote line say Max. |
| 2 No name → Ada | Fallbacks everywhere | The same tests without `ceoName` give today's exact strings (keep the existing assertions as they are). The server test: an org whose CEO is named "Ada", or has no CEO, has no `ceoName`. |
| 3 Rename and clear | 3.1 A; `writeOffers` replaces | server `setup-offers.test.ts`: `UPDATE agents SET name='Rex'` → the next `welcome` carries Rex; disable the CEO or name it Ada → the field is absent. runner `offers` test: `writeOffers` Max → Rex → absent, and `readSetupOffers` follows. |
| 4 Old app/runner with new server | 4.1 `.catch`, plain objects | runner: the old-shape `SetupOfferSchema` fixture (a copy without the field) parses a new wire object with `ceoName`. desktop: a fixture of a new involvement report parses with the old schema shape (or: `AppInvolvementSchema` ignores unknown keys). shared: a `welcome` with a bad `ceoName` keeps its `setupOffers`. |
| 5 New with old server | Optional fields | runner: a `setup-offers.json` written without `ceoName` reads, and involvement reports no name. desktop: a report without `ceoName` renders Ada. |
| 6 Two orgs | Per-org lookup | runner: two pairings or two orgs (Max, none). `involvementStateOf` reports each org's own name when it is the one asked. `maintenanceView` carries Max for A and nothing for B. The terminal loop asks A with Max and B with Ada. desktop: `ceoNamesOf` → "Max or Ada". |
| 7 Identifiers unchanged | 4.5 | The existing file and route tests still pass. No renames in the diff. |
| 8 Test coverage | All of the above | — |

Server tests (`apps/server/test/setup-offers.test.ts`) need the test database. The builder writes them. If
Postgres is not available in the build sandbox, run them in CI or leave them for the tester.

## 6. Risks

- Pronouns: some shared lines say "her" ("…let her handle", "a repair of hers"). With "Max" they read "Max …
  her". GWP-834 accepted the same for the web. Rewording the shared texts would change the web too, so it is out
  of scope here.
- The web Settings nav still says "Ada" (trap 2). The desktop's "Settings > Max" points to an entry labelled Ada
  until the follow-up lands.
- No E2E spec covers desktop or terminal texts. `e2e/tests/involvement-setup.spec.ts` checks the **web** setup
  page, which does not change. No E2E change is needed.
- Size: about 200–250 lines across shared, server, runner and desktop, plus tests. The card is already marked large.

## 7. Follow-ups (backlog suggestions)

1. Web: the Settings nav entry, its breadcrumb, Settings > Ada page texts and the setup involvement page should use
   `useCeoName` (needs tester changes in `e2e/tests/involvement.spec.ts` and `involvement-setup.spec.ts`).
2. Push the setup offers to connected computers when they change (CEO replaced, org renamed, involvement level), as a
   capability-gated `setup.offers` command (the `disk.limits` pattern), together with a CEO rename action if one is
   added.
