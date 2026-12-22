import { randomUUID } from 'node:crypto';
import {
  agentPlacementProblem,
  BUILTIN_ROLES,
  CEO_EFFECTIVE_PERMISSIONS,
  OFFICE_ONLY_CAPABILITY,
} from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { directCardProblemFor } from '../src/ceo/actions6.ts';
import { orderTurnProblem, resolveTurnModel } from '../src/chat/ceo-turns.ts';
import { assertRuntimeFitsRole, officeDefaultModel } from '../src/commands/agents.ts';
import { officeFromHello, syncWorkstationMode } from '../src/commands/workstations.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

let w: World;
beforeAll(async () => {
  w = await createWorld();
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

async function pairOffice(platform = 'win32-x64', name = 'Office PC') {
  const { t, owner } = w;
  const { code } = await ok<{ code: string }>(
    t.req('POST', '/api/workstations/pairing-codes', { cookie: owner.cookie }),
    201,
  );
  return ok<{ workstationId: string; runnerToken: string }>(
    t.req('POST', '/api/runner/pair', {
      body: {
        code,
        name,
        platform,
        hostname: `host-${name}`,
        runnerVersion: '0.0.0-test',
        mode: 'office',
        officeReason: 'no_admin',
      },
    }),
  );
}

const devopsOn = async (workstationId: string) =>
  Number(
    (
      await q(
        `SELECT count(*)::int AS n FROM agents WHERE workstation_id=$1 AND is_devops AND status='active'`,
        [workstationId],
      )
    )[0]?.n,
  );

describe('office-only workstations', () => {
  it('records the office mode at pairing from Windows and hires no DevOps engineer', async () => {
    const p = await pairOffice();
    const row = (await q('SELECT mode, office_reason FROM workstations WHERE id=$1', [p.workstationId]))[0];
    expect(row).toMatchObject({ mode: 'office', office_reason: 'no_admin' });
    expect(await devopsOn(p.workstationId)).toBe(0);
  });

  it('ignores office mode from a non-Windows runner', async () => {
    const p = await pairOffice('linux', 'Linux box');
    const row = (await q('SELECT mode FROM workstations WHERE id=$1', [p.workstationId]))[0];
    expect(row?.mode).toBe('full');
    expect(await devopsOn(p.workstationId)).toBe(1);
  });

  it('refuses a code role on an office workstation with the explanation', async () => {
    const { t, owner } = w;
    const p = await pairOffice('win32-x64', 'Office PC 2');
    const r = await t.req('POST', '/api/agents', {
      cookie: owner.cookie,
      body: { name: 'Bob', roleKey: 'builder', seniority: 'junior', workstationId: p.workstationId },
    });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('office_only_workstation');
    expect(r.body.error.message).toContain('Linux feature');
    const business = await t.req('POST', '/api/agents', {
      cookie: owner.cookie,
      body: {
        name: 'Fran',
        roleKey: 'front_desk',
        seniority: 'junior',
        workstationId: p.workstationId,
        runtime: 'claude-code',
        model: 'sonnet',
      },
    });
    expect(business.status).toBe(409);
    const hired = await t.req('POST', '/api/agents', {
      cookie: owner.cookie,
      body: {
        name: 'Dana',
        roleKey: 'front_desk',
        seniority: 'junior',
        workstationId: p.workstationId,
        runtime: 'direct-model',
        model: 'anthropic:claude-sonnet',
      },
    });
    expect(hired.status).toBe(201);
  });

  it("hires a business role with no runtime named on the PC key's first model, as a provider:model id", async () => {
    const { t, owner } = w;
    const p = await pairOffice('win32-x64', 'Office PC 3');
    const noKey = await t.req('POST', '/api/agents', {
      cookie: owner.cookie,
      body: { name: 'Nora', roleKey: 'front_desk', seniority: 'junior', workstationId: p.workstationId },
    });
    expect(noKey.status).toBe(400);
    expect(noKey.body.error.code).toBe('model_not_direct');
    expect(Number((await q('SELECT count(*)::int AS n FROM agents WHERE name=$1', ['Nora']))[0]?.n)).toBe(0);
    await q('UPDATE workstations SET runtimes=$2::jsonb WHERE id=$1', [
      p.workstationId,
      JSON.stringify([
        {
          id: 'direct-model',
          available: true,
          providers: [
            {
              id: 'openai',
              label: 'OpenAI',
              models: [{ id: 'gpt-5-mini', label: 'GPT-5 mini' }],
              problem: 'rejected',
            },
            { id: 'anthropic', label: 'Anthropic', models: [{ id: 'claude-haiku-5-5', label: 'Haiku' }] },
          ],
        },
      ]),
    ]);
    const hired = await t.req('POST', '/api/agents', {
      cookie: owner.cookie,
      body: { name: 'Olive', roleKey: 'front_desk', seniority: 'junior', workstationId: p.workstationId },
    });
    expect(hired.status).toBe(201);
    const row = (await q('SELECT runtime, model FROM agents WHERE name=$1', ['Olive']))[0];
    expect(row?.runtime).toBe('direct-model');
    expect(row?.model).toBe('anthropic:claude-haiku-5-5');
    const bare = await t.req('POST', '/api/agents', {
      cookie: owner.cookie,
      body: {
        name: 'Bea',
        roleKey: 'front_desk',
        seniority: 'junior',
        workstationId: p.workstationId,
        runtime: 'direct-model',
        model: 'claude-haiku-5-5',
      },
    });
    expect(bare.status).toBe(400);
    expect(bare.body.error.code).toBe('model_not_direct');
  });

  it('picks the office default model from the reported providers', () => {
    expect(officeDefaultModel(undefined)).toBeUndefined();
    expect(officeDefaultModel([{ id: 'direct-model', available: true, providers: [] }])).toBeUndefined();
    expect(
      officeDefaultModel([
        {
          id: 'direct-model',
          available: true,
          providers: [{ id: 'anthropic', label: 'A', models: [{ id: 'm1', label: 'M1' }] }],
        },
      ]),
    ).toBe('anthropic:m1');
  });

  it('still refuses the model-only runtime for a code role on a full workstation', async () => {
    const r = await w.t.req('POST', '/api/agents', {
      cookie: w.owner.cookie,
      body: {
        name: 'Cody',
        roleKey: 'builder',
        seniority: 'junior',
        workstationId: w.workstationId,
        runtime: 'direct-model',
        model: 'anthropic:claude-sonnet',
      },
    });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('runtime_not_for_agents');
  });

  it('follows the hello: office-only makes it office, its absence makes it full and hires DevOps', async () => {
    const { t } = w;
    const p = await pairOffice('win32-x64', 'Office PC 3');
    const r = await FakeRunner.connect(w.baseUrl, p.runnerToken);
    r.hello({ capabilities: [OFFICE_ONLY_CAPABILITY], platform: 'win32-x64' });
    await r.waitFor('welcome');
    expect((await q('SELECT mode FROM workstations WHERE id=$1', [p.workstationId]))[0]?.mode).toBe('office');
    r.close();
    // setup was rerun with the Linux feature: the hello no longer says office-only
    expect(await syncWorkstationMode(t.app.ctx, p.workstationId, false)).toBe('full');
    expect(
      (await q('SELECT mode, office_reason FROM workstations WHERE id=$1', [p.workstationId]))[0],
    ).toMatchObject({ mode: 'full', office_reason: null });
    expect(await devopsOn(p.workstationId)).toBe(1);
    expect(await syncWorkstationMode(t.app.ctx, p.workstationId, true)).toBe('office');
  });

  it('ignores office-only in the hello of a runner that is not on Windows', async () => {
    expect(officeFromHello({ capabilities: [OFFICE_ONLY_CAPABILITY], platform: 'linux' })).toBe(false);
    expect(officeFromHello({ capabilities: [OFFICE_ONLY_CAPABILITY], platform: 'darwin' })).toBe(false);
    expect(officeFromHello({ capabilities: [OFFICE_ONLY_CAPABILITY], platform: 'win32-arm64' })).toBe(true);
    expect(officeFromHello({ capabilities: [], platform: 'win32-x64' })).toBe(false);
    const r = await FakeRunner.connect(w.baseUrl, w.runnerToken);
    r.hello({ capabilities: [OFFICE_ONLY_CAPABILITY] });
    await r.waitFor('welcome');
    expect((await q('SELECT mode FROM workstations WHERE id=$1', [w.workstationId]))[0]?.mode).toBe('full');
    r.close();
  });

  it('never clones a repository onto an office workstation, and refuses one when only office PCs serve the project', async () => {
    const { t } = w;
    // the owner has a full workstation too: the repository is added, but no clone is queued for the office PC
    const office = await pairOffice('win32-x64', 'Office PC 4');
    const added = await t.req('POST', `/api/projects/${w.projectId}/repos`, {
      cookie: w.owner.cookie,
      body: { name: 'second', remoteUrl: 'https://github.com/example/second.git' },
    });
    expect(added.status).toBe(201);
    const clones = async (id: string) =>
      Number(
        (
          await q(
            `SELECT count(*)::int AS n FROM runner_commands WHERE workstation_id=$1 AND type='repo.clone'`,
            [id],
          )
        )[0]?.n,
      );
    expect(await clones(office.workstationId)).toBe(0);
    expect(await clones(w.workstationId)).toBeGreaterThan(0);

    // a user whose only computer is office only: adding a repository explains what is needed instead
    const solo = await t.userSession(`office-${randomUUID()}@example.test`);
    const proj = await ok<any>(
      t.req('POST', '/api/projects', { cookie: solo.cookie, body: { key: 'OFX', name: 'Office only' } }),
      201,
    );
    const { code } = await ok<{ code: string }>(
      t.req('POST', '/api/workstations/pairing-codes', { cookie: solo.cookie }),
      201,
    );
    await ok(
      t.req('POST', '/api/runner/pair', {
        body: {
          code,
          name: 'Solo office',
          platform: 'win32-x64',
          hostname: 'solo-office',
          runnerVersion: '0.0.0-test',
          mode: 'office',
          officeReason: 'virtualization_off',
        },
      }),
    );
    const refused = await t.req('POST', `/api/projects/${proj.project.id}/repos`, {
      cookie: solo.cookie,
      body: { name: 'code', remoteUrl: 'https://github.com/example/code.git' },
    });
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('office_only_workstation');
    expect(refused.body.error.message).toContain('Linux feature');
    expect(await q('SELECT 1 FROM project_repos WHERE project_id=$1', [proj.project.id])).toHaveLength(0);
  });
});

describe('the CEO running a card on the model-only runtime', () => {
  const prepare = { kind: 'agent', worktree: 'none', environment: 'none', requiredCapabilities: [] };
  const build = { kind: 'agent', worktree: 'card', environment: 'project', requiredCapabilities: [] };

  it('allows office work by business agents only', () => {
    expect(directCardProblemFor(prepare, [{ name: 'Fran', roleKey: 'front_desk' }])).toBeNull();
  });

  it('refuses a code stage, a card nobody works yet, a code role and DevOps', () => {
    expect(directCardProblemFor(build, [{ name: 'Fran', roleKey: 'front_desk' }])).toContain(
      'cannot work cards',
    );
    expect(directCardProblemFor(undefined, [])).toContain('cannot work cards');
    expect(directCardProblemFor(prepare, [])).toContain('no business agent');
    expect(directCardProblemFor(prepare, [{ name: 'Bob', roleKey: 'builder' }])).toContain('Bob is not');
    expect(directCardProblemFor(prepare, [{ name: 'Dev', roleKey: 'front_desk', isDevops: true }])).toContain(
      'Dev is not',
    );
  });
});

describe('the CEO and the other roles on every runtime and Claude Code backend (the shared rule)', () => {
  const RUNTIMES = ['claude-code', 'opencode', 'gemini', 'codex', 'mock'];
  const MODELS = ['sonnet', 'gateway:qwen3-coder', 'bedrock:us.anthropic.claude', 'vertex:claude-x@1'];
  const ROLES = BUILTIN_ROLES.map((r) => ({
    roleKey: r.key,
    isDevops: r.key === 'devops',
    permissions: r.key === 'ceo' ? { ...r.permissions, ...CEO_EFFECTIVE_PERMISSIONS } : r.permissions,
  }));

  it('hires and moves an agent where the shared rule allows it, for every role x runtime x backend', () => {
    for (const role of ROLES)
      for (const runtime of RUNTIMES)
        for (const model of runtime === 'claude-code' ? MODELS : [undefined]) {
          const shared = agentPlacementProblem(runtime, model, role);
          const call = () => assertRuntimeFitsRole(runtime, { ...role, ...(model ? { model } : {}) });
          if (shared === null) expect(call, `${role.roleKey} on ${runtime} ${model ?? ''}`).not.toThrow();
          else expect(call, `${role.roleKey} on ${runtime} ${model ?? ''}`).toThrow(shared);
        }
  });

  it('lets the CEO be hired on opencode, the Gemini CLI and Claude Code on every backend', () => {
    for (const runtime of ['opencode', 'gemini', 'claude-code'])
      expect(() => assertRuntimeFitsRole(runtime, { roleKey: 'ceo' })).not.toThrow();
    for (const model of MODELS)
      expect(() => assertRuntimeFitsRole('claude-code', { roleKey: 'ceo', model })).not.toThrow();
  });

  it("takes the CEO chat's model on opencode, a direct model and a gateway model", () => {
    const agent = { id: 'a', runtime: 'claude-code', model: 'sonnet', effort: 'medium' };
    const chat = { model: 'sonnet', effort: 'medium' };
    for (const choice of [
      { runtime: 'direct-model', model: 'openai:gpt-5' },
      { runtime: 'claude-code', model: 'gateway:qwen3-coder' },
      { runtime: 'claude-code', model: 'bedrock:us.anthropic.claude' },
    ])
      expect(resolveTurnModel(agent, {}, chat, choice)?.source, choice.model).toBe('message');
    const onOpencode = { id: 'a', runtime: 'opencode', model: 'ollama/qwen3', effort: 'medium' };
    expect(resolveTurnModel(onOpencode, {}, { model: 'ollama/qwen3', effort: 'medium' })?.source).toBe(
      'default',
    );
  });

  it('refuses an order turn off Claude Code on a Claude model, naming the guarantee; an owner turn always starts', () => {
    expect(orderTurnProblem('order', { runtime: 'claude-code', model: 'sonnet' })).toBeNull();
    expect(orderTurnProblem('order', { runtime: 'mock', model: 'mock' })).toBeNull();
    for (const model of [
      { runtime: 'opencode', model: 'ollama/qwen3' },
      { runtime: 'direct-model', model: 'openai:gpt-5' },
      { runtime: 'claude-code', model: 'gateway:qwen3-coder' },
    ]) {
      expect(orderTurnProblem('order', model), model.model).toContain('the full-power profile');
      expect(orderTurnProblem('order', model)).toContain('is not available');
      expect(orderTurnProblem('owner', model)).toBeNull();
    }
  });
});
