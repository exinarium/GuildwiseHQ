# GWP-263 (2.0 A8b): how many agents the AI plan runs at once, and what happens when it runs out

Design report. First written on `development` at 6c940a206; reviewed on 2026-12-17 against `development` at d3a003b8a,
after GWP-262 (A8a), GWP-241 (B3), GWP-240 (B4) and the Team page had landed. Section 0 lists what that review changed.

## 0. Assumption review (2026-12-17)

| # | Assumption | Result in the landed code | Change |
| --- | --- | --- | --- |
| 1 | GWP-262 reports the main sign-in as `accounts[]` key `main`, leaves a capacity slot in the `/start/ai` done state and the fr-12 link | The slot is there: `apps/web/src/pages/ai-signin/AiSignIn.tsx`, `Done`, comment "capacity block ... a later change". The main Claude account is `accounts[]` key `main`, still with no `email`/`plan` when its source is `default` (`claude-accounts.ts` `info()` reads the profile only for a config dir), as section 2.2 says. **The fr-12 link "See what each plan allows." points to `/help/ai-runtimes`**, not to a page of its own. | **Revised.** This card points the link to `/ai/plans` (7.3). |
| 2 | B3 lands `AiSeats`, `seatCheck`, `AiPlanCard`, `useAiSeats`, `AI_PLAN_SEATS`, `aiSeatsOf` | Holds, with the same names (`packages/shared/src/crews/index.ts`, `apps/web/src/api/queries/crews.ts`, `components/crew/AiPlanCard.tsx`). **Also landed: the 2.0 Team page `/team` (`pages/Team.tsx`) with `components/team/CapacityPanel.tsx`**. It draws w-16 ("AI PLAN CAPACITY", "{busy} of {seats} seats busy", bars, "{n} agents take turns on {seats} seats. Add an AI account for more at once.", limited and unknown states) from the shared `teamCapacity({ seats: useAiSeats(), ... })` (`crews/capacity.ts`). `aiSeatsOf` is also used by `CrewHireDialog` (through `useAiSeats`) and by `packages/shared/test/team-capacity.test.ts`. | **Revised.** No new `TeamCapacity` component and no change to `Agents.tsx`. The Team page shows the operator's number through the `useAiSeats` adapter (7.1). The only Team change is a "Choose your plan" link in the unknown state (7.3). The `aiSeatsOf` tests in `team-capacity.test.ts` move to `aiCapacityOf` input as well (4.2). |
| 3 | B4's `/new` is the project plan and shows the number through `AiPlanCard`/`useAiSeats` | Holds: `pages/new-project/PlanView.tsx` mounts `<AiPlanCard crew seats={useAiSeats()} />` and uses `seatCheck`. | None. |
| 4 | Claude keeps `subscriptionType`/`rateLimitTier` in `.credentials.json`; Codex keeps `chatgpt_plan_type` in its `id_token` | Not contradicted. The runner already opens its own `.credentials.json` (`claude-auth.ts` `readCredentials`, for `claudeAiOauth.expiresAt`). GWP-262 confirms `subscriptionType` as the plan field of `claude auth status --json` (`integrations/ai-found.ts`). The Codex `id_token` is already decoded for the e-mail (`login-accounts.ts` `emailOfJwt`). | None. The rule in `ai-found.ts`, "never opens a credential file", is about the **user's** login in `current` mode and does not cover the runner's own account folders, which section 6 reads. Section 6 now states that limit. |

A note for the builder that does not change the design: Codex and Gemini **do** report `accounts[]` now
(`codex.ts`/`gemini.ts` `reg.infos()`), except when the runner's runtime `authMode` is `api_key`. Then there is no
`accounts[]`, and section 5.3's fallback applies (one main entry from the top-level `auth`, plan = candidates). See 13.

## 1. Question

After an AI account is connected, how do we show "how many agents the plan runs at once" on three screens: the AI
screen, the Team page and the project plan? The number comes from a table per plan that the operator can edit. The
runner reads the plan when the provider exposes it, and the user chooses it when it does not. The server must never hold
a sign-in, token or key. How does the AI screen then explain what happens when the plan runs out, consistent with
today's usage-limit pause?

## 2. Findings (verified in code and in the design set)

### 2.1 What the boards draw

