import { z } from 'zod';
import { AccountKeySchema, type AiPlanFacts } from '../claude/accounts.ts';

/**
 * How many agents an AI plan runs at once. The rows ship with the release; the operator changes the numbers (platform
 * setting `ai_plan_capacity`, overrides only). The server computes an organization's number from what its computers
 * report about their AI sign-ins: plan facts only, never a sign-in, token or key.
 */

export const AI_PLAN_PROVIDERS = ['claude', 'chatgpt', 'gemini', 'api_key'] as const;
export type AiPlanProvider = (typeof AI_PLAN_PROVIDERS)[number];

export const AI_PLAN_IDS = [
  'claude_pro',
  'claude_max_5x',
  'claude_max_20x',
  'claude_team',
  'claude_enterprise',
  'chatgpt_plus',
  'chatgpt_pro',
  'chatgpt_business',
  'chatgpt_enterprise',
  'gemini_google_ai',
  'api_key',
] as const;
export const AiPlanIdSchema = z.enum(AI_PLAN_IDS);
export type AiPlanId = z.infer<typeof AiPlanIdSchema>;

export interface AiPlanRow {
  id: AiPlanId;
  provider: AiPlanProvider;
  label: string;
  defaultAgentsAtOnce: number;
}

/** The rows of the capacity table. Ids are stable (stored in choices and overrides); numbers are the shipped defaults. */
export const AI_PLANS: readonly AiPlanRow[] = [
  { id: 'claude_pro', provider: 'claude', label: 'Claude Pro', defaultAgentsAtOnce: 3 },
  { id: 'claude_max_5x', provider: 'claude', label: 'Claude Max 5x', defaultAgentsAtOnce: 3 },
  { id: 'claude_max_20x', provider: 'claude', label: 'Ultra (Max 20x)', defaultAgentsAtOnce: 10 },
  { id: 'claude_team', provider: 'claude', label: 'Claude Team', defaultAgentsAtOnce: 3 },
  { id: 'claude_enterprise', provider: 'claude', label: 'Claude Enterprise', defaultAgentsAtOnce: 3 },
  { id: 'chatgpt_plus', provider: 'chatgpt', label: 'ChatGPT Plus', defaultAgentsAtOnce: 2 },
  { id: 'chatgpt_pro', provider: 'chatgpt', label: 'ChatGPT Pro', defaultAgentsAtOnce: 2 },
  { id: 'chatgpt_business', provider: 'chatgpt', label: 'ChatGPT Business', defaultAgentsAtOnce: 2 },
  { id: 'chatgpt_enterprise', provider: 'chatgpt', label: 'ChatGPT Enterprise', defaultAgentsAtOnce: 2 },
  { id: 'gemini_google_ai', provider: 'gemini', label: 'Google AI plan', defaultAgentsAtOnce: 2 },
  { id: 'api_key', provider: 'api_key', label: 'An API key', defaultAgentsAtOnce: 4 },
];

export const aiPlanRow = (id: AiPlanId): AiPlanRow => AI_PLANS.find((p) => p.id === id)!;

/** The provider words of fr-12 (name + plan line). */
export const AI_PLAN_PROVIDER_WORDS: Record<AiPlanProvider, { name: string; line: string }> = {
  claude: { name: 'Claude', line: 'Pro or Max plan' },
  chatgpt: { name: 'ChatGPT', line: 'Plus or Pro plan, runs Codex' },
  gemini: { name: 'Gemini', line: 'Google AI plan' },
  api_key: { name: 'An API key', line: 'Pay per use, from any provider' },
};

export const AI_PLAN_MAX_AGENTS = 50;
const AgentsAtOnceSchema = z.int().min(1).max(AI_PLAN_MAX_AGENTS);

