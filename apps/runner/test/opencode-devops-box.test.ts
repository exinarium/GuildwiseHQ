import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { HarnessLaunch } from '../src/adapters/harness-session.ts';
import { OpencodeAdapter, opencodeBoxPermission, opencodeDevopsRefusal } from '../src/adapters/opencode.ts';
import { grantFolders } from '../src/box/grant-record.ts';
import { OpencodeRuntimeConfigSchema } from '../src/config.ts';
import { ProviderStore } from '../src/direct/store.ts';
import { runnerPaths } from '../src/paths.ts';
import { ensureSandbox } from '../src/sandbox/sandbox.ts';
import { RunnerKeys } from '../src/secrets/keys.ts';
import { homeTemp } from './bin-home.ts';
import { cleanupTmp, tmp } from './helpers.ts';
import { sealWs } from './seal-helpers.ts';

vi.mock('node:fs', async (importOriginal) =>
  (await import('./userns-root.ts')).overflowOwnerAsRoot(await importOriginal<typeof import('node:fs')>()),
);

cleanupTmp();

const A = '019e3f6a-7b1c-7a2d-8c3e-0123456789a2';
const PERMS = {
  allowedTools: ['read', 'edit', 'shell'],
  deniedShellPatterns: [],
  writableGlobs: null,
  mayCommit: false,
  browser: false,
  riskTiers: ['small', 'large'],
  readOrgRepos: false,
  repoIds: null,
};

async function world(
  o: { probe?: string | null; key?: boolean; command?: { bin: string; args: string[] } } = {},
) {
  const t = tmp();
  const paths = runnerPaths(join(t, 'data'));
  const sb = await ensureSandbox(paths, A, 'Ops');
  const cwd = join(t, 'request');
  mkdirSync(cwd, { recursive: true });
  const keys = new RunnerKeys(join(paths.secrets, 'runner-key.pem'));
  const store = new ProviderStore({ file: join(paths.secrets, 'providers.json'), keys });
  if (o.key !== false)
    store.set({
      provider: 'openai',
      keyId: keys.publicKey.keyId,
      ciphertext: await sealWs(keys, 'openai', 'sk-oai-REAL'),
      models: [],
    });
  const launches: HarnessLaunch[] = [];
  const adapter = new OpencodeAdapter(
    OpencodeRuntimeConfigSchema.parse({ bin: '/usr/bin/true' }) as never,
    paths,
    store,
    {
      platform: 'linux',
      sandboxProbe: () => ({ ok: true, reason: 'test' }),
      boxProbe: () => (o.probe === undefined ? null : o.probe),
      boxedBin: () => ({ path: '/usr/bin/true', real: realpathSync('/usr/bin/true') }),
      launch: async (l) => {
        launches.push(l);
        return {
          command: { ...(o.command ?? { bin: '/usr/bin/true', args: [] }), env: {} },
          proxy: { close: async () => {}, denied: () => [], asked: () => [] },
          cleanup: async () => {},
        };
      },
    },
  );
  const agent = {
    agentId: A,
    name: 'Ops',
    roleKey: 'devops',
    seniority: 'senior',
    runtime: 'opencode',
    model: 'openai/model-a',
    skills: [],
    permissions: PERMS,
    isDevops: true,
  };
  const start = async (over: Record<string, unknown> = {}) => {
    const s = await adapter.start({
      shiftId: 's1',
      prompt: 'check the service',
      instructionsMarkdown: '# DevOps\n',
      cwd,
      sandbox: sb,
      env: { PATH: '/usr/bin', HOME: sb.home, AOM_SHIFT_TOKEN: 'tok' },
      maxShiftMinutes: 5,
      agent,
      kind: 'devops',
      devopsGuard: { sessionRef: 's1', protectedBranches: [], approvedCommands: [], frozenBranches: [] },
      ...over,
    } as never);
    for await (const _ of s.events()) {
      /* drain */
    }
  };
  return { t, paths, sb, cwd, adapter, launches, start, agent };
}

