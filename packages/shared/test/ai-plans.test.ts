import { describe, expect, it } from 'vitest';
import {
  AI_PLANS,
  type AiPlanId,
  aiCapacityOf,
  aiPlanChoiceKey,
  aiPlanNumbers,
  aiPlanTableOf,
  type CapacityAccountInput,
  ClaudeAccountInfoSchema,
  capacityInputsOf,
  planOfAccount,
  SetAiPlanCapacityRequestSchema,
  SetAiPlanChoiceRequestSchema,
} from '../src/index.ts';

const TABLE = aiPlanNumbers(aiPlanTableOf({}));

const acct = (over: Partial<CapacityAccountInput> = {}): CapacityAccountInput => ({
  workstationId: 'w1',
  workstationName: 'Laptop',
  mine: true,
  scope: 'claude-code',
  key: 'main',
  email: 'a@x.io',
  source: 'default',
  planFacts: { type: 'max', tier: 'default_claude_max_20x' },
  usable: true,
  usage: 'ok',
  ...over,
});
const run = (accounts: CapacityAccountInput[], choices: Record<string, string> = {}, table = TABLE) =>
  aiCapacityOf({ accounts, table, choices });

describe('AI_PLANS', () => {
  it('has unique ids and a default of at least one', () => {
    expect(new Set(AI_PLANS.map((p) => p.id)).size).toBe(AI_PLANS.length);
    for (const p of AI_PLANS) expect(p.defaultAgentsAtOnce).toBeGreaterThanOrEqual(1);
  });
  it('ships the design defaults: Claude 3, ChatGPT 2, Gemini 2, API key 4', () => {
    expect(TABLE.claude_max_20x).toBe(3);
    expect(TABLE.chatgpt_plus).toBe(2);
    expect(TABLE.gemini_google_ai).toBe(2);
    expect(TABLE.api_key).toBe(4);
  });
});

describe('aiPlanTableOf', () => {
  it('applies the operator overrides and ignores unknown ids and bad numbers', () => {
    const rows = aiPlanTableOf({
      claude_pro: 5,
      nope: 9,
      chatgpt_pro: 0,
      gemini_google_ai: 2.5,
      api_key: 51,
    });
    const by = Object.fromEntries(rows.map((r) => [r.id, r]));
    expect(by.claude_pro).toMatchObject({ agentsAtOnce: 5, defaultAgentsAtOnce: 3, overridden: true });
    expect(by.chatgpt_pro).toMatchObject({ agentsAtOnce: 2, overridden: false });
    expect(by.gemini_google_ai?.agentsAtOnce).toBe(2);
    expect(by.api_key?.agentsAtOnce).toBe(4);
    expect(rows.map((r) => r.id)).not.toContain('nope');
  });
  it('treats an override equal to the default as not overridden', () => {
    expect(aiPlanTableOf({ claude_pro: 3 })[0]).toMatchObject({ agentsAtOnce: 3, overridden: false });
  });
  it('validates an edit between 1 and 50, null resets', () => {
    for (const v of [0, 51, 2.5, '3'])
      expect(SetAiPlanCapacityRequestSchema.safeParse({ agentsAtOnce: v }).success).toBe(false);
    for (const v of [1, 50, null])
      expect(SetAiPlanCapacityRequestSchema.safeParse({ agentsAtOnce: v }).success).toBe(true);
  });
  it('validates a plan choice', () => {
    expect(
      SetAiPlanChoiceRequestSchema.safeParse({ scope: 'claude-code', account: 'main', planId: 'claude_pro' })
        .success,
    ).toBe(true);
    expect(
      SetAiPlanChoiceRequestSchema.safeParse({ scope: 'claude-code', account: 'main', planId: 'x' }).success,
    ).toBe(false);
  });
});

