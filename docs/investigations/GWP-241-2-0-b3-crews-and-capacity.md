# GWP-241 (2.0 B3): Crews and capacity: design

Status: design, ready for build. Base: `development` at 1ce375658.
Design inputs read from the project vault copies of the 2.0 set (`projects/gwp/docs/`): GW2-01-SPEC s4 (words) and s5 (P4, M1, M2, M5), GW2-02-SCREENS (np-02 to np-05, np-09, fr-14, w-16, w-17, w-18), GW2-04-BUILD-CARDS (A8, B3, B4, B5, D5) and the prototype source (`gw2-prototype-source.zip`: `src/data.js`, `src/project.js`, `src/work.js`, `src/setup.js`).

## 1. The question

How do we give a user three preset crews (solo builder, product crew, full crew) as one shared definition, hire a whole crew in one all-or-nothing call (web and terminal), show the hired agents on Team without a reload, and warn on the plan screen when a crew wants more seats than the AI plan runs at once, without the server ever holding an AI sign-in or calling a model?

## 2. Findings

### 2.1 What the design set says the crews are

The prototype's data (`src/data.js`, `CREWS` and `ROLES`) is the only full source; the boards show the same words.

| Crew | When to use (screen words) | Agents | Seat need (`par`) |
| --- | --- | --- | --- |
| Solo builder | One builder and a reviewer. For small sites and scripts. | ba, builder, reviewer (3) | 1 |
| Product crew (chip "Ada’s pick") | Spec, design, build, review, test. The default for an app people will pay for. | ba, architect, builder, reviewer, tester (5) | 3 |
| Full crew | Adds a second builder and a writer. Needs more AI capacity than you have connected. | ba, architect, builder, senior builder, reviewer, tester, writer (7) | 5 |

The role lines (np-04, w-16):

| Slot | Name on the boards | Title | Does |
| --- | --- | --- | --- |
| ba | Margaret | Business analyst | Turns what you say into cards with clear acceptance checks. |
| architect | Olga | Architect | Chooses how it is built and splits big work into small cards. |
| builder | Linus | Builder | Writes the code for one card at a time. |
| builder2 | Grace | Senior builder | Takes the harder cards. |
| reviewer | Edsger | Reviewer | Reads every change and pushes back. |
| tester | Barbara | Tester | Runs the app for real in a browser before you see it. |
| writer | Hopper | Writer | Docs, release notes and posts. |
| devops | Atlas | DevOps, comes with {computer} | Looks after this computer: tools, test copies and releases. Hired automatically. |

The seat warning on np-04 and in the prototype is:
- the crew option chip "More than your plan runs at once" (when seat need > plan seats);
- the TEAM summary "Product crew: 5 agents and Atlas", with " · more than your plan runs at once" appended when over;
- the "Your AI plan" card: "{min(need, seats)} agents at once" with "Fits your Claude plan. No extra AI charge from Guildwise." when it fits, or "This crew wants {need}. With your plan they take turns, so it is slower, not more expensive." when over.

With a three-seat plan the product crew (3) fits and the full crew (5) warns, which is exactly the card's "done when".

The AI plan seats in the prototype (`src/setup.js`, `AIS`): Claude (Pro or Max plan) 3, ChatGPT (Plus or Pro, runs Codex) 2, Gemini 2, an API key 4. Build card A8 says this becomes "a table per plan, editable by the operator".

### 2.2 What the code has today

