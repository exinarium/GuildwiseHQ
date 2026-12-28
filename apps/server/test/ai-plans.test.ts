import { randomUUID } from 'node:crypto';
import { CLAUDE_ACCOUNTS_CAPABILITY, PROVIDER_ACCOUNTS_CAPABILITY } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { applyIntegrationCommandResult, applyIntegrationSession } from '../src/commands/integrations.ts';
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
const choiceEvents = async () =>
  (await q(
    `SELECT actor_kind, payload FROM events WHERE type='WorkstationAiPlanChosen' AND stream_id=$1 ORDER BY seq`,
    [`workstation-${w.workstationId}`],
  )) as unknown as Array<{ actor_kind: string; payload: Record<string, unknown> }>;
const aiStatus = (extra: Record<string, unknown> = {}) => ({
  kind: 'claude-code',
  instance: '',
  state: 'connected',
  scope: 'workstation',
  method: 'oauth_token',
  account: 'main@x.test',
  savedAt: '2026-12-01T10:00:00.000Z',
  checkedAt: new Date().toISOString(),
  ...extra,
});
async function integrationsReport(...statuses: unknown[]) {
  r.send('integrations.report', { integrations: statuses, registryVersion: 1 });
  await r.barrier();
  await ctx().notifier.flush();
}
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
      label: 'Ultra (Max 20x)',
      agentsAtOnce: 10,
      defaultAgentsAtOnce: 10,
    });
    expect(by.claude_max_5x).toMatchObject({ label: 'Claude Max 5x', agentsAtOnce: 3 });
    expect(by.api_key.agentsAtOnce).toBe(4);
    expect((await w.t.req('GET', '/api/ai-plans', {})).status).toBe(401);
  });

  it('lets the super admin edit a row, shows it everywhere, and resets it', async () => {
    await report(
      claude([claudeAcct('main', { planFacts: { type: 'max', tier: 'default_claude_max_20x' } })]),
    );
    expect((await capacity()).org).toEqual({ state: 'known', seats: 10, label: 'Claude' });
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
    expect((await capacity()).org).toMatchObject({ seats: 10 });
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
        'options',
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

describe('Change: the owner picks another plan', () => {
  it('replaces a detected plan, lists the rows to pick from, and writes an event', async () => {
    await report(
      claude([claudeAcct('main', { planFacts: { type: 'max', tier: 'default_claude_max_20x' } })]),
    );
    const c = await capacity();
    expect(c.accounts[0]).toMatchObject({
      planId: 'claude_max_20x',
      planSource: 'detected',
      agentsAtOnce: 10,
    });
    expect(c.accounts[0].options).toEqual([
      'claude_pro',
      'claude_max_5x',
      'claude_max_20x',
      'claude_team',
      'claude_enterprise',
    ]);
    const before = (await choiceEvents()).length;
    await choose({ scope: 'claude-code', account: 'main', planId: 'claude_pro' });
    const after = await capacity();
    expect(after.accounts[0]).toMatchObject({ planId: 'claude_pro', planSource: 'chosen', agentsAtOnce: 3 });
    expect(after.org).toMatchObject({ seats: 3 });
    const ev = await choiceEvents();
    expect(ev).toHaveLength(before + 1);
    expect(ev.at(-1)).toMatchObject({
      actor_kind: 'user',
      payload: { planId: 'claude_pro', changedBy: w.owner.id },
    });
    expect(ev.at(-1)?.payload.reason).toBeUndefined();
  });

  it('replaces a plan chosen earlier', async () => {
    await report(claude([claudeAcct('main', { source: 'token', email: undefined })]));
    await choose({ scope: 'claude-code', account: 'main', planId: 'claude_pro' });
    const before = (await choiceEvents()).length;
    await choose({ scope: 'claude-code', account: 'main', planId: 'claude_max_20x' });
    expect((await capacity()).accounts[0]).toMatchObject({
      planId: 'claude_max_20x',
      planLabel: 'Ultra (Max 20x)',
      planSource: 'chosen',
      agentsAtOnce: 10,
    });
    expect(await choiceEvents()).toHaveLength(before + 1);
  });
});

describe('a new sign-in or token asks for the plan again', () => {
  it('a changed sign-in in the integrations report clears the choice; an unchanged re-report keeps it', async () => {
    await report(claude([claudeAcct('main', { source: 'token', email: undefined })]));
    await integrationsReport(aiStatus());
    await choose({ scope: 'claude-code', account: 'main', planId: 'claude_pro' });
    const before = (await choiceEvents()).length;

    // reconnect or heartbeat: the same sign-in again
    await integrationsReport(aiStatus());
    await integrationsReport(aiStatus({ checkedAt: new Date(Date.now() + 1000).toISOString() }));
    expect((await capacity()).accounts[0]).toMatchObject({ planId: 'claude_pro', planSource: 'chosen' });
    expect(await choiceEvents()).toHaveLength(before);

    // a new token saved on the computer
    await integrationsReport(aiStatus({ savedAt: '2026-12-20T10:00:00.000Z' }));
    const c = await capacity();
    expect(c.org).toEqual({ state: 'unknown' });
    expect(c.accounts[0]).toMatchObject({ planId: null, planSource: null });
    expect(c.accounts[0].candidates).toContain('claude_pro');
    const ev = await choiceEvents();
    expect(ev).toHaveLength(before + 1);
    expect(ev.at(-1)).toMatchObject({
      actor_kind: 'system',
      payload: {
        planId: null,
        reason: 'new_sign_in',
        changedBy: w.owner.id,
        scope: 'claude-code',
        account: 'main',
      },
    });

    // nothing left to clear: another new sign-in writes nothing
    await integrationsReport(aiStatus({ savedAt: '2026-12-21T10:00:00.000Z' }));
    expect(await choiceEvents()).toHaveLength(before + 1);
  });

  it('a sign-in finished from the app clears a choice over a detected plan', async () => {
    await report(
      claude([claudeAcct('main', { planFacts: { type: 'max', tier: 'default_claude_max_20x' } })]),
    );
    await choose({ scope: 'claude-code', account: 'main', planId: 'claude_pro' });
    expect((await capacity()).accounts[0]).toMatchObject({ planSource: 'chosen' });
    const sid = randomUUID();
    const now = new Date();
    await q(
      `INSERT INTO integration_requests (id, workstation_id, user_id, kind, instance, op, method, state, created_at, updated_at, expires_at)
       VALUES ($1,$2,$3,'claude-code','','session','setup_token','awaiting_code',$4,$4,$5)`,
      [sid, w.workstationId, w.owner.id, now, new Date(now.getTime() + 600_000)],
    );
    await applyIntegrationSession(ctx(), w.workstationId, {
      sessionId: sid,
      kind: 'claude-code',
      instance: '',
      state: 'connected',
      status: aiStatus({ method: 'setup_token' }),
    });
    await ctx().notifier.flush();
    expect((await capacity()).accounts[0]).toMatchObject({
      planId: 'claude_max_20x',
      planSource: 'detected',
      agentsAtOnce: 10,
    });
    expect((await choiceEvents()).at(-1)).toMatchObject({
      actor_kind: 'user',
      payload: { planId: null, reason: 'new_sign_in', changedBy: w.owner.id },
    });
  });

  it('a token pasted on the app and accepted clears the choice', async () => {
    await report(claude([claudeAcct('main', { source: 'token', email: undefined })]));
    await choose({ scope: 'claude-code', account: 'main', planId: 'claude_team' });
    const cmdId = randomUUID();
    const now = new Date();
    await q(
      `INSERT INTO integration_requests (id, workstation_id, user_id, kind, instance, op, method, state, command_id, created_at, updated_at, expires_at)
       VALUES ($1,$2,$3,'claude-code','','connect','oauth_token','pending',$4,$5,$5,$6)`,
      [randomUUID(), w.workstationId, w.owner.id, cmdId, now, new Date(now.getTime() + 600_000)],
    );
    await applyIntegrationCommandResult(
      ctx(),
      w.workstationId,
      { id: cmdId, type: 'integration.connect', payload: {} },
      true,
      { status: aiStatus() },
      undefined,
    );
    await ctx().notifier.flush();
    expect((await capacity()).accounts[0]).toMatchObject({ planId: null });
    expect((await choiceEvents()).at(-1)?.payload).toMatchObject({ planId: null, reason: 'new_sign_in' });
  });

  it('a newly detected plan clears the choice; the same runtimes report again keeps it', async () => {
    await report(claude([claudeAcct('main', { planFacts: { type: 'pro' } })]));
    await choose({ scope: 'claude-code', account: 'main', planId: 'claude_team' });
    const before = (await choiceEvents()).length;
    await report(claude([claudeAcct('main', { planFacts: { type: 'pro' } })]));
    expect((await capacity()).accounts[0]).toMatchObject({ planId: 'claude_team', planSource: 'chosen' });
    expect(await choiceEvents()).toHaveLength(before);

    await report(claude([claudeAcct('main', { planFacts: { type: 'ultra' } })]));
    expect((await capacity()).accounts[0]).toMatchObject({
      planId: 'claude_max_20x',
      planSource: 'detected',
      agentsAtOnce: 10,
    });
    expect(await choiceEvents()).toHaveLength(before + 1);
  });
});

describe('the operator number for Ultra (Max 20x)', () => {
  it('an override stored before keeps winning over the new default, and can still be changed', async () => {
    // as stored by an earlier release
    await q(
      `INSERT INTO platform_settings (key, value, updated_at) VALUES ('ai_plan_capacity', '{"claude_max_20x": 5}'::jsonb, now())`,
    );
    await report(
      claude([claudeAcct('main', { planFacts: { type: 'max', tier: 'default_claude_max_20x' } })]),
    );
    expect((await capacity()).accounts[0]).toMatchObject({ planLabel: 'Ultra (Max 20x)', agentsAtOnce: 5 });
    const rows = await setCap('claude_max_20x', 7);
    expect(rows.find((x: any) => x.id === 'claude_max_20x')).toMatchObject({
      label: 'Ultra (Max 20x)',
      agentsAtOnce: 7,
      defaultAgentsAtOnce: 10,
      overridden: true,
    });
    expect((await capacity()).org).toMatchObject({ seats: 7 });
  });
});