describe('planOfAccount', () => {
  const c = (a: Parameters<typeof planOfAccount>[1]) => planOfAccount('claude-code', a);
  const claudeRows = AI_PLANS.filter((p) => p.provider === 'claude').map((p) => p.id);
  const chatgptRows = AI_PLANS.filter((p) => p.provider === 'chatgpt').map((p) => p.id);
  it('maps Claude facts', () => {
    expect(c({ source: 'api_key' })).toEqual({ id: 'api_key' });
    expect(c({ planFacts: { type: 'max', tier: 'default_claude_max_20x' } })).toEqual({
      id: 'claude_max_20x',
    });
    expect(c({ planFacts: { tier: 'DEFAULT_CLAUDE_MAX_5X' } })).toEqual({ id: 'claude_max_5x' });
    expect(c({ planFacts: { type: 'max' } })).toEqual({ candidates: ['claude_max_5x', 'claude_max_20x'] });
    expect(c({ plan: 'claude_max' })).toEqual({ candidates: ['claude_max_5x', 'claude_max_20x'] });
    expect(c({ planFacts: { type: 'pro' } })).toEqual({ id: 'claude_pro' });
    expect(c({ plan: 'claude_pro' })).toEqual({ id: 'claude_pro' });
    expect(c({ plan: 'claude_team' })).toEqual({ id: 'claude_team' });
    expect(c({ planFacts: { type: 'enterprise' } })).toEqual({ id: 'claude_enterprise' });
    expect(c({ source: 'token' })).toEqual({ candidates: claudeRows });
    expect(c({ plan: 'mystery' })).toEqual({ candidates: claudeRows });
    expect(c({ plan: 'constructor' })).toEqual({ candidates: claudeRows });
  });
  it('maps Codex facts', () => {
    expect(planOfAccount('codex', { planFacts: { apiKey: true } })).toEqual({ id: 'api_key' });
    expect(planOfAccount('codex', { planFacts: { type: 'plus' } })).toEqual({ id: 'chatgpt_plus' });
    expect(planOfAccount('codex', { planFacts: { type: 'pro' } })).toEqual({ id: 'chatgpt_pro' });
    expect(planOfAccount('codex', { planFacts: { type: 'team' } })).toEqual({ id: 'chatgpt_business' });
    expect(planOfAccount('codex', { planFacts: { type: 'business' } })).toEqual({ id: 'chatgpt_business' });
    expect(planOfAccount('codex', { planFacts: { type: 'edu' } })).toEqual({ id: 'chatgpt_enterprise' });
    expect(planOfAccount('codex', { planFacts: { type: 'free' } })).toEqual({ candidates: chatgptRows });
    expect(planOfAccount('codex', {})).toEqual({ candidates: chatgptRows });
  });
  it('maps Gemini and direct keys', () => {
    expect(planOfAccount('gemini', {})).toEqual({ id: 'gemini_google_ai' });
    expect(planOfAccount('direct', {})).toEqual({ id: 'api_key' });
  });
});