- **One-agent hire**: `apps/server/src/commands/agents.ts` `hireAgent` → `hireAgentIn(ctx, tx, user, org, req, extra, agentId)`. `hireAgentIn` runs every check per agent: workstation is the caller's own (or the org's simulated one), project and org resolution, `canHireAgentInOrg`, the workstation limit, role exists and is not `devops`/`ceo`, seniority, `name_taken`, and `sandboxGate` (direct runtime refused, `sandbox_unavailable`, `unsandboxed_ack_required`). With no `model`/`runtime` in the request it uses the role's own `definition.defaultModel`, so "the default model of each role" needs no new code.
- **Many-agent hire**: `apps/server/src/commands/pack-team.ts` `hirePackAgents` runs `hireAgentIn` for every agent inside one `withAppendTx`, resolves everything before the first write, checks `assertWithinLimit(..., 'agents', total)` once, and de-duplicates names against `lower(name)` of all org agents (retired included). A thrown `HttpError` rolls the whole transaction back. This is the all-or-nothing pattern to copy.
- **Names**: `suggestNames` (agents.ts) takes the `NAMES.default` pool (Ada, Alan, Grace, Linus, Margaret, … Edsger, Barbara, …) minus used names, then numbered variants. Olga and Hopper are not in the pool.
- **`defaultModelFor`** (`sessions/board-state.ts`) is the Boardroom seat chooser (persona/chair/synthesis tiers). It is **not** the right default for an agent hire; the planner's lead is wrong here. Use the role default inside `hireAgentIn`.
- **`defaultWorkstation`** (`commands/sessions.ts`, private): the agent's workstation, else the caller's own active one ordered `connected DESC, last_seen_at DESC NULLS LAST, paired_at`. No "org default workstation" exists anywhere.
- **Terminal hire today**: no human terminal command hires an agent. The only terminal hire is the CEO's `aom ceo act hire` (`packages/shared/src/ceo/ipc.ts` `CEO_ACTIONS`, server `apps/server/src/ceo/actions2.ts` `hire` with `hireChecks`, policy class `agent.hire`, documented to the CEO in `packages/shared/src/prompt/ceo.ts` line 16). `aom ceo act <action> --<param> <value>` is generic in `apps/runner/src/aom/aom-cli.ts`.
- **What the runner already knows about the AI sign-in**: each workstation reports `runtimes[]` (`RuntimeInfoSchema`, `packages/shared/src/protocol/runner.ts`); for Claude Code it lists `accounts[]` (`ClaudeAccountInfoSchema`: `key`, `main`, `source` (`config_dir|token|api_key|default`), `email`, `plan` = `oauthAccount.organizationType`, e.g. `claude_max`, `claude_team`; `login`, `usage`). The server stores this metadata in `workstations.runtimes` and passes it unchanged to the web in `GET /api/workstations` (`queries/misc.ts` line 822, `WorkstationDtoSchema.runtimes`). It holds no token and no sign-in; the plan type name is display metadata. So the seat count can be derived in the browser from data that is already there, with no new server code path and no model call.
- **Team screen today** is `apps/web/src/pages/Agents.tsx` (title "Agents"), `useAgents` keyed `['agents', …]`; `useHire` invalidates `['agents']` and `['hr']`. The page header has Describe, Hire from pack and "Hire agent"; the empty state is "No agents yet". Existing E2E specs click `getByRole('button', { name: 'Hire agent' }).first()` and the form named "Hire agent" (core-loop, hr, org-designer, sharing, guide-screenshots); none uses "No agents yet".
- **No plan screen yet**: `/new` does not exist. It is built by B4 (GWP-240), which **depends on this card** (dependents of GWP-241: GWP-240 B4, GWP-239 B5). The B4 decision in the ledger (fcf7c081) puts B4's undrawn words in `apps/web/src/pages/new-project/words.ts`.
- **A8 does not exist as a card.** The card's "Depends on: A8" cannot be honoured; the planner could not find it either. The runner-reported plan type above is what exists today.

## 3. Options and choices

### 3.1 Where the presets live
- (a) **New shared module `packages/shared/src/crews/index.ts`** exported from `packages/shared/src/index.ts`. Server, web and the CEO action import it. **Chosen.**
- (b) Inside `capabilities/pack-team.ts`: wrong home; packs are a different feature.

### 3.2 How the crew is hired
- (a) **New server command `hireCrew`/`hireCrewIn` that calls `hireAgentIn` per slot inside one `withAppendTx`**, copying `hirePackAgents`' shape. **Chosen.** Every single-hire check runs per agent; any throw rolls back everything.
- (b) Reuse `hirePackAgents`: it needs a pack row, a trusted pin and pack personas. Not applicable.
- (c) Web calls `POST /api/agents` N times: not atomic. Rejected.

