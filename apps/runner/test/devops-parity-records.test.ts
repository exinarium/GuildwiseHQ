import { chmodSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CodexAdapter } from '../src/adapters/codex.ts';
import { GeminiAdapter } from '../src/adapters/gemini.ts';
import type { HarnessLaunch } from '../src/adapters/harness-session.ts';
import { devopsGuardConfig } from '../src/box/devops-launch.ts';
import { startDockerProxy } from '../src/box/docker-proxy.ts';
import { CodexRuntimeConfigSchema, GeminiRuntimeConfigSchema } from '../src/config.ts';
import { type GuardConfig, type GuardDeps, runGuardHook, runGuardShellCheck } from '../src/devops/guard.ts';
import { ProviderStore } from '../src/direct/store.ts';
import { runnerPaths } from '../src/paths.ts';
import { ensureSandbox } from '../src/sandbox/sandbox.ts';
import { RunnerKeys } from '../src/secrets/keys.ts';
import { fakeCodexBin } from './helpers/fake-codex-bin.ts';
import { cleanupTmp, tmp } from './helpers.ts';
import { sealWs } from './seal-helpers.ts';

/**
 * GWP-576 (T5): a Gemini CLI or Codex DevOps session in the outer box that uses Docker or writes to the tool folder gets the
 * guard configuration Claude Code's outer box builds from the same request (the same builder, Docker route and tool write),
 * so the same commands ask for the same approval and write the same audit records, field for field. Codex runs here as it
 * will once its guard-shell proof has passed (the coverage check stubbed); in production it stays refused until then.
 */

vi.mock('node:fs', async (importOriginal) =>
  (await import('./userns-root.ts')).overflowOwnerAsRoot(await importOriginal<typeof import('node:fs')>()),
);
vi.mock('../src/box/docker-proxy.ts', async (importOriginal) => {
  const m = await importOriginal<typeof import('../src/box/docker-proxy.ts')>();
  return { ...m, startDockerProxy: vi.fn(m.startDockerProxy) };
});

cleanupTmp();

const A = '019e3f6a-7b1c-7a2d-8c3e-0123456789a7';
const NOW = new Date('2026-12-24T10:00:00.000Z');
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
const KEY = { gemini: 'AIza-REAL-GOOGLE', codex: 'sk-oai-REAL' } as const;
const deps: GuardDeps = { headBranch: () => null, originUrl: () => null };

/** The Gemini CLI's shell tool wraps each command; the guard shell unwraps exactly that form. */
const geminiWrap = (command: string): string =>
  `_bgpids_file='/tmp/gemini-shell-aB3dE9/bgpids.tmp'\n(\n  trap 'jobs -p > "$_bgpids_file"' EXIT\n${command}\n)\n__code=$?\nexit $__code`;
const FORM = { gemini: geminiWrap, codex: (c: string) => c } as const;

afterEach(() => {
  delete process.env.AOM_RUNNER_POLICY_DIR;
});

