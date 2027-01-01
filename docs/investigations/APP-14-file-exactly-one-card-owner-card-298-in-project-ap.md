# Rename the CEO, and tell connected computers about changed names at once

## Question

1. An owner must be able to rename the CEO on the Team page. The new name must show everywhere, and texts written before the rename must keep the old name.
2. When the CEO is replaced or renamed, the organization is renamed or the involvement level changes, every connected computer of that organization must get the current values at once. This must reuse the disk-limits runner command mechanism: capability-gated, queued while a computer is away, and an older pending command is replaced by the newer one.
3. The new message must not be able to widen a right on the computer.

Open points to settle: where the CEO name is stored (configured name or persona), which texts freeze the name and which render it live, and the capability flag name.

## Findings

### Where the CEO name lives

- There is one source: `agents.name` of the CEO agent (`ceo_settings.agent_id`). Every reader goes through it:
  - `apps/server/src/push/ceo-name.ts` `ceoName()` (server texts, about 20 callers);
  - `apps/server/src/orgs/summary.ts` `orgCeoName()` → `me.activeOrg.ceoName` → web `useCeoName` / `useConfiguredCeoName`;
  - `apps/server/src/ceo/state.ts` (CEO status);
  - `apps/server/src/queries/desk.ts` (`ceo_name` sub-select);
  - `apps/server/src/commands/setup-offers.ts` (the value the runner gets).
- The persona (`CeoSettings.persona`: tone, language, signature) has **no name**. The signature is free text that the owner already controls on the Persona tab. **Decision: a rename changes `agents.name` only. The persona and signature are not touched.**
- No path can rename an agent today. `AgentChangesSchema` has no `name`. The hire rule is `HireAgentRequestSchema.name`: 1–60 characters, unique per organization, case-insensitive, and retired agents keep their names (`commands/agents.ts:483`, `name_taken`).

### What freezes the name and what renders it live

| Text | How it gets the name | After a rename |
|---|---|---|
| Message bodies, desk item texts, notifications, mails, CEO decision records (`ceoDecision.ceoName`, `ceo_action.agentName` in desk data), ledger entries | Written with `ceoName()` at write time and stored as text | **Keep the old name** (nothing rewrites them) |
| Author label of a message (`authorName` in queries/threads.ts, queries/cards.ts, runner-gateway/brief.ts …) | Live `JOIN agents a` (`a.name AS agent_name`), the same way as a user's display name | Shows the current name |
| Web texts through `useCeoName` / `useConfiguredCeoName` | `me.activeOrg.ceoName` (live) | New name once `me` is refetched |
| Server texts for agents (CEO brief "You are ${agent.name}", `ceoName()` callers) | Live at build time | New name from the next build |
| Runner setup, approvals page and desktop app (`involvementStateOf`, `ceoNameOf`) | `setup-offers.json`, written by the pair response and every `welcome` | New name after the next `welcome`, and with this card at once |

**Decision: the author label stays live.** It names who the agent is now, like a user's display name, and every author label in the code base works this way. Freezing it would need a new column on `thread_messages` and changes to about 8 queries, and it is not what the card's "old messages keep their name" is about: that rule is about stored text. The rule holds for every stored text, as the table shows. If the owner wants frozen author labels too, that is a separate, additive card.

### How the runner gets the values today

- The "hello values" travel in `welcome.setupOffers` (`SetupOffersWireSchema`, `packages/shared/src/protocol/security.ts:156`), built by `setupOffersFor()` (`apps/server/src/commands/setup-offers.ts`). Per served organization it carries `orgId`, `orgName`, `role` (Owner/Admin/Member as a display word), `devopsAgentId`, `devopsAgentName`, `involvement {level, ask, devopsOutside}` (owner/admin only, and only while a CEO is enabled), and `ceoName` (left out when it is the default, Ada).
- The runner writes the offers to `<root>/setup-offers.json` (`runner.ts:2071` `writeOffers`). That file is read fresh by setup, the approvals page, `guildwise-runner policy show`, `involvementStateOf` (the desktop app reads it through the app API) and `safety-apply.ts` (a local yes grants DevOps to `o.devopsAgentId`).
- **The runner's shift texts do not use these values today.** Briefs come from the server. The runner-rendered shared texts hard-code "Ada" in three places:
  - `packages/shared/src/prompt/thread-notes.ts` `renderOwnerNotes` (the intro line and the `'Ada'` role label);
  - the "Notes from the owner and Ada" heading in `shift-prompt.ts:655`;
  - `prompt/devops.ts:264` "Ada (the CEO) asked for this…".