### 3.3 Where the seat count comes from
- (a) **Derive it in the browser from the workstations' reported runtimes/accounts with a small shared table** (prototype values). No server change, nothing stored, no model call. **Chosen** for B3. When A8 (or whoever builds the AI screen) adds an operator-editable table or a runner-reported "agents at once", only the shared function's input changes.
- (b) A new server endpoint computing it: adds a code path with no benefit; the data is already in the DTO.
- (c) The user types the number on the plan screen: allowed by the card, but **no input for it is drawn** on np-02 to np-05, and the card forbids undrawn states. Left out; noted as a follow-up for A8/D5 in the card thread.

### 3.4 Terminal command
- (a) **`aom ceo act hire-crew`**, a new CEO action next to `hire`, same policy class `agent.hire`, same `hireChecks` limits, executing the same server command. **Chosen**: this is "where the old one-agent hire is offered today" in the terminal.
- (b) A human `aom-runner` subcommand: the runner CLI has no user session to the server and would need a new authority path. Rejected.

### 3.5 Where the plan-screen pieces go
B4 owns `/new` and depends on B3. So B3 builds the **reusable pieces** (crew picker, "Your AI plan" card, seat check, hire hook) under `apps/web/src/components/crew/`, uses them on the existing Team (Agents) page in a crew-hire dialog (the web place where the old one-agent hire is offered), and B4 mounts the same components in its TEAM section and right column. The full "plan screen" E2E (sentence → plan → warning) lands with B4; B3's E2E runs the same picker and warning in the crew-hire dialog.

## 4. Design

### 4.1 Shared: `packages/shared/src/crews/index.ts` (new)

```ts
import { z } from 'zod';

export const CREW_IDS = ['solo', 'product', 'full'] as const;
export const CrewIdSchema = z.enum(CREW_IDS);
export type CrewId = z.infer<typeof CrewIdSchema>;

export type CrewRoleKey = 'ba' | 'architect' | 'builder' | 'reviewer' | 'tester' | 'writer';

export interface CrewSlot {
  /** Stable within the preset ('builder2'); used for the default name and the avatar initials. */
  slot: string;
  roleKey: CrewRoleKey;          // a built-in role (packages/shared/src/roles/builtin.ts)
  seniority: 'junior' | 'senior';
  /** The name drawn on the boards; used when free in the org, else the next free pool name. */
  name: string;                  // 'Margaret'
  initials: string;              // 'M', 'Gr'
  title: string;                 // 'Business analyst' (screen words)
  does: string;                  // one sentence (screen words)
}

export interface CrewPreset {
  id: CrewId;
  name: string;                  // 'Product crew'
  /** "When to use" (screen words). */
  whenToUse: string;
  /** Shown after whenToUse only when the crew is over the plan (see 4.1 note). */
  overNote?: string;
  /** How many of the crew run at once. */
  seatNeed: number;
  adasPick: boolean;
  slots: readonly CrewSlot[];
}

export const CREW_ROLE_LINES = { /* ba, architect, builder, builder2, reviewer, tester, writer, devops: title + does, from 2.1 */ };
export const CREW_PRESETS: readonly CrewPreset[] = [ /* the three from 2.1 */ ];
export const crewPreset = (id: CrewId): CrewPreset => …;

/** The AI plan seats as the screens need them. */
export type AiSeats =
  | { state: 'waiting' }                      // workstations not loaded yet
  | { state: 'none' }                         // no usable AI sign-in on any of the user's computers
  | { state: 'unknown' }                      // signed in, but a plan we cannot size
  | { state: 'known'; seats: number; label: string }; // label: 'Claude', 'ChatGPT', 'Gemini', 'An API key', or 'AI' when mixed

export type SeatCheck = 'fits' | 'over' | 'unknown';
export function seatCheck(crew: CrewPreset, seats: AiSeats): SeatCheck; // 'over' iff known && crew.seatNeed > seats

/** Default seats per plan, from the 2.0 prototype; replaced or overridden by the operator table when it exists (A8). */
export const AI_PLAN_SEATS = {
  claudePlans: { claude_pro: 3, claude_max: 3, claude_team: 3, claude_enterprise: 3 },
  claudeApiKey: 4,
  codex: 2,
  gemini: 2,
} as const;

/** Seats from the runtimes the user's computers report (WorkstationDto.runtimes). Pure. */
export function aiSeatsOf(workstations: ReadonlyArray<{ status: string; runtimes: RuntimeInfo[] }>): Exclude<AiSeats, { state: 'waiting' }>;
```