export const AiPlanCapacityRowSchema = z.object({
  id: AiPlanIdSchema,
  provider: z.enum(AI_PLAN_PROVIDERS),
  label: z.string(),
  agentsAtOnce: AgentsAtOnceSchema,
  defaultAgentsAtOnce: z.int(),
  /** Operator view only. */
  overridden: z.boolean().optional(),
});
export type AiPlanCapacityRow = z.infer<typeof AiPlanCapacityRowSchema>;
export const AiPlanCapacityListSchema = z.array(AiPlanCapacityRowSchema);

/** `PUT /api/platform/ai-plans/:planId`. */
export const SetAiPlanCapacityRequestSchema = z.object({
  /** null = back to the default. */
  agentsAtOnce: AgentsAtOnceSchema.nullable(),
});
export type SetAiPlanCapacityRequest = z.infer<typeof SetAiPlanCapacityRequestSchema>;

export const AI_PLAN_SCOPES = ['claude-code', 'codex', 'gemini'] as const;
export type AiPlanScope = (typeof AI_PLAN_SCOPES)[number];
/** `PUT /api/workstations/:id/ai-plan`. */
export const SetAiPlanChoiceRequestSchema = z.object({
  scope: z.enum(AI_PLAN_SCOPES),
  account: AccountKeySchema,
  /** null = forget the choice. */
  planId: AiPlanIdSchema.nullable(),
});
export type SetAiPlanChoiceRequest = z.infer<typeof SetAiPlanChoiceRequestSchema>;

/** The provider whose rows a scope may choose from (an API key is never chosen: it is read from the sign-in). */
export const AI_PLAN_SCOPE_PROVIDER: Record<AiPlanScope, AiPlanProvider> = {
  'claude-code': 'claude',
  codex: 'chatgpt',
  gemini: 'gemini',
};

export type CapacityScope = AiPlanScope | 'direct';
export type PlanOf = { id: AiPlanId } | { candidates: AiPlanId[] };

const idsOf = (provider: AiPlanProvider): AiPlanId[] =>
  AI_PLANS.filter((p) => p.provider === provider).map((p) => p.id);

const CLAUDE_TYPES: Record<string, AiPlanId> = {
  pro: 'claude_pro',
  claude_pro: 'claude_pro',
  team: 'claude_team',
  claude_team: 'claude_team',
  enterprise: 'claude_enterprise',
  claude_enterprise: 'claude_enterprise',
  // Max 20x is called Ultra since October 2026; the id stays.
  ultra: 'claude_max_20x',
  claude_ultra: 'claude_max_20x',
};
const CHATGPT_TYPES: Record<string, AiPlanId> = {
  plus: 'chatgpt_plus',
  pro: 'chatgpt_pro',
  team: 'chatgpt_business',
  business: 'chatgpt_business',
  enterprise: 'chatgpt_enterprise',
  edu: 'chatgpt_enterprise',
};

/** The plan of one account from what its computer reports: one id, or the rows to choose from. */
export function planOfAccount(
  scope: CapacityScope,
  a: { source?: string; plan?: string; planFacts?: AiPlanFacts },
): PlanOf {
  const type = (a.planFacts?.type ?? a.plan ?? '').trim().toLowerCase();
  const tier = (a.planFacts?.tier ?? '').trim().toLowerCase();
  if (scope === 'direct') return { id: 'api_key' };
  if (scope === 'gemini') return { id: 'gemini_google_ai' };
  if (scope === 'codex') {
    if (a.planFacts?.apiKey) return { id: 'api_key' };
    const id = Object.hasOwn(CHATGPT_TYPES, type) ? CHATGPT_TYPES[type] : undefined;
    return id ? { id } : { candidates: idsOf('chatgpt') };
  }
  if (a.source === 'api_key' || a.planFacts?.apiKey) return { id: 'api_key' };
  if (tier.includes('max_20x') || tier.includes('ultra')) return { id: 'claude_max_20x' };
  if (tier.includes('max_5x')) return { id: 'claude_max_5x' };
  if (type === 'max' || type === 'claude_max') return { candidates: ['claude_max_5x', 'claude_max_20x'] };
  const id = Object.hasOwn(CLAUDE_TYPES, type) ? CLAUDE_TYPES[type] : undefined;
  return id ? { id } : { candidates: idsOf('claude') };
}

