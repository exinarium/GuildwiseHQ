import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  BUILTIN_ROLES,
  E2E_CHANGE_PATHS_MAX,
  E2E_CHANGES_PER_CARD_MAX,
  type E2eChangeEntry,
  type RoutedE2eChange,
  type ShiftBrief,
} from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { ensureWorktree } from '../src/git/worktrees.ts';
import { checkTesterE2eChanges, routeRefusedE2eEdit } from '../src/shifts/e2e-change-apply.ts';
import { type GuardInput, restoreOwnPaths, runGuard, snapshotBranches } from '../src/shifts/guard.ts';
import { cleanupTmp, makeRepo, sh, tmp } from './helpers.ts';

cleanupTmp();
const builder = BUILTIN_ROLES.find((r) => r.key === 'builder')!;
const tester = BUILTIN_ROLES.find((r) => r.key === 'tester')!;
const E2E = ['e2e/**'];
const SPEC = 'e2e/combined/specs/d-quiet.spec.ts';
const GWP57 = `- Delete \`allowDocker: true\` (line 62) from ${SPEC} and reword the comment on line 61.`;
const ORIGINAL = '// quiet approvals\nallowDocker: true,\n';

/** main has the spec; an earlier tester shift on the card branch changed another spec; then this shift starts. */
async function setup(roleKey: 'builder' | 'tester' = 'builder', extraSpecs: readonly string[] = []) {
  const repo = makeRepo();
  for (const [rel, content] of [
    [SPEC, ORIGINAL],
    ['e2e/tester-earlier.spec.ts', 'base\n'],
    ['src/app.ts', 'app\n'],
    ...extraSpecs.map((p) => [p, ORIGINAL] as const),
  ] as const) {
    mkdirSync(join(repo.clone, rel, '..'), { recursive: true });
    writeFileSync(join(repo.clone, rel), content);
  }
  sh(repo.clone, 'git', ['add', '-A']);
  sh(repo.clone, 'git', ['commit', '-m', 'add files']);
  sh(repo.clone, 'git', ['push', 'origin', 'main']);
  const path = join(tmp(), 'wt');
  await ensureWorktree({
    repoPath: repo.clone,
    roots: ['/'],
    spec: {
      mode: 'create',
      repoId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
      remoteUrlNormalized: 'x',
      baseBranch: 'main',
      branchName: 'aom/toy-1-x',
    },
    defaultPath: path,
  });
  const write = (rel: string, content: string, commit = false) => {
    mkdirSync(join(path, rel, '..'), { recursive: true });
    writeFileSync(join(path, rel), content);
    if (commit) {
      sh(path, 'git', ['add', '-A']);
      sh(path, 'git', ['commit', '-m', `edit ${rel}`]);
    }
  };
  write('e2e/tester-earlier.spec.ts', 'tester change\n', true);
  const startSha = String(sh(path, 'git', ['rev-parse', 'HEAD'])).trim();
  const input: GuardInput = {
    worktree: path,
    roleKey,
    permissions: roleKey === 'builder' ? builder.permissions : tester.permissions,
    branchName: 'aom/toy-1-x',
    startSha,
    branchesAtStart: await snapshotBranches(path),
    e2eGlobs: E2E,
    baseBranch: 'main',
  };
  const read = (rel: string) => readFileSync(join(path, rel), 'utf8');
  const log = () =>
    String(sh(path, 'git', ['log', '--format=%s', `${startSha}..HEAD`]))
      .trim()
      .split('\n');
  return { path, write, input, startSha, read, log };
}

const brief = (over: Partial<ShiftBrief> = {}, requirements = GWP57): ShiftBrief =>
  ({
    card: { fields: { requirements } },
    reviewComments: [],
    ...over,
  }) as unknown as ShiftBrief;

async function route(t: Awaited<ReturnType<typeof setup>>, b: ShiftBrief = brief()) {
  const sent: Array<{ note: string; entries: RoutedE2eChange[] }> = [];
  const violations = await runGuard(t.input);
  const r = await routeRefusedE2eEdit({
    guard: t.input,
    brief: b,
    violations,
    sendComment: (note, entries) => sent.push({ note, entries }),
  });
  return { r, sent, violations };
}

