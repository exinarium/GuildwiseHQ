import { describe, expect, it } from 'vitest';
import {
  ProjectPlanSchema,
  planFromInspection,
  type RepoInspectResult,
  RepoInspectResultSchema,
  withBuiltWith,
} from '../src/index.ts';

const WS = '0192f3a0-0000-7000-8000-000000000010';

const result = (over: Partial<RepoInspectResult>): RepoInspectResult =>
  RepoInspectResultSchema.parse({ ok: true, repoName: 'shop', recognised: false, ...over });

const next = result({
  repoName: 'shop-web',
  recognised: true,
  stacks: [{ id: 'node', name: 'Node.js', evidence: 'package.json', role: 'runtime' }],
  starter: { id: 'nextjs', name: 'Next.js', evidence: 'next in package.json' },
  tools: [
    { id: 'node', name: 'Node.js', stack: 'node', state: 'present', version: '22.1.0' },
    { id: 'pnpm', name: 'pnpm', stack: 'node', state: 'missing' },
  ],
});

describe('planFromInspection', () => {
  it('fills Built with, Code lives in and the tools from a Next.js repository', () => {
    const r = planFromInspection({
      result: next,
      remote: 'github.com/sam/shop-web',
      workstationId: WS,
      takenKeys: [],
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.plan.builtWith.chosen).toBe('nextjs');
    expect(r.plan.builtWith.pick?.id).toBe('nextjs');
    expect(r.plan.builtWith.alternatives).toHaveLength(2);
    expect(r.plan.inspection?.stacks.map((s) => s.name)).toEqual(['Node.js']);
    expect(r.plan.repository).toEqual({
      kind: 'existing',
      remote: 'https://github.com/sam/shop-web',
      name: 'shop-web',
    });
    // present tools are not installed again; missing ones are
    expect(r.plan.tools).toEqual([
      { id: 'node', install: false },
      { id: 'pnpm', install: true },
    ]);
    expect(ProjectPlanSchema.safeParse(r.plan).success).toBe(true);
  });

  it('names Python / Django for a Django repository on this computer', () => {
    const r = planFromInspection({
      result: result({
        repoName: 'pets',
        recognised: true,
        stacks: [{ id: 'python', name: 'Python', evidence: 'manage.py', role: 'runtime' }],
        starter: { id: 'django', name: 'Django', evidence: 'django in requirements.txt' },
        tools: [{ id: 'python', name: 'Python', stack: 'python', state: 'missing' }],
      }),
      remote: null,
      workstationId: WS,
      takenKeys: ['PETS'],
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.plan.builtWith.chosen).toBe('django');
    expect(r.plan.key).toBe('PETS2');
    expect(r.plan.repository.kind).toBe('local');
    expect(r.plan.inspection?.stacks.map((s) => s.name)).toEqual(['Python']);
  });

  it('keeps Built with empty and guesses nothing for an unknown stack', () => {
    const r = planFromInspection({
      result: result({ repoName: 'mystery', recognised: false }),
      remote: null,
      workstationId: WS,
      takenKeys: [],
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.plan.builtWith).toEqual({ pick: null, alternatives: [], chosen: '' });
    expect(r.plan.inspection?.recognised).toBe(false);
    expect(r.plan.inspection?.starterId).toBeNull();
    expect(r.plan.tools).toEqual([]);
    expect(ProjectPlanSchema.safeParse(r.plan).success).toBe(true);
  });

  it('lets the user choose a stack themselves on an unknown-stack plan', () => {
    const r = planFromInspection({
      result: result({ repoName: 'mystery', recognised: false }),
      remote: null,
      workstationId: WS,
      takenKeys: [],
    });
    if (!r.ok) throw new Error(r.reason);
    const chosen = withBuiltWith(r.plan, 'django');
    expect(chosen.builtWith.chosen).toBe('django');
    expect(chosen.tools.length).toBeGreaterThan(0);
    expect(chosen.tools.map((t) => t.id)).toContain('python');
    expect(ProjectPlanSchema.safeParse(chosen).success).toBe(true);
  });

  it('lets the user choose a stack when the runtime was found but no starter', () => {
    const r = planFromInspection({
      result: result({
        recognised: true,
        stacks: [{ id: 'go', name: 'Go', evidence: 'go.mod', role: 'runtime' }],
        tools: [{ id: 'go', name: 'Go', stack: 'go', state: 'present', version: '1.23' }],
      }),
      remote: null,
      workstationId: WS,
      takenKeys: [],
    });
    if (!r.ok) throw new Error(r.reason);
    expect(r.plan.builtWith.pick).toBeNull();
    expect(ProjectPlanSchema.safeParse(withBuiltWith(r.plan, 'nextjs')).success).toBe(true);
  });

  it('ignores a starter the catalogue does not have', () => {
    const r = planFromInspection({
      result: result({
        recognised: true,
        stacks: [{ id: 'go', name: 'Go', evidence: 'go.mod', role: 'runtime' }],
        starter: { id: 'not-in-catalogue', name: 'X', evidence: 'x' },
      }),
      remote: null,
      workstationId: WS,
      takenKeys: [],
    });
    expect(r.ok && r.plan.builtWith.chosen).toBe('');
  });

  it('refuses a failed inspection', () => {
    expect(
      planFromInspection({
        result: result({ ok: false, failure: 'not_found' }),
        remote: null,
        workstationId: WS,
        takenKeys: [],
      }).ok,
    ).toBe(false);
  });

  it('gives back the repository tools when the found stack is chosen again', () => {
    const r = planFromInspection({ result: next, remote: null, workstationId: WS, takenKeys: [] });
    if (!r.ok) throw new Error(r.reason);
    const other = withBuiltWith(r.plan, 'django');
    const back = withBuiltWith(other, 'nextjs');
    expect(back.tools.map((t) => t.id)).toEqual(['node', 'pnpm']);
    expect(ProjectPlanSchema.safeParse(back).success).toBe(true);
  });
});
