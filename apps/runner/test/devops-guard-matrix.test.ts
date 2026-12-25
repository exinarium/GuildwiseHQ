import { devopsWorkProblem } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { CodexAdapter, codexShellCoverage } from '../src/adapters/codex.ts';
import { GeminiAdapter } from '../src/adapters/gemini.ts';
import { OpencodeAdapter } from '../src/adapters/opencode.ts';
import {
  type DevopsRoute,
  devopsOuterProblem,
  devopsRouteProblem,
  devopsWorkOfRoute,
} from '../src/policy/devops-route.ts';
import { guardShellPaths } from '../src/sandbox/harness-sandbox.ts';

/**
 * The DevOps guard matrix per runtime and backend (GWP-443): which work each agent may start, decided by the runner before
 * anything is held. A yes is asked only for work the runtime then runs in the runner-built box; everything else is refused
 * at once, naming the guarantee. The box itself (worktrees not mounted, grant folders by checked fd and recorded) is tested
 * per adapter (opencode-devops-box, devops-subscription-box-snapshot, devops-gateway-box).
 */

const AGENTS = {
  subscription: { runtime: 'claude-code', model: 'claude-opus-5-5' },
  gateway: { runtime: 'claude-code', model: 'gateway:llama3.3:70b' },
  bedrock: { runtime: 'claude-code', model: 'bedrock:us.anthropic.claude-haiku-4-5-20251001-v1:0' },
  vertex: { runtime: 'claude-code', model: 'vertex:claude-sonnet-4-6' },
  opencode: { runtime: 'opencode', model: 'openai/model-a' },
  gemini: { runtime: 'gemini', model: 'gemini-2.5-pro' },
  codex: { runtime: 'codex', model: 'gpt-5' },
} as const;

const HELD = { route: 'hold', decision: { action: 'hold' } } as unknown as DevopsRoute;
const ROUTES: Record<string, DevopsRoute> = {
  box: { route: 'box' },
  outside: { route: 'outside', why: 'r2', msg: {} as never, key: 'k' },
  scan: { route: 'scan' },
  hygiene: { route: 'hygiene', decision: { action: 'run' } as never },
  prep: { route: 'asBefore' },
  held: HELD,
};

const verdict = (
  agent: keyof typeof AGENTS,
  route: string,
  kind = 'devops',
  guardShellMissing: string | null = null,
  env: { harness?: boolean; runtimeVersion?: string | null } = agent === 'codex'
    ? { harness: true, runtimeVersion: '0.163.0' }
    : {},
) =>
  devopsRouteProblem(
    ROUTES[route] as DevopsRoute,
    { kind: kind as never, agent: AGENTS[agent] },
    guardShellMissing,
    env,
  );

