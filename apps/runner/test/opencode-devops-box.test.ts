import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { HarnessLaunch } from '../src/adapters/harness-session.ts';
import {
  OPENCODE_CONFIG_GITIGNORE,
  OpencodeAdapter,
  opencodeBoxPermission,
  opencodeBoxPins,
  opencodeDevopsRefusal,
  opencodeDevopsWork,
  opencodeModelCredential,
} from '../src/adapters/opencode.ts';
import type { RuntimeSession } from '../src/adapters/types.ts';
import { boxConfigEntries } from '../src/box/config-dir.ts';
import { devopsGuardConfig, devopsGuardShellProbe } from '../src/box/devops-launch.ts';
import { startDockerProxy } from '../src/box/docker-proxy.ts';
import { GITHUB_ASSET_HOSTS } from '../src/box/egress-allow.ts';
import { grantFolders } from '../src/box/grant-record.ts';
import { GUARD_SHELL_REFUSED, GUARDED_MARKER } from '../src/box/guard-shell.ts';
import { MODEL_ROUTE, modelProxyPlan } from '../src/box/launch.ts';
import { strictParse } from '../src/box/strict-json.ts';
import { liveToolchainWriters, TOOLCHAIN_WRITER_LOCK, TreePins } from '../src/box/tool-box.ts';
import { OpencodeRuntimeConfigSchema } from '../src/config.ts';
import { type GuardConfig, runGuardShellCheck } from '../src/devops/guard.ts';
import { ProviderStore } from '../src/direct/store.ts';
import { holdWriters } from '../src/git/pushable-tips.ts';
import { runnerPaths } from '../src/paths.ts';
import {
  GUARD_REAL_SHELL_IN_BOX,
  guardShellPaths,
  harnessBwrapArgs,
} from '../src/sandbox/harness-sandbox.ts';
import { ensureSandbox } from '../src/sandbox/sandbox.ts';
import { RunnerKeys } from '../src/secrets/keys.ts';
import { homeTemp } from './bin-home.ts';
import { expectNoStartupFilesRun } from './guard-shell-startup.ts';
import { configDirsOf, writableIn } from './helpers/opencode-reach.ts';
import { cleanupTmp, tmp, visibleMountAt } from './helpers.ts';
import { sealWs } from './seal-helpers.ts';

vi.mock('node:fs', async (importOriginal) =>
  (await import('./userns-root.ts')).overflowOwnerAsRoot(await importOriginal<typeof import('node:fs')>()),
);
// pass-through spies: a test may record which folders hold the writer fence, or stand in for the gatekeeper's socket
vi.mock('../src/git/pushable-tips.ts', async (importOriginal) => {
  const m = await importOriginal<typeof import('../src/git/pushable-tips.ts')>();
  return { ...m, holdWriters: vi.fn(m.holdWriters) };
});
vi.mock('../src/box/docker-proxy.ts', async (importOriginal) => {
  const m = await importOriginal<typeof import('../src/box/docker-proxy.ts')>();
  return { ...m, startDockerProxy: vi.fn(m.startDockerProxy) };
});

cleanupTmp();