describe('DevOps on opencode (the runner-built safety box)', () => {
  it('starts a DevOps request in the inner box: the box plan, no key in the box, the model through the route', async () => {
    const w = await world();
    await w.start({ boxRequestId: 'req1', devopsBox: true });
    const l = w.launches.at(-1) as HarnessLaunch;
    // the runner's DevOps box (read-only root, no user namespaces), never the plain harness sandbox
    expect(l.sandbox.devopsBox).toBe(true);
    expect(l.sandbox.cwd).toBe(w.cwd);
    // card worktrees are not mounted in the inner box; the agent's own home is not either (a private box home)
    const ro = [...l.sandbox.readonly, ...l.sandbox.writable];
    const cards = join(w.paths.root, 'worktrees');
    expect(ro.some((p) => p === cards || p.startsWith(`${cards}/`))).toBe(false);
    expect(l.sandbox.home).toContain(join('config', 'inner', 'req1'));
    expect(l.sandbox.home).not.toBe(w.sb.home);
    // no key in the box: the route holds it, the box gets a stand-in
    expect(JSON.stringify(l.cmd.env)).not.toMatch(/REAL/);
    expect((l.routes ?? []).map((r) => r.prefix)).toEqual(['/openai']);
    expect(l.cliHosts).toEqual([]);
    // no Claude Code settings are written for an opencode box
    const configDir = join(w.sb.home, '..', 'config', 'inner', 'req1');
    expect(existsSync(join(configDir, 'settings.json'))).toBe(false);
    // opencode's own layer is opened inside the box (the box is the boundary), the web is not
    const cfg = JSON.parse(l.cmd.env.OPENCODE_CONFIG_CONTENT as string);
    expect(cfg.permission).toMatchObject({ edit: 'allow', external_directory: 'allow', webfetch: 'deny' });
    expect(l.cmd.env.HOME).toBe(l.sandbox.home);
  });

  it('binds a remembered Always folder by its checked fd and records it before the box starts', async () => {
    const w = await world();
    // a ceiling root outside every temp root (the grant checks refuse folders under tmp), owned by this user, mode 0755
    const srv = realpathSync(homeTemp('ops-srv-'));
    chmodSync(srv, 0o755);
    const grant = join(srv, 'app');
    mkdirSync(grant, { mode: 0o755 });
    expect(grantFolders(w.paths.root)).not.toContain(grant);
    await w.start({
      boxRequestId: 'req2',
      devopsBox: true,
      ceilingRoots: [srv],
      alwaysWriteFolders: [grant],
    });
    const l = w.launches.at(-1) as HarnessLaunch;
    // bound by its checked fd, never by path
    expect(l.sandbox.writable).not.toContain(grant);
    expect(l.sandbox.fdBinds).toEqual([{ fdIndex: 3, real: grant, writable: true }]);
    // recorded before the box started (the launch saw it in the record)
    expect(grantFolders(w.paths.root)).toContain(grant);
  });

  it('never binds an Always folder outside the ceiling roots', async () => {
    const w = await world();
    const srv = realpathSync(homeTemp('ops-srv-'));
    const other = realpathSync(homeTemp('ops-other-'));
    chmodSync(srv, 0o755);
    chmodSync(other, 0o755);
    await w.start({
      boxRequestId: 'req7',
      devopsBox: true,
      ceilingRoots: [srv],
      alwaysWriteFolders: [other],
    });
    const l = w.launches.at(-1) as HarnessLaunch;
    expect(l.sandbox.fdBinds ?? []).toEqual([]);
    expect(l.sandbox.writable).not.toContain(other);
    expect(grantFolders(w.paths.root)).not.toContain(other);
  });

  it('refuses every DevOps start it cannot box, naming the guarantee; never runs one unboxed', async () => {
    const w = await world();
    await expect(w.start({})).rejects.toThrow(/runtime_role_refused.*approval ceiling, worktree protection/);
    await expect(w.start({ boxRequestId: 'r3' })).rejects.toThrow(/runtime_role_refused.*approval ceiling/);
    await expect(w.start({ boxRequestId: 'r4', devopsBox: true, kind: 'release_prep' })).rejects.toThrow(
      /approval ceiling.*release prep/,
    );
    expect(w.launches).toHaveLength(0);
    const broken = await world({ probe: 'bubblewrap 0.8 or later is missing' });
    await expect(broken.start({ boxRequestId: 'r5', devopsBox: true })).rejects.toThrow(/bubblewrap/);
    expect(broken.launches).toHaveLength(0);
  });

  it('boxMissing names a missing box or a provider the routes cannot carry', async () => {
    expect((await world()).adapter.boxMissing({ model: 'openai/model-a' })).toBeNull();
    expect((await world({ key: false })).adapter.boxMissing({ model: 'openai/model-a' })).toMatch(
      /openai is not set up.*never holds a key/,
    );
    expect((await world({ probe: 'no bwrap' })).adapter.boxMissing()).toBe('no bwrap');
  });

  it('a DevOps chat turn runs in the inner box; an unboxed one is refused', async () => {
    const w = await world();
    const chat = (devopsBox: boolean) =>
      w.adapter.startChat({
        chatId: 'c1',
        message: 'hi',
        cwd: w.cwd,
        sandbox: w.sb,
        agent: w.agent,
        env: {},
        readOnly: false,
        ...(devopsBox ? { devopsBox: true } : {}),
      } as never);
    await expect(chat(false)).rejects.toThrow(/runtime_role_refused.*grant folders/);
    const s = await chat(true);
    for await (const _ of s.events()) {
      /* drain */
    }
    expect(w.launches.at(-1)?.sandbox.devopsBox).toBe(true);
  });

  it('the pure rules: refusals and the opened permission keep the role denied prefixes', () => {
    expect(opencodeDevopsRefusal({ kind: 'devops', boxRequestId: 'r', devopsBox: true })).toBeNull();
    expect(opencodeDevopsRefusal({ kind: 'devops', boxRequestId: 'r' })).toMatch(
      /^DevOps needs its approval ceiling/,
    );
    const p = opencodeBoxPermission({ allowedTools: ['shell'], deniedShellPatterns: ['git push'] }, 'devops');
    expect((p.bash as Record<string, string>)['git push']).toBe('deny');
    expect((p.bash as Record<string, string>)['*']).toBe('allow');
    expect(p.websearch).toBe('deny');
  });

  it('keeps the request prompt on stdin and the instructions in the box config', async () => {
    const out = join(tmp(), 'stdin.txt');
    // the boxed command saves what it reads on stdin (the session's process)
    const w = await world({ command: { bin: '/bin/sh', args: ['-c', `cat > '${out}'`] } });
    await w.start({ boxRequestId: 'req6', devopsBox: true });
    const l = w.launches.at(-1) as HarnessLaunch;
    expect(readFileSync(out, 'utf8')).toBe('check the service');
    // never on the command line or in the environment
    expect(l.cmd.args.join(' ')).not.toContain('check the service');
    expect(JSON.stringify(l.cmd.env)).not.toContain('check the service');
    const cfg = JSON.parse(l.cmd.env.OPENCODE_CONFIG_CONTENT as string);
    expect(cfg.instructions).toHaveLength(1);
    expect(cfg.instructions[0]).toContain(join('config', 'inner', 'req6'));
    // removed when the session ends
    expect(existsSync(cfg.instructions[0])).toBe(false);
  });
});