describe('DevOps guard matrix: what each runtime and backend may start', () => {
  it('a Claude subscription starts everything as before (no refusal by runtime)', () => {
    for (const r of Object.keys(ROUTES)) expect(verdict('subscription', r)).toBeNull();
    expect(verdict('subscription', 'held', 'release_prep')).toBeNull();
  });

  it('a gateway (a local model too) runs the inner and the outer box and release prep (GWP-566); a scan outside any box is refused, all three named', () => {
    expect(verdict('gateway', 'box')).toBeNull();
    expect(verdict('gateway', 'outside')).toBeNull();
    // above the ceiling: held, then run in the outer box after the yes
    expect(verdict('gateway', 'held')).toBeNull();
    expect(verdict('gateway', 'hygiene')).toBeNull();
    expect(verdict('gateway', 'scan')).toMatch(
      /^DevOps needs its approval ceiling, worktree protection, grant folders, which cannot be held here: .*outside the runner's safety box/,
    );
    // GWP-566: release prep runs in the outer box narrowed for it
    expect(verdict('gateway', 'prep')).toBeNull();
    expect(verdict('gateway', 'held', 'release_prep')).toBeNull();
  });

  it('Bedrock (GWP-521) gets the verdicts of a gateway: inner and outer box, a command above the ceiling held, release prep; scan refused', () => {
    for (const r of Object.keys(ROUTES)) expect(verdict('bedrock', r)).toBe(verdict('gateway', r));
    expect(verdict('bedrock', 'held', 'release_prep')).toBe(verdict('gateway', 'held', 'release_prep'));
    // the same as on the subscription for the box and for a command held above the ceiling
    for (const r of ['box', 'held', 'outside']) {
      expect(verdict('bedrock', r)).toBeNull();
      expect(verdict('bedrock', r)).toBe(verdict('subscription', r));
    }
    expect(verdict('bedrock', 'scan')).toMatch(
      /^DevOps needs its approval ceiling, worktree protection, grant folders/,
    );
    expect(verdict('bedrock', 'prep')).toBeNull();
  });

  it('Vertex AI (GWP-522) gets the verdicts of a gateway and Bedrock: a command above the ceiling held as on the subscription', () => {
    for (const r of Object.keys(ROUTES)) {
      expect(verdict('vertex', r)).toBe(verdict('gateway', r));
      expect(verdict('vertex', r)).toBe(verdict('bedrock', r));
    }
    expect(verdict('vertex', 'held', 'release_prep')).toBe(verdict('gateway', 'held', 'release_prep'));
    for (const r of ['box', 'held', 'outside']) {
      expect(verdict('vertex', r)).toBeNull();
      expect(verdict('vertex', r)).toBe(verdict('subscription', r));
    }
    expect(verdict('vertex', 'scan')).toMatch(
      /^DevOps needs its approval ceiling, worktree protection, grant folders/,
    );
    expect(verdict('vertex', 'prep')).toBeNull();
    expect(devopsOuterProblem({ agent: AGENTS.vertex }, 'no bash')).toBeNull();
  });

  it('opencode runs the inner and the outer box (the guard shell), scans in the inner box and release prep in the outer box', () => {
    expect(verdict('opencode', 'box')).toBeNull();
    // the tidy-up routine runs no AI session: it runs on any runtime
    expect(verdict('opencode', 'hygiene')).toBeNull();
    // GWP-519: an approved job and an outside ask run in the outer box with the guard shell
    expect(verdict('opencode', 'outside')).toBeNull();
    expect(verdict('opencode', 'held')).toBeNull();
    // GWP-566: release prep in the outer box narrowed for it, with the guard shell
    expect(verdict('opencode', 'prep')).toBeNull();
    expect(verdict('opencode', 'held', 'release_prep')).toBeNull();
    // GWP-563: a read-only scan runs in the inner box with the guard shell
    expect(verdict('opencode', 'scan')).toBeNull();
  });

  it('opencode where the guard shell cannot run on this computer: nothing outside the inner box is held (fail closed)', () => {
    const why = 'no bash on this computer that the guard shell can cover';
    for (const r of ['outside', 'held'])
      expect(verdict('opencode', r, 'devops', why)).toMatch(
        new RegExp(`^DevOps needs its approval ceiling, which cannot be held here: .*\\(${why}\\)`),
      );
    expect(verdict('opencode', 'box', 'devops', why)).toBeNull();
    // GWP-563: the scan's allowlist and audit sit in the guard shell: refused naming the ceiling and the reason
    expect(verdict('opencode', 'scan', 'devops', why)).toMatch(
      /^DevOps needs its approval ceiling, which cannot be held here: .*read-only scan needs.*/,
    );
    expect(verdict('opencode', 'scan', 'devops', why)).toContain(why);
    // GWP-566: release prep needs the guard shell too
    expect(verdict('opencode', 'held', 'release_prep', why)).toMatch(
      /^DevOps needs its approval ceiling, which cannot be held here: .*release prep needs/,
    );
    expect(verdict('opencode', 'held', 'release_prep', why)).toContain(why);
    // the one outer rule the runner and the supervisor share
    expect(devopsOuterProblem({ agent: AGENTS.opencode }, null)).toBeNull();
    expect(devopsOuterProblem({ agent: AGENTS.opencode }, why)).toContain(why);
    // Claude Code needs no guard shell (its hook): the reason is never read there
    expect(devopsOuterProblem({ agent: AGENTS.subscription }, why)).toBeNull();
    expect(devopsOuterProblem({ agent: AGENTS.gateway }, why)).toBeNull();
    expect(devopsOuterProblem({ agent: AGENTS.bedrock }, why)).toBeNull();
    // GWP-509: Codex in its own sandbox has no outer box at all
    expect(devopsOuterProblem({ agent: AGENTS.codex }, null, { harness: false })).toMatch(/own sandbox/);
  });

  it('GWP-576: the Gemini CLI gives the same answer as Claude Code on every route: box, outside, held, hygiene, scan, release prep', () => {
    for (const r of Object.keys(ROUTES)) {
      expect(verdict('gemini', r)).toBe(verdict('subscription', r));
      expect(verdict('gemini', r)).toBe(verdict('opencode', r));
    }
    expect(verdict('gemini', 'held', 'release_prep')).toBe(verdict('subscription', 'held', 'release_prep'));
    expect(verdict('gemini', 'held', 'release_prep')).toBeNull();
  });

  it('GWP-576: Docker (through the gatekeeper) and the tool-folder write: no runtime of the one launcher declares a lack', () => {
    // the supervisor leaves Docker and the tool write out only for an adapter with `outerBoxLacks`; none of these has it
    for (const A of [OpencodeAdapter, GeminiAdapter, CodexAdapter])
      expect('outerBoxLacks' in A.prototype).toBe(false);
  });

  it('GWP-650: Codex on an unproven or unreadable version is refused on every route, naming the version and the proven ones', () => {
    for (const v of ['0.170.0', '0.181.0', null]) {
      const env = { harness: true, runtimeVersion: v };
      const shown = v === null ? 'the Codex version here is unknown' : `Codex ${v} is installed here`;
      const why = `DevOps needs its approval ceiling, worktree protection, grant folders, which cannot be held here: ${shown}`;
      for (const r of ['box', 'outside', 'held', 'scan', 'prep'])
        expect(verdict('codex', r, 'devops', null, env)).toMatch(new RegExp(`^${why.replace(/[()]/g, '\\$&')}.*Codex 0\\.163\\.0 and 0\\.180\\.0`));
      expect(verdict('codex', 'held', 'release_prep', null, env)).toContain(shown);
      expect(devopsOuterProblem({ agent: AGENTS.codex }, null, env)).toContain(shown);
    }
    // the Gemini CLI keeps Claude Code's answers
    for (const r of Object.keys(ROUTES)) expect(verdict('gemini', r)).toBe(verdict('subscription', r));
  });

  it('GWP-576: the Gemini CLI where the guard shell cannot run: the same refusals as opencode, the inner box runs', () => {
    const why = 'no bash here';
    // the same text, with the runtime's own name
    const same = (a: string | null, b: string | null) =>
      expect(a?.replaceAll('Gemini CLI', 'opencode')).toBe(b);
    for (const r of ['outside', 'held', 'scan'])
      same(verdict('gemini', r, 'devops', why), verdict('opencode', r, 'devops', why));
    same(verdict('gemini', 'held', 'release_prep', why), verdict('opencode', 'held', 'release_prep', why));
    expect(verdict('gemini', 'scan', 'devops', why)).toContain(why);
    expect(verdict('gemini', 'box', 'devops', why)).toBeNull();
    expect(devopsOuterProblem({ agent: AGENTS.gemini }, null)).toBeNull();
  });

  it('GWP-509: Codex in its own sandbox is refused on every route, naming all three, the reason and the way out', () => {
    for (const r of ['box', 'outside', 'held', 'scan', 'prep']) {
      const p = verdict('codex', r, 'devops', null, { harness: false });
      expect(p).toMatch(
        /^DevOps needs its approval ceiling, worktree protection, grant folders, which cannot be held here: /,
      );
      expect(p).toContain('own sandbox');
      expect(p).toContain('runtimes.codex.sandbox "harness"');
      expect(p).toContain('another runtime');
    }
  });

  it('maps each route to the work it starts', () => {
    expect(devopsWorkOfRoute({ route: 'refuse', reason: 'x' }, { kind: 'devops' })).toBeNull();
    expect(devopsWorkOfRoute(ROUTES.hygiene as DevopsRoute, { kind: 'devops' })).toBeNull();
    expect(devopsWorkOfRoute(ROUTES.box as DevopsRoute, { kind: 'devops' })).toBe('box');
    expect(devopsWorkOfRoute(ROUTES.outside as DevopsRoute, { kind: 'devops' })).toBe('outer');
    expect(devopsWorkOfRoute(HELD, { kind: 'devops' })).toBe('outer');
    expect(devopsWorkOfRoute(HELD, { kind: 'release_prep' as never })).toBe('prep');
    expect(devopsWorkOfRoute(ROUTES.prep as DevopsRoute, { kind: 'release_prep' as never })).toBe('prep');
  });

  it('the shared rule gives the runner and the adapters the same verdict (mock and other runtimes: none)', () => {
    expect(devopsWorkProblem('mock', 'x', 'scan')).toBeNull();
    expect(devopsWorkProblem('opencode', '', 'box')).toBeNull();
    expect(devopsWorkProblem('codex', '', 'box', { harness: true, runtimeVersion: '0.170.0' })).toContain(
      'Codex 0.170.0 is installed here',
    );
    expect(devopsWorkProblem('codex', '', 'box', { harness: false })).toMatch(/approval ceiling/);
  });
});

