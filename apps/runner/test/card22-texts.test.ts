import { SWITCH_PLACES } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { REGISTRY_DOMAINS } from '../src/adapters/claude-policy.ts';
import { GITHUB_ASSET_HOSTS, impliedHosts } from '../src/box/egress-allow.ts';
import { classifyCommand, type GuardConfig } from '../src/devops/guard.ts';
import { DEVOPS_BOX_NOTE, devopsOutsideNote } from '../src/devops/requests.ts';
import type { ShiftIpcHandler } from '../src/ipc/server.ts';
import { IpcServer } from '../src/ipc/server.ts';
import { runnerPaths } from '../src/paths.ts';
import { gateDevopsShift } from '../src/policy/gate.ts';
import { DEFAULT_POLICY } from '../src/policy/schema.ts';
import { hostAllowed } from '../src/sandbox/egress-proxy.ts';
import { ShiftSupervisor } from '../src/shifts/supervisor.ts';
import { tmp } from './helpers.ts';

/** card 22 (T22d, T22e) and card 10 (T10): where each switch lives, the DevOps notes, `toolchain ensure` outside. */

const ORG = '019e3f6a-7b1c-7a2d-8c3e-0123456789c1';
const AGENT = '019e3f6a-7b1c-7a2d-8c3e-0123456789c2';

const cfg = (over: Partial<GuardConfig> = {}): GuardConfig => ({
  sessionRef: 's',
  kind: 'shift',
  deleteRoots: [],
  home: '/home/u',
  protectedBranches: [],
  approvedCommands: [],
  policyRoot: '/home/u/.config/aom-runner',
  cardWorktreesRoot: '/home/u/.aom-runner/worktrees',
  access: { allowInstall: false, allowDocker: false, allowedPaths: [] },
  writeRoots: ['/tmp'],
  pathGrant: { roots: ['/home/u/work'], boxHome: '/box/home', granted: [] },
  ...over,
});
const CWD = '/home/u/.aom-runner/agents/a/scratch';

describe('T22d: the texts name where each switch lives', () => {
  it('grant: a one-time terminal step on the workstation, with the full command', () => {
    const d = gateDevopsShift(DEFAULT_POLICY, { orgId: ORG, agentId: AGENT, shiftId: 's1' }, false);
    expect(d.action).toBe('refuse');
    const reason = (d as { reason: string }).reason;
    expect(reason).toContain('a one-time step in a terminal on the workstation');
    expect(reason).toMatch(new RegExp(`guildwise-runner devops grant ${ORG} --agent ${AGENT}\``));
  });

  it('paths: the Workstations page switch', () => {
    const v = classifyCommand('printf x > /home/u/work/other/y', cfg(), CWD);
    expect(v.rule).toBe('paths');
    expect(v.reason).toContain(SWITCH_PLACES.paths);
  });

  it('ceiling: the approvals page limit', () => {
    const v = classifyCommand('printf x > /home/u/elsewhere/y', cfg(), CWD);
    expect(v.rule).toBe('path_beyond_limit');
    expect(v.reason).toContain(SWITCH_PLACES.ceiling);
  });

  it('both DevOps notes: `aom toolchain ensure` for pinned tools, the runner clones, one exact folder per clone', () => {
    for (const note of [DEVOPS_BOX_NOTE, devopsOutsideNote('yes', '/home/u/.aom-runner/toolchains/devops')]) {
      expect(note).toContain("comes from `aom toolchain ensure <tool>`, which reads the repository's pins");
      expect(note).toContain('Never build a toolchain by hand');
      expect(note).toContain("The runner clones a project's repositories on this computer itself");
      expect(note).toContain('`git clone [--depth N] [-b name] <url> /full/path/<new folder>`');
    }
  });
});

describe('T10: release versions and checksum-less tools', () => {
  it('the outside note says how to find a version without api.github.com and names toolchain approve', () => {
    const note = devopsOutsideNote('yes', '/home/u/.aom-runner/toolchains/devops');
    expect(note).toContain('api.github.com is not reachable (by design)');
    expect(note).toContain('curl -fsSI https://github.com/<owner>/<repo>/releases/latest');
    expect(note).toContain('git ls-remote --tags --refs https://github.com/<owner>/<repo>');
    expect(note).toContain("the owner's `toolchain approve` (it hashes every file) is then the trust step");
    // without a tool folder there is no download, so no version advice either
    expect(devopsOutsideNote('yes', null)).not.toContain('api.github.com');
  });

  it('pin: the outer box still refuses api.github.com (base list plus the GitHub download hosts)', () => {
    const outer = [...REGISTRY_DOMAINS, ...impliedHosts(['github.com'])];
    expect(hostAllowed('api.github.com', outer)).toBe(false);
    expect(hostAllowed('github.com', outer)).toBe(true);
    for (const h of GITHUB_ASSET_HOSTS) expect(hostAllowed(h, outer)).toBe(true);
  });
});

describe('T22e: `aom toolchain ensure` also works for a DevOps request outside the box', () => {
  const supervisor = (seen: string[]) =>
    new ShiftSupervisor({
      paths: runnerPaths(tmp()),
      adapters: new Map(),
      ipc: new IpcServer(),
      toolchainEnsure: async (_msg: unknown, tool: string) => {
        seen.push(tool);
        return { ok: true, result: { message: `${tool} ready` } };
      },
    } as never);
  const handler = (sup: ShiftSupervisor, devopsMode: 'box' | 'outside' | undefined): ShiftIpcHandler =>
    (sup as unknown as { handlerFor(s: unknown): ShiftIpcHandler }).handlerFor({
      msg: {
        shiftId: '019e3f6a-7b1c-7a2d-8c3e-0123456789c3',
        kind: 'devops',
        agent: { agentId: AGENT, isDevops: true, roleKey: 'devops', permissions: {} },
      },
      devopsMode,
    });

  it('outside: reaches deps.toolchainEnsure (as in the box)', async () => {
    const seen: string[] = [];
    const sup = supervisor(seen);
    const out = await handler(sup, 'outside').rpc({ method: 'toolchain.ensure', params: { tool: 'node' } });
    expect(out).toMatchObject({ ok: true });
    const box = await handler(sup, 'box').rpc({ method: 'toolchain.ensure', params: { tool: 'pnpm' } });
    expect(box).toMatchObject({ ok: true });
    expect(seen).toEqual(['node', 'pnpm']);
    const bad = await handler(sup, 'outside').rpc({ method: 'toolchain.ensure', params: { tool: '../x' } });
    expect(bad).toMatchObject({ ok: false, error: 'usage: aom toolchain ensure <tool>' });
  });

  it('a shift that is not a DevOps request still cannot use it', async () => {
    const seen: string[] = [];
    const out = await handler(supervisor(seen), undefined).rpc({
      method: 'toolchain.ensure',
      params: { tool: 'node' },
    });
    expect(out).toMatchObject({ ok: false });
    expect(seen).toEqual([]);
  });
});
