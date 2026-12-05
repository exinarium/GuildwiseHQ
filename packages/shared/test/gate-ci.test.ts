import { describe, expect, it } from 'vitest';
import { type CiGateRepo, evaluateGate, type Gate, type GateFacts, gateRequiresCi } from '../src/index.ts';

const HOST = 'a'.repeat(40);
const CORE = 'b'.repeat(40);
const gate: Gate = { requires: [{ checksPassed: 'ci', sameCommit: true }] };

const repo = (over: Partial<CiGateRepo> = {}): CiGateRepo => ({
  repoId: 'r1',
  repoName: 'hosting',
  commit: HOST,
  role: 'deploy',
  covered: true,
  definitionSha: 'd'.repeat(64),
  result: { runId: 'run-1', state: 'passed', finishedAt: new Date('2026-12-05T10:00:00Z') },
  ...over,
});

const facts = (repos: CiGateRepo[], over: Partial<GateFacts> = {}): GateFacts => ({
  now: new Date('2026-12-05T12:00:00Z'),
  commit: HOST,
  envRuns: {},
  checks: {},
  phaseDoneCommits: [],
  ci: { known: true, repos },
  ...over,
});

const core = (over: Partial<CiGateRepo> = {}): CiGateRepo =>
  repo({
    repoId: 'r2',
    repoName: 'core',
    commit: CORE,
    role: 'submodule',
    ...over,
    result: over.result ?? { runId: 'run-2', state: 'passed', finishedAt: null },
  });

describe('evaluateGate: the ci requirement', () => {
  it('holds when every covered repository passed on its exact commit, with evidence per repository', () => {
    const v = evaluateGate(
      gate,
      facts([repo(), core(), repo({ repoId: 'r3', repoName: 'docs', covered: false, result: null })]),
    );
    expect(v.satisfied).toBe(true);
    expect(v.ci?.state).toBe('passed');
    expect(v.evidence.map((e) => e.detail)).toEqual([
      'hosting passed on aaaaaaaaaa',
      'core passed on bbbbbbbbbb',
      'docs on aaaaaaaaaa: not checked (no CI checks)',
    ]);
    expect(v.evidence[0]?.ref).toBe('run-1');
    expect(v.ci?.notChecked.map((r) => r.repoName)).toEqual(['docs']);
  });

  it('one failing repository fails the gate and names it', () => {
    const v = evaluateGate(
      gate,
      facts([repo(), core({ result: { runId: 'run-2', state: 'failed', finishedAt: null } })]),
    );
    expect(v.satisfied).toBe(false);
    expect(v.ci?.state).toBe('failing');
    expect(v.missing).toEqual(['CI fails in core on bbbbbbbbbb']);
    expect(v.ci?.failing.map((r) => r.repoName)).toEqual(['core']);
  });

  it('an error result and a refused request are failing too', () => {
    expect(
      evaluateGate(gate, facts([repo({ result: { runId: 'x', state: 'error', finishedAt: null } })])).missing,
    ).toEqual(['CI could not run in hosting on aaaaaaaaaa']);
    const v = evaluateGate(
      gate,
      facts([repo({ result: null, refused: 'no computer runs CI for this project' })]),
    );
    expect(v.ci?.state).toBe('failing');
    expect(v.missing[0]).toBe(
      'CI could not run in hosting on aaaaaaaaaa: no computer runs CI for this project',
    );
  });

  it('a missing result, a running one and CI checks waiting for approval are pending', () => {
    const v = evaluateGate(
      gate,
      facts([
        repo({ result: null }),
        core({ result: { runId: 'r', state: 'running', finishedAt: null } }),
        repo({ repoId: 'r3', repoName: 'docs', awaitingApproval: true, result: null }),
      ]),
    );
    expect(v.satisfied).toBe(false);
    expect(v.ci?.state).toBe('pending');
    expect(v.missing).toEqual([
      'CI has not passed yet in hosting on aaaaaaaaaa (not run yet)',
      'CI has not passed yet in core on bbbbbbbbbb (running)',
      "CI has not passed yet in docs on aaaaaaaaaa (the CI checks wait for the Owner's approval)",
    ]);
  });

  it('failing wins over pending', () => {
    const v = evaluateGate(
      gate,
      facts([repo({ result: null }), core({ result: { runId: 'r', state: 'failed', finishedAt: null } })]),
    );
    expect(v.ci?.state).toBe('failing');
  });

  it('no covered repository, unknown repositories and no facts all fail closed', () => {
    const none = evaluateGate(gate, facts([repo({ covered: false, result: null })]));
    expect(none.satisfied).toBe(false);
    expect(none.ci?.state).toBe('unavailable');
    expect(none.missing[0]).toContain('no repository has approved CI checks');
    const unknown = evaluateGate(
      gate,
      facts([], { ci: { known: false, reason: 'the runner must be updated', repos: [] } }),
    );
    expect(unknown.ci?.state).toBe('unavailable');
    expect(unknown.missing[0]).toContain('the runner must be updated');
    const absent = evaluateGate(gate, facts([], { ci: undefined }));
    expect(absent.satisfied).toBe(false);
    expect(absent.missing[0]).not.toContain('not collected');
  });

  it('never accepts an abbreviated commit', () => {
    const v = evaluateGate(gate, facts([repo({ commit: HOST.slice(0, 12) })]));
    expect(v.satisfied).toBe(false);
    expect(v.ci?.state).toBe('pending');
  });

  it('other requirements still apply; the CI lines are kept apart', () => {
    const both: Gate = {
      requires: [
        { checksPassed: 'ci', sameCommit: true },
        { envHealthy: 'test', sameCommit: true },
      ],
    };
    const v = evaluateGate(both, facts([repo({ result: null })]));
    expect(v.missing).toHaveLength(2);
    expect(v.ci?.missing).toHaveLength(1);
    expect(gateRequiresCi(both)).toBe(true);
    expect(gateRequiresCi({ requires: [{ envHealthy: 'test', sameCommit: true }] })).toBe(false);
  });

  it('a gate without ci has no CI verdict', () => {
    const v = evaluateGate({ requires: [] }, facts([]));
    expect(v.ci).toBeUndefined();
    expect(v.satisfied).toBe(true);
  });
});