/** The table with the operator's overrides; unknown ids and numbers outside 1..50 are ignored. */
export function aiPlanTableOf(overrides: unknown): AiPlanCapacityRow[] {
  const o = overrides && typeof overrides === 'object' ? (overrides as Record<string, unknown>) : {};
  return AI_PLANS.map((p) => {
    const v = Object.hasOwn(o, p.id) ? o[p.id] : undefined;
    const ok = AgentsAtOnceSchema.safeParse(v).success;
    return {
      id: p.id,
      provider: p.provider,
      label: p.label,
      agentsAtOnce: ok ? (v as number) : p.defaultAgentsAtOnce,
      defaultAgentsAtOnce: p.defaultAgentsAtOnce,
      overridden: ok && v !== p.defaultAgentsAtOnce,
    };
  });
}

export const aiPlanNumbers = (rows: readonly AiPlanCapacityRow[]): Record<AiPlanId, number> =>
  Object.fromEntries(rows.map((r) => [r.id, r.agentsAtOnce])) as Record<AiPlanId, number>;

export const aiPlanChoiceKey = (workstationId: string, scope: string, key: string): string =>
  `${workstationId}|${scope}|${key}`;

/** The plan-choice target (`scope`, `account`) of an AI integration instance, or null for any other kind. */
export function aiPlanChoiceTarget(
  kind: string,
  instance: string,
): { scope: AiPlanScope; account: string } | null {
  if (!(AI_PLAN_SCOPES as readonly string[]).includes(kind)) return null;
  const account = instance === '' ? 'main' : instance;
  if (!AccountKeySchema.safeParse(account).success) return null;
  return { scope: kind as AiPlanScope, account };
}

/** What identifies the sign-in behind an AI integration (never a token). */
export interface AiSignInFacts {
  method?: string;
  account?: string;
  savedAt?: string;
  keyEnding?: string;
}

/**
 * The sign-in behind an AI integration changed: a field reported on both sides differs (the account compared without
 * case). A field only one side reports (an older runner) is not a change, and nothing before is not a change.
 */
export function aiSignInChanged(before: AiSignInFacts | undefined, after: AiSignInFacts): boolean {
  if (!before) return false;
  const differs = (k: keyof AiSignInFacts, norm: (v: string) => string = (v) => v): boolean => {
    const b = before[k];
    const a = after[k];
    return typeof b === 'string' && typeof a === 'string' && norm(b) !== norm(a);
  };
  return (
    differs('method') ||
    differs('account', (v) => v.trim().toLowerCase()) ||
    differs('savedAt') ||
    differs('keyEnding')
  );
}

/**
 * The accounts whose detected plan changed between two runtimes reports: both reports detect one plan id and the ids
 * differ. An account that is new, gone, or has rows to choose from on either side is not a change.
 */
export function detectedPlanChanges(
  before: unknown,
  after: unknown,
): Array<{ scope: AiPlanScope; account: string }> {
  if (!Array.isArray(before) || !Array.isArray(after)) return [];
  const stub = { id: '', name: '', mine: false };
  const detected = (runtimes: unknown[]): Map<string, AiPlanId> => {
    const out = new Map<string, AiPlanId>();
    let inputs: CapacityAccountInput[];
    try {
      inputs = capacityInputsOf(stub, runtimes as Parameters<typeof capacityInputsOf>[1]);
    } catch {
      return out;
    }
    for (const a of inputs) {
      if (a.scope === 'direct') continue;
      const of = planOfAccount(a.scope, a);
      if ('id' in of) out.set(`${a.scope}|${a.key}`, of.id);
    }
    return out;
  };
  const b = detected(before);
  const changes: Array<{ scope: AiPlanScope; account: string }> = [];
  for (const [k, id] of detected(after)) {
    const was = b.get(k);
    if (was === undefined || was === id) continue;
    const i = k.indexOf('|');
    changes.push({ scope: k.slice(0, i) as AiPlanScope, account: k.slice(i + 1) });
  }
  return changes;
}

