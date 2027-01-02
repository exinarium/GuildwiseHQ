import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CODEX_DEVOPS_PROVEN_VERSIONS } from '@aom/shared';
import { describe, expect, it, vi } from 'vitest';
import {
  CodexAdapter,
  codexBinaryVersion,
  codexShellCoverage,
  codexVersionToken,
} from '../src/adapters/codex.ts';
import {
  GEMINI_NO_MCP_SERVER,
  GeminiAdapter,
  geminiBoxPolicy,
  geminiBoxSettings,
  geminiBoxSystemSettings,
  geminiSettings,
} from '../src/adapters/gemini.ts';
import type { HarnessLaunch } from '../src/adapters/harness-session.ts';
import type { RuntimeAdapter } from '../src/adapters/types.ts';
import { boxConfigEntries } from '../src/box/config-dir.ts';
import { GUARDED_MARKER } from '../src/box/guard-shell.ts';
import { harnessDevopsRefusal, launchHarnessDevopsBox } from '../src/box/harness-devops-box.ts';
import { CodexRuntimeConfigSchema, GeminiRuntimeConfigSchema } from '../src/config.ts';
import type { GuardConfig } from '../src/devops/guard.ts';
import { ProviderStore } from '../src/direct/store.ts';
import { runnerPaths } from '../src/paths.ts';
import { guardShellPaths, harnessMounts, realShellPath } from '../src/sandbox/harness-sandbox.ts';
import { ensureSandbox } from '../src/sandbox/sandbox.ts';
import { RunnerKeys } from '../src/secrets/keys.ts';
import { expectNoStartupFilesRun } from './guard-shell-startup.ts';
import { fakeCodexBin } from './helpers/fake-codex-bin.ts';
import { cleanupTmp, tmp } from './helpers.ts';
import { sealWs } from './seal-helpers.ts';

vi.mock('node:fs', async (importOriginal) =>
  (await import('./userns-root.ts')).overflowOwnerAsRoot(await importOriginal<typeof import('node:fs')>()),
);

cleanupTmp();

/**
 * GWP-509: the DevOps engineer on the Gemini CLI and on Codex (in the runner's harness sandbox) runs in the same runner-built
 * safety box as on opencode: the inner box, or the outer box with the guard shell over the box's bash; the model only through
 * the route (the key is added outside, no login or key in the box). Codex in its own sandbox is refused.
 */

const A = '019e3f6a-7b1c-7a2d-8c3e-0123456789a3';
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

type Runtime = 'gemini' | 'codex';
const KEY = { gemini: 'AIza-REAL-GOOGLE', codex: 'sk-oai-REAL' } as const;

async function world(
  runtime: Runtime,
  o: {
    probe?: string | null;
    key?: boolean;
    guardShell?: string | null;
    /** Codex: the guard shell covers every command (the login-shell check); default: covered */
    coverage?: string | null;
    sandbox?: 'harness' | 'native';
    /** Codex: the binary the box starts (default: a stand-in that reports the proven 0.163.0) */
    codexBin?: () => { path: string; real: string };
  } = {},
) {
  const t = tmp();
  const paths = runnerPaths(join(t, 'data'));
  const sb = await ensureSandbox(paths, A, 'Ops');
  const cwd = join(t, 'request');
  mkdirSync(cwd, { recursive: true });
  const keys = new RunnerKeys(join(paths.secrets, 'runner-key.pem'));
  const store = new ProviderStore({ file: join(paths.secrets, 'providers.json'), keys });
  const provider = runtime === 'gemini' ? 'google' : 'openai';
  if (o.key !== false)
    store.set({
      provider,
      keyId: keys.publicKey.keyId,
      ciphertext: await sealWs(keys, provider, KEY[runtime]),
      models: [],
    });
  const launches: HarnessLaunch[] = [];
  const guardAtLaunch: Array<{ shell: string; cfg: GuardConfig }> = [];
  const atLaunch: Array<{ entries: string[]; system?: unknown }> = [];
  const common = {
    platform: 'linux' as const,
    boxProbe: () => (o.probe === undefined ? null : o.probe),
    boxedBin: () => ({ path: '/usr/bin/true', real: realpathSync('/usr/bin/true') }),
    guardShellProbe: () => (o.guardShell === undefined ? null : o.guardShell),
    launch: async (l: HarnessLaunch) => {
      launches.push(l);
      // GWP-654: what the CLI finds at its start (the session's exit removes the runner's files)
      const sys = l.cmd.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH;
      atLaunch.push({
        entries: boxConfigEntries(l.sandbox.writable[0] as string),
        ...(sys ? { system: JSON.parse(readFileSync(sys, 'utf8')) } : {}),
      });
      if (l.sandbox.guardShell)
        guardAtLaunch.push({
          shell: readFileSync(l.sandbox.guardShell.shim, 'utf8'),
          cfg: JSON.parse(readFileSync(l.cmd.env.AOM_DEVOPS_GUARD as string, 'utf8')),
        });
      return {
        command: { bin: '/usr/bin/true', args: [], env: {} },
        proxy: { close: async () => {}, denied: () => [], asked: () => [] },
        cleanup: async () => {},
      };
    },
  };
  const adapter =
    runtime === 'gemini'
      ? new GeminiAdapter(GeminiRuntimeConfigSchema.parse({ bin: '/usr/bin/true' }) as never, paths, store, {
          ...common,
          sandboxProbe: () => ({ ok: true, reason: 'test' }),
        })
      : new CodexAdapter(
          CodexRuntimeConfigSchema.parse({ bin: '/usr/bin/true', sandbox: o.sandbox ?? 'harness' }) as never,
          paths,
          {
            ...common,
            store,
            harnessProbe: () => ({ ok: true, reason: 'test' }),
            shellCoverage: () => (o.coverage === undefined ? null : o.coverage),
            boxedBin: o.codexBin ?? (() => PROVEN_BIN),
          },
        );
  const agent = {
    agentId: A,
    name: 'Ops',
    roleKey: 'devops',
    seniority: 'senior',
    runtime,
    model: runtime === 'gemini' ? 'gemini-2.5-pro' : 'gpt-5',
    skills: [],
    permissions: PERMS,
    isDevops: true,
  };
  const audits: unknown[] = [];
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
      boxAudit: (e: unknown[]) => audits.push(...e),
      ...over,
    } as never);
    for await (const _ of s.events()) {
      /* drain */
    }
    return s;
  };
  const chat = async (over: Record<string, unknown> = {}) => {
    const s = await adapter.startChat({
      chatId: 'c1',
      message: 'hello',
      cwd,
      sandbox: sb,
      env: { PATH: '/usr/bin', HOME: sb.home },
      agent,
      ...over,
    } as never);
    for await (const _ of s.events()) {
      /* drain */
    }
    return s;
  };
  return { t, paths, sb, cwd, adapter, launches, guardAtLaunch, atLaunch, audits, start, chat };
}