describe('DevOps guard matrix: Codex on a proven version (the guard-shell layer)', () => {
  it('GWP-650: Codex 0.163.0 and 0.180.0 give the same answer as Claude Code on every route', () => {
    for (const v of ['0.163.0', '0.180.0']) {
      const env = { harness: true, runtimeVersion: v };
      for (const r of Object.keys(ROUTES))
        expect(verdict('codex', r, 'devops', null, env)).toBe(verdict('subscription', r));
    }
    for (const r of Object.keys(ROUTES)) expect(verdict('codex', r)).toBe(verdict('subscription', r));
    expect(verdict('codex', 'held', 'release_prep')).toBe(verdict('subscription', 'held', 'release_prep'));
  });

  it('GWP-650: guard shell not proven for this Codex (codexShellCoverage on 0.181.0): outside, held, scan and release prep refused; box and hygiene run', () => {
    const why = codexShellCoverage(
      guardShellPaths()[0] as string,
      undefined,
      undefined,
      '0.181.0',
    ) as string;
    expect(why).toMatch(/Codex 0\.181\.0 is installed here/);
    for (const r of ['outside', 'held'])
      expect(verdict('codex', r, 'devops', why)).toMatch(
        /^DevOps needs its approval ceiling, which cannot be held here: .*Codex 0\.181\.0 is installed here/,
      );
    expect(verdict('codex', 'scan', 'devops', why)).toMatch(
      /^DevOps needs its approval ceiling, .*read-only scan needs/,
    );
    expect(verdict('codex', 'scan', 'devops', why)).toContain(why);
    expect(verdict('codex', 'held', 'release_prep', why)).toMatch(/release prep needs/);
    expect(verdict('codex', 'held', 'release_prep', why)).toContain(why);
    expect(verdict('codex', 'box', 'devops', why)).toBeNull();
    expect(verdict('codex', 'hygiene', 'devops', why)).toBeNull();
  });

  it('the inner and the outer box run on a proven version', () => {
    expect(devopsWorkProblem('codex', '', 'box', { harness: true, runtimeVersion: '0.180.0' })).toBeNull();
    expect(
      devopsOuterProblem({ agent: AGENTS.codex }, null, { harness: true, runtimeVersion: '0.180.0' }),
    ).toBeNull();
  });
});
