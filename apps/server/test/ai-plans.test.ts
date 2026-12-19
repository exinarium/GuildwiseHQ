import { CLAUDE_ACCOUNTS_CAPABILITY, PROVIDER_ACCOUNTS_CAPABILITY } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { addMember } from './helpers/members.ts';
import { createWorld, MOCK_RUNTIME, ok, type World } from './helpers/world.ts';

/**
 * How many agents the AI plan runs at once: the operator's table, the plan facts the computer reports, the owner's plan
 * choice, and that no sign-in, token or key is kept or returned.
 */
let w: World;
let r: FakeRunner;
let sa: { id: string; email: string; cookie: string };
const ctx = () => w.t.app.ctx;

const claudeAcct = (key: string, over: Record<string, unknown> = {}) => ({
  key,
  main: key === 'main',
  source: 'default',
  email: `${key}@x.test`,
  login: 'ok',
  usage: 'ok',
  ...over,
});
const claude = (accounts: unknown[]) => ({
  id: 'claude-code',
  version: '2.1.0',
  available: true,
  capabilities: ['shell', 'edit', 'web'],
  auth: 'ok',
  accounts,
});
const codexNoAccounts = {
  id: 'codex',
  version: '0.163.0',
  available: true,
  capabilities: ['shell'],
  auth: 'ok',
};

async function report(...extra: unknown[]) {
  r.send('runtimes.report', { runtimes: [...MOCK_RUNTIME, ...extra] });
  await r.barrier();
  await ctx().notifier.flush();
}
const capacity = (cookie = w.owner.cookie, orgId?: string) =>
  ok<any>(
    w.t.req('GET', '/api/ai-capacity', { cookie, ...(orgId ? { headers: { 'x-aom-org': orgId } } : {}) }),
  );
const choose = (body: unknown, cookie = w.owner.cookie, status = 204) =>
  ok<any>(w.t.req('PUT', `/api/workstations/${w.workstationId}/ai-plan`, { cookie, body }), status);
const setCap = (planId: string, agentsAtOnce: unknown, cookie = sa.cookie, status = 200) =>
  ok<any>(w.t.req('PUT', `/api/platform/ai-plans/${planId}`, { cookie, body: { agentsAtOnce } }), status);
const auditCount = async () =>
  Number(
    (await q(`SELECT count(*)::int AS n FROM events WHERE type='PlatformAiPlanCapacityChanged'`))[0]?.n ?? 0,
  );

beforeAll(async () => {
  w = await createWorld();
  r = await w.connectRunner({ capabilities: [CLAUDE_ACCOUNTS_CAPABILITY, PROVIDER_ACCOUNTS_CAPABILITY] });
  sa = await w.t.superAdminSession();
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});
beforeEach(async () => {
  await q(`DELETE FROM platform_settings WHERE key='ai_plan_capacity'`);
  await q(`UPDATE workstations SET ai_plan_choices='{}'::jsonb`);
});

describe('the capacity table', () => {
  it('ships the defaults and lists them to any signed-in user', async () => {
    const rows = await ok<any[]>(w.t.req('GET', '/api/ai-plans', { cookie: w.owner.cookie }));
    const by = Object.fromEntries(rows.map((x) => [x.id, x]));
    expect(by.claude_max_20x).toEqual({
      id: 'claude_max_20x',
      provider: 'claude',
      label: 'Claude Max 20x',
      agentsAtOnce: 3,
      defaultAgentsAtOnce: 3,
    });
    expect(by.api_key.agentsAtOnce).toBe(4);
    expect((await w.t.req('GET', '/api/ai-plans', {})).status).toBe(401);
  });

  it('lets the super admin edit a row, shows it everywhere, and resets it', async () => {
    await report(
      claude([claudeAcct('main', { planFacts: { type: 'max', tier: 'default_claude_max_20x' } })]),
    );
    expect((await capacity()).org).toEqual({ state: 'known', seats: 3, label: 'Claude' });
    const before = await auditCount();
    const rows = await setCap('claude_max_20x', 5);
    expect(rows.find((x: any) => x.id === 'claude_max_20x')).toMatchObject({
      agentsAtOnce: 5,
      overridden: true,
    });
    expect(await auditCount()).toBe(before + 1);
    await setCap('claude_max_20x', 5);
    expect(await auditCount()).toBe(before + 1);
    const plans = await ok<any[]>(w.t.req('GET', '/api/ai-plans', { cookie: w.owner.cookie }));
    expect(plans.find((x) => x.id === 'claude_max_20x').agentsAtOnce).toBe(5);
    expect((await capacity()).org).toMatchObject({ seats: 5 });
    await setCap('claude_max_20x', null);
    expect((await capacity()).org).toMatchObject({ seats: 3 });
    expect(await auditCount()).toBe(before + 2);
  });

  it('refuses anyone but the super admin, and bad numbers', async () => {
    const m = await addMember(w, 'aip');
    // The platform routes answer 404 to everyone but the super admin, signed in or not.
    await setCap('claude_pro', 7, w.owner.cookie, 404);
    await setCap('claude_pro', 7, m.cookie, 404);
    expect(
      (await w.t.req('PUT', '/api/platform/ai-plans/claude_pro', { body: { agentsAtOnce: 7 } })).status,
    ).toBe(404);
    expect((await w.t.req('GET', '/api/platform/ai-plans', { cookie: w.owner.cookie })).status).toBe(404);
    for (const v of [0, 51, 2.5]) await setCap('claude_pro', v, sa.cookie, 400);
    await setCap('nope', 3, sa.cookie, 400);
    expect(await q(`SELECT 1 FROM platform_settings WHERE key='ai_plan_capacity'`)).toHaveLength(0);
  });
});

