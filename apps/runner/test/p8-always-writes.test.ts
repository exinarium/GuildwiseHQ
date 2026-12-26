import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { BUILTIN_ROLES, uuidv7 } from '@aom/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { probeDevopsBox, probeHarnessSandbox } from '../src/adapters/harness-session.ts';
import type { ShiftStartInput } from '../src/adapters/types.ts';
import { probeBwrap } from '../src/box/bwrap.ts';
import { FileAuthority } from '../src/policy/authority.ts';
import { approve, defaultCliDeps, devopsRevoke, writeFoldersRemove } from '../src/policy/cli.ts';
import { type HeldRecord, HeldStore, heldVersion } from '../src/policy/held.ts';
import { PolicyStore } from '../src/policy/store.ts';
import { applyChange, type WindowContext } from '../src/window/api.ts';
import { binHome, homeTemp } from './bin-home.ts';
import { type Harness, startHarness } from './harness.ts';
import { tmp } from './helpers.ts';
import { type Ctl, ScriptedAdapter } from './scripted-adapter.ts';
import { makeDevopsStart } from './vault-fixtures.ts';

/**
 * p8 (DESIGN "Decision"): "Yes, and always for these folders" on a held DevOps item that names write folders (p3 card 8).
 * A LOCAL yes stores them for the item's organization and DevOps engineer; every later shift, inner and outer box, gets
 * them as `alwaysWriteFolders` (re-checked against the ceiling) with no new question. Regression for 6baaaf5e, where the
 * next shift's first write failed with "No such file or directory" and asked again.
 */

/**
 * These tests play the workstation owner: the local approval settings refuse writes from an agent session, so a run started
 * from inside one (its AOM_SHIFT_TOKEN / AOM_SHIFT_ID inherited) must not leak them in. Restored after each test.
 */
const SHIFT_VARS = ['AOM_SHIFT_TOKEN', 'AOM_SHIFT_ID'] as const;
const savedShiftEnv = new Map<string, string | undefined>();
beforeEach(() => {
  for (const k of SHIFT_VARS) {
    savedShiftEnv.set(k, process.env[k]);
    delete process.env[k];
  }
});

