import { devopsWorkProblem } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import {
  type DevopsRoute,
  devopsOuterProblem,
  devopsRouteProblem,
  devopsWorkOfRoute,
} from '../src/policy/devops-route.ts';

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
  env: { harness?: boolean } = agent === 'codex' ? { harness: true } : {},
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

  it('GWP-509: Gemini and Codex in the harness sandbox get the verdicts of opencode on every route', () => {
    for (const a of ['gemini', 'codex'] as const) {
      // opencode runs its read-only scans in the inner box (GWP-563); Gemini and Codex do not, so a scan stays refused
      // GWP-566: neither does release prep (their box has no prep narrowing yet)
      for (const r of Object.keys(ROUTES).filter((k) => k !== 'scan' && k !== 'prep')) {
        const mine = verdict(a, r);
        const ref = verdict('opencode', r);
        expect(mine === null).toBe(ref === null);
      }
      for (const p of [verdict(a, 'prep'), verdict(a, 'held', 'release_prep')])
        expect(p).toMatch(/safety box cannot narrow itself for release prep yet/);
      expect(verdict(a, 'scan')).toContain(a === 'gemini' ? 'Gemini CLI' : 'Codex');
      // where the guard shell cannot run: outer refused naming the reason, the inner box runs
      const why = 'no bash here';
      for (const r of ['outside', 'held'])
        expect(verdict(a, r, 'devops', why)).toMatch(
          new RegExp(`^DevOps needs its approval ceiling, which cannot be held here: .*\\(${why}\\)`),
        );
      expect(verdict(a, 'box', 'devops', why)).toBeNull();
      expect(
        devopsOuterProblem({ agent: AGENTS[a] }, null, a === 'codex' ? { harness: true } : {}),
      ).toBeNull();
    }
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
    expect(devopsWorkProblem('codex', '', 'box', { harness: true })).toBeNull();
    expect(devopsWorkProblem('codex', '', 'box', { harness: false })).toMatch(/approval ceiling/);
  });
});