describe('builder_edited_e2e reports the refused paths', () => {
  it('lists every path in `paths` (not just the ten in detail); the rule and detail are unchanged', async () => {
    const t = await setup();
    for (let i = 0; i < 12; i++) t.write(`e2e/n${i}.spec.ts`, 'x\n');
    const [v] = await runGuard(t.input);
    expect(v?.rule).toBe('builder_edited_e2e');
    expect(v?.paths).toHaveLength(12);
    expect(v?.detail.match(/e2e\/n\d+/g)).toHaveLength(10);
  });
});

describe('restoreOwnPaths', () => {
  it('restores to the shift-start content and keeps an earlier tester edit; the guard is then clean', async () => {
    const t = await setup();
    t.write(SPEC, 'builder edit\n', true);
    t.write('e2e/tester-earlier.spec.ts', 'builder too\n');
    const r = await restoreOwnPaths(t.input, [SPEC, 'e2e/tester-earlier.spec.ts']);
    expect(r).toEqual({ restored: [SPEC, 'e2e/tester-earlier.spec.ts'], kept: [] });
    expect(t.read(SPEC)).toBe(ORIGINAL);
    expect(t.read('e2e/tester-earlier.spec.ts')).toBe('tester change\n');
  });

  it('keeps a path the shift did not change', async () => {
    const t = await setup();
    expect(await restoreOwnPaths(t.input, [SPEC])).toEqual({ restored: [], kept: [SPEC] });
  });

  it('does nothing when HEAD left the shift history', async () => {
    const t = await setup();
    sh(t.path, 'git', ['reset', '-q', '--keep', 'HEAD~1']);
    expect(await restoreOwnPaths(t.input, [SPEC])).toBeNull();
  });
});