describe('aiCapacityOf', () => {
  it('sizes one Claude Max 20x account at three', () => {
    const r = run([acct()]);
    expect(r.org).toEqual({ state: 'known', seats: 3, label: 'Claude' });
    expect(r.accounts[0]).toMatchObject({
      planId: 'claude_max_20x',
      planLabel: 'Claude Max 20x',
      planSource: 'detected',
      agentsAtOnce: 3,
      candidates: [],
    });
  });
  it('counts the same account on two computers once', () => {
    expect(run([acct(), acct({ workstationId: 'w2' })]).org).toMatchObject({ seats: 3 });
  });
  it('adds Claude and Codex and calls the label AI', () => {
    const codex = acct({ scope: 'codex', email: 'b@x.io', planFacts: { type: 'plus' } });
    expect(run([acct(), codex]).org).toEqual({ state: 'known', seats: 5, label: 'AI' });
  });
  it('sizes an API key at four', () => {
    expect(run([acct({ source: 'api_key', email: undefined, planFacts: undefined })]).org).toEqual({
      state: 'known',
      seats: 4,
      label: 'An API key',
    });
  });
  it('is unknown for a Claude account with no plan and lists the candidates', () => {
    const r = run([acct({ planFacts: undefined, source: 'token' })]);
    expect(r.org).toEqual({ state: 'unknown' });
    expect(r.accounts[0]?.candidates.length).toBe(5);
    expect(r.accounts[0]?.agentsAtOnce).toBeNull();
  });
  it('is none without a usable sign-in', () => {
    expect(run([]).org).toEqual({ state: 'none' });
    expect(run([acct({ usable: false })]).org).toEqual({ state: 'none' });
  });
  it('uses a chosen plan, ignores a stale one, and a detected plan wins', () => {
    const tok = acct({ planFacts: undefined, source: 'token' });
    const key = aiPlanChoiceKey('w1', 'claude-code', 'main');
    expect(run([tok], { [key]: 'claude_pro' }).accounts[0]).toMatchObject({
      planId: 'claude_pro',
      planSource: 'chosen',
      agentsAtOnce: 3,
    });
    expect(run([tok], { [key]: 'chatgpt_plus' }).org).toEqual({ state: 'unknown' });
    expect(run([acct()], { [key]: 'claude_pro' }).accounts[0]).toMatchObject({
      planId: 'claude_max_20x',
      planSource: 'detected',
    });
  });
  it('still counts a limited account', () => {
    expect(run([acct({ usage: 'limited', limitedUntil: '2026-12-17T18:00:00.000Z' })]).org).toMatchObject({
      seats: 3,
    });
  });
  it('follows the operator table', () => {
    const table = { ...TABLE, claude_max_20x: 5 } as Record<AiPlanId, number>;
    expect(run([acct()], {}, table).org).toMatchObject({ seats: 5 });
  });
  it('counts direct keys once per computer and two Codex accounts twice', () => {
    const d = acct({ scope: 'direct', email: undefined, planFacts: undefined });
    expect(run([d, { ...d, key: 'main' }]).org).toMatchObject({ seats: 4 });
    const c1 = acct({ scope: 'codex', email: 'b@x.io', planFacts: { type: 'plus' } });
    const c2 = acct({ scope: 'codex', key: 'work', email: 'c@x.io', planFacts: { type: 'plus' } });
    expect(run([c1, c2]).org).toEqual({ state: 'known', seats: 4, label: 'ChatGPT' });
  });
  it('lists only the viewer’s own accounts, but counts the others', () => {
    const other = acct({ workstationId: 'w9', mine: false, email: 'z@x.io' });
    const r = run([acct(), other]);
    expect(r.org).toMatchObject({ seats: 6 });
    expect(r.accounts.map((a) => a.email)).toEqual(['a@x.io']);
  });
});

describe('capacityInputsOf', () => {
  const ws = { id: 'w1', name: 'Laptop', mine: true };
  it('reads login accounts, a main entry for a runtime without accounts, and one direct entry', () => {
    const inputs = capacityInputsOf(ws, [
      {
        id: 'claude-code',
        available: true,
        accounts: [
          {
            key: 'main',
            source: 'default',
            email: 'a@x.io',
            planFacts: { tier: 'default_claude_max_5x' },
            login: 'ok',
            usage: 'ok',
          },
          { key: 'work', source: 'config_dir', login: 'expired', usage: 'ok' },
        ],
      },
      { id: 'codex', available: true, auth: 'ok' },
      { id: 'direct-model', available: true, keys: [{}] },
      { id: 'gemini', available: false, auth: 'expired' },
    ]);
    expect(inputs.map((i) => [i.scope, i.key, i.usable])).toEqual([
      ['claude-code', 'main', true],
      ['claude-code', 'work', false],
      ['codex', 'main', true],
      ['direct', 'main', true],
      ['gemini', 'main', false],
    ]);
    expect(run(inputs).org).toEqual({ state: 'unknown' });
  });
});

describe('ClaudeAccountInfoSchema', () => {
  it('carries plan facts and still accepts reports without them', () => {
    const base = { key: 'main', main: true, source: 'default', login: 'ok', usage: 'ok' };
    expect(ClaudeAccountInfoSchema.parse({ ...base, planFacts: { type: 'max' } }).planFacts).toEqual({
      type: 'max',
    });
    expect(ClaudeAccountInfoSchema.parse(base).planFacts).toBeUndefined();
  });
});