| Board | Words (verbatim, GW2-02-SCREENS) | Where it goes |
| --- | --- | --- |
| fr-14 (`/start/ai`, done) | "Room for about 3 agents at once" / "Based on your plan’s limits. When the plan runs out for the day, agents wait and you get a note; nothing is charged." | The capacity slot GWP-262 left in its done state |
| s-05 (`/settings/ai`) | account card: "8% of the plan’s daily allowance · resets 05:00 · 3 agents at once"; card "When the plan runs out": "Wait until it resets" / "Agents pause, you get one note. Nothing is charged." and "Switch to my API key" / "Carry on and pay per use, up to a limit you set." | The AI screen today is Integrations > AI runtime (s-05's shell is D4, not built) |
| w-16 / w-18 (`/team`) | "AI PLAN CAPACITY" / "3 of 3 seats busy" / "6 agents take turns on 3 seats. Add an AI account for more at once." | Already built: `pages/Team.tsx` + `components/team/CapacityPanel.tsx` (section 0) |
| np-02..np-05 (`/new`) | "Your AI plan" / "3 agents at once" / "Fits your Claude plan. No extra AI charge from Guildwise." | Built: B4's `PlanView` through B3's `AiPlanCard` |
| fr-12 | "Each AI company has its own rules about using a personal plan for automated work. See what each plan allows." | Built by GWP-262; the link target changes to the new page |

The prototype (`GW2-prototype.html`) gives the numbers: `AIS = { claude: 3, chatgpt: 2, gemini: 2, key: 4 }`.
**"What each plan allows" is not drawn**: in the prototype the link only shows the toast "Prototype: opens a short page
per provider", and GW2-01 §9 and GW2-03 line 141 list the content as not written. So the page layout is "a short page
per provider", built from drawn patterns, and its rules text is a placeholder.

GW2-01-SPEC §4 is the vocabulary table (Computer, Team, ...). A4 in §5.3 is the requirement: "After sign-in the screen
states how many agents the plan runs at once and what happens when the plan runs out (agents wait, one note, nothing
charged)."

### 2.2 What the runner already reports

- Every Claude Code account is reported as `ClaudeAccountInfo` (`packages/shared/src/claude/accounts.ts`). Fields:
  `email`; `plan`, which is `.claude.json` `oauthAccount.organizationType` (e.g. `claude_max`); `source`
  (`config_dir|token|api_key|default`); `login`; `usage`; `limitedUntil`. Codex and Gemini login accounts use the same
  schema (`apps/runner/src/adapters/login-accounts.ts`). For Codex, `email` comes from the `id_token` claim (decoded,
  unverified, display only: `emailOfJwt`); for Gemini, from `google_accounts.json`.
- **Gaps (still open after GWP-262)**:
  - `ClaudeAccount.info()` reads the profile only for `config_dir` accounts, so the **main** account reports no email
    and no plan.
  - `organizationType` says "Max" but not the 5x or 20x tier.
  - Codex reports no plan.
  - A token account (`setup_token`) has no plan anywhere.
- The server stores the report unchanged in `workstations.runtimes` (jsonb) and already reads it for the usage limit
  (`apps/server/src/queries/usage-limit.ts`). Nothing in it is secret.

### 2.3 What "runs out" does today (must stay unchanged)

This is backlog #73's behaviour:
- The runner marks the account `usage: 'limited'` until `limitedUntil`, and the dispatcher stops sending work to it.
- `usageLimitsFor` gives each project a `usageLimit` (paused, or fallback to the main account).
- The board and project settings show `UsageLimitBanner` ("Paused until 18:00 ...").
- The workstation raises one Desk notice and one e-mail, "Claude usage limit reached on {workstation}"
  (`commands/workstation-notices.ts`), which closes by itself.
- Nothing is charged, and work resumes by itself.

That is exactly "Wait until it resets / Agents pause, you get one note. Nothing is charged." The Team page's
`CapacityPanel` already shows the limited state ("At the limit of your AI plan", "One AI account is at its limit
until ..."). **"Switch to my API key" does not exist**: the only fallback is to the workstation's main account, not to a
pay-per-use key with a spending limit. The card says the existing pause stays unchanged.

### 2.4 Operator settings

"Operator" means the platform super admin. Platform settings live in `platform_settings (key, value jsonb,
updated_by, updated_at)`, guarded by `requireSuperAdmin` (`routes/platform-settings.ts`), with a platform-audit event
per change (`PlatformAnalyticsSettingChanged`, `commands/platform-settings.ts`). The closest pattern is
`assistant/limits.ts`: an operator number with a shipped default. Platform pages are under `/platform/*`, with a nav in
`components/platform/PlatformShell.tsx`.

### 2.5 Neighbouring code (landed)

- **B3 (GWP-241)**, in `packages/shared/src/crews/index.ts`:
  - the `AiSeats` type (`waiting | none | unknown | known{seats,label}`), `seatCheck`, the constant `AI_PLAN_SEATS` and
    `aiSeatsOf(workstations)`, which runs in the browser;
  - on the web: `useAiSeats()` (from `useWorkstations()`), `components/crew/AiPlanCard.tsx` ("Your AI plan"),
    `CrewPicker` and `CrewHireDialog`.

  `aiSeatsOf` ignores Codex and Gemini `accounts[]`: it counts one seat block per provider.
- **Team page** (`/team`, `pages/Team.tsx`): `CapacityPanel` built on the shared `teamCapacity({ seats, workstations,
  agents, runningShifts, now })` (`crews/capacity.ts`), with the states waiting, none, unknown, limited and known.
- **B4 (GWP-240)**: `/new` → `pages/new-project/PlanView.tsx` mounts `AiPlanCard` with `useAiSeats()`.
- **GWP-262 (A8a)**: `/start/ai` (`pages/ai-signin/AiSignIn.tsx`, `words.ts`), with its `Done` slot and its fr-12 link
  to `/help/ai-runtimes`.

## 3. Options compared

### 3.1 Where the number is computed

| Option | Verdict |
| --- | --- |
| A. Browser, as B3 does, with the table fetched separately | Every screen needs the workstations of the whole organization, the table and the user's choices. The Team page would compute from other members' workstations it may not list. |
| B. **Server, one pure shared function, one endpoint** `GET /api/ai-capacity` | **Chosen.** The server already holds the runtimes report and will hold the table and the choices. The function lives in `packages/shared`, so `seatCheck`, `teamCapacity` and the tests reuse it. Screens read one query key, so an operator edit shows everywhere after a refresh. No model call, no credential. |
| C. Runner computes "agents at once" | Rejected: the table is the operator's and lives on the server, so every runner would need it pushed. |

### 3.2 How the plan of a connection is known

| Option | Verdict |
| --- | --- |
| A. Runner normalises to a plan id | Rejected: changing the mapping would need every runner updated. |
| B. **Runner reports raw, non-secret plan facts; shared code maps them to a plan id** | **Chosen.** Details below. |
| C. Ask the provider's API for the plan | Rejected: the runner would call an account endpoint with the token for display only, and there is no supported, documented route. |

What option B reads per provider:
- **Claude**: `subscriptionType` and `rateLimitTier` from the account's own `.credentials.json` `claudeAiOauth`. Only
  those two string fields are read. The fallback is `.claude.json` `oauthAccount.organizationType` (today's `plan`).
- **Codex**: the `chatgpt_plan_type` claim of the `id_token` in the account's own `auth.json`, with the same unverified
  decode as `emailOfJwt`. When `auth.json` holds only `OPENAI_API_KEY`, the account is an API key.
- **Gemini**: nothing (one row).

### 3.3 Where the user's plan choice is kept

| Option | Verdict |
| --- | --- |
| A. Runner config, relayed and reported back | Works only while the computer is online, and needs a round trip for a display value. |
| B. **Server, on the workstation row, by event** | **Chosen.** It is only a plan id, which the card allows ("only the plan name and the number"). Same pattern as `WorkstationAccountSharingSet`. |

### 3.4 Where the table is stored

Chosen: `platform_settings` key `ai_plan_capacity`, rather than a new table. Its value holds only the operator's
overrides (`{ [planId]: number }`). The rows (ids, provider, label, default) ship in code, so the operator edits numbers,
not rows. A new row needs a release, which also brings its default. This is one small JSON value and reuses the existing
audit pattern.

### 3.5 "Switch to my API key" (s-05)

This is new behaviour: falling back to a pay-per-use key with a spending limit. The card keeps the existing pause
unchanged and says "using the existing usage-limit behaviour". **Not built**: the run-out card shows only the behaviour
in force ("Wait until it resets"). It is raised in the card thread for the owner (section 10).

## 4. Design: shared (`packages/shared`)

### 4.1 New module `src/ai-plans/index.ts` (exported from `src/index.ts`)

```ts
export const AI_PLAN_PROVIDERS = ['claude', 'chatgpt', 'gemini', 'api_key'] as const;
export type AiPlanProvider = (typeof AI_PLAN_PROVIDERS)[number];

/** The rows of the capacity table. Ids are stable (stored in choices and overrides); numbers are defaults. */
export const AI_PLANS = [
  { id: 'claude_pro',         provider: 'claude',  label: 'Claude Pro',         defaultAgentsAtOnce: 3 },
  { id: 'claude_max_5x',      provider: 'claude',  label: 'Claude Max 5x',      defaultAgentsAtOnce: 3 },
  { id: 'claude_max_20x',     provider: 'claude',  label: 'Claude Max 20x',     defaultAgentsAtOnce: 3 },
  { id: 'claude_team',        provider: 'claude',  label: 'Claude Team',        defaultAgentsAtOnce: 3 },
  { id: 'claude_enterprise',  provider: 'claude',  label: 'Claude Enterprise',  defaultAgentsAtOnce: 3 },
  { id: 'chatgpt_plus',       provider: 'chatgpt', label: 'ChatGPT Plus',       defaultAgentsAtOnce: 2 },
  { id: 'chatgpt_pro',        provider: 'chatgpt', label: 'ChatGPT Pro',        defaultAgentsAtOnce: 2 },
  { id: 'chatgpt_business',   provider: 'chatgpt', label: 'ChatGPT Business',   defaultAgentsAtOnce: 2 },
  { id: 'chatgpt_enterprise', provider: 'chatgpt', label: 'ChatGPT Enterprise', defaultAgentsAtOnce: 2 },
  { id: 'gemini_google_ai',   provider: 'gemini',  label: 'Google AI plan',     defaultAgentsAtOnce: 2 },
  { id: 'api_key',            provider: 'api_key', label: 'An API key',         defaultAgentsAtOnce: 4 },
] as const;
export const AiPlanIdSchema = z.enum(AI_PLANS.map((p) => p.id));
export type AiPlanId = z.infer<typeof AiPlanIdSchema>;

/** The provider words of fr-12 (name + plan line), for the plan page and the picker. Same strings as GWP-262's DRAWN.rows. */
export const AI_PLAN_PROVIDER_WORDS: Record<AiPlanProvider, { name: string; line: string }> = {
  claude: { name: 'Claude', line: 'Pro or Max plan' },
  chatgpt: { name: 'ChatGPT', line: 'Plus or Pro plan, runs Codex' },
  gemini: { name: 'Gemini', line: 'Google AI plan' },
  api_key: { name: 'An API key', line: 'Pay per use, from any provider' },
};

export const AI_PLAN_MAX_AGENTS = 50;
export const AiPlanCapacityRowSchema = z.object({
  id: AiPlanIdSchema, provider: z.enum(AI_PLAN_PROVIDERS), label: z.string(),
  agentsAtOnce: z.int().min(1).max(AI_PLAN_MAX_AGENTS),
  defaultAgentsAtOnce: z.int(),
  overridden: z.boolean(),           // operator view only; the user view omits it (see 5.4)
});
export const SetAiPlanCapacityRequestSchema = z.object({
  agentsAtOnce: z.int().min(1).max(AI_PLAN_MAX_AGENTS).nullable(), // null = back to the default
});
export const SetAiPlanChoiceRequestSchema = z.object({
  scope: z.enum(['claude-code', 'codex', 'gemini']),
  account: AccountKeySchema,
  planId: AiPlanIdSchema.nullable(),                                // null = forget the choice
});

/** Raw plan facts a runner reports for one account (never a token). */
export const AiPlanFactsSchema = z.object({
  type: z.string().max(60).optional(),   // Claude subscriptionType ('max') or organizationType; ChatGPT chatgpt_plan_type ('plus')
  tier: z.string().max(60).optional(),   // Claude rateLimitTier ('default_claude_max_20x')
  apiKey: z.boolean().optional(),        // the login is an API key (Codex auth.json with OPENAI_API_KEY only)
});

/** The plan of one account: one id, a short list to choose from, or nothing to choose from. */
export type PlanOf = { id: AiPlanId } | { candidates: AiPlanId[] };
export function planOfAccount(scope: 'claude-code' | 'codex' | 'gemini' | 'direct',
  a: { source?: string; plan?: string; planFacts?: AiPlanFacts }): PlanOf;
```

Mapping rules of `planOfAccount` (pure, case-insensitive, unit-tested per line):

| Scope | Facts | Result |
| --- | --- | --- |
| claude-code | `source === 'api_key'` | `api_key` |
| claude-code | tier contains `max_20x` | `claude_max_20x` |
| claude-code | tier contains `max_5x` | `claude_max_5x` |
| claude-code | type `max` or legacy plan `claude_max`, no tier | candidates `[claude_max_5x, claude_max_20x]` |
| claude-code | type/plan `pro`/`claude_pro`, `team`/`claude_team`, `enterprise`/`claude_enterprise` | that row |
| claude-code | anything else (token account, unknown string) | candidates = all `claude` rows |
| codex | `apiKey` | `api_key` |
| codex | type `plus` / `pro` / `team` or `business` / `enterprise` or `edu` | the chatgpt row |
| codex | anything else (incl. `free`) | candidates = all `chatgpt` rows |
| gemini | — | `gemini_google_ai` (one row) |
| direct | — | `api_key` |

### 4.2 The capacity function (same module)

```ts
export interface CapacityAccountInput {
  workstationId: string; workstationName: string; mine: boolean;
  scope: 'claude-code' | 'codex' | 'gemini' | 'direct'; key: string;
  email?: string; source?: string; plan?: string; planFacts?: AiPlanFacts;
  usable: boolean;                       // signed in (login ok); a usage limit does NOT make it unusable here
  usage: 'ok' | 'limited'; limitedUntil?: string;
}
export const AiCapacityAccountSchema = z.object({
  workstationId: z.uuid(), workstationName: z.string(),
  scope: z.enum(['claude-code', 'codex', 'gemini', 'direct']), key: AccountKeySchema,
  email: z.string().max(200).optional(),
  planId: AiPlanIdSchema.nullable(), planLabel: z.string().optional(),
  planSource: z.enum(['detected', 'chosen']).nullable(),
  agentsAtOnce: z.int().nullable(),
  candidates: z.array(AiPlanIdSchema),   // non-empty only when the user must choose
  usage: z.enum(['ok', 'limited']), limitedUntil: z.string().optional(),
});
export const AiCapacityResponseSchema = z.object({
  /** The organization's total, as B3's AiSeats minus 'waiting' (the web adds 'waiting' while loading). */
  org: z.discriminatedUnion('state', [
    z.object({ state: z.literal('none') }),
    z.object({ state: z.literal('unknown') }),
    z.object({ state: z.literal('known'), seats: z.int(), label: z.string() }),
  ]),
  /** The viewer's own computers only (emails of other members are never listed). */
  accounts: z.array(AiCapacityAccountSchema),
});

export function aiCapacityOf(input: {
  accounts: CapacityAccountInput[];
  table: Record<AiPlanId, number>;                      // defaults merged with the operator's overrides
  choices: Record<string, AiPlanId>;                    // key `${workstationId}|${scope}|${key}`
}): AiCapacityResponse;
```

Rules (B3's `aiSeatsOf` rules, kept, with the table and choices as input):

1. Only `usable` accounts count. A limited account still counts: its seats come back at reset, and the number is the
   plan's size, not today's allowance.
2. Plan: use `planOfAccount`.
   - If it gives one id, that id is used (`planSource: 'detected'`), and any stored choice is ignored as stale.
   - If it gives candidates and the stored choice for that account is one of them, the choice is used
     (`planSource: 'chosen'`).
3. Seats per account: `table[planId]`; an unknown plan gives `null`.
4. De-duplicate the same account on two computers: by `(scope, email)`, else by `(workstationId, scope, key)`.
   Direct-model keys give one `api_key` entry per workstation: several provider keys on one computer are one "API key"
   connection. Codex and Gemini are counted per account from their `accounts[]`, no longer once per provider as in
   `aiSeatsOf`.
5. Org total:
   - no usable account → `none`;
   - any usable account without a plan → `unknown` (no partial sum: a wrong number is worse than "Not known yet");
   - otherwise `known`, with the sum. `label` is the provider name (`Claude`, `ChatGPT`, `Gemini`, `An API key`) when
     all accounts share it, else `AI`.

B3 integration (landed code):
- `seatCheck`, `AiSeats` and `teamCapacity` stay as they are.
- `AI_PLAN_SEATS` and `aiSeatsOf` are **removed**: the defaults now live in `AI_PLANS`.
- Their tests move to `ai-plans.test.ts` as `aiCapacityOf` cases with the default table:
  - one Claude Max 20x → 3;
  - the same account on two computers → 3;
  - Claude + Codex → 5, label `AI`;
  - API key → 4;
  - Claude with no plan → unknown;
  - none;
  - expired → none.

  This covers the `aiSeatsOf` cases in `packages/shared/test/crews.test.ts`.
- `packages/shared/test/team-capacity.test.ts` builds its `seats` with `aiSeatsOf(workstations)`. Change it to give
  `seats` directly as an `AiSeats` literal (`teamCapacity` takes `seats` as input), so its limit, busy and turn cases
  stay unchanged.

### 4.3 Protocol (`src/claude/accounts.ts`)

`ClaudeAccountInfoSchema` gains `planFacts: AiPlanFactsSchema.optional()`. The change is additive: older servers strip
the field, older runners omit it, and the legacy `plan` still maps.

### 4.4 Events (`src/events/workstation.ts`, `src/events/platform.ts`)

- `WorkstationAiPlanChosen { workstationId, scope, account, planId: AiPlanId | null, changedBy }`.
- `PlatformAiPlanCapacityChanged { planId, before: number, after: number, by, meta? }` (platform audit, `audience: 'admin'`).

## 5. Design: server (`apps/server`)

### 5.1 Migration `apps/server/migrations/3052_ai_plan_choices.sql` (next free number at review: 3052)

```sql
ALTER TABLE workstations ADD COLUMN ai_plan_choices jsonb NOT NULL DEFAULT '{}'::jsonb;
```

Keys are `"{scope}|{account}"`; values are plan ids. The projection (`projections/workstations.ts`, next to
`WorkstationAccountSharingSet`) sets or removes the key.

### 5.2 `src/commands/ai-plans.ts` (new)

```ts
const KEY = 'ai_plan_capacity';
export async function aiPlanTable(ctx, db = ctx.pool): Promise<AiPlanCapacityRow[]>
  // AI_PLANS merged with platform_settings[KEY]; unknown ids and values outside 1..50 ignored (default used)
export async function setAiPlanCapacity(ctx, by, planId, agentsAtOnce | null, meta): Promise<AiPlanCapacityRow[]>
  // withAppendTx: SELECT ... FOR UPDATE, write the override (or delete it when null or equal to the default),
  // append PlatformAiPlanCapacityChanged when the number changed; a repeat writes nothing
export async function setAiPlanChoice(ctx, user, workstationId, req): Promise<void>
  // withAppendTx: ownWorkstation(ctx, tx, user, workstationId) (only the computer's owner), the plan must belong to the
  // scope's provider (claude-code → claude rows, codex → chatgpt rows, gemini → gemini row; api_key is never chosen) else
  // 400 'plan_not_for_provider'; append WorkstationAiPlanChosen when it changes
```

### 5.3 `src/queries/ai-capacity.ts` (new, next to `usage-limit.ts`)

```ts
export async function aiCapacityForOrg(ctx, user, orgId): Promise<AiCapacityResponse>
```

1. Load the active workstations that serve the organization (`status='active' AND ${wsServesOrgSql('ws', $org)}`, the
   same predicate `usageLimitsFor` uses), with `runtimes`, `ai_plan_choices` and `user_id`.
2. Build `CapacityAccountInput[]`:
   - From each runtime's `accounts[]` (`claude-code`, `codex`, `gemini`), with `usable = login === 'ok'`.
   - A runtime that reports no `accounts[]` (an older runner, or Codex/Gemini in runtime `authMode: 'api_key'`) gives
     one main entry from its top-level `available`/`auth`.
   - One `direct` entry per workstation whose direct runtime reports a key in effect.
   - `mine = ws.user_id === user.id`.
3. Run `aiCapacityOf` with the table from `aiPlanTable`.

The response's `accounts` holds only the `mine` ones.

### 5.4 Routes

| Route | Guard | Body / result |
| --- | --- | --- |
| `GET /api/ai-capacity` (`routes/ai-capacity.ts`, new) | `requireOrg` | `AiCapacityResponse` |
| `GET /api/ai-plans` (same file) | `requireUser` | rows without `overridden` (for the plan page and the picker) |
| `PUT /api/workstations/:id/ai-plan` (`routes/providers.ts`, next to `account-sharing`) | `requireUser` + owner | `SetAiPlanChoiceRequest` → 204 |
| `GET /api/platform/ai-plans` (`routes/platform-settings.ts`) | `requireSuperAdmin` | rows with `overridden` |
| `PUT /api/platform/ai-plans/:planId` (same) | `requireSuperAdmin` | `SetAiPlanCapacityRequest` → rows |

Nothing else changes on the server: `usageLimitsFor`, the notices, the dispatcher and the project DTOs stay as they are.
The card's lead "project detail / list queries" is not needed: the boards show the organization's capacity, and the
project plan reads the same endpoint.

### 5.5 No credential on the server

The only new data are plan facts (two short strings and a flag), plan ids and numbers. The test is in 8.2.

## 6. Design: runner (`apps/runner`)

- `adapters/claude-accounts.ts`: new `readPlanFacts(credFile: string | undefined, profileDir: string | undefined)`.
  - It reads `claudeAiOauth.subscriptionType` and `claudeAiOauth.rateLimitTier` from the account's own credentials
    file, with `readCredentials` from `claude-auth.ts`. Only these two keys are kept: strings, trimmed, printable, at
    most 60 characters. Nothing else of the object is kept in memory or logged.
  - If they are absent, it reads `oauthAccount.organizationType` from `<dir>/.claude.json`.
  - It is cached by mtime, like `readProfile`.
- `info()` adds `planFacts` for:
  - `config_dir` accounts: `<configDir>/.credentials.json` and `<configDir>/.claude.json`;
  - **the main account with source `default`**: `canonicalFile()` and `<home>/.claude.json`. Reading
    `readProfile(home)` for it also fixes the missing main `email`.

  Token and API-key accounts report none: an API key is known from `source`.
- Scope limit, matching GWP-262's rule in `integrations/ai-found.ts`: this reads only the files the runner already uses
  for that account's own login (the same files `claude-auth.ts` reads for expiry). It never reads the user's own login
  in a hint or "found" path.
- `adapters/login-accounts.ts`: `LoginRuntimeDef.planFactsOf(folder): AiPlanFacts | undefined`.
  - Codex: decode the `id_token` payload like `emailOfJwt` and read
    `["https://api.openai.com/auth"].chatgpt_plan_type`. An `auth.json` with an `OPENAI_API_KEY` and no `tokens` gives
    `{ apiKey: true }`.
  - Gemini: `undefined`.

  `LoginAccount.info()` adds it.
- The providers do not document the field names (`subscriptionType`, `rateLimitTier`, `chatgpt_plan_type`).
  `subscriptionType` is confirmed by `claude auth status --json`, which GWP-262 reads. The code must treat every field
  as optional: a missing field leads to the user's choice, never to an error. Record the real values on the manual test
  (section 8.5).

## 7. Design: web (`apps/web`)

### 7.1 Data

`api/queries/ai-capacity.ts` (new):
- `useAiCapacity()` (`['ai-capacity']`) and `useAiPlans()` (`['ai-plans']`);
- `useSetAiPlanChoice(workstationId)`, which invalidates `['ai-capacity']`;
- for the operator: `usePlatformAiPlans()` / `useSetAiPlanCapacity()`, which invalidate `['platform-ai-plans']`,
  `['ai-plans']` and `['ai-capacity']`.

Also invalidate `['ai-capacity']` wherever `['workstations']` or the ai-runtimes query is invalidated after a sign-in.
That includes `useHireCrew`'s list and GWP-262's sign-in flow.

B3's `useAiSeats()` in `api/queries/crews.ts` becomes `waiting` while `useAiCapacity()` loads, `unknown` on an error,
else `data.org`. This single adapter brings the operator's number to every screen that already uses it:
`AiPlanCard` and `CrewPicker` on `/new` (`PlanView`), `CrewHireDialog`, and the Team page's `teamCapacity` →
`CapacityPanel`. None of these need a change for the number.

### 7.2 Components (new folder `components/ai-capacity/`)

- `words.ts`: every word of this card. Drawn words are constants with the board name in a comment; undrawn words are
  marked pending owner confirmation (7.4).
- `AccountCapacity.tsx`: one account's number, in four states.
  - Known: "Room for about {n} agents at once" + the fr-14 line.
  - Unknown: `PlanPicker`.
  - Waiting (account not reported yet): the existing skeleton line.
  - API key: "An API key · {n} agents at once".
- `PlanPicker.tsx`: a radio list of the account's `candidates`, each with its label (from `useAiPlans`) and "{n} agents
  at once"; "Save" calls `useSetAiPlanChoice`. Busy and error states work as in other dialogs (`ErrorBox`). It is
  shown only on the owner's own computer, since the response lists only theirs.
- `RunOutCard.tsx`: the s-05 card "When the plan runs out", with the one option in force: "Wait until it resets" /
  "Agents pause, you get one note. Nothing is charged." When an account is limited now, the existing `accountStatus`
  words ("Usage limit until {time}") stay on the row, and the card does not repeat them.
- `pages/AiPlans.tsx` at `/ai/plans`: "What each plan allows" (7.4).
- `pages/platform/PlatformAiPlans.tsx` at `/platform/ai-plans`, with a nav entry "AI plans" in `PlatformShell`: a table
  Provider · Plan · Agents at once (number input 1–50) · Default, with "Save" and "Reset to default" per row and the
  server's validation message.

~~`TeamCapacity.tsx`~~: dropped at the review, because the Team page's `CapacityPanel` already draws w-16 (section 0).

### 7.3 Where they are mounted

| Place | Change |
| --- | --- |
| `/start/ai` done state (`pages/ai-signin/AiSignIn.tsx`, `Done`) | `AccountCapacity` for the just-connected account, in place of the comment "capacity block ... a later change". It is the viewer's own account; match it by scope and computer in `useAiCapacity().accounts`, with `main` or the connected key. |
| fr-12 link "See what each plan allows." (`AiSignIn.tsx`, idle) | Target changes from `/help/ai-runtimes` to `/ai/plans` (section 0, #1). The help article links to `/ai/plans` too. |
| Integrations > AI runtime (`components/integrations/AiRuntimeSection.tsx`) | Under each login account row of this computer: "{plan label} · {n} agents at once", or `PlanPicker`. Above the tiles: `RunOutCard`. The account rows, Make main, and the sign-in and key dialogs are unchanged. |
| Team (`pages/Team.tsx` → `components/team/CapacityPanel.tsx`) | Number: none (comes through `useAiSeats`, 7.1). Unknown state: add under the existing `SEATS_UNKNOWN_TEXT` the link "Choose your plan" to the AI screen (`/integrations`), shown when `useAiCapacity().accounts` has an account with `candidates`. `Agents.tsx` is not touched. |
| Project plan (`/new`, `PlanView` → `AiPlanCard`) | Number: none (via `useAiSeats`). Unknown state: the same "Choose your plan" link, under the same condition. |

`UsageLimitBanner.tsx` is not changed: its words already say paused, resumes by itself, no penalty, and the AI screen's
run-out card matches them. Its tests keep passing.

### 7.4 States and undrawn words (pending owner confirmation, in `words.ts`)

These are built from drawn words only, per the CEO's rule for B4/B6 (ledger fcf7c081, 39070e2c). The Team and
project-plan states already have landed words (`components/team/words.ts`, `components/crew/words.ts`: "Not known yet",
"Sign in to your AI", "At the limit of your AI plan"). Reuse them and do not duplicate them.

| State | Words |
| --- | --- |
| Plan not read (picker) | "Which {Provider} plan is this?" / "Guildwise could not read the plan of {email}. Choose it so the number is right." / options "{Plan} · {n} agents at once" / "Save" |
| Unknown, link on Team and the project plan | "Choose your plan" (only when the viewer has an account to choose) |
| Waiting | the existing skeleton line, no words |
| Failed (query error) on the AI screen and `/ai/plans` | "The AI plan could not be loaded." + "Try again" |
| Plan page lead | "Each AI company has its own rules about using a personal plan for automated work." (fr-12; same string as GWP-262's `DRAWN.rules`) |
| Plan page per provider | heading = fr-12 name, sub-line = fr-12 plan line, table "Plan" / "Agents at once" from the table, then the placeholder |
| Plan page placeholder | "Not written yet. Until it is, check {Provider}’s own terms before agents use a personal plan." (one constant, `PLAN_RULES_PLACEHOLDER`, to be replaced by the owner's text) |
| Operator page | title "AI plans"; lead "How many agents each plan runs at once. Users see these numbers on the AI screen, the Team page and the project plan."; "Save", "Reset to default", error "Enter a whole number from 1 to 50." |

No sentence anywhere says which plans allow unattended use.

## 8. Tests

### 8.1 Shared (`packages/shared/test/ai-plans.test.ts`)

- Every row has a unique id and a default ≥ 1.
- `planOfAccount`: the table of section 4.1, one case per line.
- `aiCapacityOf`:
  - the B3 cases (4.2);
  - a chosen plan counts;
  - a stale choice outside the candidates is ignored;
  - a detected plan wins over a choice;
  - a limited account still counts;
  - the operator table changes the sum;
  - direct keys count once per workstation;
  - two Codex accounts count twice;
  - `accounts` holds only `mine`.

Also:
- `team-capacity.test.ts` gives `seats` as a literal (4.2), with its cases unchanged.
- `crews.test.ts` keeps its `seatCheck` cases and loses its `aiSeatsOf` cases.

### 8.2 Server

- `ai-plans.test.ts`:
  - defaults;
  - a super admin edits a row → `GET /api/ai-plans` and `/api/ai-capacity` show the new number;
  - reset → default;
  - a member, an org owner and a signed-out request → 403/401, and nothing is written;
  - 0, 51 and 2.5 → 400;
  - the audit event is appended once, and not on a repeat.
- `ai-capacity.test.ts`:
  - a fake runtimes report with a Claude main (`planFacts.tier = default_claude_max_20x`) → known 3;
  - a token account → unknown with candidates;
  - the owner chooses → known;
  - another user cannot choose on that computer (403);
  - a plan of the wrong provider → 400;
  - an API-key account → 4;
  - another member's account counts in `org` but is not listed;
  - a Codex runtime without `accounts[]` → one main entry.
- No credential:
  1. Seed the report with a token-like string in every free-text field the runner could fill, and run the routes.
  2. Scan every row of `workstations`, `platform_settings` and `events` written by the test, and every response body,
     for `accessToken`, `refreshToken`, `sk-ant-`, `sk-` and `eyJ` (the JWT prefix). None may appear.
  3. Check that the response keys are exactly the schema's.
- Regression: the `usage-limit` tests, `agents.test.ts` (one-agent hire) and the crew hire tests are unchanged.

### 8.3 Runner (`apps/runner/test/ai-plan-facts.test.ts`)

- A credentials file with tokens and `subscriptionType`/`rateLimitTier` → `planFacts` holds only those two, and
  `JSON.stringify(info())` contains no token.
- Missing fields → no `planFacts`.
- The main `default` account reads the home files (plan facts and email).
- A Codex `id_token` with the plan claim → `type: 'plus'`.
- A malformed token → none.
- An `auth.json` with only `OPENAI_API_KEY` → `apiKey: true`.
- Gemini → none.

### 8.4 Web component tests

- `AccountCapacity`: known, picker, waiting and API key.
- `PlanPicker`: save, busy and error.
- `RunOutCard`: its words.
- The `/start/ai` `Done` state shows "Room for about 3 agents at once", and the fr-12 link goes to `/ai/plans`.
- `AiRuntimeSection` rows show the number or the picker.
- `useAiSeats` maps the endpoint to `AiSeats` (loading → waiting, error → unknown). Then `AiPlanCard` and the Team
  `CapacityPanel` show the operator's number: extend the existing `crew-picker.test.tsx` and the Team tests through the
  hook, and keep their word assertions.
- The "Choose your plan" link appears in the unknown state only when the viewer has candidates.
- The `AiPlans` page shows each provider, the table numbers and the placeholder, and no word "unattended".
- `PlatformAiPlans`: edit and reset.

Every drawn string is asserted verbatim against GW2-02.

### 8.5 E2E (tester, new spec, no existing spec changes)

- A fake runner reports a Claude main account with `planFacts.tier = default_claude_max_20x`. The AI screen shows "Room
  for about 3 agents at once", Team shows "… of 3 seats busy", and `/new` shows "3 agents at once".
- As super admin, set Claude Max 20x to 5. After a reload, all three show 5.
- A token account → the picker → choose → the number appears.
- Regression: hire one agent, the usage-limit banner spec, the Team page spec.
- Manual: on a real machine, record what `.credentials.json` and the Codex `id_token` actually contain for the plan
  (field names only), and note it in the card thread.

## 9. Dependencies (all landed; see section 0)

1. **GWP-262**: the slot in `Done` is used. The fr-12 link is retargeted from `/help/ai-runtimes` to `/ai/plans`.
2. **GWP-241 (B3)** and the Team page: `useAiSeats` becomes an adapter of `useAiCapacity`. `AI_PLAN_SEATS`/`aiSeatsOf`
   are removed. `teamCapacity`/`CapacityPanel` are reused, so no new Team component is needed.
3. **GWP-240 (B4)**: `/new` reads the number through `AiPlanCard`/`useAiSeats`, with no change apart from the unknown
   link.
4. Plan fields: as designed; a missing field always falls back to the legacy `plan` or the picker.

## 10. Raised in the card thread (not decided here)

- The content of "What each plan allows", including which plans allow unattended use. This is the parent card's open
  point; the CEO's answer: build with the placeholder.
- The shipped default numbers: the prototype's per-provider values (Claude 3, ChatGPT 2, Gemini 2, API key 4) are used for
  every row of a provider, so Max 5x and Max 20x start equal. The operator can change them.
- s-05 "Switch to my API key": new behaviour, not in this card's scope (the existing pause stays unchanged).
- The undrawn words in 7.4, pending owner confirmation.
- Rare cases (Codex `free` plan, a Gemini account without a plan, a Codex runner in runtime `api_key` mode with no
  accounts) are noted there, not filed.

## 11. Acceptance criteria → design

| Criterion | Where |
| --- | --- |
| Capacity table with defaults; operator edits a row; new number everywhere after refresh | 4.1 `AI_PLANS`, 5.2 `aiPlanTable`/`setAiPlanCapacity`, 5.4 platform routes, 7.2 `PlatformAiPlans`, one `['ai-capacity']` query behind `useAiSeats` (7.1) |
| Connected Claude account on a known plan → number on the AI screen | 6 plan facts → 4.1 mapping → 5.3 → 7.3 `/start/ai` `Done` and AI runtime rows |
| Same number on Team and project plan | 7.1 `useAiSeats` adapter → Team `teamCapacity`/`CapacityPanel` and `/new` `AiPlanCard` (landed components) |
| Plan not detected → user chooses; API key → API key row | 4.1 candidates, 5.2 `setAiPlanChoice`, 7.2 `PlanPicker`, 7.3 "Choose your plan" link; `api_key` mapping |
| Run-out explanation consistent with pause and banner | 2.3, 7.2 `RunOutCard` (fr-14 + s-05 words), banner and Team limited state unchanged |
| "What each plan allows" page, placeholder, open point raised | 7.2/7.4 `/ai/plans`, fr-12 link retargeted (7.3), section 10 |
| Empty, waiting, failed states; texts per GW2-02 / GW2-01 §4 | 7.4; drawn words verbatim, undrawn words in `words.ts` |
| No sign-in, token or key on the server | 5.5, 6 (two fields read), 8.2 scan test, 8.3 |
| Docs | 12 |

## 12. Docs

- `docs/USER-GUIDE.md`:
  - 4.16 gets one paragraph pointing out that the Guildwise plan is not the AI plan, with a link to a new section.
  - New **4.24c How many agents your AI plan runs at once**: where the number comes from, the table per plan, the plan
    picker, that accounts add up and computers do not, Team's seats line, and the operator page.
  - 4.24 gains "What happens when the plan runs out", matching the run-out card: agents pause, one note, nothing
    charged, work resumes by itself.
- `apps/web/src/help/articles/ai-runtimes.md`: the sections "Agents at once" and "When the plan runs out", with a link
  to `/ai/plans`.
- `apps/server/src/assistant/pack/topics/ai-runtimes.md`: the same facts for the assistant.
- Operator: a short paragraph on **AI plans** in the platform admin part of the guide (7.x).

Use the 2.0 words: Team, Computer.

## 13. Risks

- **Field names unverified** (section 6). Contained: every miss becomes the picker.
- **Behaviour change of `useAiSeats` for Codex/Gemini**: B3 counted one block per provider; `aiCapacityOf` counts each
  signed-in account. Two Codex accounts now give 4, not 2, and a Codex runtime in runtime `api_key` mode, which
  reports no `accounts[]`, gives the picker (it was 2 before). These cases are rare and are noted in the card thread
  (section 10).
- **Busy count** uses running shifts, as `teamCapacity` already does. Nothing limits concurrency to the seat number
  (the card does not ask for it).
- **Size**: shared + server (migration, events, two route files) + runner + web (three components, two pages, one
  adapter, link changes) + docs. This is still large (already recorded); the Team component dropped at the review
  makes it slightly smaller.
