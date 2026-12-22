import { devopsWorkProblem } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { type DevopsRoute, devopsRouteProblem, devopsWorkOfRoute } from '../src/policy/devops-route.ts';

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
  opencode: { runtime: 'opencode', model: 'openai/model-a' },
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

const verdict = (agent: keyof typeof AGENTS, route: string, kind = 'devops') =>
  devopsRouteProblem(ROUTES[route] as DevopsRoute, { kind: kind as never, agent: AGENTS[agent] });

describe('DevOps guard matrix: what each runtime and backend may start', () => {
  it('a Claude subscription starts everything as before (no refusal by runtime)', () => {
    for (const r of Object.keys(ROUTES)) expect(verdict('subscription', r)).toBeNull();
    expect(verdict('subscription', 'held', 'release_prep')).toBeNull();
  });

  it('a gateway (a local model too) runs the inner and the outer box; work outside any box is refused, all three named', () => {
    expect(verdict('gateway', 'box')).toBeNull();
    expect(verdict('gateway', 'outside')).toBeNull();
    // above the ceiling: held, then run in the outer box after the yes
    expect(verdict('gateway', 'held')).toBeNull();
    expect(verdict('gateway', 'hygiene')).toBeNull();
    for (const r of ['scan', 'prep'])
      expect(verdict('gateway', r)).toMatch(
        /^DevOps needs its approval ceiling, worktree protection, grant folders, which cannot be held here: .*outside the runner's safety box/,
      );
    expect(verdict('gateway', 'held', 'release_prep')).toMatch(/release prep on a backend model/);
  });

  it('Bedrock (GWP-521) gets the verdicts of a gateway: inner and outer box, a command above the ceiling held; scan and prep refused', () => {
    for (const r of Object.keys(ROUTES)) expect(verdict('bedrock', r)).toBe(verdict('gateway', r));
    expect(verdict('bedrock', 'held', 'release_prep')).toBe(verdict('gateway', 'held', 'release_prep'));
    // the same as on the subscription for the box and for a command held above the ceiling
    for (const r of ['box', 'held', 'outside']) {
      expect(verdict('bedrock', r)).toBeNull();
      expect(verdict('bedrock', r)).toBe(verdict('subscription', r));
    }
    for (const r of ['scan', 'prep'])
      expect(verdict('bedrock', r)).toMatch(
        /^DevOps needs its approval ceiling, worktree protection, grant folders/,
      );
  });

  it('opencode runs the inner box only: nothing is held that it would refuse; the refusal names the approval ceiling', () => {
    expect(verdict('opencode', 'box')).toBeNull();
    // the tidy-up routine runs no AI session: it runs on any runtime
    expect(verdict('opencode', 'hygiene')).toBeNull();
    for (const r of ['outside', 'held', 'prep'])
      expect(verdict('opencode', r)).toMatch(
        /^DevOps needs its approval ceiling, which cannot be held here: /,
      );
    expect(verdict('opencode', 'outside')).toMatch(/check each command against the approvals/);
    expect(verdict('opencode', 'prep')).toMatch(/release prep/);
    expect(verdict('opencode', 'scan')).toMatch(
      /approval ceiling, worktree protection, grant folders.*read-only scan/,
    );
  });

  it('Vertex, Gemini and Codex stay refused for every kind of work, naming the guarantees', () => {
    for (const a of [
      { runtime: 'claude-code', model: 'vertex:claude-x' },
      { runtime: 'gemini', model: 'gemini-2.5-pro' },
      { runtime: 'codex', model: 'gpt-5' },
    ])
      for (const r of ['box', 'outside', 'scan', 'prep'])
        expect(devopsRouteProblem(ROUTES[r] as DevopsRoute, { kind: 'devops', agent: a })).toMatch(
          /^DevOps needs its approval ceiling, worktree protection, grant folders, which cannot be held here: /,
        );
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
    expect(devopsWorkProblem('codex', '', 'box', { harness: true })).toMatch(/approval ceiling/);
  });
});