describe('routeRefusedE2eEdit', () => {
  it('GWP-57: only builder_edited_e2e on a spec the card names -> routed, edit left out, other work kept', async () => {
    const t = await setup();
    t.write('src/app.ts', 'builder work\n', true);
    t.write(SPEC, '// reworded\n', true);
    const { r, sent } = await route(t);
    expect(r.routed).toBe(true);
    if (!r.routed) return;
    expect(r.violations).toEqual([]);
    expect(r.restoreCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(t.read(SPEC)).toBe(ORIGINAL);
    expect(t.read('src/app.ts')).toBe('builder work\n');
    expect(t.log()[0]).toBe(`Restore ${SPEC} to the version before this branch's change`);
    expect(t.log()).toContain('edit src/app.ts');
    expect(sent).toHaveLength(1);
    expect(sent[0]?.entries).toEqual([
      expect.objectContaining({ paths: [SPEC], change: expect.stringContaining('allowDocker') }),
    ]);
    expect(String(sh(t.path, 'git', ['diff', 'main', '--', SPEC]))).toBe('');
    expect(await runGuard(t.input)).toEqual([]);
  });

  it('an uncommitted spec edit is restored without a commit', async () => {
    const t = await setup();
    t.write(SPEC, '// reworded\n');
    const { r } = await route(t);
    expect(r).toMatchObject({ routed: true, violations: [] });
    expect(r.routed && r.restoreCommit).toBeUndefined();
    expect(t.read(SPEC)).toBe(ORIGINAL);
  });

  it('a path covered by an open entry routes without a new entry', async () => {
    const t = await setup();
    t.write(SPEC, '// reworded\n', true);
    const open: E2eChangeEntry = {
      id: '019e3f6a-7b1c-7a2d-8c3e-0123456789a2',
      paths: [SPEC],
      change: 'drop the key',
      source: 'reviewer',
      at: '2026-12-05T00:00:00.000Z',
      status: 'open',
    };
    const { r, sent } = await route(t, brief({ e2eChanges: [open] }, 'nothing about specs'));
    expect(r.routed).toBe(true);
    expect(sent[0]?.entries).toEqual([]);
  });

  it('a spec the card does not name: unchanged refusal, nothing restored or sent', async () => {
    const t = await setup();
    t.write(SPEC, '// reworded\n', true);
    const { r, sent } = await route(t, brief({}, 'Change the server only.'));
    expect(r.routed).toBe(false);
    expect(sent).toEqual([]);
    expect(t.read(SPEC)).toBe('// reworded\n');
    expect((await runGuard(t.input)).map((v) => v.rule)).toEqual(['builder_edited_e2e']);
  });

  it('builder_edited_e2e together with another violation: unchanged refusal', async () => {
    const t = await setup();
    t.write(SPEC, '// reworded\n', true);
    sh(t.path, 'git', ['checkout', '-q', '-b', 'other']);
    const { r, sent, violations } = await route(t);
    expect(violations.map((v) => v.rule)).toContain('wrong_branch');
    expect(r.routed).toBe(false);
    expect(sent).toEqual([]);
    expect(t.read(SPEC)).toBe('// reworded\n');
  });

  it('a new spec is never routed', async () => {
    const t = await setup();
    t.write('e2e/new.spec.ts', 'new\n', true);
    const { r } = await route(t, brief({}, '- Add e2e/new.spec.ts'));
    expect(r).toEqual({ routed: false, reason: 'e2e/new.spec.ts is a new spec' });
  });

  const specs = (n: number) => Array.from({ length: n }, (_, i) => `e2e/many/s${i}.spec.ts`);
  /** Edits and commits every spec; returns HEAD and the index before routing. */
  function editAll(t: Awaited<ReturnType<typeof setup>>, paths: readonly string[]) {
    for (const p of paths) t.write(p, '// builder edit\n');
    sh(t.path, 'git', ['add', '-A']);
    sh(t.path, 'git', ['commit', '-m', 'edit specs']);
    return {
      head: String(sh(t.path, 'git', ['rev-parse', 'HEAD'])).trim(),
      status: String(sh(t.path, 'git', ['status', '--porcelain'])),
    };
  }

  it('a group of more than the paths an entry holds is refused before any restore: tree, index and HEAD untouched', async () => {
    const many = specs(E2E_CHANGE_PATHS_MAX + 1);
    const t = await setup('builder', many);
    const before = editAll(t, many);
    const { r, sent } = await route(t, brief({}, `- Remove the dead key from ${many.join(', ')}`));
    expect(r.routed).toBe(false);
    expect(!r.routed && r.reason).toMatch(
      new RegExp(`^cannot record the entry: .*more than ${E2E_CHANGE_PATHS_MAX} in one entry`),
    );
    expect(sent).toEqual([]);
    for (const p of many) expect(t.read(p)).toBe('// builder edit\n');
    expect(String(sh(t.path, 'git', ['rev-parse', 'HEAD'])).trim()).toBe(before.head);
    expect(String(sh(t.path, 'git', ['status', '--porcelain']))).toBe(before.status);
    expect((await runGuard(t.input)).map((v) => v.rule)).toEqual(['builder_edited_e2e']);
  });

  it('a card at the cap is refused before any restore', async () => {
    const t = await setup();
    t.write(SPEC, '// reworded\n', true);
    const head = String(sh(t.path, 'git', ['rev-parse', 'HEAD'])).trim();
    const full = Array.from(
      { length: E2E_CHANGES_PER_CARD_MAX },
      (_, i): E2eChangeEntry => ({
        id: `019e3f6a-7b1c-7a2d-8c3e-${String(i).padStart(12, '0')}`,
        paths: [`e2e/other-${i}.spec.ts`],
        change: 'x',
        source: 'reviewer',
        at: '2026-12-05T00:00:00.000Z',
        status: 'made',
      }),
    );
    const { r, sent } = await route(t, brief({ e2eChanges: full }));
    expect(r.routed).toBe(false);
    expect(!r.routed && r.reason).toContain(`the cap of ${E2E_CHANGES_PER_CARD_MAX}`);
    expect(sent).toEqual([]);
    expect(t.read(SPEC)).toBe('// reworded\n');
    expect(String(sh(t.path, 'git', ['rev-parse', 'HEAD'])).trim()).toBe(head);
  });

  it('control: a group of exactly the paths an entry holds still routes and restores', async () => {
    const many = specs(E2E_CHANGE_PATHS_MAX);
    const t = await setup('builder', many);
    editAll(t, many);
    const { r, sent } = await route(t, brief({}, `- Remove the dead key from ${many.join(', ')}`));
    expect(r).toMatchObject({ routed: true, violations: [] });
    expect(sent[0]?.entries).toHaveLength(1);
    expect(sent[0]?.entries[0]?.paths).toHaveLength(E2E_CHANGE_PATHS_MAX);
    for (const p of many) expect(t.read(p)).toBe(ORIGINAL);
  });

  it('a tester change outside the E2E globs is still tester_edited_non_e2e and never routed', async () => {
    const t = await setup('tester');
    t.write('src/app.ts', 'tester\n');
    const { r, violations } = await route(t);
    expect(violations.map((v) => v.rule)).toEqual(['tester_edited_non_e2e']);
    expect(r.routed).toBe(false);
  });
});

describe('checkTesterE2eChanges', () => {
  const entry = (id: string, paths: string[], status: E2eChangeEntry['status'] = 'open'): E2eChangeEntry => ({
    id,
    paths,
    change: 'drop the key',
    source: 'refused_builder_handoff',
    at: '2026-12-05T00:00:00.000Z',
    status,
  });
  const A = '019e3f6a-7b1c-7a2d-8c3e-0123456789b1';
  const B = '019e3f6a-7b1c-7a2d-8c3e-0123456789b2';

  it('rejects an open entry without a result', async () => {
    const t = await setup('tester');
    const r = await checkTesterE2eChanges({
      worktree: t.path,
      startSha: t.startSha,
      entries: [entry(A, [SPEC])],
      claims: [],
    });
    expect(r).toEqual({ ok: false, error: expect.stringContaining('E2E change 1 (') });
  });

  it('rejects a made entry without a commit that changes its paths', async () => {
    const t = await setup('tester');
    t.write('e2e/other.spec.ts', 'x\n', true);
    const r = await checkTesterE2eChanges({
      worktree: t.path,
      startSha: t.startSha,
      entries: [entry(A, [SPEC])],
      claims: [{ n: 1, made: true }],
    });
    expect(r).toEqual({ ok: false, error: expect.stringContaining('no commit on the branch changes') });
  });

  it('accepts a made entry with its commit and a not-made one with a reason; resolved entries are not numbered', async () => {
    const t = await setup('tester');
    t.write(SPEC, '// reworded\n', true);
    const head = String(sh(t.path, 'git', ['rev-parse', 'HEAD'])).trim();
    const r = await checkTesterE2eChanges({
      worktree: t.path,
      startSha: t.startSha,
      entries: [entry(B, ['e2e/x.spec.ts'], 'made'), entry(A, [SPEC]), entry(B, ['e2e/y.spec.ts'])],
      claims: [
        { n: 1, made: true },
        { n: 2, made: false, why: 'the spec was deleted on main' },
      ],
    });
    expect(r).toEqual({
      ok: true,
      results: [
        { entryId: A, made: true, commit: head },
        { entryId: B, made: false, why: 'the spec was deleted on main' },
      ],
    });
  });

  it('rejects a not-made entry without a reason, a duplicate and an unknown number', async () => {
    const t = await setup('tester');
    const base = { worktree: t.path, startSha: t.startSha, entries: [entry(A, [SPEC])] };
    expect((await checkTesterE2eChanges({ ...base, claims: [{ n: 1, made: false, why: ' ' }] })).ok).toBe(
      false,
    );
    expect(
      (
        await checkTesterE2eChanges({
          ...base,
          claims: [
            { n: 1, made: false, why: 'a' },
            { n: 1, made: false, why: 'b' },
          ],
        })
      ).ok,
    ).toBe(false);
    expect((await checkTesterE2eChanges({ ...base, claims: [{ n: 2, made: false, why: 'a' }] })).ok).toBe(
      false,
    );
  });

  it('nothing open and nothing claimed: ok with no results', async () => {
    const t = await setup('tester');
    expect(
      await checkTesterE2eChanges({ worktree: t.path, startSha: t.startSha, entries: undefined, claims: [] }),
    ).toEqual({ ok: true, results: [] });
  });
});