- No runner text for agents contains the organization name or the involvement level.

### The disk-limits pattern to copy

- `apps/server/src/runner-gateway/disk-limits.ts`:
  - `runnerAppliesDiskLimits`: the capability is read from `workstation_capabilities`; null means the runner never connected.
  - `dropStaleDiskLimitCommands`: `UPDATE runner_commands SET status='failed', last_error='superseded' … type='disk.limits' AND status IN ('pending','sent')`.
- `commands/workstations.ts` `setDiskLimits`: drop stale, then `enqueueRunnerCommand`, then `gateway.deliverPending`. Note: it returns early when the runner is not connected, because `welcome` carries the setting. This card needs the away case queued, so it differs there.
- Runner side: `runner.ts:7335` `command === 'disk.limits'` → `CommandPayloadSchemas[...]`; the capability goes in the hello `capabilities` list (`runner.ts:3872`). The shared command name is in the `RunnerCommandNameSchema` list (`protocol/runner.ts:~1927`) and the payload in `CommandPayloadSchemas` (`~2118`).

### Where the four triggers are written

| Trigger | Event | Writers |
|---|---|---|
| CEO replaced | `CeoEnabled` (new agent; also first provision), `CeoDisabled` | `ceo/provision.ts` `ceoProvisionEvents` (called from invitations.ts and data migrations) |
| CEO renamed | **new** `CeoRenamed` | new command (below) |
| Organization renamed | `OrganizationRenamed` | `commands/orgs.ts:62` `renameOrg`, and the platform admin in `commands/platform.ts:224` |
| Involvement level | `CeoPolicyChanged` | `ceo/commands.ts` `updateCeoPolicy` / `resetCeoPolicy` (Settings > Ada, LevelChangeDialog), `ceo/involvement-setup.ts` (first choice, the runner's `involvement.choice`), data migrations |

Because there are several writers, the push must hang off the committed event, not off each command. `ctx.store.subscribe` handlers run after commit, in seq order, with projections applied (`eventstore/pg-event-store.ts` `dispatch`). `RunnerGateway.onEvent` (`runner-gateway/gateway.ts:452`) is already such a switch (for example `WorkstationUnlinked`).

## Options compared

**Push trigger.**
- (a) Call the push from each command (renameOrg, updateCeoPolicy, involvement-setup, provision, rename). This misses the platform admin rename and the runner's `involvement.choice`, and it is easy to forget in a future writer.
- (b) React to the committed events in `RunnerGateway.onEvent`. One place covers every writer.
- **Chosen: (b).**

**Payload scope.**
- (a) Only the changed organization. This breaks "latest wins": with one pending command per computer, a newer push for org B would drop org A's pending update.
- (b) Every organization the computer serves, computed from `setupOffersFor`. Latest wins is then always correct, and it is the same source as hello, so the values can never differ.
- **Chosen: (b).** It is restricted to the five values per organization (+ `orgId` as the key), and `repos` are not sent.

**Involvement value.** The card limits the payload to "the involvement level". `ask` and `devopsOutside` are not sent: the runner keeps its stored ones and `welcome` refreshes them.

**Freshness for an away computer.** The payload is stored when the command is queued. A value that changes without a trigger (for example the role) could make a queued command older than the `welcome` that comes first on reconnect. **Chosen:** on `hello` from a capable runner that has an `org.facts` command pending, recompute it (drop + enqueue with current values). What is delivered after `welcome` then always holds the latest values.

## Design

### 1. Shared (`packages/shared`)

- `protocol/security.ts`, next to `SetupOffersWireSchema`:
  ```ts
  /** Runner command `org.facts` (`org-facts:1`): the hello values of the organisations this computer serves, pushed when one changes. Informative only. */
  export const ORG_FACTS_CAPABILITY = 'org-facts:1';
  export const OrgFactWireSchema = z.object({
    orgId: z.uuid(),
    orgName: PlainNameSchema,
    role: <the same role regex as SetupOffersWireSchema>,   // factor it into a const and reuse it in both
    devopsAgentId: z.uuid().optional(),
    devopsAgentName: PlainNameSchema.optional(),
    involvementLevel: InvolvementLevel.optional().catch(undefined),
    ceoName: PlainNameSchema.optional().catch(undefined),
  }); // zod's default strip: unknown fields are dropped, never applied
  export const OrgFactsWireSchema = z.object({ orgs: z.array(OrgFactWireSchema).max(500) });
  export type OrgFactsWire = z.infer<typeof OrgFactsWireSchema>;
  ```
- `protocol/runner.ts`: add `'org.facts'` to the runner command names (with a doc comment like `disk.limits`), and `'org.facts': OrgFactsWireSchema` to `CommandPayloadSchemas`. Export it from the index if the others are exported that way.
- `events/ceo.ts`: `defineEvent('CeoRenamed', z.object({ orgId: Id, agentId: Id, name: z.string().min(1).max(60), previousName: z.string(), by: Id }))`.
- `api/ceo.ts` (or wherever `UpdateCeoSettingsRequestSchema` lives): `RenameCeoRequestSchema = z.object({ name: z.string().max(200) })`. It is loose on purpose, so the server gives the plain-language error, not a schema 400.
- `authz/index.ts`: `export const canRenameCeo = isOrgOwner;` next to `canRenameOrg`.
- `CEO_NAME_MAX = 60` exported beside `DEFAULT_CEO_NAME` (`ceo/ceo-name.ts`), used by the server and by the web `maxLength`.
- Shift texts (runner-rendered, CEO name only):
  - `renderOwnerNotes(notes, omitted, ceoName = DEFAULT_CEO_NAME)` and the heading in `renderShiftPrompt(brief, opts?: { ceoName?: string })` use `withCeoName` on **their fixed words only**;
  - `renderDevopsInstructions(..., { runnerCommand, ceoName })` does the same for the "Ada (the CEO) asked…" line.
  - Never apply `withCeoName` to org text or note bodies. The default keeps every existing output and test unchanged.

### 2. Server (`apps/server`)

**Rename command**: `ceo/commands.ts` `renameCeo(ctx, user, orgId, rawName)`:
```ts
return withAppendTx(ctx.pool, async (tx) => {
  await requireOwner(tx, user.id, orgId);                       // same helper as updateCeoSettings
  const ceo = await loadCeo(tx, orgId);
  if (!ceo?.enabled || !ceo.agentId) throw conflict('no_ceo', 'there is no CEO');
  const name = rawName.trim();
  if (!name) throw badRequest('invalid_name', 'The name cannot be empty.');
  if (name.length > CEO_NAME_MAX) throw badRequest('invalid_name', `The name can have at most ${CEO_NAME_MAX} characters.`);
  if (!PlainNameSchema.safeParse(name).success) throw badRequest('invalid_name', 'The name cannot contain control characters.');
  const cur = await one(tx, 'SELECT name FROM agents WHERE id=$1 FOR UPDATE', [ceo.agentId]);
  if (cur.name === name) return { name };                        // no event for no change
  if (await one(tx, 'SELECT 1 FROM agents WHERE org_id=$1 AND id<>$2 AND lower(name)=lower($3)', [orgId, ceo.agentId, name]))
    throw conflict('name_taken', `the name '${name}' is already used in this organization (retired agents keep their names)`);
  append CeoRenamed { orgId, agentId, name, previousName: cur.name, by: user.id }, streamId.ceo(orgId), userActor(user.id), orgScope(orgId)
  return { name };
});
```
- A case-only change of the CEO's own name is allowed (`id<>$2`). The actor and time are recorded by the event envelope, like other owner actions.
- **Route** in `routes/ceo.ts`: `app.put('/api/ceo/name', { schema: { body: RenameCeoRequestSchema } }, …)` with `const a = await owner(req)` (the existing `requireOrg(..., { min: 'owner' })`) → `{ name }`. A non-owner gets 403 from `requireOrg` before the command, and `requireOwner` checks again inside it.
- **Projection** in `projections/ceo.ts`: `CeoRenamed: UPDATE agents SET name=$2 WHERE id=$1`. It is replay-safe. Check whether any projection or cache copies `agents.name` elsewhere (the HR board and the org chart read `agents` live; `registerCeoWakes` caches no name).

**Push module**: new `runner-gateway/org-facts.ts`, a sibling of `disk-limits.ts`:
```ts
/** The hello values (setup offers) of every organisation the workstation serves, cut to the five the runner may refresh. */
export async function orgFactsFor(db, workstationId): Promise<OrgFactsWire> {
  const { orgs } = await setupOffersFor(db, workstationId);   // one source with welcome
  return { orgs: orgs.map((o) => ({ orgId: o.orgId, orgName: o.orgName, role: o.role,
    ...(o.devopsAgentId ? { devopsAgentId: o.devopsAgentId } : {}),
    ...(o.devopsAgentName ? { devopsAgentName: o.devopsAgentName } : {}),
    ...(o.involvement ? { involvementLevel: o.involvement.level } : {}),
    ...(o.ceoName ? { ceoName: o.ceoName } : {}) })) };
}
export async function runnerAppliesOrgFacts(db, workstationId): Promise<boolean | null>  // like runnerAppliesDiskLimits, ORG_FACTS_CAPABILITY
/** Replaces a waiting `org.facts` of the workstation with one holding the values of now (latest wins, one pending at most). */
export async function queueOrgFacts(db: Pool, workstationId): Promise<void> {
  await withTx(db, async (tx) => {
    await one(tx, 'SELECT 1 FROM workstations WHERE id=$1 FOR UPDATE', [workstationId]);  // serialises two quick changes
    await exec(tx, `UPDATE runner_commands SET status='failed', last_error='superseded'
                     WHERE workstation_id=$1 AND type='org.facts' AND status IN ('pending','sent')`, [workstationId]);
    await enqueueRunnerCommand(tx, workstationId, 'org.facts', await orgFactsFor(tx, workstationId));
  });
}
/** Every computer serving the organisation whose runner announced `org-facts:1` gets the current values (queued while away). */
export async function pushOrgFacts(ctx, orgId): Promise<void> {
  const ws = await rows(ctx.pool, `SELECT s.workstation_id FROM workstation_org_serving s
      JOIN workstations w ON w.id = s.workstation_id AND w.status = 'active'
     WHERE s.org_id=$1 AND s.serving`, [orgId]);
  for (const { workstation_id: id } of ws) {
    if (!(await runnerAppliesOrgFacts(ctx.pool, id))) continue;   // older runner or never connected: nothing, hello as today
    await queueOrgFacts(ctx.pool, id);
    if (ctx.services.runners.get(id)) void Promise.resolve(ctx.services.gateway.deliverPending(id)).catch(() => undefined);
  }
}
```
(Check `withTx` and the exact `Pool`/`Queryable` types in `db/tx.ts`; `enqueueRunnerCommand` accepts a `Queryable`.)

**Triggers**: in `RunnerGateway.onEvent` (`gateway.ts:452`), add:
```ts
case 'OrganizationRenamed': case 'CeoRenamed': case 'CeoEnabled': case 'CeoDisabled': case 'CeoPolicyChanged':
  await pushOrgFacts(ctx, (e.event.payload as { orgId: string }).orgId)
    .catch((err) => ctx.log.warn({ err }, 'org facts not queued'));
  return;
```
- `CeoPolicyChanged` is pushed on every policy save, not only on a level change. The payload has no previous level; saves are rare owner actions, and latest-wins keeps it to one command per computer. Only add a level check if it is cheap; do not add state for it.
- If the server runs more than one instance, each may push: the row lock plus drop makes that idempotent.

**Hello**: in `RunnerHandlers.hello`, right after `requeueSentCommands` (`handlers.ts:1580`). If the hello lists `ORG_FACTS_CAPABILITY` and an `org.facts` is pending or sent for this workstation, call `queueOrgFacts`, so the command delivered after `welcome` holds the values of now. Nothing else in hello or welcome changes. The only hello change is the new string in the runner's `capabilities` array (the standard additive flag).

### 3. Runner (`apps/runner`)

- `setup/offers.ts`: new `applyOrgFacts(dir, facts): { updated: string[]; refused: Array<{ orgId: string; field: 'role' | 'devops'; reason: string }> }`. It reads the file with the existing `readFile`; with no file it does nothing (the next `welcome` writes it). It then merges **per stored organization only** and writes with `writeFileAtomic` and the same schema. Rules:
  - An organization in the facts that is not stored is ignored (a new offer comes only through pairing or welcome). A stored one that is missing from the facts is kept. `repos` are untouched.
  - `orgName` ← fact. `ceoName` ← fact, and an absent value clears it (the same as welcome: "an offer without it clears it").
  - Involvement: a fact `involvementLevel` → `{ ...stored.involvement, level }`, or `{ level, ask: false }` when there is no stored block. An absent level drops the block (what welcome does for a member or a disabled CEO). `ask` and `devopsOutside` are never raised by this command.
  - **Role**: rank Member=0, Admin=1, Owner=2, anything else 0. Applied only when rank(new) ≤ rank(stored). Otherwise the stored role is kept and the refusal is recorded.
  - **DevOps helper**: the same id → update `devopsAgentName`. The fact has no id while one is stored → remove the id and name (narrowing). The fact names an id while none or another one is stored → keep what is stored and record the refusal. A new helper id is what a later local yes would grant (`safety-apply.ts:93`), so it arrives only through welcome or pairing.
- `runner.ts`:
  - Add `ORG_FACTS_CAPABILITY` to the hello capabilities (`~3872`).
  - In `runCommand`, next to `disk.limits`:
    ```ts
    } else if (command === 'org.facts') {
      // The organisation's names or level changed: refresh the stored offers, so the next shift and the app show them. Informative only.
      const p = CommandPayloadSchemas['org.facts'].parse(payload);
      const r = applyOrgFacts(this.paths.root, p);
      for (const x of r.refused) this.log.warn(`org.facts: ${x.field} for organization ${x.orgId} not applied (${x.reason}); it changes only through pairing`);
      this.approvals.publish(true);          // if that is how the approvals page refreshes its names; check
      done(true, { updated: r.updated.length, refused: r.refused.length });
    }
    ```
  - A write error → `done(false, { error })` and a log line, never a throw.
- Shift texts: `devops/requests.ts` `shiftTexts(msg, brief, brokerClones, opts: { ceoName?: string } = {})` passes `ceoName` to `renderShiftPrompt` and `renderDevopsInstructions`. The caller `shifts/supervisor.ts:3293` resolves it at shift start: `readAllOffers([root]).orgs.find((o) => o.orgId === msg.orgId)?.ceoName ?? DEFAULT_CEO_NAME`. It is read fresh, so the next shift after `org.facts` uses the new name, and a running shift is untouched. `review/benchmark/card-brief.ts:240` keeps the default.
- No rights path reads the new values: `policy`, grants, sandbox, `authority` and approvals keep their existing approval paths.

### 4. Web (`apps/web`)

- `api/queries/ceo.ts`: `export const useRenameCeo = () => useCeoMutation((v: { name: string }) => put('/ceo/name', v), ['hr', 'org-chart']);`. `useCeoMutation` already invalidates `meKey` (the comment there even expects a rename), so everything on `useCeoName` / `useConfiguredCeoName` updates without a reload. Check that `['hr']` prefix-matches the HR board key `['hr','board',…]`.
- `pages/Team.tsx`: owner only (`me.data?.activeOrg?.role === 'owner'`, the pattern of OrgDesigner.tsx, or `useIsOwnerCached`). A "Rename" button on the CEO (`ada`) opens a small dialog or an inline form:
  - a text input (`maxLength={CEO_NAME_MAX}`, prefilled with the current name);
  - Save and Cancel;
  - the server's error message shown in the dialog (`ErrorBox` or the existing form error pattern);
  - Save disabled while the trimmed value is empty.
  - Words go in `components/team/words.ts`.
  - Test ids: `team-ceo-rename`, `team-ceo-rename-input`, `team-ceo-rename-save`, `team-ceo-rename-error`.
  - A non-owner renders no button.
- Nothing else changes in the web app. The about 60 readers all go through the two hooks.

### 5. Desktop (regression only)

`apps/desktop/src/core/involvement-step.ts` `ceoNameOf` reads `ceoName` from the runner's app API, which comes from `involvementStateOf` → `setup-offers.json`. No code change. The rename now reaches it through `org.facts` instead of the next `welcome`. Run the desktop unit tests.

## Risks

- **APP-12 overlap**: APP-12 also edits `packages/shared/src/prompt/*`. This card touches only the three hard-coded "Ada" strings, through an optional parameter with the old default. Expect a small merge conflict, not a behaviour clash.
- **Event catalogue tests**: a new event (`CeoRenamed`) and a new command name may be listed in catalogue or exhaustiveness tests (events index, protocol fixtures, docs lists). Add it wherever `disk.limits` / `CeoSettingsChanged` appear.
- **Subscriber timing in tests**: the server tests need the event notifier to run (the way existing gateway `onEvent` tests wait). Use the same helper, and do not poll with sleeps.
- **Role change by ownership transfer** (`ceoOwnerChangeEvents`) is not a trigger here. It still arrives on the next welcome, as today.
- **Author labels live** (see the decision above). If the owner wants frozen author labels, it is a follow-up.

## Acceptance criteria → design → test

| # | Acceptance criterion | Where | Test |
|---|---|---|---|
| 1 | The owner sees a rename control on Team, saves, and sees the name at once on Team and CEO page | Team.tsx control + `useRenameCeo` (invalidates `me`, `hr`) | web `team-page.test.tsx` (owner sees and uses it); new Playwright spec (tester): rename on Team → name on Team and `/ceo` |
| 2 | A non-owner has no control; the server rejects | role check in Team.tsx; `requireOrg min owner` + `requireOwner` | web test (member and admin: no button); server test 9: admin/member → 403 |
| 3 | Empty, whitespace or too long → clear error; trimmed and saved | `renameCeo` validation | server test 9: `''`, `'   '`, 61 characters → 400 `invalid_name` with the message; `'  Max  '` → `agents.name = 'Max'`; a taken name → 409 |
| 4 | Every `useCeoName` reader shows the new name | `me.activeOrg.ceoName` from `agents.name` | server: `GET /api/auth/me` after rename (extend `me-ceo-name.test.ts`); web: hooks unchanged |
| 5 | New messages and texts use the new name, old ones keep the old | projection on `agents.name`; stored texts frozen | server test 9: a text written with `ceoName()` before (for example a desk item or message body) keeps "Ada"; one written after has the new name; `ceoName()` returns the new name |
| 6 | All four triggers reach connected capable runners without reconnecting | `onEvent` → `pushOrgFacts` | server tests 1–4 (FakeRunner with `ORG_FACTS_CAPABILITY`): rename CEO, replace CEO (retire + provision → `CeoEnabled`), `PATCH` org name, level change via `/api/ceo/policy` or the involvement route → one `org.facts` frame with the new value |
| 7 | Runners of other organizations get nothing | `workstation_org_serving` filter | in tests 1–4: a capable runner of another org receives no frame and has no row |
| 8 | An offline runner gets the latest values on reconnect | queued while away + hello refresh | server test 5: disconnect, change, reconnect → after `welcome`, `org.facts` with the current values |
| 9 | Two quick changes → one pending, latest values | lock + drop + enqueue | server test 6: two renames while away → one `pending` row holding the second name; the runner gets only that one |
| 10 | An older runner gets nothing, no errors, values on hello | capability gate | server test 7: runner without the flag: no row, no frame, no error; `welcome.setupOffers` carries the new values |
| 11 | Only the five values; nothing widens | `OrgFactWireSchema`; `applyOrgFacts` rules | server test 8: payload keys ⊆ {orgId, orgName, role, devopsAgentId, devopsAgentName, involvementLevel, ceoName}; runner test: unknown fields dropped; Member→Owner not applied and logged; a new or other helper id not applied; narrowing applied |
| 12 | The runner's next shift uses the new CEO name, org name and level | `applyOrgFacts` → `setup-offers.json` → `shiftTexts(…, { ceoName })`, `involvementStateOf` | runner test near `involvement-ceo-name.test.ts`: after `org.facts`, `shiftTexts` of a card shift with an owner note by the CEO and a DevOps shift with `origin: 'ceo'` use the new name; `involvementStateOf` returns the new `orgName`, `level`, `ceoName` |
| 13 | Branch development only | — | runner setup |

On AC 12: the runner's shift texts contain no organization name or involvement level today (the briefs are built by the server, which reads both live). This design applies the CEO name in the runner's shift texts and keeps the organization name and level in the runner state that its own texts read (the approvals page, the desktop app, setup, `policy show`). Adding an organization or level line to every shift prompt is left out on purpose: it would change every shift prompt and overlap APP-12. The builder should name this in the handoff.

Suites for the testers, not run by the builder: the new Playwright spec (`e2e/`) and any server test that needs the running stack beyond the usual test database helpers.
