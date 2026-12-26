import { describe, expect, it } from 'vitest';
import {
  DEVOPS_RECHECK_RULE,
  DevopsShiftSchema,
  devopsBriefOutcomes,
  environmentProblemOf,
  renderDevopsInstructions,
  renderDevopsPrompt,
} from '../src/index.ts';
import { buildBrief, U } from './fixtures.ts';

const WS = 'ws-1';
const textA =
  'The test database at 127.0.0.1:5433 fails: "could not resize shared memory segment /PostgreSQL.123: No space left on device". I need the owner or DevOps to enlarge its shared memory.';
const textB =
  'Global setup cannot start. postgres-test (localhost:5433) says could not resize shared memory segment; please raise --shm-size.';

describe('environmentProblemOf', () => {
  it('gives two differently worded incident texts the same key', () => {
    const a = environmentProblemOf(textA, WS);
    expect(a?.key).toBe('env:ws-1:127.0.0.1:5433:shm_exhausted');
    expect(environmentProblemOf(textB, WS)?.key).toBe(a?.key);
  });
  it('a different port, error or workstation is a different problem', () => {
    const a = environmentProblemOf(textA, WS)?.key;
    expect(environmentProblemOf(textA.replace('5433', '5434'), WS)?.key).not.toBe(a);
    expect(environmentProblemOf('127.0.0.1:5433 connection refused', WS)?.key).toBe(
      'env:ws-1:127.0.0.1:5433:conn_refused',
    );
    expect(environmentProblemOf(textA, 'ws-2')?.key).not.toBe(a);
  });
  it('needs both a target and a failure', () => {
    expect(environmentProblemOf('the build is slow', WS)).toBeNull();
    expect(environmentProblemOf('No space left on device', WS)).toBeNull();
    expect(environmentProblemOf('127.0.0.1:5433 is where it lives', WS)).toBeNull();
  });
  it('falls back to a hashed quoted error', () => {
    const a = environmentProblemOf('db at localhost:6000 says "weird failure code 17 in module x"', WS);
    const b = environmentProblemOf('on 127.0.0.1:6000: "weird failure code 99 in module x"', WS);
    expect(a?.signature).toMatch(/^err_[0-9a-f]{8}$/);
    expect(b?.key).toBe(a?.key);
  });
});

describe('DevOps prompt: re-check before more access', () => {
  const devops = DevopsShiftSchema.parse({
    requestId: U.c,
    threadId: U.c,
    summary: 'enlarge the shm of postgres-test',
    requestedBy: { kind: 'user', id: U.d, name: 'Ada' },
    workstationName: 'Desk',
    access: { allowInstall: false, allowDocker: false, allowedPaths: [], sudo: false },
    history: [],
  });
  const brief = {
    ...buildBrief(),
    agent: { id: U.b, name: 'Atlas', seniority: 'senior' as const },
    shift: { ...buildBrief().shift, kind: 'devops' as const, outcomes: devopsBriefOutcomes() },
  };
  it('the instructions carry the rule and the already-fixed closing path', () => {
    const text = renderDevopsInstructions(brief, devops);
    expect(text).toContain(DEVOPS_RECHECK_RULE);
    expect(text).toContain('# Before you ask for more access');
    expect(text).toContain('Already fixed');
    expect(text).toContain('aom devops-done');
  });
  it('the prompt shows the answered environment question', () => {
    const p = renderDevopsPrompt({
      ...devops,
      environmentProblem: {
        question: 'postgres-test ran out of shared memory',
        status: 'answered',
        answer: 'This has been fixed. Just rerun the test',
      },
    });
    expect(p).toContain('## The environment problem');
    expect(p).toContain('This has been fixed');
    expect(p).toContain('close the request as already fixed');
    expect(renderDevopsPrompt(devops)).not.toContain('## The environment problem');
  });
});

describe('environmentProblemOf: source file references are not hosts', () => {
  it('ignores file:line references even with a quoted text', () => {
    expect(
      environmentProblemOf(
        `In apps/server/src/commands/testing.ts:468 the card says "return 404 for a missing card"`,
        WS,
      ),
    ).toBeNull();
    expect(environmentProblemOf(`foo.ts:42 "something quoted here, long enough"`, WS)).toBeNull();
  });
});

describe('DevOps prompt: Ada requests, card branch and the file-form close', () => {
  const base = {
    requestId: U.c,
    threadId: U.c,
    summary: 'fix the test environment',
    requestedBy: { kind: 'agent', id: U.d, name: 'Ada' },
    workstationName: 'Desk',
    access: { allowInstall: false, allowDocker: false, allowedPaths: [], sudo: false },
    history: [],
  };
  const brief = {
    ...buildBrief(),
    agent: { id: U.b, name: 'Atlas', seniority: 'senior' as const },
    shift: { ...buildBrief().shift, kind: 'devops' as const, outcomes: devopsBriefOutcomes() },
  };
  it('parses an older payload without origin, branch or worktree', () => {
    const d = DevopsShiftSchema.parse({ ...base, card: { ref: 'TOY-1', title: 'x' } });
    expect(d.origin).toBeUndefined();
    expect(d.card?.branch).toBeUndefined();
  });
  it('shows the card branch and worktree, and says Ada asked', () => {
    const d = DevopsShiftSchema.parse({
      ...base,
      origin: 'ceo',
      card: { ref: 'TOY-1', title: 'x', branch: 'agent/toy-1', worktreePath: '/work/toy-1' },
    });
    const text = renderDevopsInstructions(brief, d);
    expect(text).toContain('Ada (the CEO) asked for this');
    expect(text).toContain('# Closing the request');
    expect(text).toContain('--summary-file');
    expect(text).toContain('--commands-file');
    const prompt = renderDevopsPrompt(d);
    expect(prompt).toContain('Card branch: agent/toy-1.');
    expect(prompt).toContain('Card worktree on this computer: /work/toy-1');
  });
});