export interface CapacityAccountInput {
  workstationId: string;
  workstationName: string;
  mine: boolean;
  scope: CapacityScope;
  key: string;
  email?: string;
  source?: string;
  plan?: string;
  planFacts?: AiPlanFacts;
  /** Signed in. A usage limit does not make an account unusable here: its seats come back at the reset. */
  usable: boolean;
  usage: 'ok' | 'limited';
  limitedUntil?: string;
}

export const AiCapacityAccountSchema = z.object({
  workstationId: z.string(),
  workstationName: z.string(),
  scope: z.enum(['claude-code', 'codex', 'gemini', 'direct']),
  key: AccountKeySchema,
  email: z.string().max(200).optional(),
  planId: AiPlanIdSchema.nullable(),
  planLabel: z.string().optional(),
  planSource: z.enum(['detected', 'chosen']).nullable(),
  agentsAtOnce: z.int().nullable(),
  /** Non-empty only when the user must choose. */
  candidates: z.array(AiPlanIdSchema),
  /** The rows the owner may pick with Change (a chosen or detected plan); empty when there is nothing to change. */
  options: z.array(AiPlanIdSchema).default([]),
  usage: z.enum(['ok', 'limited']),
  limitedUntil: z.string().optional(),
});
export type AiCapacityAccount = z.infer<typeof AiCapacityAccountSchema>;

export const AiCapacityOrgSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('none') }),
  z.object({ state: z.literal('unknown') }),
  z.object({ state: z.literal('known'), seats: z.int(), label: z.string() }),
]);
export const AiCapacityResponseSchema = z.object({
  /** The organization's total. */
  org: AiCapacityOrgSchema,
  /** The viewer's own computers only. */
  accounts: z.array(AiCapacityAccountSchema),
});
export type AiCapacityResponse = z.infer<typeof AiCapacityResponseSchema>;

const PROVIDER_LABEL: Record<AiPlanProvider, string> = {
  claude: 'Claude',
  chatgpt: 'ChatGPT',
  gemini: 'Gemini',
  api_key: 'An API key',
};
const SCOPE_PROVIDER: Record<CapacityScope, AiPlanProvider> = {
  ...AI_PLAN_SCOPE_PROVIDER,
  direct: 'api_key',
};

/**
 * The organization's agents at once. Accounts add up, computers do not (the same account on two computers counts once);
 * any usable account without a plan gives `unknown`, never a partial sum.
 */