async function outerLaunch(runtime: 'gemini' | 'codex') {
  const t = realpathSync(tmp());
  const paths = runnerPaths(join(t, 'data'));
  const sb = await ensureSandbox(paths, A, 'Ops');
  const cwd = join(t, 'request');
  mkdirSync(cwd, { recursive: true });
  const tc = join(t, 'toolchains');
  for (const d of [tc, join(tc, 'devops'), join(tc, 'node')]) mkdirSync(d, { recursive: true });
  for (const d of [tc, join(tc, 'devops'), join(tc, 'node')]) chmodSync(d, 0o755);
  const policy = join(t, 'policy');
  mkdirSync(policy, { recursive: true });
  process.env.AOM_RUNNER_POLICY_DIR = policy;
  const keys = new RunnerKeys(join(paths.secrets, 'runner-key.pem'));
  const store = new ProviderStore({ file: join(paths.secrets, 'providers.json'), keys });
  const provider = runtime === 'gemini' ? 'google' : 'openai';
  store.set({
    provider,
    keyId: keys.publicKey.keyId,
    ciphertext: await sealWs(keys, provider, KEY[runtime]),
    models: [],
  });
  const cfgs: GuardConfig[] = [];
  const common = {
    platform: 'linux' as const,
    boxProbe: () => null,
    boxedBin: () => ({ path: '/usr/bin/true', real: realpathSync('/usr/bin/true') }),
    guardShellProbe: () => null,
    launch: async (l: HarnessLaunch) => {
      if (l.sandbox.guardShell)
        cfgs.push(JSON.parse(readFileSync(l.cmd.env.AOM_DEVOPS_GUARD as string, 'utf8')));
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
          CodexRuntimeConfigSchema.parse({ bin: '/usr/bin/true', sandbox: 'harness' }) as never,
          paths,
          {
            ...common,
            store,
            harnessProbe: () => ({ ok: true, reason: 'test' }),
            shellCoverage: () => null,
            // GWP-650: a binary that reports the proven Codex 0.180.0
            boxedBin: () => CODEX_BIN,
          },
        );
  vi.mocked(startDockerProxy).mockImplementationOnce(async () => ({
    gate: {} as never,
    close: async () => {},
  }));
  const devopsGuard = {
    sessionRef: 's1',
    protectedBranches: [],
    approvedCommands: [],
    frozenBranches: [],
    access: { allowInstall: false, allowDocker: true, allowedPaths: [] as string[] },
  };
  const s = await adapter.start({
    shiftId: 's1',
    prompt: 'install jq and list the containers',
    instructionsMarkdown: '# DevOps\n',
    cwd,
    sandbox: sb,
    env: { PATH: '/usr/bin', HOME: sb.home, AOM_SHIFT_TOKEN: 'tok' },
    maxShiftMinutes: 5,
    agent: {
      agentId: A,
      name: 'Ops',
      roleKey: 'devops',
      seniority: 'senior',
      runtime,
      model: runtime === 'gemini' ? 'gemini-2.5-pro' : 'gpt-5',
      skills: [],
      permissions: PERMS,
      isDevops: true,
    },
    kind: 'devops',
    boxRequestId: 'out1',
    devopsBox: false,
    ceilingRoots: [],
    toolchainWrite: { root: tc, dir: join(tc, 'devops'), pinned: [] },
    dockerGate: {
      upstream: '/var/run/docker.sock',
      instance: 'i',
      containerEgress: false,
      owner: { requestId: 'out1', shiftId: 's1' },
    },
    devopsGuard,
    boxAudit: () => {},
  } as never);
  for await (const _ of s.events()) {
    /* drain */
  }
  const launched = cfgs.at(-1) as GuardConfig;
  // Claude Code's outer box: the same builder with the same request, Docker route and the tool write it opened
  const claude = devopsGuardConfig({
    paths,
    realHome: homedir(),
    guard: devopsGuard,
    kind: 'shift',
    sandbox: sb,
    dockerRoute: { kind: 'outer', docker: true },
    toolchainWrite: { root: tc, dir: join(tc, 'devops'), pinned: [] },
    grants: { dirs: [], pathGrant: launched.pathGrant as NonNullable<GuardConfig['pathGrant']> },
  }) as GuardConfig;
  return { launched, claude, tc, cwd };
}

function recorder() {
  const entries: unknown[] = [];
  return {
    entries,
    report: async (e: unknown[]) => {
      entries.push(...e);
      return true;
    },
  };
}

const CODEX_BIN = fakeCodexBin('0.180.0');

describe.each(['gemini', 'codex'] as const)(
  'GWP-576 (T5): %s DevOps in the outer box asks and audits as Claude Code does',
  (runtime) => {
    it('the guard configuration equals Claude Code’s for the same request: Docker through the gatekeeper and the tool write', async () => {
      const r = await outerLaunch(runtime);
      expect(r.launched).toBeDefined();
      expect(r.launched.access?.allowDocker).toBe(true);
      expect(r.launched.toolchainWrite?.dirs).toContain(join(r.tc, 'devops'));
      expect(r.launched).toEqual(r.claude);
    });

    it('Docker and tool-folder commands: the same decision, approval text and audit records as Claude Code’s hook', async () => {
      const r = await outerLaunch(runtime);
      const commands = [
        'docker ps',
        'docker -H tcp://x:2375 ps',
        'DOCKER_HOST=tcp://x:2375 docker ps',
        `mkdir -p ${r.tc}/devops/jq/1.7`,
        `touch ${r.tc}/node/x`,
      ];
      const decisions: string[] = [];
      for (const command of commands) {
        const hook = recorder();
        const out = await runGuardHook({
          stdin: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: r.cwd }),
          cfg: r.claude,
          now: () => NOW,
          report: hook.report as never,
          deps,
        });
        const shell = recorder();
        const res = await runGuardShellCheck({
          command: FORM[runtime](command),
          cfg: r.launched,
          cwd: r.cwd,
          now: () => NOW,
          report: shell.report as never,
          deps,
        });
        const hookDecision = out.stdout ? 'refused' : 'allowed';
        expect(res.code === 0 ? 'allowed' : 'refused').toBe(hookDecision);
        expect(shell.entries).toEqual(hook.entries);
        expect(hook.entries).toHaveLength(1);
        if (hookDecision === 'refused') {
          const reason = JSON.parse(out.stdout).hookSpecificOutput.permissionDecisionReason as string;
          expect(res.stderr.replace(/, [a-z ]+\): /, '): ')).toBe(reason);
        }
        decisions.push(hookDecision);
      }
      // the gatekeeper's Docker and a new tool version run; around the gatekeeper or elsewhere in the tool folder are refused
      expect(decisions).toEqual(['allowed', 'refused', 'refused', 'allowed', 'refused']);
    });
  },
);