let h: Harness | undefined;
afterEach(async () => {
  await h?.stop();
  h = undefined;
  for (const k of SHIFT_VARS) {
    const v = savedShiftEnv.get(k);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const ORG = '0190a000-0000-7000-8000-000000000001';
const ORG_B = '0190a000-0000-7000-8000-000000000002';
/**
 * Outside every temp root: each box has its own tmpfs at /tmp and the guard treats /tmp as the session's own, so a folder
 * there would hide the write to the real disk. Under the test root of tmp-root.ts (0700 parent, owner pid file, removed after the file,
 * swept after a killed run). Mode 0755: not an access need (the parent is 0700, the box runs as the same uid and the
 * runner only refuses folders writable by others); `p8-home-` is the home the real box sees, kept shaped like a real home
 * as before.
 */
function nonTmp(prefix: string): string {
  const d = realpathSync(homeTemp(prefix));
  chmodSync(d, 0o755);
  return d;
}

class BoxScripted extends ScriptedAdapter {
  boxMissing(): string | null {
    return null;
  }
}

const doneReport = (ctl: Ctl) =>
  ctl.post('/v1/report', {
    report: {
      kind: 'outcome',
      outcomeId: 'devops_done',
      note: 'done',
      data: { summary: 'done', commands: [] },
    },
  });

/** A runner with the real local authority; its first (inner box) session asks to leave with `--write <folder>`. */
async function runner(writes: (root: string) => string[], over: Record<string, unknown> = {}) {
  const root = nonTmp('p8-root-');
  const dir = tmp('aom-p8-policy-');
  const store = new PolicyStore(dir);
  store.write({
    ...store.get(),
    setupDone: true,
    ceiling: { docker: false, mountRoots: [root], containerEgress: false },
    ...over,
  });
  let calls = 0;
  const adapter = new BoxScripted(async (_input: ShiftStartInput, ctl: Ctl) => {
    calls++;
    if (calls === 1) {
      const ask = await ctl.post('/v1/rpc', {
        method: 'devops.outside',
        params: { needs: 'write the site', why: 'deploy', writes: writes(root) },
      });
      if (ask.json.ok) {
        await new Promise<void>((r) => ctl.signal.addEventListener('abort', () => r()));
        return;
      }
    }
    await doneReport(ctl);
  });
  h = await startHarness(
    {},
    {
      authority: new FileAuthority(store),
      policyDir: dir,
      approvalsPollMs: 50,
      adapters: new Map([['mock', adapter]]),
    },
  );
  const agentId = uuidv7();
  store.update((p) => ({ ...p, devops: { ...p.devops, agents: { [ORG]: agentId } } }));
  const msg = { ...makeDevopsStart({ summary: 'deploy the site', agentId }), orgId: ORG } as Record<
    string,
    any
  >;
  return { root, dir, store, adapter, harness: h, msg, agentId };
}
type Env = Awaited<ReturnType<typeof runner>>;

const heldTask = async (env: Env) => {
  const m = await env.harness.server.waitFor('approvals.held', (x) =>
    x.items.some((i) => i.kind === 'devops.task'),
  );
  const id = m.items.find((i) => i.kind === 'devops.task')?.id as string;
  return new HeldStore(env.dir).get(id) as HeldRecord;
};
const cli = (env: { dir: string }) => ({
  ...defaultCliDeps(env.dir),
  ask: async () => 'yes',
  out: () => undefined,
});
const ended = (env: Env, shiftId: string) =>
  env.harness.server.waitFor('shift.ended', (m) => m.shiftId === shiftId, 60_000);
const heldIds = (env: Env) =>
  new Set(
    env.harness.server
      .of('approvals.held')
      .flatMap((m) => m.items)
      .filter((i) => i.kind === 'devops.task')
      .map((i) => i.id),
  );
const rememberedOf = (env: Env, org = ORG, agent = env.agentId): string[] =>
  (env.harness.runner as unknown as { rememberedWrites(o: string, a: string): string[] }).rememberedWrites(
    org,
    agent,
  );

/** R1's flow: the hold names the folder, the real CLI approves with "always", then a NEW request starts. */
async function alwaysThenNewRequest() {
  const env = await runner((root) => [join(root, 'always')]);
  const folder = join(env.root, 'always');
  env.harness.server.send('shift.start', env.msg);
  const rec = await heldTask(env);
  expect(rec.replay.writes).toEqual([folder]);
  await approve(cli(env), rec.id, { alwaysWrites: true });
  await ended(env, env.msg.shiftId);
  expect(env.adapter.inputs[1]?.onceWriteFolders).toEqual([folder]);
  expect(env.store.get().devops.writeFolders?.[ORG]).toEqual({ agentId: env.agentId, folders: [folder] });
  await env.harness.runner.supervisor.whenSettled(env.msg.shiftId);
  const before = heldIds(env);
  // a NEW request (different job, empty allowedPaths): the inner box, no question
  const next = {
    ...makeDevopsStart({ summary: 'write two.txt', agentId: env.agentId }),
    orgId: ORG,
  } as Record<string, any>;
  expect(next.devops.access.allowedPaths).toEqual([]);
  env.harness.server.send('shift.start', next);
  await ended(env, next.shiftId);
  return { env, folder, before, next };
}

describe('p8 R1: Always, then a new shift binds the remembered folder (real runner and supervisor)', () => {
  it('inner box: the new request gets the folder in alwaysWriteFolders and asks nothing; the outer box gets it too', async () => {
    const { env, folder, before } = await alwaysThenNewRequest();
    const inner = env.adapter.inputs[2];
    expect(inner?.devopsBox).toBe(true);
    expect(inner?.alwaysWriteFolders).toEqual([folder]);
    expect(inner?.ceilingRoots).toEqual([env.root]);
    expect(heldIds(env)).toEqual(before);
    expect(new HeldStore(env.dir).list().filter((r) => r.state === 'held')).toEqual([]);

    // the outer box: the approved job again (R2 replay, outside without a question) opens it as Always, not once
    await env.harness.runner.supervisor.whenSettled(env.adapter.inputs[2]?.shiftId as string);
    const again: Record<string, any> = { ...env.msg, shiftId: uuidv7(), claimId: uuidv7() };
    again.brief = { ...env.msg.brief, shift: { ...env.msg.brief.shift, id: again.shiftId } };
    env.harness.server.send('shift.start', again);
    await ended(env, again.shiftId);
    const outer = env.adapter.inputs[3];
    expect(outer?.devopsBox).toBeUndefined();
    expect(outer?.onceWriteFolders).toBeUndefined();
    expect(outer?.alwaysWriteFolders).toEqual([folder]);
    expect(heldIds(env)).toEqual(before);
  }, 120_000);
});

// ---------------------------------------------------------------- R1b: the real bubblewrap box

const bwrapOk =
  process.platform === 'linux' && probeBwrap().ok && probeHarnessSandbox().ok && probeDevopsBox().ok;

/** The real ClaudeCodeAdapter's inner box with exactly the folders and ceiling the supervisor handed over. */
async function realInnerBox(given: ShiftStartInput, script: (out: string) => string) {
  const { ClaudeCodeAdapter } = await import('../src/adapters/claude-code.ts');
  const { ClaudeRuntimeConfigSchema } = await import('../src/config.ts');
  const { runnerPaths } = await import('../src/paths.ts');
  const { ensureSandbox } = await import('../src/sandbox/sandbox.ts');
  const home = nonTmp('p8-home-');
  const policy = join(home, '.config', 'aom-runner');
  mkdirSync(policy, { recursive: true });
  mkdirSync(join(home, '.ssh'), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, '.gitconfig'), '[user]\n\tname = t\n');
  const paths = runnerPaths(join(home, '.aom-runner'));
  const sb = await ensureSandbox(paths, '019e3f6a-7b1c-7a2d-8c3e-0123456789a1', 'Forge');
  const requestId = '019e3f6a-7b1c-7a2d-8c3e-0123456789b2';
  const cwd = join(sb.root, 'devops', requestId);
  mkdirSync(cwd, { recursive: true });
  const out = join(cwd, 'out.txt');
  const bin = join(binHome(), 'claude');
  writeFileSync(bin, `#!/bin/bash\n${script(out)}\nsleep 1\nexit 0\n`, { mode: 0o755 });
  const saved = process.env.AOM_RUNNER_POLICY_DIR;
  process.env.AOM_RUNNER_POLICY_DIR = policy;
  process.env.AOM_CLAUDE_SMOKE = '1';
  try {
    const adapter = new ClaudeCodeAdapter(
      ClaudeRuntimeConfigSchema.parse({
        bin,
        sandbox: 'required',
        authMode: 'api_key',
        apiKey: 'sk-ant-test-key',
      }),
      paths,
      { home } as never,
    );
    const s = await adapter.start({
      shiftId: '019e3f6a-7b1c-7a2d-8c3e-0123456789c3',
      prompt: 'go',
      instructionsMarkdown: 'BASE',
      kind: 'devops',
      cwd,
      sandbox: sb,
      agent: {
        agentId: 'a',
        name: 'Forge',
        roleKey: 'devops',
        seniority: 'senior',
        runtime: 'claude-code',
        model: 'claude-opus-5-5',
        skills: [],
        permissions: BUILTIN_ROLES.find((r) => r.key === 'devops')?.permissions,
        isDevops: true,
      },
      env: { PATH: '/usr/bin:/bin' },
      addDirs: [],
      readDirs: [],
      maxShiftMinutes: 5,
      boxRequestId: requestId,
      devopsBox: true,
      ...(given.alwaysWriteFolders ? { alwaysWriteFolders: given.alwaysWriteFolders } : {}),
      ceilingRoots: given.ceilingRoots ?? [],
    } as never);
    for await (const _e of s.events()) {
      // drain
    }
  } finally {
    delete process.env.AOM_CLAUDE_SMOKE;
    if (saved === undefined) delete process.env.AOM_RUNNER_POLICY_DIR;
    else process.env.AOM_RUNNER_POLICY_DIR = saved;
  }
  return existsSync(out) ? readFileSync(out, 'utf8') : '';
}

describe.skipIf(!bwrapOk)('p8 R1b: the remembered folder in the real inner box', () => {
  it('the folder list from the runner (rememberedWrites, via the supervisor) is bound and the write lands on the host', async () => {
    const { env, folder } = await alwaysThenNewRequest();
    const inner = env.adapter.inputs[2] as ShiftStartInput;
    expect(rememberedOf(env)).toEqual([folder]);
    const out = await realInnerBox(
      inner,
      (o) =>
        `printf two > ${folder}/two.txt && echo TWO-RC0 >> ${o}; printf x > ${env.root}/other.txt 2>/dev/null && echo OTHER-WROTE >> ${o}`,
    );
    expect(out).toContain('TWO-RC0');
    expect(out).not.toContain('OTHER-WROTE');
    expect(readFileSync(join(folder, 'two.txt'), 'utf8')).toBe('two');
    expect(existsSync(join(env.root, 'other.txt'))).toBe(false);
  }, 180_000);
});

// ---------------------------------------------------------------- R2: who can add, and when

describe('p8 R2: only a local yes on the shown version adds folders', () => {
  it('a passkey decision stores nothing (and opens nothing)', async () => {
    const env = await runner((root) => [join(root, 'always')]);
    env.harness.server.send('shift.start', env.msg);
    const rec = await heldTask(env);
    new HeldStore(env.dir).decide(rec.id, 'approved', 'passkey');
    await ended(env, env.msg.shiftId);
    expect(env.adapter.inputs[1]?.onceWriteFolders).toBeUndefined();
    expect(env.store.get().devops.writeFolders).toBeUndefined();
    expect(rememberedOf(env)).toEqual([]);
  }, 90_000);

  it('under devopsRequests auto nothing is held and nothing is stored', async () => {
    const env = await runner((root) => [join(root, 'always')], { devopsRequests: 'auto' });
    env.harness.server.send('shift.start', env.msg);
    await ended(env, env.msg.shiftId);
    expect(new HeldStore(env.dir).list()).toEqual([]);
    expect(env.store.get().devops.writeFolders).toBeUndefined();
  }, 90_000);

  it('--always-writes on an item without write folders errors and approves nothing', async () => {
    const env = await runner(() => []);
    env.harness.server.send('shift.start', env.msg);
    const rec = await heldTask(env);
    await expect(approve(cli(env), rec.id, { alwaysWrites: true })).rejects.toThrow(
      /names folders to write in/,
    );
    expect(new HeldStore(env.dir).get(rec.id)?.state).toBe('held');
    expect(env.store.get().devops.writeFolders).toBeUndefined();
  }, 90_000);

  it('a version that changed after it was printed stores nothing (S1)', async () => {
    const env = await runner((root) => [join(root, 'always')]);
    env.harness.server.send('shift.start', env.msg);
    const rec = await heldTask(env);
    const held = new HeldStore(env.dir);
    const deps = {
      ...cli(env),
      ask: async () => {
        // a newer shift of the request replaced the item while the owner read it
        held.update(rec.id, (r) => {
          const next = { ...r, replay: { ...r.replay, writes: [join(env.root, 'other')] } };
          return { ...next, version: heldVersion(next) };
        });
        return 'yes';
      },
    };
    await expect(approve(deps, rec.id, { alwaysWrites: true })).rejects.toThrow(
      /changed after it was printed/,
    );
    expect(env.store.get().devops.writeFolders).toBeUndefined();
  }, 90_000);

  it('a full list (8) refuses before anything is approved and keeps every folder', async () => {
    const env = await runner((root) => [join(root, 'ninth')]);
    const eight = Array.from({ length: 8 }, (_, i) => join(env.root, `f${i}`));
    env.store.update((p) => ({
      ...p,
      devops: { ...p.devops, writeFolders: { [ORG]: { agentId: env.agentId, folders: eight } } },
    }));
    env.harness.server.send('shift.start', env.msg);
    const rec = await heldTask(env);
    await expect(approve(cli(env), rec.id, { alwaysWrites: true })).rejects.toThrow(/at most 8/);
    expect(new HeldStore(env.dir).get(rec.id)?.state).toBe('held');
    expect(env.store.get().devops.writeFolders?.[ORG]?.folders).toEqual(eight);
  }, 90_000);
});

// ---------------------------------------------------------------- R3: scope and re-checks at every use

describe('p8 R3: scoped per organization and engineer, re-checked at every shift', () => {
  it('ceiling, Remove, another organization, another engineer and revoke', async () => {
    const env = await runner(() => []);
    const a = join(env.root, 'a');
    const b = join(env.root, 'b');
    const outside = join(nonTmp('p8-elsewhere-'), 'x');
    env.store.update((p) => ({
      ...p,
      devops: { ...p.devops, writeFolders: { [ORG]: { agentId: env.agentId, folders: [a, b, outside] } } },
    }));
    // outside the current ceiling: never bound
    expect(rememberedOf(env)).toEqual([a, b]);
    // org B (even with the same engineer granted there) gets none of org A's folders
    env.store.update((p) => ({
      ...p,
      devops: { ...p.devops, agents: { ...p.devops.agents, [ORG_B]: env.agentId } },
    }));
    expect(rememberedOf(env, ORG_B)).toEqual([]);
    // another engineer of org A gets none
    expect(rememberedOf(env, ORG, uuidv7())).toEqual([]);
    // Remove (terminal): gone at the next shift
    writeFoldersRemove(cli(env), ORG, b);
    expect(rememberedOf(env)).toEqual([a]);
    // the ceiling root removed: nothing
    env.store.update((p) => ({ ...p, ceiling: { ...p.ceiling, mountRoots: [] } }));
    expect(rememberedOf(env)).toEqual([]);
    env.store.update((p) => ({ ...p, ceiling: { ...p.ceiling, mountRoots: [env.root] } }));
    expect(rememberedOf(env)).toEqual([a]);
    // the grant moved to another engineer: unused
    env.store.update((p) => ({
      ...p,
      devops: { ...p.devops, agents: { ...p.devops.agents, [ORG]: uuidv7() } },
    }));
    expect(rememberedOf(env)).toEqual([]);
    // revoke drops the organization's entry
    devopsRevoke(cli(env), ORG);
    expect(env.store.get().devops.writeFolders?.[ORG]).toBeUndefined();
  }, 60_000);

  it('a folder in a write deny list is refused when it would be stored (check only, nothing is written)', async () => {
    const { checkWriteFolders } = await import('../src/policy/write-folders.ts');
    const { DEFAULT_POLICY } = await import('../src/policy/schema.ts');
    // a ceiling root that holds a denied folder of the account home (~/.local/share), and a plain one
    const local = join(userInfo().homedir, '.local');
    if (!existsSync(local)) return;
    const plain = nonTmp('p8-deny-');
    const policy = {
      ...DEFAULT_POLICY,
      ceiling: { ...DEFAULT_POLICY.ceiling, mountRoots: [realpathSync(local), plain] },
    };
    const nl = {
      home: '/nonexistent/home',
      policyRoot: '/nonexistent/p',
      runnerRoot: '/nonexistent/r',
      worktrees: '/nonexistent/w',
    };
    const denied = join(realpathSync(local), 'share', 'p8-never');
    const r = checkWriteFolders([denied, join(plain, 'ok')], policy, nl);
    expect(r.ok).toEqual([join(plain, 'ok')]);
    expect(r.refused.map((x) => x.path)).toEqual([denied]);
    expect(r.refused[0]?.reason).toContain('never opened for writing');
  });
});

// ---------------------------------------------------------------- R4: the page

function pageEnv() {
  const root = nonTmp('p8-page-root-');
  const dir = tmp('aom-p8-page-');
  const store = new PolicyStore(dir);
  const agentId = uuidv7();
  store.write({
    ...store.get(),
    setupDone: true,
    ceiling: { docker: false, mountRoots: [root], containerEgress: false },
    devops: { agents: { [ORG]: agentId } },
  });
  const held = new HeldStore(dir);
  const quiet = { info: () => {}, warn: () => {}, error: () => {} };
  const ctx = {
    deps: {
      policy: store,
      held,
      decide: (id: string, s: 'approved' | 'denied', x: object, v?: string) =>
        held.decide(id, s, 'local', x, v),
      log: quiet,
      offers: () => ({
        orgs: [{ orgId: ORG, orgName: 'Acme', role: 'Owner', devopsAgentId: agentId }],
        repos: [],
      }),
    },
    dir,
    cli: 'guildwise-runner',
    port: 1,
    instanceName: 'prod',
    now: Date.now,
  } as unknown as WindowContext;
  const item = (writes?: string[]): HeldRecord => {
    const base = {
      id: Math.random().toString(36).slice(2, 12).padEnd(10, 'a'),
      kind: 'devops.task',
      pairing: join(dir, 'pairing'),
      summary: 's',
      detail: 'd',
      commandHash: 'a'.repeat(64),
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      replay: {
        type: 'shift.start',
        body: { orgId: ORG, agent: { agentId } },
        ...(writes ? { writes } : {}),
      },
      state: 'held' as const,
    };
    const r = { ...base, version: heldVersion(base) } as HeldRecord;
    held.put(r);
    return r;
  };
  return { root, dir, store, held, ctx, item, agentId };
}

describe('p8 R4: Approvals on this computer', () => {
  it('held.approve with alwaysWrites stores the folders after the version check; an item without writes is refused', async () => {
    const e = pageEnv();
    const plain = e.item();
    expect(
      (
        await applyChange(e.ctx, 'dev', {
          action: 'held.approve',
          id: plain.id,
          version: plain.version,
          alwaysWrites: true,
        })
      ).status,
    ).toBe(400);
    const w = e.item([join(e.root, 'site')]);
    const stale = await applyChange(e.ctx, 'dev', {
      action: 'held.approve',
      id: w.id,
      version: 'b'.repeat(64),
      alwaysWrites: true,
    });
    expect(stale.status).toBe(409);
    expect(e.store.get().devops.writeFolders).toBeUndefined();
    const ok = await applyChange(e.ctx, 'dev', {
      action: 'held.approve',
      id: w.id,
      version: w.version,
      alwaysWrites: true,
    });
    expect(ok.status).toBe(200);
    expect(e.store.get().devops.writeFolders?.[ORG]).toEqual({
      agentId: e.agentId,
      folders: [join(e.root, 'site')],
    });
  });

  it('review S: "always" on a hold of an engineer no longer granted saves nothing, keeps the current engineer\'s folders and says why (page and CLI)', async () => {
    const e = pageEnv();
    const now = uuidv7();
    const theirs = join(e.root, 'current');
    // the grant moved to another engineer after the hold, who has folders of their own
    e.store.update((p) => ({
      ...p,
      devops: { agents: { [ORG]: now }, writeFolders: { [ORG]: { agentId: now, folders: [theirs] } } },
    }));
    const viaPage = e.item([join(e.root, 'old')]);
    const res = await applyChange(e.ctx, 'dev', {
      action: 'held.approve',
      id: viaPage.id,
      version: viaPage.version,
      alwaysWrites: true,
    });
    expect(res.status).toBe(200);
    expect(String(res.body.notRemembered)).toContain('not the one granted');
    expect(e.held.get(viaPage.id)?.state).toBe('approved');
    const viaCli = e.item([join(e.root, 'old2')]);
    const lines: string[] = [];
    await approve(
      {
        ...defaultCliDeps(e.dir),
        store: e.store,
        held: e.held,
        ask: async () => 'yes',
        out: (l) => lines.push(l),
      },
      viaCli.id,
      { alwaysWrites: true },
    );
    expect(lines.join('\n')).toContain('not the one granted');
    expect(lines.join('\n')).toContain('for this request only');
    expect(e.held.get(viaCli.id)?.state).toBe('approved');
    expect(e.store.get().devops.writeFolders?.[ORG]).toEqual({ agentId: now, folders: [theirs] });
  });

  it('writeFolder.remove is remove only: an unknown org or path is refused, no add action exists', async () => {
    const e = pageEnv();
    const f = join(e.root, 'site');
    e.store.update((p) => ({
      ...p,
      devops: { ...p.devops, writeFolders: { [ORG]: { agentId: e.agentId, folders: [f] } } },
    }));
    expect(
      (await applyChange(e.ctx, 'dev', { action: 'writeFolder.remove', orgId: ORG_B, path: f })).status,
    ).toBe(404);
    expect(
      (await applyChange(e.ctx, 'dev', { action: 'writeFolder.remove', orgId: ORG, path: `${f}x` })).status,
    ).toBe(404);
    expect(
      (await applyChange(e.ctx, 'dev', { action: 'writeFolder.remove', orgId: 'nope', path: f })).status,
    ).toBe(403);
    expect((await applyChange(e.ctx, 'dev', { action: 'writeFolder.add', orgId: ORG, path: f })).status).toBe(
      403,
    );
    expect(
      (await applyChange(e.ctx, 'dev', { action: 'writeFolder.remove', orgId: ORG, path: f, add: true }))
        .status,
    ).toBe(403);
    expect(
      (await applyChange(e.ctx, 'dev', { action: 'writeFolder.remove', orgId: ORG, path: f })).status,
    ).toBe(200);
    expect(e.store.get().devops.writeFolders?.[ORG]).toBeUndefined();
  });

  it('the page shows the second button only with writes, and the list as text with Remove and no add', () => {
    const js = readFileSync(join(import.meta.dirname, '..', 'src', 'window', 'static', 'window.js'), 'utf8');
    type N = { tag: string; kids: N[]; text?: string; attrs: Record<string, string> };
    const el = (tag: string): N & Record<string, unknown> => {
      const n: any = { tag, kids: [], attrs: {} };
      n.appendChild = (k: N) => (n.kids.push(k), k);
      n.append = (...ks: N[]) => n.kids.push(...ks.filter(Boolean));
      n.replaceChildren = (...ks: N[]) => (n.kids = ks);
      n.setAttribute = (k: string, v: string) => (n.attrs[k] = v);
      n.addEventListener = () => {};
      Object.defineProperty(n, 'textContent', {
        get: () => n.kids.map((k: any) => k.textContent ?? '').join(''),
        set: (v: string) => (n.kids = [{ textContent: String(v), kids: [] }]),
      });
      Object.defineProperty(n, 'innerHTML', {
        set: () => {
          throw new Error('innerHTML used');
        },
      });
      return n;
    };
    const sandbox: Record<string, any> = {
      document: {
        createElement: el,
        createTextNode: (s: string) => ({ textContent: s, kids: [] }),
        getElementById: () => null,
      },
    };
    sandbox.self = sandbox;
    runInNewContext(js, sandbox);
    const EVIL = '/srv/<img src=x onerror=alert(1)>';
    const state = (writes?: string[]) => ({
      header: { instance: 'prod', serverHost: 'x' },
      status: { version: '1', servers: [], shifts: [], setupDone: true, connected: true },
      waiting: [
        {
          id: 'abc123def0',
          kind: 'devops.task',
          what: 'A DevOps helper task',
          summary: 's',
          detail: 'd',
          createdAt: '2026-11-30T10:00:00Z',
          expiresAt: '2026-12-01T10:00:00Z',
          canPin: false,
          ...(writes ? { writes } : {}),
          command: 'guildwise-runner approve abc123def0',
        },
      ],
      allows: {
        devops: [],
        devopsRequests: 'ask',
        writeFolders: [{ orgId: ORG, orgName: 'Acme', agentId: 'a', inUse: true, folders: [EVIL] }],
        writeFoldersCommand: 'guildwise-runner devops write-folders list',
        repos: [],
        deploy: { mode: 'ask', pinCommit: false, pins: 0 },
        formatterPins: [],
        passkeys: { trusted: [], offered: [] },
        readOnly: [],
      },
    });
    const texts = (s: unknown) => {
      const out: string[] = [];
      const tags: string[] = [];
      const walk = (n: any) => {
        if (n.tag) tags.push(n.tag);
        else out.push(n.textContent);
        for (const k of n.kids ?? []) walk(k);
      };
      for (const n of sandbox.gwApprovals.renderState(s)) walk(n);
      return { text: out.join('\n'), tags };
    };
    const without = texts(state());
    expect(without.text).not.toContain('Yes, and always for these folders');
    const withW = texts(state(['/srv/site']));
    expect(withW.text).toContain('Yes, and always for these folders');
    expect(withW.text).toContain('Folders DevOps always writes');
    expect(withW.text).toContain(EVIL);
    expect(withW.tags.map((t) => t.toLowerCase())).not.toContain('img');
    const section = withW.text.slice(withW.text.indexOf('Folders DevOps always writes'));
    expect(section).toContain('Remove');
    expect(section).not.toMatch(/Add folder|Add a folder/);
  });
});