export function aiCapacityOf(input: {
  accounts: readonly CapacityAccountInput[];
  table: Record<AiPlanId, number>;
  /** Keyed by `aiPlanChoiceKey`. */
  choices: Record<string, string>;
}): AiCapacityResponse {
  const found = new Map<string, { seats: number | null; label: string }>();
  const mine: AiCapacityAccount[] = [];
  for (const a of input.accounts) {
    if (!a.usable) continue;
    const of = planOfAccount(a.scope, a);
    const scopeProvider = a.scope === 'direct' ? null : AI_PLAN_SCOPE_PROVIDER[a.scope];
    const all: AiPlanId[] =
      'candidates' in of ? of.candidates : of.id === 'api_key' || !scopeProvider ? [] : idsOf(scopeProvider);
    // One row (Gemini), an API key or a direct key: nothing to change.
    const options = all.length >= 2 ? all : [];
    const ck = aiPlanChoiceKey(a.workstationId, a.scope, a.key);
    const chosen = Object.hasOwn(input.choices, ck) ? (input.choices[ck] as AiPlanId) : undefined;
    let planId: AiPlanId | null = null;
    let planSource: 'detected' | 'chosen' | null = null;
    let candidates: AiPlanId[] = [];
    if ('id' in of) {
      // A plan chosen with Change beats the detection until the next new sign-in clears it.
      if (chosen && options.includes(chosen)) {
        planId = chosen;
        planSource = 'chosen';
      } else {
        planId = of.id;
        planSource = 'detected';
      }
    } else if (chosen && of.candidates.includes(chosen)) {
      planId = chosen;
      planSource = 'chosen';
    } else candidates = of.candidates;
    const seats = planId ? (input.table[planId] ?? null) : null;
    const provider = planId ? aiPlanRow(planId).provider : SCOPE_PROVIDER[a.scope];
    const dedupe =
      a.scope === 'direct'
        ? `${a.workstationId}|direct`
        : a.email
          ? `${a.scope}|${a.email.toLowerCase()}`
          : `${a.workstationId}|${a.scope}|${a.key}`;
    found.set(dedupe, { seats, label: PROVIDER_LABEL[provider] });
    if (a.mine) {
      mine.push({
        workstationId: a.workstationId,
        workstationName: a.workstationName,
        scope: a.scope,
        key: a.key,
        ...(a.email ? { email: a.email } : {}),
        planId,
        ...(planId ? { planLabel: aiPlanRow(planId).label } : {}),
        planSource,
        agentsAtOnce: seats,
        candidates,
        options,
        usage: a.usage,
        ...(a.limitedUntil ? { limitedUntil: a.limitedUntil } : {}),
      });
    }
  }
  const all = [...found.values()];
  if (all.length === 0) return { org: { state: 'none' }, accounts: mine };
  if (all.some((a) => a.seats === null)) return { org: { state: 'unknown' }, accounts: mine };
  const seats = all.reduce((n, a) => n + (a.seats ?? 0), 0);
  const labels = new Set(all.map((a) => a.label));
  return {
    org: { state: 'known', seats, label: labels.size === 1 ? [...labels][0]! : 'AI' },
    accounts: mine,
  };
}

/**
 * The capacity inputs of one computer's runtimes report: the login accounts of Claude Code, Codex and Gemini, a main
 * entry for a runtime that lists no accounts, and one API key entry when the direct runtime has a key in effect.
 */
export function capacityInputsOf(
  ws: { id: string; name: string; mine: boolean },
  runtimes: ReadonlyArray<{
    id: string;
    available: boolean;
    auth?: 'ok' | 'expired';
    usage?: 'ok' | 'limited';
    limitedUntil?: string;
    accounts?: ReadonlyArray<{
      key: string;
      source: string;
      email?: string;
      plan?: string;
      planFacts?: AiPlanFacts;
      login: string;
      usage: 'ok' | 'limited';
      limitedUntil?: string;
    }>;
    keys?: readonly unknown[];
    providers?: readonly unknown[];
  }>,
): CapacityAccountInput[] {
  const out: CapacityAccountInput[] = [];
  const base = { workstationId: ws.id, workstationName: ws.name, mine: ws.mine };
  for (const rt of runtimes) {
    if (rt.id === 'claude-code' || rt.id === 'codex' || rt.id === 'gemini') {
      const scope = rt.id;
      if (rt.accounts) {
        for (const a of rt.accounts) {
          out.push({
            ...base,
            scope,
            key: a.key,
            ...(a.email ? { email: a.email } : {}),
            source: a.source,
            ...(a.plan ? { plan: a.plan } : {}),
            ...(a.planFacts ? { planFacts: a.planFacts } : {}),
            usable: a.login === 'ok',
            usage: a.usage,
            ...(a.limitedUntil ? { limitedUntil: a.limitedUntil } : {}),
          });
        }
      } else {
        const limited = rt.usage === 'limited';
        out.push({
          ...base,
          scope,
          key: 'main',
          usable: (rt.available || limited) && rt.auth !== 'expired',
          usage: limited ? 'limited' : 'ok',
          ...(rt.limitedUntil ? { limitedUntil: rt.limitedUntil } : {}),
        });
      }
    } else if (rt.id === 'direct-model') {
      if ((rt.keys?.length ?? 0) > 0 || (rt.providers?.length ?? 0) > 0) {
        out.push({ ...base, scope: 'direct', key: 'main', usable: rt.available, usage: 'ok' });
      }
    }
  }
  return out;
}