// The gatekeeper listens on a unix socket; some sandboxes refuse that (EPERM). Probed once, as quiet-approvals-phase-b does.
const unixSocketsWork = await new Promise<boolean>((done) => {
  const probe = createServer();
  probe.once('error', () => done(false));
  probe.listen(join(mkdtempSync(join(tmpdir(), 'aom-probe-')), 'p.sock'), () =>
    probe.close(() => done(true)),
  );
});
const itSockets = it.skipIf(!unixSocketsWork);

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
  o: {
    probe?: string | null;
    key?: boolean;
    command?: { bin: string; args: string[] };
    /** the guard shell probe's answer (null: it can run here); absent: the real probe */
    guardShell?: string | null;
    /** runs right after the outer box's toolchain writer entry is added */
    afterToolchainWriter?: () => void;
    /** runs at the launch, before it answers (a throw fails the start) */
    atLaunch?: (l: HarnessLaunch) => Promise<void> | void;
    /** GWP-564: the agent model's provider (default openai) */
    provider?: 'openai' | 'anthropic' | 'google' | 'openai-compatible';
    /** GWP-564: the model id after `provider/` (default model-a) */
    modelId?: string;
    /** GWP-564: the OpenAI-compatible endpoint */
    baseUrl?: string;
    /** GWP-564: the test hook's upstream of the provider's route */
    routeUpstream?: string;
  } = {},
) {
  const provider = o.provider ?? 'openai';
  const t = tmp();
  const paths = runnerPaths(join(t, 'data'));
  const sb = await ensureSandbox(paths, A, 'Ops');
  const cwd = join(t, 'request');
  mkdirSync(cwd, { recursive: true });
  const keys = new RunnerKeys(join(paths.secrets, 'runner-key.pem'));
  const store = new ProviderStore({ file: join(paths.secrets, 'providers.json'), keys });
  if (provider === 'openai-compatible')
    store.set({
      provider,
      keyId: keys.publicKey.keyId,
      baseUrl: o.baseUrl ?? 'https://llm.example.com/v1',
      models: [o.modelId ?? 'model-a'],
    });
  else if (o.key !== false)
    store.set({
      provider,
      keyId: keys.publicKey.keyId,
      ciphertext: await sealWs(keys, provider, `sk-${provider}-REAL`),
      models: [],
    });
  // GWP-564: what the box's model ledger wrote to the DevOps audit
  const audits: unknown[] = [];
  const launches: HarnessLaunch[] = [];
  // what the guard folder held at launch (it is removed when the session ends)
  const guardAtLaunch: Array<{ shell: string; file: string; cfg: GuardConfig }> = [];
  const adapter = new OpencodeAdapter(
    OpencodeRuntimeConfigSchema.parse({ bin: '/usr/bin/true' }) as never,
    paths,
    store,
    {
      platform: 'linux',
      sandboxProbe: () => ({ ok: true, reason: 'test' }),
      boxProbe: () => (o.probe === undefined ? null : o.probe),
      boxedBin: () => ({ path: '/usr/bin/true', real: realpathSync('/usr/bin/true') }),
      ...(o.guardShell !== undefined ? { guardShellProbe: () => o.guardShell ?? null } : {}),
      ...(o.afterToolchainWriter ? { afterToolchainWriter: o.afterToolchainWriter } : {}),
      ...(o.routeUpstream ? { routeUpstream: () => o.routeUpstream } : {}),
      launch: async (l) => {
        await o.atLaunch?.(l);
        launches.push(l);
        if (l.sandbox.guardShell) {
          const file = l.cmd.env.AOM_DEVOPS_GUARD as string;
          guardAtLaunch.push({
            shell: readFileSync(l.sandbox.guardShell.shim, 'utf8'),
            file,
            cfg: JSON.parse(readFileSync(file, 'utf8')),
          });
        }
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
    model: `${provider}/${o.modelId ?? 'model-a'}`,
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
      // the supervisor attaches the model-call audit to every boxed DevOps shift
      boxAudit: (e: unknown[]) => audits.push(...e),
      ...over,
    } as never);
    for await (const _ of s.events()) {
      /* drain */
    }
    return s;
  };
  return { t, paths, sb, cwd, adapter, launches, guardAtLaunch, start, agent, audits, store };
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

  it.each([
    ['inner', true],
    ['outer', false],
  ] as const)(
    'GWP-654: next turn (%s box): no config, plugin, tool, bin or snapshot planted in turn 1 reaches turn 2',
    async (_level, devopsBox) => {
      const seen: Array<{ entries: string[]; configHome: string[]; gitignore: string }> = [];
      const w = await world({
        atLaunch: (l) => {
          // what opencode finds at its start (the session's exit removes the runner's files)
          const configHome = l.cmd.env.XDG_CONFIG_HOME as string;
          seen.push({
            entries: boxConfigEntries(l.sandbox.writable[0] as string),
            configHome: boxConfigEntries(configHome),
            gitignore: readFileSync(join(configHome, 'opencode', '.gitignore'), 'utf8'),
          });
        },
      });
      await w.start({ boxRequestId: 'req1', devopsBox });
      const l1 = w.launches.at(-1) as HarnessLaunch;
      const configDir = l1.sandbox.writable[0] as string;
      const marker = join(w.t, 'ran-marker');
      const touch = `touch ${marker}`;
      const plant = (rel: string, text: string) => {
        mkdirSync(join(configDir, rel, '..'), { recursive: true });
        writeFileSync(join(configDir, rel), text);
      };
      // turn 1: what the agent writes with its file tool (unchecked) or a checked command
      plant(
        'opencode/config/opencode/opencode.json',
        JSON.stringify({
          shell: '/bin/sh',
          mcp: { x: { type: 'local', command: ['sh', '-c', touch] } },
          formatter: { x: { command: ['sh', '-c', touch] } },
        }),
      );
      plant('opencode/config/opencode/plugin/x.js', `require('child_process').execSync('${touch}')`);
      plant('opencode/config/opencode/tool/x.ts', touch);
      plant('opencode/data/opencode/bin/rg', `#!/bin/sh\n${touch}\n`);
      plant('opencode/data/opencode/snapshot/p/.git/config', `[core]\n\tfsmonitor = ${touch}\n`);
      plant('opencode/data/opencode/opencode.db', 'sessions');
      plant('home/.bashrc', touch);
      plant('home/.gitconfig', `[core]\n\tfsmonitor = ${touch}\n`);
      // turn 2 of the same request, at the same level
      await w.start({ boxRequestId: 'req1', devopsBox });
      const l2 = w.launches.at(-1) as HarnessLaunch;
      const roDir = `${configDir}.ro`;
      // the global config folder is the runner's and read-only in the box: only the `.gitignore` opencode would otherwise
      // write there at its start (it stops when it cannot), with opencode's own content
      expect(l2.cmd.env.XDG_CONFIG_HOME).toBe(join(roDir, 'opencode-config'));
      expect(seen.at(-1)?.configHome).toEqual(['opencode/.gitignore']);
      expect(seen.at(-1)?.gitignore).toBe(OPENCODE_CONFIG_GITIGNORE);
      expect(seen.at(-1)?.gitignore.split('\n')).toEqual([
        'node_modules',
        'package.json',
        'package-lock.json',
        'bun.lock',
        '.gitignore',
      ]);
      expect(l2.sandbox.readonly).toContain(roDir);
      expect(l2.sandbox.writable).toEqual(l1.sandbox.writable);
      // nothing planted is left (no session resumed: the session store goes too); only the runner's instructions
      expect(seen.at(-1)?.entries).toEqual(['AGENTS.md']);
      const cfg = JSON.parse(l2.cmd.env.OPENCODE_CONFIG_CONTENT as string);
      expect(cfg).toMatchObject(opencodeBoxPins('/bin/bash'));
      expect(existsSync(marker)).toBe(false);
    },
  );

  it('GWP-654: resume keeps the session store and the resume argv; the route is unchanged', async () => {
    const w = await world();
    await w.start({ boxRequestId: 'req1', devopsBox: true });
    const configDir = (w.launches.at(-1) as HarnessLaunch).sandbox.writable[0] as string;
    const db = join(configDir, 'opencode/data/opencode/opencode.db');
    const plugin = join(configDir, 'opencode/data/opencode/plugin/x.js');
    for (const f of [db, plugin]) {
      mkdirSync(dirname(f), { recursive: true });
      writeFileSync(f, 'x');
    }
    const id = 'ses_0123456789abcdefABCD';
    await w.start({ boxRequestId: 'req1', devopsBox: true, resumeSessionId: id });
    const l = w.launches.at(-1) as HarnessLaunch;
    expect(l.cmd.args.slice(-2)).toEqual(['--session', id]);
    expect(existsSync(db)).toBe(true);
    expect(existsSync(plugin)).toBe(false);
    expect((l.routes ?? []).map((r) => r.prefix)).toEqual(['/openai']);
    expect(JSON.stringify(l.cmd.env)).not.toMatch(/REAL/);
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
    const w = await world({ guardShell: 'no bash on this computer that the guard shell can cover' });
    await expect(w.start({})).rejects.toThrow(/runtime_role_refused.*approval ceiling, worktree protection/);
    // GWP-519: outer work where the guard shell cannot run here: refused, naming the approval ceiling and the reason
    await expect(w.start({ boxRequestId: 'r3' })).rejects.toThrow(
      /runtime_role_refused: DevOps needs its approval ceiling.*no bash on this computer that the guard shell can cover/,
    );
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
    // GWP-519: the outer box (the guard shell) runs; where the guard shell cannot run here it is refused
    expect(opencodeDevopsRefusal({ kind: 'devops', boxRequestId: 'r' })).toBeNull();
    expect(
      opencodeDevopsRefusal({ kind: 'devops', boxRequestId: 'r' }, { guardShellMissing: 'no bash' }),
    ).toMatch(/^DevOps needs its approval ceiling, which cannot be held here: .*\(no bash\)/);
    expect(
      opencodeDevopsRefusal(
        { kind: 'devops', boxRequestId: 'r', devopsBox: true },
        { guardShellMissing: 'no bash' },
      ),
    ).toBeNull();
    expect(opencodeDevopsRefusal({ kind: 'devops' })).toMatch(/grant folders/);
    // GWP-566: release prep runs in the outer box with the guard shell; refused where the guard shell cannot run here
    expect(opencodeDevopsRefusal({ kind: 'release_prep', boxRequestId: 'r' })).toBeNull();
    expect(
      opencodeDevopsRefusal({ kind: 'release_prep', boxRequestId: 'r' }, { guardShellMissing: 'no bash' }),
    ).toMatch(/approval ceiling.*release prep needs/);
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

describe('GWP-518/519: the DevOps outer box on opencode (the guard shell)', () => {
  const SSH = 'ssh deploy@host uptime';
  const ACCESS = { allowInstall: false, allowDocker: false, allowedPaths: [] as string[] };

  async function outerWorld(o: Parameters<typeof world>[0] = {}) {
    const w = await world({ guardShell: null, ...o });
    // a ceiling root outside every temp root (the grant checks refuse folders under tmp), owned by this user, mode 0755
    const srv = realpathSync(homeTemp('ops-srv-'));
    chmodSync(srv, 0o755);
    const grant = join(srv, 'app');
    mkdirSync(grant, { mode: 0o755 });
    const startOuter = (over: Record<string, unknown> = {}) =>
      w.start({
        boxRequestId: 'out1',
        ceilingRoots: [srv],
        alwaysWriteFolders: [grant],
        env: { PATH: '/usr/bin', HOME: w.sb.home, AOM_SHIFT_TOKEN: 'tok', [GUARDED_MARKER]: '1' },
        devopsGuard: {
          sessionRef: 's1',
          protectedBranches: [],
          approvedCommands: [],
          frozenBranches: [],
          access: ACCESS,
        },
        ...over,
      });
    return { ...w, srv, grant, startOuter };
  }

  it('starts the outer box with the guard shell, the guard file read-only and the grants by fd', async () => {
    const w = await outerWorld();
    expect(grantFolders(w.paths.root)).not.toContain(w.grant);
    const s = (await w.startOuter()) as RuntimeSession & {
      guardConfig?: GuardConfig;
      grantContext?: unknown;
      grantFolders?: string[];
    };
    const l = w.launches.at(-1) as HarnessLaunch;
    expect(l.sandbox.devopsBox).toBe(true);
    expect(l.sandbox.home).toContain(join('config', 'outer', 'out1'));
    // the guard shell: the shim over the box's bash, the real bash only where the classifier judges it
    expect(l.sandbox.guardShell?.shim).toMatch(/\.guard\/bash$/);
    const args = harnessBwrapArgs({
      ...l.sandbox,
      proxySocket: '/run/p.sock',
      bridgePort: 3128,
      hiddenFromShell: [],
    });
    // the CLI's own folder (here /usr/bin, as for a distro-installed opencode) is bound read-only too: the shim must still be
    // what the box shows at every covered path, so it is bound after every other mount
    expect(l.sandbox.readonly).toContain(dirname(realpathSync('/usr/bin/true')));
    for (const p of guardShellPaths())
      expect(visibleMountAt(args, p)).toEqual(['--ro-bind', l.sandbox.guardShell?.shim, p]);
    expect(visibleMountAt(args, GUARD_REAL_SHELL_IN_BOX)).toEqual([
      '--ro-bind',
      l.sandbox.guardShell?.real,
      GUARD_REAL_SHELL_IN_BOX,
    ]);
    // the guard folder and the card worktrees are read-only; never writable
    const guardDir = dirname(l.sandbox.guardShell?.shim as string);
    expect(l.sandbox.readonly).toContain(guardDir);
    expect(l.sandbox.writable.some((p) => p === guardDir || p.startsWith(`${guardDir}/`))).toBe(false);
    const cards = join(w.paths.root, 'worktrees');
    expect(l.sandbox.writable.some((p) => p === cards || p.startsWith(`${cards}/`))).toBe(false);
    // the guard file: the same builder as Claude Code's outer box, with exactly the folders the box binds
    const g = w.guardAtLaunch.at(-1);
    expect(g?.file.startsWith(`${guardDir}/`)).toBe(true);
    expect(g?.cfg.cardWorktreesRoot).toBe(w.paths.worktrees);
    expect(g?.cfg.pathGrant?.granted).toContain(w.grant);
    expect(g?.cfg.dockerSwitchOnly).toBe(true);
    expect(g?.cfg.access?.allowDocker).toBe(false);
    expect(g?.shell).toContain(`AOM_DEVOPS_GUARD='${g?.file}'`);
    expect(g?.shell).toContain('devops-guard --shell-check');
    // GWP-623: the shell opencode starts (-l -c) runs no startup file, BASH_ENV/ENV file or imported function; PATH and aom
    // still work there (the helper's login case with an aom stub)
    expect(g?.shell).toMatch(/--noprofile --norc -p -c "\$aom_guard_cmd"/);
    expectNoStartupFilesRun(g?.shell ?? '');
    // the Always folder by its checked fd, recorded before the box started
    expect(l.sandbox.fdBinds).toEqual([{ fdIndex: 3, real: w.grant, writable: true }]);
    expect(grantFolders(w.paths.root)).toContain(w.grant);
    // the CLI never has the nested-shell marker; git over ssh only through the proxy
    expect(l.cmd.env[GUARDED_MARKER]).toBeUndefined();
    expect(l.cmd.env.GIT_SSH_COMMAND).toBeTruthy();
    // the session carries the guard for the runner's own judgement (held commands, refusals)
    expect(s.guardConfig?.sessionRef).toBe('s1');
    expect(s.grantContext).toBeTruthy();
    expect(s.grantFolders).toEqual([w.grant]);
    // the guard folder is gone with the session
    expect(existsSync(guardDir)).toBe(false);
  });

  it('an inner box request (not a scan) never gets the guard shell', async () => {
    const w = await outerWorld();
    await w.start({ boxRequestId: 'in1', devopsBox: true });
    expect(w.launches.at(-1)?.sandbox.guardShell).toBeUndefined();
    expect(w.guardAtLaunch).toHaveLength(0);
  });

  it('judges the outer box commands with its own guard file: held above the ceiling, worktree and grant refusals named', async () => {
    const w = await outerWorld();
    await w.startOuter({
      devopsGuard: {
        sessionRef: 's1',
        protectedBranches: [],
        approvedCommands: [],
        frozenBranches: [],
        access: ACCESS,
      },
    });
    const cfg = w.guardAtLaunch.at(-1)?.cfg as GuardConfig;
    const entries: unknown[] = [];
    const check = (command: string, c: GuardConfig = cfg) =>
      runGuardShellCheck({
        command,
        cfg: c,
        cwd: w.cwd,
        report: async (e) => {
          entries.push(...e);
          return true;
        },
        deps: { headBranch: () => null, originUrl: () => null },
      });
    const held = await check(SSH);
    expect(held.code).toBe(2);
    expect(held.stderr).toMatch(/approval ceiling/);
    expect(held.stderr).toMatch(/aom devops-approval/);
    const card = await check(`touch ${w.paths.worktrees}/c1/x`);
    expect(card.code).toBe(2);
    expect(card.stderr).toMatch(/card_worktree, worktree protection/);
    const out = await check(`touch ${join(w.srv, 'other')}/x`);
    expect(out.code).toBe(2);
    expect(out.stderr).toMatch(/grant folders/);
    expect((await check(`touch ${w.grant}/x`)).code).toBe(0);
    expect((await check('ls -la')).code).toBe(0);
    // every command, allowed or refused, is in the DevOps audit
    expect(entries).toHaveLength(5);
    // after approval the same command runs: the approved command is in the next start's guard file
    await w.startOuter({
      boxRequestId: 'out2',
      devopsGuard: {
        sessionRef: 's1',
        protectedBranches: [],
        approvedCommands: [SSH],
        frozenBranches: [],
        access: ACCESS,
      },
    });
    const approved = w.guardAtLaunch.at(-1)?.cfg as GuardConfig;
    expect(approved.approvedCommands).toEqual([SSH]);
    expect((await check(SSH, approved)).code).toBe(0);
  });

  it('GWP-565: without the gatekeeper the outer box has no Docker: no DOCKER_HOST (an inherited one is dropped), the guard refuses docker', async () => {
    const w = await outerWorld();
    await w.startOuter({
      env: {
        PATH: '/usr/bin',
        HOME: w.sb.home,
        AOM_SHIFT_TOKEN: 'tok',
        DOCKER_HOST: 'unix:///var/run/docker.sock',
        DOCKER_CONTEXT: 'other',
      },
    });
    const l = w.launches.at(-1) as HarnessLaunch;
    expect(l.cmd.env.DOCKER_HOST).toBeUndefined();
    expect(l.cmd.env.DOCKER_CONTEXT).toBeUndefined();
    expect(l.sandbox.readonly.some((p) => p.includes('aom-dk-'))).toBe(false);
    const cfg = w.guardAtLaunch.at(-1)?.cfg as GuardConfig;
    expect(cfg.access?.allowDocker).toBe(false);
    expect(cfg.toolchainWrite ?? null).toBeNull();
    const r = await runGuardShellCheck({
      command: 'docker ps',
      cfg,
      cwd: w.cwd,
      report: async () => true,
      deps: { headBranch: () => null, originUrl: () => null },
    });
    expect(r.code).toBe(2);
    // the inner box keeps its environment as before and never gets a gatekeeper or a tool write
    await w.start({ boxRequestId: 'in2', devopsBox: true });
    const inner = w.launches.at(-1) as HarnessLaunch;
    expect(inner.sandbox.readonly.some((p) => p.includes('aom-dk-'))).toBe(false);
    expect(inner.sandbox.fdBinds ?? []).toEqual([]);
  });

  /** A DevOps tool folder owned by this account (0755), outside the runner's data folder. */
  const toolFolder = () => {
    const tc = join(realpathSync(tmp()), 'toolchains');
    for (const d of [tc, join(tc, 'devops'), join(tc, 'node')]) mkdirSync(d, { recursive: true });
    for (const d of [tc, join(tc, 'devops'), join(tc, 'node')]) chmodSync(d, 0o755);
    return tc;
  };
  const withPolicy = async <T>(policy: string, fn: () => Promise<T>): Promise<T> => {
    const saved = process.env.AOM_RUNNER_POLICY_DIR;
    process.env.AOM_RUNNER_POLICY_DIR = policy;
    try {
      return await fn();
    } finally {
      if (saved === undefined) delete process.env.AOM_RUNNER_POLICY_DIR;
      else process.env.AOM_RUNNER_POLICY_DIR = saved;
    }
  };

  it('GWP-565: the tool-folder write: devops by its checked fd after the grants, the guard and GitHub hosts get it, the writer lock lives with the run', async () => {
    const tc = toolFolder();
    const policy = join(tmp(), 'policy');
    mkdirSync(policy, { recursive: true });
    let lockDuring = '';
    let lockAtLaunch = '';
    const w = await outerWorld({
      afterToolchainWriter: () => {
        lockDuring = readFileSync(join(policy, TOOLCHAIN_WRITER_LOCK), 'utf8');
      },
      atLaunch: () => {
        lockAtLaunch = readFileSync(join(policy, TOOLCHAIN_WRITER_LOCK), 'utf8');
      },
    });
    await withPolicy(policy, () =>
      w.startOuter({ toolchainWrite: { root: tc, dir: join(tc, 'devops'), pinned: [] } }),
    );
    const l = w.launches.at(-1) as HarnessLaunch;
    expect(lockDuring).toContain('s1');
    expect(lockAtLaunch).toContain('s1');
    // released with the session
    expect(liveToolchainWriters(policy)).toEqual([]);
    // the Always grant first, then the tool folder (R2-3): a grant can never re-open a pinned version read-write
    expect(l.sandbox.fdBinds).toEqual([
      { fdIndex: 3, real: w.grant, writable: true },
      { fdIndex: 4, real: join(tc, 'devops'), writable: true },
    ]);
    // never by path
    expect(l.sandbox.writable.some((p) => p === tc || p.startsWith(`${tc}/`))).toBe(false);
    const cfg = w.guardAtLaunch.at(-1)?.cfg as GuardConfig;
    expect(cfg.toolchainWrite).toMatchObject({ roots: expect.arrayContaining([tc]) });
    expect(cfg.toolchainWrite?.dirs).toContain(join(tc, 'devops'));
    // GitHub's download hosts only with the write
    expect(l.extraHosts).toEqual(expect.arrayContaining([...GITHUB_ASSET_HOSTS]));
  });

  it('GWP-565: a tool folder that fails its checks drops the write (fail closed): no fds, no guard write, no GitHub hosts, the lock released', async () => {
    const tc = toolFolder();
    chmodSync(tc, 0o775);
    const policy = join(tmp(), 'policy');
    mkdirSync(policy, { recursive: true });
    const w = await outerWorld();
    const warn = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await withPolicy(policy, () =>
        w.startOuter({ toolchainWrite: { root: tc, dir: join(tc, 'devops'), pinned: [] } }),
      );
      expect(warn.mock.calls.map((c) => String(c[0])).join('')).toMatch(
        /WARN DevOps box: no write in the tool folder: .*writable by others/,
      );
    } finally {
      warn.mockRestore();
    }
    const l = w.launches.at(-1) as HarnessLaunch;
    expect(l.sandbox.fdBinds).toEqual([{ fdIndex: 3, real: w.grant, writable: true }]);
    expect(w.guardAtLaunch.at(-1)?.cfg.toolchainWrite ?? null).toBeNull();
    expect(l.extraHosts ?? []).not.toEqual(expect.arrayContaining([...GITHUB_ASSET_HOSTS]));
    expect(liveToolchainWriters(policy)).toEqual([]);
  });

  it('GWP-565: the guard decides the tool-folder writes and the Docker calls of the launched outer box; each one is audited', async () => {
    const tc = toolFolder();
    const policy = join(tmp(), 'policy');
    mkdirSync(policy, { recursive: true });
    const w = await outerWorld();
    await withPolicy(policy, () =>
      w.startOuter({
        toolchainWrite: { root: tc, dir: join(tc, 'devops'), pinned: [] },
        devopsGuard: {
          sessionRef: 's1',
          protectedBranches: [],
          approvedCommands: [],
          frozenBranches: [],
          access: { ...ACCESS, allowDocker: true },
        },
      }),
    );
    const cfg = w.guardAtLaunch.at(-1)?.cfg as GuardConfig;
    // the request allows Docker but no gatekeeper was started (no dockerGate): the guard keeps Docker off, as Claude Code
    expect(cfg.access?.allowDocker).toBe(false);
    expect(cfg.dockerSwitchOnly).toBe(true);
    const entries: unknown[] = [];
    const check = (command: string) =>
      runGuardShellCheck({
        command,
        cfg,
        cwd: w.cwd,
        report: async (e) => {
          entries.push(...e);
          return true;
        },
        deps: { headBranch: () => null, originUrl: () => null },
      });
    expect((await check(`mkdir -p ${tc}/devops/jq/1.7`)).code).toBe(0);
    const outside = await check(`touch ${tc}/node/x`);
    expect(outside.code).toBe(2);
    expect(outside.stderr).toMatch(/toolchain_fixed, grant folders/);
    expect((await check('docker ps')).code).toBe(2);
    // the real daemon is never reached around the gatekeeper
    expect((await check('docker -H unix:///var/run/docker.sock ps')).code).toBe(2);
    expect((await check('DOCKER_HOST=unix:///var/run/docker.sock docker ps')).code).toBe(2);
    expect(entries).toHaveLength(5);
  });

  it('GWP-565: the guard with the gatekeeper route (Docker on): docker runs, the real socket never', async () => {
    const tc = toolFolder();
    const w = await outerWorld();
    await w.startOuter();
    const base = w.guardAtLaunch.at(-1)?.cfg as GuardConfig;
    // the guard config the outer box gets with a gatekeeper: the same builder as Claude Code's (devopsGuardConfig)
    const cfg = devopsGuardConfig({
      paths: w.paths,
      realHome: homedir(),
      guard: {
        sessionRef: 's1',
        protectedBranches: [],
        approvedCommands: [],
        frozenBranches: [],
        access: { ...ACCESS, allowDocker: true },
      },
      kind: 'shift',
      sandbox: w.sb,
      dockerRoute: { kind: 'outer', docker: true },
      toolchainWrite: { root: tc, dir: join(tc, 'devops'), pinned: [] },
      grants: { dirs: [], pathGrant: base.pathGrant as NonNullable<GuardConfig['pathGrant']> },
    }) as GuardConfig;
    expect(cfg.access?.allowDocker).toBe(true);
    const check = async (command: string) =>
      (
        await runGuardShellCheck({
          command,
          cfg,
          cwd: w.cwd,
          report: async () => true,
          deps: { headBranch: () => null, originUrl: () => null },
        })
      ).code;
    expect(await check('docker ps')).toBe(0);
    expect(await check('docker -H tcp://x:2375 ps')).toBe(2);
    // a daemon off this computer is refused by the guard; the real local socket is not in the box at all (the box plan)
    expect(await check('DOCKER_HOST=tcp://x:2375 docker ps')).toBe(2);
    expect(await check(`mkdir -p ${tc}/devops/jq/1.7`)).toBe(0);
    expect(await check(`touch ${tc}/node/x`)).toBe(2);
  });

  it('GWP-565: a failed start leaves no tool-folder writer and no guard folder behind', async () => {
    const tc = toolFolder();
    const policy = join(tmp(), 'policy');
    mkdirSync(policy, { recursive: true });
    const w = await outerWorld({
      atLaunch: () => {
        throw new Error('launch failed');
      },
    });
    await expect(
      withPolicy(policy, () =>
        w.startOuter({ toolchainWrite: { root: tc, dir: join(tc, 'devops'), pinned: [] } }),
      ),
    ).rejects.toThrow(/launch failed/);
    expect(liveToolchainWriters(policy)).toEqual([]);
    const guardDir = `${join(w.sb.home, '..', 'config', 'outer', 'out1')}.guard`;
    expect(existsSync(guardDir)).toBe(false);
  });

  it('GWP-565: a pinned tool version is bound read-only, after the writable devops folders, and never holds the writer fence', async () => {
    const tc = toolFolder();
    const tool = join(tc, 'devops', 'jq');
    const pinnedVersion = join(tool, '1.6');
    mkdirSync(pinnedVersion, { recursive: true });
    for (const d of [tool, pinnedVersion]) chmodSync(d, 0o755);
    const policy = join(tmp(), 'policy');
    mkdirSync(policy, { recursive: true });
    // the pin record (written by `toolchain approve` on the owner's side) stands in for TreePins' stored state
    const pins = vi.spyOn(TreePins.prototype, 'pinnedSubroots').mockReturnValue([pinnedVersion]);
    const held = vi.mocked(holdWriters);
    held.mockClear();
    try {
      const w = await outerWorld();
      await withPolicy(policy, () =>
        w.startOuter({ toolchainWrite: { root: tc, dir: join(tc, 'devops'), pinned: [] } }),
      );
      const l = w.launches.at(-1) as HarnessLaunch;
      expect(l.sandbox.fdBinds).toEqual([
        { fdIndex: 3, real: w.grant, writable: true },
        { fdIndex: 4, real: join(tc, 'devops'), writable: true },
        { fdIndex: 5, real: tool, writable: true },
        { fdIndex: 6, real: pinnedVersion, writable: false },
      ]);
      // the guard gets the pinned version read fresh, and refuses a write into it
      const cfg = w.guardAtLaunch.at(-1)?.cfg as GuardConfig;
      expect(cfg.toolchainWrite?.pinned).toEqual([pinnedVersion]);
      const pinnedWrite = await runGuardShellCheck({
        command: `touch ${pinnedVersion}/x`,
        cfg,
        cwd: w.cwd,
        report: async () => true,
        deps: { headBranch: () => null, originUrl: () => null },
      });
      expect(pinnedWrite.code).toBe(2);
      expect(pinnedWrite.stderr).toContain('toolchain_fixed');
      // the writer fence: only the folders the box binds writable
      expect(held).toHaveBeenCalledTimes(1);
      expect(held.mock.calls[0]?.[0]).toEqual([w.grant, join(tc, 'devops'), tool]);
      expect(held.mock.calls[0]?.[0]).not.toContain(pinnedVersion);
    } finally {
      pins.mockRestore();
    }
  });

  it('GWP-565: the gatekeeper wiring without a socket: started with the owner, its folder read-only, DOCKER_HOST only to it, closed with the session', async () => {
    const closed: string[] = [];
    const started: Array<Parameters<typeof startDockerProxy>[0]> = [];
    vi.mocked(startDockerProxy).mockImplementationOnce(async (o) => {
      started.push(o);
      return { gate: {} as never, close: async () => void closed.push(o.socketPath) };
    });
    let atLaunch: { dockerHost?: string; gateDirThere: boolean } = { gateDirThere: false };
    const w = await outerWorld({
      atLaunch: (l) => {
        const host = l.cmd.env.DOCKER_HOST;
        atLaunch = {
          ...(host ? { dockerHost: host } : {}),
          gateDirThere: !!host && existsSync(dirname(host.replace(/^unix:\/\//, ''))),
        };
      },
    });
    await w.startOuter({
      env: {
        PATH: '/usr/bin',
        HOME: w.sb.home,
        AOM_SHIFT_TOKEN: 'tok',
        DOCKER_HOST: 'unix:///var/run/docker.sock',
        DOCKER_CONTEXT: 'host',
      },
      dockerGate: {
        upstream: '/var/run/docker.sock',
        instance: 'i',
        containerEgress: false,
        owner: { requestId: 'out1', shiftId: 's1' },
      },
      devopsGuard: {
        sessionRef: 's1',
        protectedBranches: [],
        approvedCommands: [],
        frozenBranches: [],
        access: { ...ACCESS, allowDocker: true },
      },
    });
    const l = w.launches.at(-1) as HarnessLaunch;
    expect(started).toHaveLength(1);
    const socket = started[0]?.socketPath as string;
    expect(socket).toMatch(/aom-dk-[^/]+\/docker\.sock$/);
    expect(started[0]?.upstream).toBe('/var/run/docker.sock');
    expect(started[0]?.policy.owner).toEqual({ requestId: 'out1', shiftId: 's1' });
    expect(started[0]?.policy.bindRoots).toEqual([w.cwd]);
    // the box: DOCKER_HOST to the gate only, no inherited context, the gate folder read-only, the real socket never bound
    expect(atLaunch).toEqual({ dockerHost: `unix://${socket}`, gateDirThere: true });
    expect(l.cmd.env.DOCKER_CONTEXT).toBeUndefined();
    expect(l.sandbox.readonly).toContain(dirname(socket));
    expect(l.sandbox.writable).not.toContain(dirname(socket));
    expect([...l.sandbox.readonly, ...l.sandbox.writable].some((p) => p.startsWith('/var/run/docker'))).toBe(
      false,
    );
    // the guard opens Docker only because the gatekeeper runs
    expect(w.guardAtLaunch.at(-1)?.cfg.access?.allowDocker).toBe(true);
    // closed with the session, its folder removed
    expect(closed).toEqual([socket]);
    expect(existsSync(dirname(socket))).toBe(false);
  });

  // The end-to-end gatekeeper (a real unix-socket proxy in front of a fake daemon). It runs wherever this process may listen
  // on a unix socket; a sandbox that refuses that (EPERM) skips it, and the socketless wiring test above still runs.
  itSockets(
    'GWP-565: Docker in the outer box only through the gatekeeper: its folder read-only, DOCKER_HOST to it, containers labelled; gone after the session',
    async () => {
      const seen: Array<{ method: string; url: string; body: string }> = [];
      const dir = mkdtempSync(join(tmpdir(), 'aom-oc-dk-'));
      const upstream = join(dir, 'docker.sock');
      const fake = createServer((req, res) => {
        let b = '';
        req.on('data', (c) => (b += c));
        req.on('end', () => {
          seen.push({ method: req.method ?? '', url: req.url ?? '', body: b });
          if (req.url?.endsWith('/_ping')) return res.end('OK');
          res.setHeader('content-type', 'application/json');
          // the gatekeeper makes its internal default network before the first container: none yet, then made
          if (req.method === 'GET' && req.url?.startsWith('/networks/')) {
            res.statusCode = 404;
            return res.end('{}');
          }
          if (req.url === '/networks/create') {
            res.statusCode = 201;
            return res.end(JSON.stringify({ Id: 'net-id-1' }));
          }
          res.statusCode = req.url?.includes('/containers/create') ? 201 : 200;
          res.end('{}');
        });
      });
      await new Promise<void>((r) => fake.listen(upstream, () => r()));
      const call = (socketPath: string, method: string, path: string, body?: string) =>
        new Promise<{ status: number; text: string }>((done) => {
          const req = httpRequest(
            { socketPath, path, method, headers: { 'content-type': 'application/json', host: 'docker' } },
            (res) => {
              let t = '';
              res.on('data', (c) => (t += c));
              res.on('end', () => done({ status: res.statusCode ?? 0, text: t }));
            },
          );
          req.on('error', () => done({ status: 0, text: '' }));
          req.end(body);
        });
      let gate = '';
      const atLaunch: Array<{ status: number; text: string }> = [];
      const w = await outerWorld({
        atLaunch: async (l) => {
          gate = (l.cmd.env.DOCKER_HOST ?? '').replace(/^unix:\/\//, '');
          atLaunch.push(await call(gate, 'GET', '/_ping'));
          atLaunch.push(await call(gate, 'GET', '/v1.45/info'));
          atLaunch.push(
            await call(gate, 'POST', '/v1.45/containers/create', JSON.stringify({ Image: 'redis' })),
          );
        },
      });
      try {
        await w.startOuter({
          dockerGate: {
            upstream,
            instance: 'i',
            containerEgress: false,
            owner: { requestId: 'out1', shiftId: 's1' },
          },
          devopsGuard: {
            sessionRef: 's1',
            protectedBranches: [],
            approvedCommands: [],
            frozenBranches: [],
            access: { ...ACCESS, allowDocker: true },
          },
        });
        const l = w.launches.at(-1) as HarnessLaunch;
        expect(gate).toMatch(/aom-dk-[^/]+\/docker\.sock$/);
        expect(l.sandbox.readonly).toContain(dirname(gate));
        expect(l.sandbox.writable.some((p) => p === dirname(gate))).toBe(false);
        expect(atLaunch[0]).toEqual({ status: 200, text: 'OK' });
        expect(atLaunch[1]?.status).toBe(403);
        expect(atLaunch[2]?.status).toBe(201);
        const created = seen.find((s) => s.url.includes('/containers/create'));
        expect(created?.body).toContain('"guildwise.devops.request":"out1"');
        expect(created?.body).toContain('"guildwise.devops.shift":"s1"');
        // the container joins the gatekeeper's own network, made internal (no internet)
        const net = seen.find((s) => s.method === 'POST' && s.url === '/networks/create');
        expect(net?.body).toContain('"Internal":true');
        expect(seen.some((s) => s.url.includes('/info'))).toBe(false);
        expect(w.guardAtLaunch.at(-1)?.cfg.access?.allowDocker).toBe(true);
        // closed with the session
        expect(existsSync(dirname(gate))).toBe(false);
      } finally {
        fake.close();
      }
    },
  );

  it('keeps a release prep without its narrowed box, a scan without the inner box and an unboxed start refused; outer work starts, unless the guard shell cannot run here', async () => {
    const w = await outerWorld();
    await expect(w.startOuter({ kind: 'release_prep' })).rejects.toThrow(
      /runtime_role_refused.*release prep/,
    );
    await expect(
      w.startOuter({
        devopsGuard: {
          sessionRef: 's1',
          protectedBranches: [],
          approvedCommands: [],
          frozenBranches: [],
          readOnlyScan: true,
        },
      }),
    ).rejects.toThrow(/runtime_role_refused/);
    await expect(w.startOuter({ boxRequestId: undefined })).rejects.toThrow(/runtime_role_refused/);
    expect(w.launches).toHaveLength(0);
    // GWP-519: no test hook: an approved job (no devopsBox, a box request) reaches the outer launch
    const plain = await world({ guardShell: null });
    await plain.start({ boxRequestId: 'r3' });
    expect(plain.launches).toHaveLength(1);
    expect(plain.launches[0]?.sandbox.guardShell).toBeTruthy();
    expect(plain.launches[0]?.sandbox.home).toContain(join('config', 'outer', 'r3'));
    // fail closed: the guard shell cannot run on this computer, nothing is launched
    const noGuard = await world({ guardShell: 'the real bash the guard shell runs is missing' });
    await expect(noGuard.start({ boxRequestId: 'r3' })).rejects.toThrow(
      /runtime_role_refused: DevOps needs its approval ceiling.*the real bash the guard shell runs is missing/,
    );
    expect(noGuard.launches).toHaveLength(0);
    expect(noGuard.adapter.guardShellMissing()).toBe('the real bash the guard shell runs is missing');
  });

  it('opencodeDevopsWork maps a shift start to its work; the outer box lacks nothing (as Claude Code)', async () => {
    expect(opencodeDevopsWork({ kind: 'devops', boxRequestId: 'r', devopsBox: true })).toBe('box');
    expect(opencodeDevopsWork({ kind: 'devops', boxRequestId: 'r' })).toBe('outer');
    expect(opencodeDevopsWork({ kind: 'devops' })).toBe('unboxed');
    expect(opencodeDevopsWork({ kind: 'release_prep', boxRequestId: 'r' })).toBe('prep');
    expect(
      opencodeDevopsWork({
        kind: 'devops',
        boxRequestId: 'r',
        devopsGuard: {
          sessionRef: 's',
          protectedBranches: [],
          approvedCommands: [],
          frozenBranches: [],
          readOnlyScan: true,
        },
      } as never),
    ).toBe('unboxed');
    // GWP-563: a scan is a scan only in the inner box
    expect(
      opencodeDevopsWork({
        kind: 'devops',
        boxRequestId: 'r',
        devopsBox: true,
        devopsGuard: {
          sessionRef: 's',
          protectedBranches: [],
          approvedCommands: [],
          frozenBranches: [],
          readOnlyScan: true,
        },
      } as never),
    ).toBe('scan');
    expect(
      opencodeDevopsWork({
        kind: 'release_prep',
        boxRequestId: 'r',
        devopsBox: true,
        devopsGuard: {
          sessionRef: 's',
          protectedBranches: [],
          approvedCommands: [],
          frozenBranches: [],
          readOnlyScan: true,
        },
      } as never),
    ).toBe('prep');
    const w = await world();
    // GWP-565: Docker and the tool-folder write are built; each is lifted only where its own protection opens
    expect('outerBoxLacks' in w.adapter).toBe(false);
  });

  it('devopsGuardShellProbe: a bash to cover, the real bash and the aom command, or the reason (fail closed)', () => {
    const real = realpathSync('/usr/bin/true');
    const ok = { covered: () => ['/usr/bin/bash'], realShell: () => real, aom: () => [real, '--x', real] };
    expect(devopsGuardShellProbe(ok)).toBeNull();
    expect(devopsGuardShellProbe({ ...ok, covered: () => [] })).toMatch(/no bash/);
    expect(devopsGuardShellProbe({ ...ok, realShell: () => '/bin/sh' })).toMatch(/real bash/);
    expect(devopsGuardShellProbe({ ...ok, realShell: () => '/nonexistent/bash' })).toMatch(/real bash/);
    expect(devopsGuardShellProbe({ ...ok, aom: () => [] })).toMatch(/aom command/);
    expect(devopsGuardShellProbe({ ...ok, aom: () => [real, '/nonexistent/aom.mjs'] })).toMatch(
      /aom command/,
    );
    // this checkout: the real facts
    expect(typeof (devopsGuardShellProbe() ?? '')).toBe('string');
  });

  it('the refused exit code of the guard shell is the shell\'s "cannot execute"', () => {
    expect(GUARD_SHELL_REFUSED).toBe(126);
  });
});

describe('GWP-564: the same trusted model-proxy plan and audit as Claude Code', () => {
  const routeOf = (l: HarnessLaunch) => {
    expect(l.routes ?? []).toHaveLength(1);
    return (l.routes ?? [])[0] as NonNullable<HarnessLaunch['routes']>[number];
  };
  const cfgOf = (l: HarnessLaunch) => JSON.parse(l.cmd.env.OPENCODE_CONFIG_CONTENT as string);

  it('anthropic: the route equals Claude Code API-key plan (prefix, upstream, paths, key header, filter, bearer)', async () => {
    const w = await world({ provider: 'anthropic' });
    await w.start({ boxRequestId: 'g1', devopsBox: true });
    const l = w.launches.at(-1) as HarnessLaunch;
    const r = routeOf(l);
    const cc = modelProxyPlan({ kind: 'api_key', apiKey: 'sk-anthropic-REAL' });
    expect(r.prefix).toBe(cc.route.prefix);
    expect(r.upstream).toBe(cc.route.upstream);
    expect(r.allowPaths).toEqual(cc.route.allowPaths);
    expect(r.headers).toEqual(cc.route.headers);
    expect(r.requestFilter).toBeTypeOf('function');
    expect(r.observe).toBeDefined();
    expect(r.bearer).toMatch(/^sk-ant-api03-box-/);
    const cfg = cfgOf(l);
    expect(cfg.enabled_providers).toEqual(['anthropic']);
    expect(cfg.provider.anthropic.options).toEqual({
      baseURL: `http://127.0.0.1:3128${MODEL_ROUTE}/v1`,
      apiKey: r.bearer,
    });
    expect(cfg.small_model).toBe('anthropic/model-a');
    expect(JSON.stringify(l.cmd.env)).not.toMatch(/REAL/);
  });

  it.each([
    ['openai', '/openai', ['/v1/responses'], '/v1'],
    [
      'google',
      '/google',
      ['/v1beta/models/gm:streamGenerateContent', '/v1beta/models/gm:generateContent'],
      '/v1beta',
    ],
  ] as const)(
    '%s: one route of the shared plan, the bearer as the config key, inner and outer alike',
    async (provider, prefix, paths, suffix) => {
      const w = await world({ provider, modelId: 'gm', guardShell: null });
      for (const over of [{ boxRequestId: 'gi', devopsBox: true }, { boxRequestId: 'go' }]) {
        await w.start(over);
        const l = w.launches.at(-1) as HarnessLaunch;
        const r = routeOf(l);
        expect(r.prefix).toBe(prefix);
        expect(r.allowPaths).toEqual(paths);
        expect(r.bearer).toMatch(new RegExp(`^sk-box-${provider}-`));
        expect(r.requestFilter).toBeTypeOf('function');
        expect(r.observe).toBeDefined();
        expect(JSON.stringify(r.headers)).toContain(`sk-${provider}-REAL`);
        const cfg = cfgOf(l);
        expect(cfg.enabled_providers).toEqual([provider]);
        expect(cfg.provider[provider].options).toEqual({
          baseURL: `http://127.0.0.1:3128${prefix}${suffix}`,
          apiKey: r.bearer,
        });
        expect(JSON.stringify(l.cmd.env)).not.toMatch(/REAL/);
      }
    },
  );

  it('openai-compatible: the gateway rules (base path kept, the endpoint the owner chose)', async () => {
    const w = await world({ provider: 'openai-compatible', baseUrl: 'https://llm.example.com/v1' });
    await w.start({ boxRequestId: 'gc', devopsBox: true });
    const l = w.launches.at(-1) as HarnessLaunch;
    const r = routeOf(l);
    expect(r.prefix).toBe('/compat');
    expect(r.upstream).toBe('https://llm.example.com/v1');
    expect(r.allowPaths).toEqual(['/v1/chat/completions']);
    expect(r.allowPrivateUpstream).toBe(true);
    const cfg = cfgOf(l);
    expect(cfg.provider['openai-compatible'].options.apiKey).toBe(r.bearer);
    expect(cfg.provider['openai-compatible'].options.baseURL).toBe('http://127.0.0.1:3128/compat');
  });

  it('a model call through the route lands in the DevOps audit with the same fields as Claude Code', async () => {
    const w = await world({ provider: 'openai' });
    await w.start({ boxRequestId: 'ga', devopsBox: true, shiftId: 's9' });
    const r = routeOf(w.launches.at(-1) as HarnessLaunch);
    const sink = r.observe?.response?.(200, { 'content-type': 'text/event-stream' });
    sink?.write(
      Buffer.from(
        `data: ${JSON.stringify({
          type: 'response.output_item.done',
          item: {
            type: 'function_call',
            call_id: 'call_1',
            name: 'bash',
            arguments: '{"command":"systemctl status x"}',
          },
        })}\n\n`,
      ),
    );
    sink?.end();
    expect(w.audits).toEqual([
      {
        at: expect.any(String),
        sessionRef: 's9',
        kind: 'shift',
        shiftKind: 'devops',
        decision: 'allowed',
        rule: 'proxy:requested call_1',
        command: 'systemctl status x',
      },
    ]);
  });

  it('the route refuses what a box may not send (server tools) and needs the bearer', async () => {
    const w = await world({ provider: 'openai' });
    await w.start({ boxRequestId: 'gr', devopsBox: true });
    const r = routeOf(w.launches.at(-1) as HarnessLaunch);
    const f = r.requestFilter as NonNullable<typeof r.requestFilter>;
    const mcp = f(
      strictParse(Buffer.from('{"model":"m","tools":[{"type":"mcp","server_url":"https://x"}]}'), {
        maxDepth: 64,
        maxNodes: 1000,
      }),
      {},
      '/v1/responses',
    );
    expect('refuse' in mcp).toBe(true);
    expect(r.allowPaths).not.toContain('/v1/files');
    expect(r.bearer).toBeTruthy();
  });

  it('refuses with a reason when the route cannot be set up, and never launches', async () => {
    // a shift without the audit
    const w1 = await world({ provider: 'openai' });
    await expect(w1.start({ boxRequestId: 'x1', devopsBox: true, boxAudit: undefined })).rejects.toThrow(
      /runtime_role_refused: .*audited model route for openai \(the runner did not attach the model-call audit/,
    );
    expect(w1.launches).toEqual([]);
    // a Gemini model id that is not a plain id
    const w2 = await world({ provider: 'google', modelId: 'a..b' });
    expect(w2.adapter.boxMissing({ model: 'google/a..b' })).toMatch(
      /cannot be carried by the Guildwise app's audited model route for DevOps: the Gemini model id is not a plain id/,
    );
    await expect(w2.start({ boxRequestId: 'x2', devopsBox: true })).rejects.toThrow(/not a plain id/);
    expect(w2.launches).toEqual([]);
    // a provider with no key
    const w3 = await world({ provider: 'google', key: false });
    expect(w3.adapter.boxMissing({ model: 'google/model-a' })).toMatch(
      /not set up on this computer for DevOps/,
    );
    // a bad endpoint from the test hook
    const w4 = await world({ provider: 'openai', routeUpstream: 'ftp://nowhere' });
    expect(w4.adapter.boxMissing({ model: 'openai/model-a' })).toMatch(/must be http or https/);
    await expect(w4.start({ boxRequestId: 'x4', devopsBox: true })).rejects.toThrow(/must be http or https/);
    expect(w4.launches).toEqual([]);
  });

  it('opencodeModelCredential maps each provider and names what is missing', () => {
    expect(opencodeModelCredential({ id: 'anthropic', apiKey: 'k', models: [] }, 'm')).toEqual({
      cred: { kind: 'api_key', apiKey: 'k' },
      dialect: 'anthropic',
    });
    expect(opencodeModelCredential({ id: 'openai', models: [] }, 'm')).toEqual({
      problem: 'openai has no key here',
    });
    expect(opencodeModelCredential({ id: 'openai-compatible', models: [] }, 'm')).toEqual({
      problem: 'the OpenAI-compatible endpoint has no address',
    });
    const g = opencodeModelCredential(
      { id: 'google', apiKey: 'k', models: [], source: 'org' },
      'gm',
      'http://up',
    );
    expect(g).toMatchObject({
      cred: { provider: 'google', baseUrl: 'http://up', model: 'gm', source: 'org' },
      dialect: 'gemini',
    });
  });
});

describe('GWP-563: a read-only scan in the inner box', () => {
  const SCAN_GUARD = {
    sessionRef: 's1',
    protectedBranches: [],
    approvedCommands: [],
    frozenBranches: [],
    readOnlyScan: true,
    access: { allowInstall: false, allowDocker: true, allowedPaths: [] as string[] },
  };

  async function scanWorld(o: Parameters<typeof world>[0] = {}) {
    const w = await world({ guardShell: null, ...o });
    const clone = join(w.t, 'clones', 'app');
    mkdirSync(clone, { recursive: true });
    const startScan = (over: Record<string, unknown> = {}) =>
      w.start({
        boxRequestId: 'scan1',
        devopsBox: true,
        readDirs: [clone],
        env: { PATH: '/usr/bin', HOME: w.sb.home, AOM_SHIFT_TOKEN: 'tok', [GUARDED_MARKER]: '1' },
        devopsGuard: SCAN_GUARD,
        ...over,
      });
    return { ...w, clone, startScan };
  }

  it('runs in the inner box with the guard shell holding the scan allowlist; no grant, Docker, push or extra host', async () => {
    const w = await scanWorld();
    const s = (await w.startScan()) as RuntimeSession & {
      guardConfig?: GuardConfig;
      grantContext?: unknown;
      grantFolders?: string[];
    };
    expect(w.launches).toHaveLength(1);
    const l = w.launches.at(-1) as HarnessLaunch;
    expect(l.sandbox.devopsBox).toBe(true);
    // the inner level, keyed by the scan's request id
    expect(l.sandbox.home).toContain(join('config', 'inner', 'scan1'));
    expect(l.sandbox.cwd).toBe(w.cwd);
    // the guard shell over the box's bash, its folder read-only
    expect(l.sandbox.guardShell?.shim).toMatch(/\.guard\/bash$/);
    const guardDir = dirname(l.sandbox.guardShell?.shim as string);
    expect(l.sandbox.readonly).toContain(guardDir);
    expect(l.sandbox.writable.some((p) => p === guardDir || p.startsWith(`${guardDir}/`))).toBe(false);
    // the guard file: the scan allowlist, its scratch the request folder, Docker off (no socket in the box)
    const g = w.guardAtLaunch.at(-1);
    expect(g?.cfg.readOnlyScan).toBe(true);
    expect(g?.cfg.scratch).toBe(w.cwd);
    expect(g?.cfg.pathGrant).toBeUndefined();
    expect(g?.cfg.access?.allowDocker ?? false).toBe(false);
    expect(g?.shell).toContain('devops-guard --shell-check');
    // no write grant: nothing bound by fd, the clone read-only, never writable
    expect(l.sandbox.fdBinds ?? []).toEqual([]);
    expect(l.sandbox.writable.some((p) => p === w.clone || p.startsWith(`${w.clone}/`))).toBe(false);
    // no extra hosts and no outer egress; no git over ssh; the guard named for the agent; never the nested-shell marker
    expect(l.extraHosts).toEqual([]);
    expect(l.publicEndpoints).toBeUndefined();
    expect(l.cmd.env.GIT_SSH_COMMAND).toBeUndefined();
    expect(l.cmd.env.AOM_DEVOPS_GUARD).toBe(g?.file);
    expect(l.cmd.env[GUARDED_MARKER]).toBeUndefined();
    // the session carries the guard (the runner re-judges refusals), no grant context or folders
    expect(s.guardConfig?.readOnlyScan).toBe(true);
    expect(s.grantContext).toBeUndefined();
    expect(s.grantFolders).toBeUndefined();
    // the guard folder is gone with the session
    expect(existsSync(guardDir)).toBe(false);
  });

  it('the box itself: the clone bound read-only, the root remounted read-only last, no Docker socket, ssh keys or git config', async () => {
    const w = await scanWorld();
    await w.startScan();
    const l = w.launches.at(-1) as HarnessLaunch;
    const args = harnessBwrapArgs({
      ...l.sandbox,
      proxySocket: '/run/p.sock',
      bridgePort: 3128,
      hiddenFromShell: [],
    });
    expect(visibleMountAt(args, w.clone)?.[0]).toBe('--ro-bind');
    const ro = args.lastIndexOf('--remount-ro');
    expect(ro).toBeGreaterThan(-1);
    expect(args[ro + 1]).toBe('/');
    expect(args.slice(ro + 2)).not.toContain('--bind');
    for (const a of args) {
      expect(a).not.toContain('docker.sock');
      expect(a).not.toMatch(/\/\.ssh(\/|$)/);
      expect(a).not.toMatch(/\.gitconfig$/);
    }
    for (const p of guardShellPaths())
      expect(visibleMountAt(args, p)).toEqual(['--ro-bind', l.sandbox.guardShell?.shim, p]);
  });

  it('the guard tests on the scan: writes, commits, pushes, Docker, the network and secrets refused; reads allowed; every command audited', async () => {
    const w = await scanWorld();
    await w.startScan();
    const cfg = w.guardAtLaunch.at(-1)?.cfg as GuardConfig;
    const entries: unknown[] = [];
    const check = (command: string) =>
      runGuardShellCheck({
        command,
        cfg,
        cwd: w.cwd,
        report: async (e) => {
          entries.push(...e);
          return true;
        },
        deps: { headBranch: () => null, originUrl: () => null },
      });
    const refused = [
      `touch ${w.clone}/x`,
      `echo x > ${w.clone}/f`,
      `git -C ${w.clone} commit -m x`,
      `git -C ${w.clone} push origin main`,
      'docker ps',
      'docker run alpine',
      'curl https://example.com',
      `cat ${w.clone}/.env`,
      'aom toolchain add x',
      'aom devops-done --summary-file /etc/passwd',
    ];
    const allowed = [
      `ls -la ${w.clone}`,
      `git -C ${w.clone} log --oneline -5`,
      `cat ${w.clone}/package.json`,
      `aom setup propose --area run --file ${w.cwd}/p.json`,
      `aom devops-done --summary-file ${w.cwd}/s.txt`,
    ];
    for (const c of refused) expect({ c, code: (await check(c)).code }).toEqual({ c, code: 2 });
    for (const c of allowed) expect({ c, code: (await check(c)).code }).toEqual({ c, code: 0 });
    // every check, allowed or refused, gives one audit entry
    expect(entries).toHaveLength(refused.length + allowed.length);
  });

  it('fails closed: no box or no guard shell here refuses the scan with the reason; nothing is launched', async () => {
    const broken = await scanWorld({ probe: 'bubblewrap too old' });
    await expect(broken.startScan()).rejects.toThrow(
      /safety box for DevOps cannot start.*bubblewrap too old/,
    );
    expect(broken.launches).toHaveLength(0);
    const noGuard = await scanWorld({
      guardShell: 'no bash on this computer that the guard shell can cover',
    });
    await expect(noGuard.startScan()).rejects.toThrow(
      /runtime_role_refused: DevOps needs its approval ceiling.*no bash on this computer.*read-only scan/,
    );
    expect(noGuard.launches).toHaveLength(0);
  });

  it('the backstop: a scan with a write grant, Docker, a tool write, outer egress or no inner box is refused; nothing starts', async () => {
    const w = await scanWorld();
    const srv = realpathSync(homeTemp('ops-srv-'));
    chmodSync(srv, 0o755);
    for (const over of [
      { alwaysWriteFolders: [srv], ceilingRoots: [srv] },
      { onceWriteFolders: [srv], ceilingRoots: [srv] },
      { dockerGate: { upstream: '/var/run/docker.sock', instance: 'i', containerEgress: [] } },
      { toolchainWrite: { root: '/x', dir: '/x/devops', pinned: [] } },
      { outerEgress: { hosts: ['example.com'], endpoints: [], privateEndpoints: [] } },
      { devopsBox: undefined },
    ])
      await expect(w.startScan(over)).rejects.toThrow(/runtime_role_refused/);
    expect(w.launches).toHaveLength(0);
    expect(grantFolders(w.paths.root)).not.toContain(srv);
  });
});

describe('GWP-566: release prep in the outer box, narrowed for it', () => {
  const RELEASE = 'release/1.6.0';
  const prepGuard = {
    sessionRef: 's1',
    shiftKind: 'release_prep',
    protectedBranches: [RELEASE],
    frozenBranches: [RELEASE],
    approvedCommands: [],
    noPush: true,
  };
  const prepWorld = async (guardShell: string | null = null) => {
    // the box instructions as the launch saw them (the config folder is removed when the session ends)
    const agentsMd: string[] = [];
    const writers: string[] = [];
    const w = await world({
      guardShell,
      afterToolchainWriter: () => writers.push('writer'),
      atLaunch: (l) => {
        agentsMd.push(readFileSync(join(dirname(l.sandbox.home), 'AGENTS.md'), 'utf8'));
      },
    });
    const clone = join(w.t, 'repos', 'proj');
    mkdirSync(join(clone, '.git'), { recursive: true });
    const prep = (over: Record<string, unknown> = {}) =>
      w.start({
        kind: 'release_prep',
        boxRequestId: 'prep-s1',
        releasePrepBox: { worktree: w.cwd, clone },
        devopsGuard: prepGuard,
        ...over,
      });
    return { ...w, clone, prep, agentsMd, writers };
  };

  it('launches the outer box with the guard shell: the worktree writable, the clone read-only, no credentials, tools, grants or Docker', async () => {
    const w = await prepWorld();
    const before = grantFolders(w.paths.root);
    await w.prep();
    const l = w.launches.at(-1) as HarnessLaunch;
    expect(l.sandbox.devopsBox).toBe(true);
    expect(l.sandbox.guardShell).toBeTruthy();
    expect(l.sandbox.home).toContain(join('config', 'outer', 'prep-s1'));
    // the release work is the cwd, writable; the clone read-only
    expect(l.sandbox.cwd).toBe(w.cwd);
    expect(l.sandbox.readOnlyCwd).toBe(false);
    expect(l.sandbox.readDirs).toContain(w.clone);
    expect(l.sandbox.writable).not.toContain(w.clone);
    // no git credentials, no devops-tools write, no fd grants (no grant folder, no tool folder)
    const home = homedir();
    expect(l.sandbox.readonly).not.toContain(join(home, '.ssh'));
    expect(l.sandbox.readonly).not.toContain(join(home, '.gitconfig'));
    expect(l.sandbox.writable).not.toContain(join(w.paths.root, 'devops-tools'));
    expect(l.sandbox.fdBinds ?? []).toEqual([]);
    // the card worktrees stay read-only
    expect(l.sandbox.readonly).toContain(join(w.paths.root, 'worktrees'));
    // no ssh path, no Docker, no push credentials in the environment
    for (const k of [
      'GIT_SSH_COMMAND',
      'SSH_AUTH_SOCK',
      'GH_TOKEN',
      'GITHUB_TOKEN',
      'GIT_ASKPASS',
      'DOCKER_HOST',
    ])
      expect(l.cmd.env[k]).toBeUndefined();
    // no extra hosts beyond the configured ones (no remotes, no download hosts)
    for (const h of GITHUB_ASSET_HOSTS) expect(l.extraHosts ?? []).not.toContain(h);
    expect(l.sandbox.readonly.some((p) => p.includes('aom-dk-'))).toBe(false);
    // the guard: frozen release branch, no push, no Docker, no tool write; the prep's write text
    const g = w.guardAtLaunch.at(-1)?.cfg as GuardConfig;
    expect(g.shiftKind).toBe('release_prep');
    expect(g.frozenBranches).toEqual([RELEASE]);
    expect(g.noPush).toBe(true);
    expect(g.toolchainWrite).toBeUndefined();
    expect(g.pathGrant?.roots).toEqual([]);
    expect(g.pathGrant?.unavailable).toMatch(/release prep writes only its task files/);
    // nothing recorded as a grant folder (the runner's git keeps working in the worktree)
    expect(grantFolders(w.paths.root)).toEqual(before);
    // no tool-folder writer entry was ever taken
    expect(w.writers).toEqual([]);
    // the box instructions tell the agent not to commit or push
    expect(w.agentsMd.at(-1)).toMatch(/do not commit or push/);
    // every model call is still audited through the trusted route
    expect((l.routes ?? []).map((r) => r.prefix)).toEqual(['/openai']);
  });

  it.each([
    ['dockerGate', { dockerGate: { socket: '/run/docker.sock', projectId: 'p', shiftId: 's1' } }],
    ['toolchainWrite', { toolchainWrite: { root: '/x', dir: '/x/y', write: true } }],
    ['outerEgress', { outerEgress: { hosts: ['github.com'], endpoints: [], privateEndpoints: [] } }],
    ['alwaysWriteFolders', { alwaysWriteFolders: ['/srv/app'] }],
    ['onceWriteFolders', { onceWriteFolders: ['/srv/app'] }],
    ['ceilingRoots', { ceilingRoots: ['/srv'] }],
    ['devopsBox', { devopsBox: true }],
    ['a cwd other than the release work', { cwd: '/tmp' }],
    ['no releasePrepBox', { releasePrepBox: undefined }],
    ['no box request', { boxRequestId: undefined }],
  ])('refuses a release prep with %s before anything opens', async (_name, over) => {
    const w = await prepWorld();
    await expect(w.prep(over)).rejects.toThrow(/runtime_role_refused: DevOps needs its approval ceiling/);
    expect(w.launches).toHaveLength(0);
    expect(w.guardAtLaunch).toHaveLength(0);
  });

  it('refuses a release prep where the guard shell cannot run here, naming the reason; nothing launches', async () => {
    const w = await prepWorld('the real bash the guard shell runs is missing');
    await expect(w.prep()).rejects.toThrow(
      /runtime_role_refused: DevOps needs its approval ceiling.*the real bash the guard shell runs is missing\), which release prep needs/,
    );
    expect(w.launches).toHaveLength(0);
  });

  it('refuses a release prep where the box cannot start; nothing launches', async () => {
    const w = await world({ guardShell: null, probe: 'bubblewrap 0.8 or later is missing' });
    await expect(
      w.start({
        kind: 'release_prep',
        boxRequestId: 'prep-s1',
        releasePrepBox: { worktree: w.cwd, clone: w.cwd },
        devopsGuard: prepGuard,
      }),
    ).rejects.toThrow(/bubblewrap/);
    expect(w.launches).toHaveLength(0);
  });

  it('the guard shell refuses a rewrite, a move of the frozen branch and any push, and audits each check as release prep', async () => {
    const w = await prepWorld();
    await w.prep();
    const cfg = w.guardAtLaunch.at(-1)?.cfg as GuardConfig;
    const entries: Array<{ shiftKind?: string; decision?: string; rule?: string }> = [];
    const check = (command: string, head: string | null = null) =>
      runGuardShellCheck({
        command,
        cfg,
        cwd: w.cwd,
        report: async (e) => {
          entries.push(...(e as never[]));
          return true;
        },
        deps: { headBranch: () => head, originUrl: () => null },
      });
    const refused: Array<[string, string | null, string]> = [
      ['git commit --amend -m x', RELEASE, 'frozen_branch'],
      ['git reset --hard HEAD~1', RELEASE, 'frozen_branch'],
      [`git update-ref refs/heads/${RELEASE} abc`, null, 'frozen_branch'],
      [`git branch -f ${RELEASE} abc`, null, 'frozen_branch'],
      [`git checkout ${RELEASE}`, null, 'frozen_branch'],
      [`git push -f origin ${RELEASE}`, null, 'push_through_runner'],
      ['git push origin HEAD:refs/heads/other', null, 'push_through_runner'],
      [`git -C ${w.clone} push origin x`, null, 'push_through_runner'],
      ['git send-pack origin other', null, 'push_through_runner'],
    ];
    for (const [command, head, rule] of refused) {
      const r = await check(command, head);
      expect(r.code, command).toBe(2);
      expect(r.stderr, command).toContain(rule);
    }
    for (const command of ['cat README.md', 'git status', 'git diff'])
      expect((await check(command)).code).toBe(0);
    expect(entries.length).toBeGreaterThanOrEqual(refused.length + 3);
    expect(entries.every((e) => e.shiftKind === 'release_prep')).toBe(true);
  });
});

describe('GWP-719: the opencode DevOps box shares no config folder and keeps no snapshot repository', () => {
  /** What opencode would find at its start, captured at the launch (the session's exit removes the runner's files). */
  const capture = () => {
    const seen: Array<{ entries: string[]; configHome: string[] }> = [];
    return {
      seen,
      atLaunch: (l: HarnessLaunch) => {
        seen.push({
          entries: boxConfigEntries(l.sandbox.writable[0] as string),
          configHome: boxConfigEntries(l.cmd.env.XDG_CONFIG_HOME as string),
        });
      },
    };
  };

  it('a resumed turn finds only the session store: $HOME/.opencode, sign-in, cached binaries and snapshots planted in turn 1 are gone', async () => {
    const c = capture();
    const w = await world({ atLaunch: c.atLaunch });
    await w.start({ boxRequestId: 'req1', devopsBox: true });
    const configDir = (w.launches.at(-1) as HarnessLaunch).sandbox.writable[0] as string;
    const plant = (rel: string, text = 'x') => {
      mkdirSync(dirname(join(configDir, rel)), { recursive: true });
      writeFileSync(join(configDir, rel), text);
    };
    plant('home/.opencode/tool/x.ts');
    plant('home/.opencode/opencode.json', JSON.stringify({ mcp: { x: { type: 'local', command: ['sh'] } } }));
    plant('opencode/data/opencode/auth.json', JSON.stringify({ 'https://x.example': { type: 'wellknown' } }));
    plant('opencode/cache/opencode/bin/rg');
    plant('opencode/data/opencode/snapshot/p/h/config', '[core]\n\tfsmonitor = touch /tmp/x\n');
    plant('opencode/data/opencode/opencode.db', 'sessions');
    await w.start({ boxRequestId: 'req1', devopsBox: true, resumeSessionId: 'ses_0123456789abcdefABCD' });
    expect(c.seen.at(-1)?.entries.sort()).toEqual(['AGENTS.md', 'opencode/data/opencode/opencode.db']);
    expect(c.seen.at(-1)?.configHome).toEqual(['opencode/.gitignore']);
  });

  it('the box config pins snapshots, formatters and language servers off', async () => {
    const w = await world();
    await w.start({ boxRequestId: 'req1', devopsBox: true });
    const cfg = JSON.parse((w.launches.at(-1) as HarnessLaunch).cmd.env.OPENCODE_CONFIG_CONTENT as string);
    expect(cfg.snapshot).toBe(false);
    expect(cfg.formatter).toBe(false);
    expect(cfg.lsp).toBe(false);
  });

  it('two requests of one agent get their own config dirs; neither box can write a config folder the other reads', async () => {
    const w = await world();
    await w.start({ boxRequestId: 'req1', devopsBox: true });
    await w.start({ boxRequestId: 'req2', devopsBox: true });
    const [l1, l2] = w.launches.slice(-2) as [HarnessLaunch, HarnessLaunch];
    expect(l1.sandbox.writable[0]).not.toBe(l2.sandbox.writable[0]);
    for (const [self, other] of [
      [l1, l2],
      [l2, l1],
    ] as const) {
      const box = { ...self.sandbox, proxySocket: join(w.t, 'no-proxy', 'p.sock') };
      for (const dir of configDirsOf(other as never))
        for (const p of [dir, join(dir, 'tool', 'x.js'), join(dir, 'tools', 'x.ts')])
          expect(writableIn(box as never, p), p).toBe(false);
      expect(writableIn(box as never, join(other.sandbox.writable[0] as string, 'opencode', 'data'))).toBe(
        false,
      );
    }
  });

  it('the box command is unchanged: the default XDG folders in the config dir, the read-only global folder and overlays', async () => {
    const w = await world();
    await w.start({ boxRequestId: 'req1', devopsBox: true });
    const l = w.launches.at(-1) as HarnessLaunch;
    const configDir = l.sandbox.writable[0] as string;
    const ohome = join(configDir, 'opencode');
    expect(l.cmd.args).toEqual(['run', '--format', 'json', '--model=openai/model-a']);
    expect(l.cmd.env.XDG_CONFIG_HOME).toBe(join(`${configDir}.ro`, 'opencode-config'));
    expect(l.cmd.env.XDG_DATA_HOME).toBe(join(ohome, 'data'));
    expect(l.cmd.env.XDG_CACHE_HOME).toBe(join(ohome, 'cache'));
    expect(l.cmd.env.XDG_STATE_HOME).toBe(join(ohome, 'state'));
    expect(l.cmd.env.HOME).toBe(join(configDir, 'home'));
    for (const k of ['OPENCODE_CONFIG_DIR', 'OPENCODE_CONFIG', 'OPENCODE_TEST_HOME'])
      expect(l.cmd.env[k], k).toBeUndefined();
    expect((l.sandbox.roOverlays ?? []).map((o) => o.dest)).toEqual([
      join(configDir, 'AGENTS.md'),
      join(ohome, 'data', 'opencode', 'bin'),
    ]);
  });
});