Rules of `aiSeatsOf`:
- Only active workstations. A usable account is a Claude Code `accounts[]` entry with `login === 'ok'`, or a Codex/Gemini runtime that is `available` with `auth` not `expired` (use the existing `CODEX_RUNTIME` and `GEMINI_RUNTIME` constants).
- Seats per usable account: Claude with `source === 'api_key'` → `claudeApiKey`; Claude with `plan` in `claudePlans` → that value; Codex → `codex`; Gemini → `gemini`; anything else (no `plan`, an unlisted plan) → unknown.
- The same account on two computers counts once: de-duplicate by `(runtime, email)`, falling back to `(workstationId, runtime, key)` when there is no email. "Add an AI account for more at once" (w-16): accounts add up, computers do not.
- No usable account → `none`. **Any** usable account of unknown size → `unknown` (a partial sum could give a wrong warning, which the card forbids). Otherwise `known` with the sum, and `label` = the one provider label when all accounts share it, else `'AI'`.
- A runtime with `usage: 'limited'` still counts (its seats come back when the limit resets; the warning is about plan size, not today's allowance).

Note on the full crew text: the prototype shows "Adds a second builder and a writer. Needs more AI capacity than you have connected." always. That second sentence is only true when the crew is over the plan. Store it as `overNote` and show it only when `seatCheck === 'over'`. On the drawn board (three seats) the screen is identical; on a five-seat plan it no longer says something false. Note this in the card thread.

Request and response (same file):

```ts
/** `POST /api/crews/hire`. */
export const HireCrewRequestSchema = z.object({
  crewId: CrewIdSchema,
  /** The project the crew is for: each agent is hired for it and allowed on it only. Omitted: org-wide (Owner and Admins only). */
  projectId: z.uuid().optional(),
  /** Default: the caller's own active workstation, connected first (see 4.2). */
  workstationId: z.uuid().optional(),
  acknowledgeUnsandboxed: z.boolean().optional(),
});
export const HireCrewResponseSchema = z.object({
  crewId: CrewIdSchema,
  workstationId: z.uuid(),
  agents: z.array(AgentDtoSchema),   // in slot order
});
```

Tests (`packages/shared/test/crews.test.ts`): three presets with the exact words, counts 3/5/7 and seat needs 1/3/5; every `roleKey` is a built-in role that is neither `devops` nor `ceo` and has the slot's seniority in its `seniorityLevels`; `seatCheck(full, known 3)` = over, `seatCheck(product, known 3)` = fits, `seatCheck(any, unknown|none|waiting)` = unknown; `aiSeatsOf` for: one Claude Max account (3), the same account on two computers (3), Claude + Codex (5, label 'AI'), an API-key account (4), a Claude account with no plan (unknown), no accounts (none), an expired login (none).

### 4.2 Server

**`apps/server/src/commands/crews.ts` (new)**

```ts
export async function hireCrew(ctx, user, org: { id: string }, req: HireCrewRequest): Promise<{ crewId; workstationId; agentIds: string[] }>
  // withAppendTx(ctx.pool, tx => hireCrewIn(...))
export async function hireCrewIn(ctx, tx, user, org, req): Promise<{ crewId; workstationId; agentIds: string[] }>
```

`hireCrewIn` steps:
1. `preset = crewPreset(req.crewId)`.
2. Workstation: `req.workstationId ?? await defaultCrewWorkstation(tx, user.id, org.id)`, where the helper selects `id FROM workstations WHERE status='active' AND (user_id=$1 OR simulation_org_id=$2) ORDER BY connected DESC, last_seen_at DESC NULLS LAST, paired_at LIMIT 1`. This is the same order as `sessions.ts` `defaultWorkstation`, and it also covers the simulated workstation so the E2E seed and demo orgs work. Leave `sessions.ts` unchanged. None found → `conflict('no_workstation', 'Connect this computer first: the crew needs a computer to work on.')`.
3. `await assertWithinLimit(ctx, tx, org.id, 'agents', preset.slots.length)` once, as `hirePackAgents` does.
4. Names: load `taken` = `lower(name)` of all agents of `org.id` (retired included). For each slot: the slot's `name` if free, else the next free name of the `NAMES.default` pool, else numbered variants. To do this, move the pool walk of `suggestNames` into an exported pure helper in agents.ts, `nextFreeName(taken: Set<string>, pool?: string[]): string`, which adds its pick to `taken`. `suggestNames` keeps its output exactly (existing tests must pass unchanged). Do not add Olga/Hopper to the pool. Add `olga` and `hopper` to `ORDINARY_WORD_HANDLES` only if that set's test or comment requires crew names (it lists the pool's ordinary words; "hopper" is an ordinary word, so add it to be safe).
5. For each slot in order: `hireAgentIn(ctx, tx, user, org, { name, roleKey: slot.roleKey, seniority: slot.seniority, workstationId, ...(req.projectId ? { projectId: req.projectId, allowedProjectIds: [req.projectId] } : {}), capacity: 1, ...(req.acknowledgeUnsandboxed ? { acknowledgeUnsandboxed: true } : {}) }, {}, agentId)`. No `model`, `runtime` or `effort`: the role defaults apply (simulated workstation → mock, as for one hire).
6. Wrap each call: catch `HttpError` and rethrow **the same status and code** with the message `The crew was not hired. {name} ({title}): {original message}` and `details: { crewId, slot, roleKey, name, ...(original details) }`. Anything else rethrows unchanged. The throw aborts `withAppendTx`, so no agent is written. That gives the "one error naming the reason": `forbidden` (no permission), `sandbox_unavailable` / `unsandboxed_ack_required` (sandbox gate), `not_found` workstation, `name_taken` (a concurrent hire), `project_archived`, plan limits.
7. Return the ids in slot order. No new event type: each agent's `AgentHired` already records who, when and where; a crew event is not needed by any criterion.

The DevOps engineer ("Atlas … comes with {computer}", M2) is not part of the crew: the existing per-workstation DevOps hire stays as it is (`serveOnHireIn` already runs inside `hireAgentIn`).

**`apps/server/src/routes/crews.ts` (new)**, registered next to `agentRoutes`:

```ts
app.post('/api/crews/hire', { schema: { body: HireCrewRequestSchema } }, async (req, reply) => {
  const a = await requireOrg(ctx, req);
  const out = await hireCrew(ctx, a.session.user, { id: a.orgId }, req.body);
  reply.code(201);
  return { crewId: out.crewId, workstationId: out.workstationId,
           agents: await Promise.all(out.agentIds.map((id) => getAgentDto(ctx, a.session.user.id, id))) };
});
```

Permissions: exactly the one-hire rules, because `hireAgentIn` applies `canHireAgentInOrg` per agent. Owner/Admin may hire org-wide or for a project; a Member must name a project they are on (with no `projectId`, `allowedProjectIds` is unset → org-wide → refused for a Member, with `forbidden('you cannot hire agents here')` wrapped as in step 6).

**CEO action `hire-crew` (terminal)**
- `packages/shared/src/ceo/ipc.ts`: add `'hire-crew'` to `CEO_ACTIONS`, next to `'hire'`.
- `apps/server/src/ceo/actions2.ts`: `HireCrewP = z.object({ crew: CrewIdSchema, projects: csv, workstation: z.string().min(1).max(120).optional() })`; `cls: 'agent.hire'` (the owner's existing hire authority applies; no new policy class); `describe: p => \`Hire the ${crewPreset(p.crew).name} for ${p.projects.join(', ')}\``. `prepare`: exactly one project (`projectsByKey`, refuse otherwise); workstation by name or id as `hire` does, or the default helper from 4.2 step 2 when omitted; then the `hireChecks` rules: role validity per distinct role, the per-role-per-project limit with that role's count, and the org-wide day and active limits **once with the crew total** (factor the limit half of `hireChecks` into a helper taking a count; `hire` and `scale` keep calling `hireChecks` unchanged). The evidence rule applies as for `hire`. `execute`: `hireCrew(env.ctx, env.owner, { id: env.orgId }, { crewId, projectId, workstationId })`; message `"{Crew name} is hired: Margaret (Business analyst), Linus (Builder), …"`; `result: { agentIds, names }`; no inverse (if `ActionDef` requires one, use the existing "no inverse" form; the owner fires agents from Team).
- `packages/shared/src/prompt/ceo.ts` line 16: add `hire-crew --crew solo|product|full --projects KEY [--workstation <name>]`.
- `apps/runner/src/aom/aom-cli.ts`: the `ceo act` usage text (around line 1076) gains the `hire-crew` example. No other runner code is expected: `act` forwards params generically. The single `hire` stays byte-for-byte.

Server tests (`apps/server/test/crews.test.ts`, the style of `pack-teams.test.ts` and `agents.test.ts`):
- each preset hires 3/5/7 agents with the slot roles, seniorities and the role default model and runtime, on the caller's connected workstation, `allowedProjectIds = [projectId]`;
- names: the board names in an empty org; with "Margaret" already used (a retired agent too), the BA gets the next free pool name; names are unique in the org;
- all or nothing: a workstation whose runtime reports `sandbox: 'unavailable'` → 409 `sandbox_unavailable`, the message names the first slot, `SELECT count(*) FROM agents` is unchanged; `unsandboxed` without the ack → 409 `unsandboxed_ack_required` and no agents; with the ack → hired; no workstation → 409 `no_workstation`; a Member without `projectId` → 403 and no agents; a Member on the project → hired; the plan's agent limit one short of the crew → refused, no agents;
- the CEO action: `hire-crew` prepares (refuses two projects, an unknown workstation, over the day limit with the crew total) and executes through the same command;
- `agents.test.ts`, `pack-teams.test.ts` and the CEO hire tests pass unchanged.

### 4.3 Web

New files:
- `apps/web/src/api/queries/crews.ts`
  - `useHireCrew()`: `post('/crews/hire', body, HireCrewResponseSchema)`; `onSuccess` invalidates `['agents']`, `['hr']`, `['org-chart']`, `['workstations']` (the same keys `useHire` and `usePauseAgent` use), so Team updates with no reload.
  - `useAiSeats(): AiSeats`: wraps `useWorkstations()`; `waiting` while loading, else `aiSeatsOf(data)`.
- `apps/web/src/components/crew/CrewPicker.tsx`: the np-04 TEAM detail. Three options (radio buttons) in preset order, with the name, the "Ada’s pick" chip on `adasPick`, the warning chip "More than your plan runs at once" when `seatCheck === 'over'`, `whenToUse` (+ `overNote` when over) and up to five initials avatars; under them the chosen crew's slots (name, title, does) and the DevOps row: the real DevOps agent's name on the default workstation when there is one (from `useAgents`, `isDevops`), else "Atlas"; then "DevOps, comes with {computer name}" and its `does` line. Also export `crewSummary(preset, check)` → "Product crew: 5 agents and Atlas" (+ " · more than your plan runs at once").
- `apps/web/src/components/crew/AiPlanCard.tsx`: the "Your AI plan" card. `known`: "{min(need, seats)} agents at once" + fits/over line (2.1). `waiting`: the card title with the existing skeleton line, and no chip anywhere. `none`: the np-09 row "Sign in to your AI" with "Do this", linking to the existing AI-runtime settings page. `unknown`: see 4.5.
- `apps/web/src/components/crew/CrewHireDialog.tsx`: Dialog with `aria-label`/form name "Hire a crew". Contents: Project select (optional for Owner/Admin, "Any project"; required for a Member), `CrewPicker`, `AiPlanCard`, the unsandboxed acknowledgement reused from HireDialog (`lib/sandbox.ts` `isRuntimeUnsandboxed` on the default workstation, same checkbox words), and the submit button "Hire the crew". States: no workstation → the np-09 row "Connect this computer" / "Do this" (link to Workstations) with the submit disabled; hiring → the button's existing busy state, inputs disabled; failed → `ErrorBox` with the server message (4.2 step 6), the dialog stays open with the choice kept; done → close the dialog, Team shows the agents.
- `apps/web/src/components/crew/words.ts`: every word not on a board (4.5), in one file, as for B4/B6.

Changed: `apps/web/src/pages/Agents.tsx`
- Header: add `<Button onClick={() => setCrewOpen(true)} data-testid="crew-hire-open">Hire a crew</Button>` before the primary "Hire agent" button. Do not rename "Hire agent" or its form: five E2E specs select them.
- Empty state: when the org has **no project and no hired agents** (built-ins excluded), show w-17: title "So far it is you and Ada", text "You do not need to work out who to hire. Start a project and Ada proposes the team it needs, sized to your AI plan.", action "Start a project" (to `/projects` now; B4 points it at `/new`). Otherwise keep today's "No agents yet" empty state and add a secondary "Hire a crew" action next to "Hire agent".
- HireDialog, HirePackAgentForm and HirePackTeamDialog are not touched.

What B4 takes from here: `CrewPicker`, `crewSummary`, `AiPlanCard`, `useAiSeats` and `CREW_PRESETS` for its TEAM section and right-hand "Your AI plan" card, with the crew chosen in its plan state; B5's "hire the team" step calls `hireCrewIn` (server) with the plan's crew id. Note both in the card thread.

Web component tests (`apps/web/src/test/crew-*.test.tsx`):
- `CrewPicker` + `AiPlanCard` with `known 3`: full crew chosen → the chip "More than your plan runs at once" on full crew only, summary ends " · more than your plan runs at once", card "3 agents at once" + "This crew wants 5. …"; product crew chosen → no chip on it, card "3 agents at once" + "Fits your Claude plan. No extra AI charge from Guildwise.";
- `unknown`, `none`, `waiting` → no warning chip, no "This crew wants", the matching card state;
- `CrewHireDialog`: no workstation state; busy state while the mutation is pending; failure shows the server message and keeps the dialog open; success invalidates `['agents']` and the Agents page lists the new names (MSW or the existing mocked client);
- the w-17 empty state renders with its words for an org with no project and no agents; the old empty state remains otherwise.

### 4.4 Docs

`docs/USER-GUIDE.md`:
- 3.5 "Hire your first agents": lead with "Hire a crew" (the three crews in a table with their "when to use" words and seat needs, the one-step hire, names/models/computer chosen for you, all or nothing), then the existing one-agent route unchanged.
- 4.4 "Agents, hiring and allow-lists": a "Crews" subsection: what each crew hires, the seat warning ("More than your plan runs at once", where the seat count comes from, that nothing is charged; agents take turns), the unknown state, the error when a crew cannot be hired, and `aom ceo act hire-crew` for the CEO.
Use the screen words of GW2-01-SPEC s4: Team, Crew, Computer.

### 4.5 Undrawn words (proposed; one file, owner may change)

Built from drawn words and patterns, following the CEO's B4/B6 decisions (ledger fcf7c081, 39070e2c). Put them in `apps/web/src/components/crew/words.ts` and mark them as waiting for owner confirmation in the handoff:
- Header button and dialog title: "Hire a crew" (spec word "Crew"; M1 "One action hires a crew"). Submit: "Hire the crew".
- AI plan unknown: value "Not known yet"; line "Guildwise could not read how many agents your plan runs at once, so no warning is shown."
- Mixed providers fit line: "Fits your AI plan. No extra AI charge from Guildwise."
- Failure prefix (server message): "The crew was not hired. {name} ({title}): {reason}".
- No computer (server message): "Connect this computer first: the crew needs a computer to work on."

## 5. Acceptance criteria → design

| Criterion | Where |
| --- | --- |
| Presets once, shared, with roles, when to use, seat need; screens and server read it | 4.1 `CREW_PRESETS` in `@aom/shared`; server 4.2, web 4.3 and the CEO action import it; no other list |
| One call hires the whole crew with default names, models, workstation | 4.2 `POST /api/crews/hire` → `hireCrewIn` (role default model, default workstation, names rule) |
| Any failure → nothing hired, one error naming the reason | 4.2 one `withAppendTx`, `hireAgentIn` checks per agent, wrapped `HttpError` |
| Team shows every hired agent with role, name, model, workstation without reload | 4.3 `useHireCrew` invalidation; existing Agents cards already show these fields; response carries `AgentDto`s |
| Full crew on a 3-seat plan warns; a fitting crew does not | 4.1 `seatCheck` + `aiSeatsOf`; 4.3 `CrewPicker`/`AiPlanCard` (mounted on `/new` by B4) |
| Unknown seat count → waiting/unknown state, no warning, no crash | 4.1 `waiting/none/unknown`; 4.3 card states |
| Drawn empty, waiting, failed states | w-17 empty state; np-09 rows for no computer / no AI; hiring/failed in the dialog (4.3) |
| Old ways unchanged, existing tests pass | `hireAgent`, `POST /api/agents`, HireDialog, pack hires, `aom ceo act hire`, installer and SSH untouched; `suggestNames` output kept |
| No model call, no stored sign-in | seats derived in the browser from `workstations.runtimes` metadata already stored; the server only hires |
| User guide | 4.4 |

## 6. Risks and traps

- **`/new` does not exist in B3.** The plan-screen criterion is met through the components B4 mounts; B3's E2E exercises them in the crew-hire dialog. B4 (GWP-240, queued at build) may have designed its own TEAM section; its builder must import these components instead of copying the crew list (the "no copies" rule). Note on GWP-240.
- **Seat table values** are the prototype's (Claude 3, ChatGPT 2, Gemini 2, API key 4) and may not match real provider limits. They are data in one place; A8 or the operator table replaces them. `plan` strings other than `claude_max`/`claude_team` (seen in tests) are assumptions: unknown strings fall to the unknown state, never to a wrong warning.
- **Runtime not on the computer**: like one hire, a crew on a computer without Claude Code is hired on the role default runtime and waits. Rare; note in the thread, no backlog card.
- **Name races**: two crew hires at once can collide on a name; the second fails with `name_taken` and hires nothing. Acceptable (one clear error; try again picks fresh names).
- **Plan limits**: a crew of 7 can exceed a hosted plan's agent limit where a single hire would not; the error is the existing limit message, wrapped.
- **`hireChecks` refactor** for the CEO action must keep `hire` and `scale` behaviour identical; the existing CEO tests are the guard.
- **E2E selectors**: keep "Hire agent" and the "Hire agent" form; the new button is "Hire a crew" (does not match `name: 'Hire agent'`), and its submit is "Hire the crew" (does not match `name: 'Hire', exact: true`).

## 7. Tests the tester adds (E2E, new spec)

`e2e/tests/crews.spec.ts` (new; the tester's normal work, no existing spec changes): seed a simulated workstation whose runtimes report one Claude account with `plan: 'claude_max'`, `login: 'ok'` (3 seats). Open Agents → "Hire a crew"; pick Full crew → see "More than your plan runs at once" and "This crew wants 5."; pick Product crew → no warning; pick Full crew, choose the project, "Hire the crew" → the seven names appear on the page with role, model and workstation without a reload. Regression: hire one agent with "Hire agent" as today. Unknown: a workstation with a Claude account without `plan` → no warning, "Not known yet". The plan-screen version (sentence → plan) is B4's spec.

## 8. Assumptions about unlanded dependencies

- **GWP-232 (A1)** lands the 2.0 design files in `docs/design/v2/` as byte copies of the vault files read here (`gw2-01-spec`, `gw2-02-screens`, `gw2-prototype-source.zip`). The words and crew data in 4.1 are copied from those. If A1 lands different files, the builder rechecks the words and the crew table in `docs/design/v2/` and corrects `CREW_PRESETS`; the design does not change.
- **A8** (AI sign-in from the app, "agents at once" table) does not exist as a card. B3 does not wait for it: seats come from the runner-reported account metadata plus the shared default table. If A8 later adds an operator-editable table or a runner-reported seat count, it replaces `AI_PLAN_SEATS` or the input of `aiSeatsOf`; the screens and `seatCheck` stay.
- **GWP-240 (B4)** mounts `CrewPicker`, `AiPlanCard` and `useAiSeats` on `/new` and keeps the crew id in its plan; **GWP-239 (B5)** calls `hireCrewIn` for its "hire the team" step. If either designed otherwise, they adapt to these exports (they depend on this card).