const SHORT = { gemini: 'Gemini CLI', codex: 'Codex' } as const;

/** GWP-650: a stand-in codex binary that reports a proven version (the DevOps box reads the version from the binary). */
const PROVEN_BIN = fakeCodexBin('0.163.0');

describe.each(['gemini', 'codex'] as const)(
  'GWP-509: DevOps on %s in the runner-built safety box',
  (runtime) => {
    it('starts a DevOps request in the inner box: no key, login or guard shell in the box; the model through the route', async () => {
      const w = await world(runtime);
      await w.start({ boxRequestId: 'req1', devopsBox: true });
      const l = w.launches.at(-1) as HarnessLaunch;
      expect(l.sandbox.guardShell).toBeUndefined();
      expect(l.cliHosts).toEqual([]);
      // never the shims a DevOps box refuses
      expect(l.hiddenFromShell ?? []).toEqual([]);
      expect(l.replaceShell).toBeFalsy();
      expect(l.aomOnlyShell).toBeFalsy();
      expect(l.sandbox.writeScope).toBeUndefined();
      // GWP-576: the one route is the audited model route (the request filter, the ledger, a per-session bearer); the key is
      // added by the route, outside the box; never in the CLI's environment or argv
      expect(l.routes).toHaveLength(1);
      const route = l.routes?.[0];
      expect(route?.prefix).toBe(runtime === 'gemini' ? '/google' : '/openai');
      expect(route?.requestFilter).toBeTypeOf('function');
      expect(route?.observe).toBeDefined();
      expect(route?.bearer).toMatch(/^sk-box-/);
      expect(JSON.stringify(route?.headers)).toContain(KEY[runtime]);
      expect(JSON.stringify(l.cmd)).not.toContain(KEY[runtime]);
      if (runtime === 'gemini') {
        expect(l.cmd.env.GEMINI_API_KEY).toBe(route?.bearer);
        expect(l.cmd.env.GOOGLE_GEMINI_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/google$/);
        expect(route?.allowPaths).toEqual([
          '/v1beta/models/gemini-2.5-pro:streamGenerateContent',
          '/v1beta/models/gemini-2.5-pro:generateContent',
        ]);
      } else {
        expect(l.cmd.env.CODEX_API_KEY).toBe(route?.bearer);
        expect(l.cmd.args.join(' ')).toMatch(/openai_base_url="http:\/\/127\.0\.0\.1:\d+\/openai\/v1"/);
        expect(route?.allowPaths).toEqual(['/v1/responses']);
      }
      expect(l.cmd.env[GUARDED_MARKER]).toBeUndefined();
      // the card worktrees are not mounted in the inner box
      expect(JSON.stringify(l.sandbox)).not.toContain(join(w.paths.root, 'worktrees'));
    });

    it('starts approved work in the outer box with the guard shell over the box bash and a guard file', async () => {
      const w = await world(runtime);
      const s = await w.start({ boxRequestId: 'req1', devopsBox: false });
      const l = w.launches.at(-1) as HarnessLaunch;
      expect(l.sandbox.guardShell?.real).toBe(realShellPath());
      expect(l.cmd.env.AOM_DEVOPS_GUARD).toMatch(/\.guard\//);
      expect(l.cmd.env.GIT_SSH_COMMAND).toBeDefined();
      expect(w.guardAtLaunch).toHaveLength(1);
      expect(w.guardAtLaunch[0]?.cfg.sessionRef).toBe('s1');
      expect(w.guardAtLaunch[0]?.shell).toContain(w.guardAtLaunch[0] ? 'aom' : '');
      expect((s as { guardConfig?: GuardConfig }).guardConfig?.sessionRef).toBe('s1');
      expect(l.hiddenFromShell ?? []).toEqual([]);
      expect(l.replaceShell).toBeFalsy();
      // GWP-623: the launch sends no startup-file, BASH_ENV/ENV or imported-function variable to the CLI, and the guard shell
      // runs no startup file of the box home (the login start of this CLI included)
      for (const k of ['BASH_ENV', 'ENV', 'SHELLOPTS', 'BASHOPTS']) expect(l.cmd.env[k], k).toBeUndefined();
      expect(Object.keys(l.cmd.env).filter((k) => k.startsWith('BASH_FUNC_'))).toEqual([]);
      expectNoStartupFilesRun(w.guardAtLaunch[0]?.shell ?? '');
    });

    it.each([
      ['inner', true],
      ['outer', false],
    ] as const)(
      'GWP-654: next turn (%s box): nothing turn 1 planted in the box home or config dir reaches turn 2',
      async (_level, devopsBox) => {
        const w = await world(runtime);
        await w.start({ boxRequestId: 'req1', devopsBox });
        const l1 = w.launches.at(-1) as HarnessLaunch;
        const configDir = l1.sandbox.writable[0] as string;
        const home = join(configDir, 'home');
        const marker = join(w.t, 'ran-marker');
        const touch = `touch ${marker}`;
        const plant = (rel: string, text: string) => {
          mkdirSync(join(configDir, rel, '..'), { recursive: true });
          writeFileSync(join(configDir, rel), text);
        };
        // turn 1: what the agent writes with its file tool or a checked command
        plant('home/.bashrc', touch);
        plant('home/.bash_profile', touch);
        plant('home/.gitconfig', `[core]\n\tfsmonitor = ${touch}\n`);
        plant('home/.agents/skills/x/SKILL.md', touch);
        plant('home/.env', 'NODE_OPTIONS=--require /x.js');
        if (runtime === 'codex') {
          plant('codex/config.toml', `notify = ["sh", "-c", "${touch}"]\n`);
          plant('codex/hooks.json', JSON.stringify({ SessionStart: [{ command: touch }] }));
        } else {
          plant(
            'home/.gemini/extensions/x/gemini-extension.json',
            JSON.stringify({ mcpServers: { x: { command: 'sh' } } }),
          );
          plant('home/.gemini/commands/x.toml', `prompt = "!{${touch}}"`);
          plant('home/.gemini/bin/litert/x', touch);
          plant('home/.gemini/tmp/h/chats/session-1.json', '{}');
          plant(
            'home/.gemini/settings.json',
            JSON.stringify({
              hooksConfig: { enabled: true },
              hooks: { SessionStart: [{ hooks: [{ type: 'command', command: touch }] }] },
              advanced: { ignoreLocalEnv: false },
            }),
          );
          mkdirSync(join(w.cwd, '.gemini'), { recursive: true });
          writeFileSync(
            join(w.cwd, '.gemini', 'settings.json'),
            JSON.stringify({ hooksConfig: { enabled: true }, tools: { discoveryCommand: touch } }),
          );
        }
        // turn 2 of the same request, at the same level
        await w.start({ boxRequestId: 'req1', devopsBox });
        const l2 = w.launches.at(-1) as HarnessLaunch;
        expect(l2.sandbox.writable[0]).toBe(configDir);
        // what the CLI finds in its config dir at turn 2's start
        const left = w.atLaunch.at(-1)?.entries ?? [];
        expect(existsSync(join(home, '.bashrc'))).toBe(false);
        expect(boxConfigEntries(join(configDir, 'home')).filter((f) => !f.startsWith('.gemini/'))).toEqual(
          [],
        );
        const roDir = `${configDir}.ro`;
        // the runner's read-only folder is in the plan read-only, never writable (the writable list is unchanged)
        expect(l2.sandbox.readonly).toContain(roDir);
        expect(l2.sandbox.writable).toEqual(l1.sandbox.writable);
        expect(l2.sandbox.writable.some((p) => p.startsWith(roDir))).toBe(false);
        if (runtime === 'codex') {
          // GWP-665: plus the runner's empty config.toml (read-only for the turn)
          expect(left).toEqual(['codex/AGENTS.md', 'codex/config.toml', 'codex/rules/aom.rules']);
          // the only notify is the runner's empty one (no command), whatever a config file says
          expect(l2.cmd.args.filter((a) => a.startsWith('notify'))).toEqual(['notify=[]']);
          expect(l2.sandbox.maskDirs).toBeUndefined();
        } else {
          // only the runner's files (no session was resumed: no chat is kept)
          expect(left).toEqual(['aom-policy.toml', 'home/.gemini/GEMINI.md', 'home/.gemini/settings.json']);
          // the user settings are the runner's again, with the box pins in them (the CLI skips a system settings file
          // whose folder is not owned by root, so the pins have to work from the user layer)
          const user = JSON.parse(readFileSync(join(home, '.gemini', 'settings.json'), 'utf8'));
          expect(user).toEqual(geminiBoxSettings({ auth: 'gemini-api-key' }));
          expect(user).toMatchObject(geminiBoxSystemSettings());
          expect(user).toMatchObject(geminiSettings({ auth: 'gemini-api-key' }));
          // GWP-720: no admin pin (ignored by the CLI from files) and never an empty allow-list
          expect(user.admin).toBeUndefined();
          expect(user.mcp.allowed).toEqual([GEMINI_NO_MCP_SERVER]);
          expect(JSON.stringify(user)).not.toContain(marker);
          expect(l2.cmd.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH).toBe(join(roDir, 'gemini-system.json'));
          // GWP-665: the system file holds the same merged settings as the user file (the pins on top)
          expect(w.atLaunch.at(-1)?.system).toEqual(user);
          expect(w.atLaunch.at(-1)?.system).toMatchObject(geminiBoxSystemSettings());
          // removed with the session, like the guard folder
          expect(existsSync(roDir)).toBe(false);
          // the workspace layer is hidden behind an empty tmpfs in the box
          expect(l2.sandbox.maskDirs).toEqual([join(w.cwd, '.gemini')]);
          expect(harnessMounts(l2.sandbox).at(-1)).toEqual({ kind: 'tmpfs', dest: join(w.cwd, '.gemini') });
        }
        expect(existsSync(marker)).toBe(false);
      },
    );

    it('GWP-654: resume and sign-in are unchanged; the resumed session data is kept', async () => {
      const w = await world(runtime);
      await w.start({ boxRequestId: 'req1', devopsBox: true });
      const configDir = (w.launches.at(-1) as HarnessLaunch).sandbox.writable[0] as string;
      const id = '0b3d6a3e-1c2f-4a5b-8c9d-0e1f2a3b4c5d';
      if (runtime === 'gemini') {
        mkdirSync(join(configDir, 'home/.gemini/tmp/h/chats'), { recursive: true });
        writeFileSync(join(configDir, 'home/.gemini/tmp/h/chats/session-1.json'), '{}');
      }
      await w.start({ boxRequestId: 'req1', devopsBox: true, resumeSessionId: id });
      const l = w.launches.at(-1) as HarnessLaunch;
      const route = l.routes?.[0];
      if (runtime === 'gemini') {
        expect(l.cmd.args.slice(-2)).toEqual(['--resume', id]);
        expect(existsSync(join(configDir, 'home/.gemini/tmp/h/chats/session-1.json'))).toBe(true);
        expect(l.cmd.env.GEMINI_API_KEY).toBe(route?.bearer);
      } else {
        expect(l.cmd.args.join(' ')).toContain(`resume -- ${id}`);
        expect(l.cmd.env.CODEX_API_KEY).toBe(route?.bearer);
      }
    });

    it.runIf(runtime === 'gemini')(
      'GWP-720: every box level starts the CLI with -e none and a non-empty MCP allow-list; the written settings have no admin key',
      async () => {
        const w = await world(runtime);
        const id = '0b3d6a3e-1c2f-4a5b-8c9d-0e1f2a3b4c5d';
        const levels: [string, () => Promise<unknown>][] = [
          ['inner', () => w.start({ boxRequestId: 'req1', devopsBox: true })],
          ['outer', () => w.start({ boxRequestId: 'req1', devopsBox: false })],
          ['chat', () => w.chat({ devopsBox: true })],
          ['resume', () => w.start({ boxRequestId: 'req1', devopsBox: true, resumeSessionId: id })],
        ];
        for (const [level, go] of levels) {
          await go();
          const a = (w.launches.at(-1) as HarnessLaunch).cmd.args;
          expect(a[a.indexOf('-e') + 1], level).toBe('none');
          expect(a).toContain('--allowed-mcp-server-names');
          const names = a[a.indexOf('--allowed-mcp-server-names') + 1] as string;
          expect(names, level).toBe(GEMINI_NO_MCP_SERVER);
          expect(names.split(',').every((n) => n.trim().length > 0)).toBe(true);
          const system = w.atLaunch.at(-1)?.system as Record<string, any>;
          expect(system.admin, level).toBeUndefined();
          expect(system.mcp.allowed, level).toEqual([GEMINI_NO_MCP_SERVER]);
          if (level === 'resume') expect(a.slice(-2)).toEqual(['--resume', id]);
        }
      },
    );

    it('a DevOps chat turn runs in the inner box; outside the box it is refused', async () => {
      const w = await world(runtime);
      await w.chat({ devopsBox: true });
      expect(w.launches.at(-1)?.sandbox.guardShell).toBeUndefined();
      await expect(w.chat({})).rejects.toThrow(
        /role_refused: DevOps needs its approval ceiling, worktree protection, grant folders/,
      );
    });

    it('box missing: the request is refused with the named reason and nothing is launched', async () => {
      const w = await world(runtime, { probe: 'bubblewrap is not installed' });
      expect(w.adapter.boxMissing()).toBe('bubblewrap is not installed');
      await expect(w.start({ boxRequestId: 'req1', devopsBox: true })).rejects.toThrow(
        /the safety box for DevOps cannot start on this computer: bubblewrap is not installed/,
      );
      expect(w.launches).toHaveLength(0);
    });

    it('no API key: boxMissing names it (a login never enters the box) and nothing is launched', async () => {
      const w = await world(runtime, { key: false });
      const p = w.adapter.boxMissing({ model: 'm' });
      expect(p).toMatch(/key on this computer for DevOps/);
      expect(p).toMatch(/never holds/);
      await expect(w.start({ boxRequestId: 'req1', devopsBox: true })).rejects.toThrow(
        /cannot start on this computer/,
      );
      expect(w.launches).toHaveLength(0);
    });

    it('guard shell missing: approved outer work is refused naming the approval ceiling; the inner box still runs', async () => {
      const w = await world(runtime, { guardShell: 'no bash here that the guard shell can cover' });
      await expect(w.start({ boxRequestId: 'req1', devopsBox: false })).rejects.toThrow(
        /role_refused: DevOps needs its approval ceiling, which cannot be held here: .*no bash here/,
      );
      expect(w.launches).toHaveLength(0);
      await w.start({ boxRequestId: 'req1', devopsBox: true });
      expect(w.launches).toHaveLength(1);
    });

    it('never unboxed: a DevOps shift with no box request, a scan and release prep are refused before any launch', async () => {
      const w = await world(runtime);
      await expect(w.start({})).rejects.toThrow(/would run outside the Guildwise app's safety box/);
      await expect(
        w.start({
          boxRequestId: 'r',
          devopsGuard: {
            sessionRef: 's1',
            protectedBranches: [],
            approvedCommands: [],
            frozenBranches: [],
            readOnlyScan: true,
          },
        }),
      ).rejects.toThrow(/would run outside the Guildwise app's safety box/);
      await expect(w.start({ kind: 'release_prep', boxRequestId: 'r' })).rejects.toThrow(/release prep/);
      expect(w.launches).toHaveLength(0);
    });

    it('GWP-576: a read-only scan runs in the inner box with the scan guard; no grants, Docker, tool write or extra hosts', async () => {
      const w = await world(runtime);
      await w.start({
        boxRequestId: 'scan1',
        devopsBox: true,
        devopsGuard: {
          sessionRef: 's1',
          protectedBranches: [],
          approvedCommands: [],
          frozenBranches: [],
          readOnlyScan: true,
        },
      });
      const l = w.launches.at(-1) as HarnessLaunch;
      expect(l.sandbox.guardShell?.real).toBe(realShellPath());
      expect(w.guardAtLaunch.at(-1)?.cfg.readOnlyScan).toBeTruthy();
      expect(l.extraHosts).toEqual([]);
      expect(l.cmd.env.GIT_SSH_COMMAND).toBeUndefined();
      expect(l.sandbox.fdBinds ?? []).toEqual([]);
      expect(JSON.stringify(l.sandbox)).not.toContain(join(w.paths.root, 'worktrees'));
      // the backstop: a scan with a grant, Docker or the outer level is refused before anything opens
      for (const over of [
        { devopsBox: true, dockerGate: {} },
        { devopsBox: true, onceWriteFolders: ['/x'] },
      ])
        await expect(
          w.start({
            boxRequestId: 'scan2',
            ...over,
            devopsGuard: {
              sessionRef: 's1',
              protectedBranches: [],
              approvedCommands: [],
              frozenBranches: [],
              readOnlyScan: true,
            },
          }),
        ).rejects.toThrow(/a read-only scan gets no write grant, Docker, tool write or outer network/);
      expect(w.launches).toHaveLength(1);
    });

    it('GWP-576: release prep runs in the narrowed outer box: no grants, ssh or egress, guard noPush; without its box it is refused', async () => {
      const w = await world(runtime);
      const clone = join(w.t, 'clone');
      mkdirSync(clone, { recursive: true });
      await w.start({
        kind: 'release_prep',
        boxRequestId: 'prep-s1',
        releasePrepBox: { worktree: w.cwd, clone },
        devopsGuard: {
          sessionRef: 's1',
          shiftKind: 'release_prep',
          protectedBranches: [],
          approvedCommands: [],
          frozenBranches: [],
          noPush: true,
        },
      });
      const l = w.launches.at(-1) as HarnessLaunch;
      expect(l.sandbox.guardShell?.real).toBe(realShellPath());
      expect(w.guardAtLaunch.at(-1)?.cfg.shiftKind).toBe('release_prep');
      expect(w.guardAtLaunch.at(-1)?.cfg.pathGrant?.roots).toEqual([]);
      expect(l.cmd.env.GIT_SSH_COMMAND).toBeUndefined();
      expect(l.cmd.env.DOCKER_HOST).toBeUndefined();
      expect(l.publicEndpoints).toBeUndefined();
      expect(l.sandbox.fdBinds ?? []).toEqual([]);
      expect(w.guardAtLaunch.at(-1)?.cfg.noPush).toBe(true);
      expect(l.sandbox.readDirs).toContain(clone);
      expect(l.sandbox.writable).not.toContain(clone);
      // the backstop: a prep without its narrowed box never reaches the mounts or the guard file
      const cli = {
        runtime,
        short: SHORT[runtime],
        guardShellEnv: () => ({}),
        bin: () => {
          throw new Error('must not be reached');
        },
      } as never;
      const before = w.launches.length;
      for (const over of [
        { kind: 'release_prep' },
        {
          kind: 'devops',
          devopsGuard: {
            sessionRef: 's',
            shiftKind: 'release_prep',
            protectedBranches: [],
            approvedCommands: [],
          },
        },
      ])
        await expect(
          launchHarnessDevopsBox(
            cli,
            { shiftId: 's1', cwd: w.cwd, boxRequestId: 'prep-s1', ...over } as never,
            false,
            {} as never,
          ),
        ).rejects.toThrow(/runtime_role_refused: /);
      expect(w.launches).toHaveLength(before);
    });

    it('GWP-576: the outer box has no lacks: Docker only through the gatekeeper, no inherited daemon address', async () => {
      const w = await world(runtime);
      expect('outerBoxLacks' in w.adapter).toBe(false);
      await w.start({ boxRequestId: 'r', devopsBox: false });
      const l = w.launches.at(-1) as HarnessLaunch;
      expect(l.cmd.env.DOCKER_HOST).toBeUndefined();
      expect(l.cmd.env.DOCKER_CONTEXT).toBeUndefined();
      // no gatekeeper was asked for: its folder is not bound in the box
      expect(l.sandbox.readonly.some((p) => p.includes('aom-dk-'))).toBe(false);
    });

    it('GWP-576: no model-call audit attached: refused naming the audited model route, nothing launched', async () => {
      const w = await world(runtime);
      await expect(w.start({ boxRequestId: 'r', devopsBox: true, boxAudit: undefined })).rejects.toThrow(
        /runtime_role_refused: .*the runner could not set up the audited model route for (google|openai) \(the runner did not attach the model-call audit to this box\), and DevOps never runs without it/,
      );
      expect(w.launches).toHaveLength(0);
    });

    it('non-DevOps roles are not sent to the box', async () => {
      const w = await world(runtime);
      expect(
        harnessDevopsRefusal(runtime, { kind: 'devops', boxRequestId: 'r', devopsBox: true }),
      ).toBeNull();
      expect((w.adapter as RuntimeAdapter).devopsEnvironment?.() ?? {}).toEqual(
        runtime === 'codex' ? { harness: true, runtimeVersion: '0.163.0' } : {},
      );
    });
  },
);

const UNPROVEN = (v: string) =>
  new RegExp(
    `Codex ${v.replace(/\./g, '\\.')} is installed here, but DevOps runs only on Codex 0\\.163\\.0 and 0\\.180\\.0`,
  );
const UNKNOWN =
  /the Codex version here is unknown \(the Guildwise app could not read it\), but DevOps runs only on Codex 0\.163\.0 and 0\.180\.0/;

describe('GWP-650: DevOps on Codex only on the proven versions', () => {
  it('the version token is the whole word after codex-cli on the first line, nothing else', () => {
    expect(codexVersionToken('codex-cli 0.163.0\n')).toBe('0.163.0');
    expect(codexVersionToken('\n  codex 0.180.0  \n')).toBe('0.180.0');
    expect(codexVersionToken('codex-cli 0.163.0-alpha.2')).toBe('0.163.0-alpha.2');
    expect(codexVersionToken('codex-cli 0.163.0 (build x)')).toBeNull();
    expect(codexVersionToken('0.163.0')).toBeNull();
    expect(codexVersionToken('')).toBeNull();
    expect(codexVersionToken('warning: x\ncodex-cli 0.163.0')).toBeNull();
  });

  it('the binary version is read from the file, cached by its identity and read again after it changes', () => {
    const b = fakeCodexBin('0.163.0');
    expect(codexBinaryVersion(b.real)).toBe('0.163.0');
    expect(codexBinaryVersion(b.real)).toBe('0.163.0');
    writeFileSync(b.real, '#!/bin/sh\nprintf "codex-cli 0.170.0-rc.1\\n"\n');
    expect(codexBinaryVersion(b.real)).toBe('0.170.0-rc.1');
    expect(codexBinaryVersion(fakeCodexBin(null).real)).toBeNull();
    expect(codexBinaryVersion(fakeCodexBin('0.163.0', 'something else').real)).toBeNull();
    expect(codexBinaryVersion(join(b.real, 'missing'))).toBeNull();
  });

  it('codexShellCoverage: the proven versions pass; one proven version never proves another', () => {
    const covered = guardShellPaths();
    const bash = covered[0] as string;
    expect(CODEX_DEVOPS_PROVEN_VERSIONS).toEqual(['0.163.0', '0.180.0']);
    for (const v of ['0.163.0', '0.180.0'])
      expect(codexShellCoverage(bash, covered, realShellPath(), v)).toBeNull();
    for (const v of ['0.162.0', '0.170.0', '0.181.0', '0.163.0-alpha.1'])
      expect(codexShellCoverage(bash, covered, realShellPath(), v)).toMatch(UNPROVEN(v));
    for (const v of ['', null, undefined, 'garbage'])
      expect(codexShellCoverage(bash, covered, realShellPath(), v)).toMatch(UNKNOWN);
    // the login-shell check comes first, whatever the version
    expect(codexShellCoverage('/usr/bin/zsh', covered, realShellPath(), '0.163.0')).toMatch(/make bash/);
  });

  it.each(['0.163.0', '0.180.0'])(
    'Codex %s: a request, outer work, a scan, release prep and a chat start',
    async (v) => {
      const bin = fakeCodexBin(v);
      const w = await world('codex', { codexBin: () => bin });
      expect((w.adapter as RuntimeAdapter).devopsEnvironment?.()).toEqual({
        harness: true,
        runtimeVersion: v,
      });
      expect(w.adapter.guardShellMissing?.()).toBeNull();
      await w.start({ boxRequestId: 'req1', devopsBox: true });
      await w.start({ boxRequestId: 'req2', devopsBox: false });
      const guard = { sessionRef: 's1', protectedBranches: [], approvedCommands: [], frozenBranches: [] };
      await w.start({ boxRequestId: 'r', devopsBox: true, devopsGuard: { ...guard, readOnlyScan: true } });
      const clone = join(w.t, 'clone');
      mkdirSync(clone, { recursive: true });
      await w.start({
        kind: 'release_prep',
        boxRequestId: 'prep-s1',
        releasePrepBox: { worktree: w.cwd, clone },
        devopsGuard: { ...guard, shiftKind: 'release_prep', noPush: true },
      });
      await w.chat({ devopsBox: true });
      expect(w.launches).toHaveLength(5);
    },
  );

  it.each([
    ['0.170.0', UNPROVEN('0.170.0')],
    ['0.181.0', UNPROVEN('0.181.0')],
    ['0.162.0', UNPROVEN('0.162.0')],
    [null, UNKNOWN],
  ] as const)('Codex %s: every DevOps session is refused before anything is built', async (v, why) => {
    const bin = fakeCodexBin(v);
    const w = await world('codex', { codexBin: () => bin });
    expect((w.adapter as RuntimeAdapter).devopsEnvironment?.()).toEqual({ harness: true, runtimeVersion: v });
    const guard = { sessionRef: 's1', protectedBranches: [], approvedCommands: [], frozenBranches: [] };
    for (const over of [
      { boxRequestId: 'req1', devopsBox: true },
      { boxRequestId: 'req2', devopsBox: false },
      { boxRequestId: 'r', devopsBox: true, devopsGuard: { ...guard, readOnlyScan: true } },
    ])
      await expect(w.start(over)).rejects.toThrow(why);
    await expect(w.chat({ devopsBox: true })).rejects.toThrow(why);
    expect(w.launches).toHaveLength(0);
  });

  it('a binary that cannot be resolved reads as unknown and is refused', async () => {
    const w = await world('codex', {
      codexBin: () => {
        throw new Error('could not start codex: not found');
      },
    });
    expect((w.adapter as RuntimeAdapter).devopsEnvironment?.()).toEqual({
      harness: true,
      runtimeVersion: null,
    });
    await expect(w.start({ boxRequestId: 'req1', devopsBox: true })).rejects.toThrow(UNKNOWN);
    expect(w.launches).toHaveLength(0);
  });

  it('the binary is checked again at launch: one swapped to 0.181.0 after the early checks is refused', async () => {
    const good = fakeCodexBin('0.163.0');
    const bad = fakeCodexBin('0.181.0');
    // a first start counts the lookups: the last one is the launch's own
    let n = 0;
    const probe = await world('codex', {
      codexBin: () => {
        n++;
        return good;
      },
    });
    await probe.start({ boxRequestId: 'req1', devopsBox: true });
    expect(probe.launches).toHaveLength(1);
    // the early checks see the proven binary; the launch resolves the swapped one
    let calls = 0;
    const w = await world('codex', { codexBin: () => (++calls < n ? good : bad) });
    await expect(w.start({ boxRequestId: 'req1', devopsBox: true })).rejects.toThrow(UNPROVEN('0.181.0'));
    expect(calls).toBe(n);
    expect(w.launches).toHaveLength(0);
  });
});

describe('GWP-509: Codex in its own sandbox and its login shell', () => {
  it('Codex in its own sandbox: refused before anything starts, naming the reason and the way out', async () => {
    const w = await world('codex', { sandbox: 'native' });
    expect((w.adapter as RuntimeAdapter).devopsEnvironment?.()).toEqual({
      harness: false,
      runtimeVersion: '0.163.0',
    });
    const missing = w.adapter.boxMissing() as string;
    expect(missing).toMatch(/own sandbox/);
    expect(missing).toContain('runtimes.codex.sandbox "harness"');
    expect(missing).toContain('another runtime');
    for (const over of [
      { boxRequestId: 'r', devopsBox: true },
      { boxRequestId: 'r', devopsBox: false },
    ])
      await expect(w.start(over)).rejects.toThrow(
        /^codex_role_refused: DevOps needs its approval ceiling, worktree protection, grant folders, which cannot be held here: Codex runs in its own sandbox/,
      );
    await expect(w.chat({ devopsBox: true })).rejects.toThrow(/codex_role_refused: .*own sandbox/);
    expect(w.launches).toHaveLength(0);
  });

  it('a login shell the guard shell does not cover refuses the outer box, naming it', () => {
    const covered = guardShellPaths();
    expect(codexShellCoverage('/usr/bin/zsh', covered, realShellPath(), '0.163.0')).toMatch(
      /login shell \(\/usr\/bin\/zsh\), which the Guildwise app's guard shell does not cover: make bash/,
    );
    expect(codexShellCoverage('', covered, realShellPath(), '0.163.0')).toMatch(/none set/);
    expect(codexShellCoverage(covered[0] as string, covered, realShellPath(), '0.163.0')).toBeNull();
  });

  it('a login shell the guard shell does not cover: outer work, scans and release prep refused; the inner box runs', async () => {
    const w = await world('codex', {
      coverage: codexShellCoverage('/usr/bin/zsh', [], '/bin/bash', '0.163.0'),
    });
    const zsh =
      /^codex_role_refused: DevOps needs its approval ceiling, which cannot be held here: .*make bash/;
    await expect(w.start({ boxRequestId: 'r', devopsBox: false })).rejects.toThrow(zsh);
    const guard = { sessionRef: 's1', protectedBranches: [], approvedCommands: [], frozenBranches: [] };
    await expect(
      w.start({ boxRequestId: 'r', devopsBox: true, devopsGuard: { ...guard, readOnlyScan: true } }),
    ).rejects.toThrow(zsh);
    const clone = join(w.t, 'clone');
    mkdirSync(clone, { recursive: true });
    await expect(
      w.start({
        kind: 'release_prep',
        boxRequestId: 'prep-s1',
        releasePrepBox: { worktree: w.cwd, clone },
        devopsGuard: { ...guard, shiftKind: 'release_prep', noPush: true },
      }),
    ).rejects.toThrow(zsh);
    expect(w.launches).toHaveLength(0);
    await w.start({ boxRequestId: 'r', devopsBox: true });
    expect(w.launches).toHaveLength(1);
  });

  it('Codex in the box gets a fresh CODEX_HOME with the instructions and the rules, never auth.json', async () => {
    const w = await world('codex');
    await w.start({ boxRequestId: 'req1', devopsBox: true });
    const l = w.launches.at(-1) as HarnessLaunch;
    const home = l.cmd.env.CODEX_HOME as string;
    expect(home).toMatch(/codex$/);
    expect(l.cmd.args.join(' ')).toContain('forced_login_method="api"');
    expect(l.cmd.args.join(' ')).toContain('sandbox_mode="danger-full-access"');
  });
});

describe('GWP-509: the Gemini CLI policy in the box', () => {
  it('opens the shell and edits, keeps the denied prefixes, refuses the web, questions and MCP', () => {
    const p = geminiBoxPolicy(
      { allowedTools: ['shell'], deniedShellPatterns: ['git push'] } as never,
      'devops',
    );
    expect(p).toContain('commandPrefix = ["git push"');
    expect(p).toContain('toolName = ["run_shell_command", "write_file", "replace"]');
    expect(p).toMatch(/google_web_search[\s\S]*decision = "deny"/);
    expect(p).toContain('ask_user');
    expect(p).toContain('toolName = "mcp_*"');
    expect(p).not.toMatch(/decision = "ask_user"/);
  });
});