describe('the organization’s agents at once', () => {
  it('asks the owner to choose when the plan cannot be read, and follows the choice', async () => {
    await report(claude([claudeAcct('main', { source: 'token', email: undefined })]));
    const c = await capacity();
    expect(c.org).toEqual({ state: 'unknown' });
    expect(c.accounts[0]).toMatchObject({
      scope: 'claude-code',
      key: 'main',
      planId: null,
      agentsAtOnce: null,
    });
    expect(c.accounts[0].candidates).toContain('claude_pro');

    const m = await addMember(w, 'aip2');
    await choose({ scope: 'claude-code', account: 'main', planId: 'claude_pro' }, m.cookie, 404);
    await choose({ scope: 'claude-code', account: 'main', planId: 'chatgpt_plus' }, w.owner.cookie, 400);
    await choose({ scope: 'claude-code', account: 'main', planId: 'claude_pro' });
    const after = await capacity();
    expect(after.org).toEqual({ state: 'known', seats: 3, label: 'Claude' });
    expect(after.accounts[0]).toMatchObject({ planId: 'claude_pro', planSource: 'chosen', agentsAtOnce: 3 });
    expect(await q(`SELECT ai_plan_choices FROM workstations WHERE id=$1`, [w.workstationId])).toEqual([
      { ai_plan_choices: { 'claude-code|main': 'claude_pro' } },
    ]);
    await choose({ scope: 'claude-code', account: 'main', planId: null });
    expect((await capacity()).org).toEqual({ state: 'unknown' });
  });

  it('uses the API key row for an API key and one main entry for a runtime without accounts', async () => {
    await report(claude([claudeAcct('main', { source: 'api_key', email: undefined })]));
    expect((await capacity()).org).toEqual({ state: 'known', seats: 4, label: 'An API key' });
    await report(codexNoAccounts);
    const c = await capacity();
    expect(c.org).toEqual({ state: 'unknown' });
    expect(c.accounts).toHaveLength(1);
    expect(c.accounts[0]).toMatchObject({ scope: 'codex', key: 'main' });
  });

  it('counts another member’s computer but does not list its accounts', async () => {
    await report(claude([claudeAcct('main', { planFacts: { tier: 'default_claude_max_5x' } })]));
    const m = await addMember(w, 'aip3');
    // A project guest's default organization is their own: make them a member of the owner's and ask about that one.
    await w.t.addOrgMember(w.owner.id, m.id, 'member');
    const c = await capacity(m.cookie, w.owner.id);
    expect(c.org).toEqual({ state: 'known', seats: 3, label: 'Claude' });
    expect(c.accounts).toEqual([]);
  });

  it('keeps and returns no sign-in, token or key', async () => {
    const tok = 'sk-ant-oat01-SECRETSECRET';
    await report(
      claude([
        claudeAcct('main', {
          planFacts: {
            type: 'max',
            tier: 'default_claude_max_20x',
            accessToken: tok,
            refreshToken: 'eyJhbGciOi',
          },
          accessToken: tok,
        }),
      ]),
    );
    await setCap('claude_pro', 4);
    const body = JSON.stringify(await capacity());
    const ws = JSON.stringify(
      await q(`SELECT runtimes, ai_plan_choices FROM workstations WHERE id=$1`, [w.workstationId]),
    );
    const settings = JSON.stringify(await q(`SELECT value FROM platform_settings`));
    const events = JSON.stringify(
      await q(
        `SELECT payload FROM events WHERE type IN ('PlatformAiPlanCapacityChanged','WorkstationAiPlanChosen')`,
      ),
    );
    for (const text of [body, ws, settings, events])
      for (const needle of ['accessToken', 'refreshToken', 'sk-ant-', 'eyJ'])
        expect(text).not.toContain(needle);
    const c = JSON.parse(body);
    expect(Object.keys(c).sort()).toEqual(['accounts', 'org']);
    expect(Object.keys(c.accounts[0]).sort()).toEqual(
      [
        'agentsAtOnce',
        'candidates',
        'email',
        'key',
        'planId',
        'planLabel',
        'planSource',
        'scope',
        'usage',
        'workstationId',
        'workstationName',
      ].sort(),
    );
  });
});
