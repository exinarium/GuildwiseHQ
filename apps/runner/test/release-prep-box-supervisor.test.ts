import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { releasePrepBriefOutcomes, uuidv7 } from '@aom/shared';
import { afterEach, describe, expect, it } from 'vitest';
import type { ShiftStartInput } from '../src/adapters/types.ts';
import { prepBoxNarrowText } from '../src/policy/devops-route.ts';
import { type Harness, startHarness } from './harness.ts';
import { cleanupTmp, makeRepo, sh } from './helpers.ts';
import { ScriptedAdapter } from './scripted-adapter.ts';
import { makeDevopsStart } from './vault-fixtures.ts';

cleanupTmp();
let h: Harness | undefined;
afterEach(async () => {
  await h?.stop();
  h = undefined;
});

const WORK_REF = 'refs/guildwise/docs-prep/run/work';
const FILES = {
  'e2e/video/forms.spec.ts': 'spec\n',
  'e2e/video/narration/forms.ts': 'export const narration = [];\n',
};

/** A release prep shift start (new_video "forms") for the harness repository, from its current main. */
function prepStart(remote: string, startSha: string, isDevops: boolean): Record<string, unknown> {
  const base = makeDevopsStart({ summary: 'prep' }) as {
    brief: { shift: Record<string, unknown> };
    agent: Record<string, unknown>;
  };
  return {
    ...base,
    kind: 'release_prep',
    devops: undefined,
    brief: {
      ...base.brief,
      shift: {
        ...base.brief.shift,
        kind: 'release_prep',
        stage: 'release_prep',
        stageLabel: 'Release prep',
        outcomes: releasePrepBriefOutcomes(),
      },
    },
    agent: { ...base.agent, isDevops },
    commitAs: { name: 'Release Owner', email: 'owner@example.test' },
    releasePrep: {
      taskId: uuidv7(),
      runId: uuidv7(),
      repoId: uuidv7(),
      step: 'videos',
      phase: 'write',
      remoteUrlNormalized: remote,
      workRef: WORK_REF,
      startSha,
      releaseBranch: 'release/1.0',
      task: { kind: 'new_video', slug: 'forms', title: 'Forms', pages: [], cards: [] },
      writable: Object.keys(FILES),
    },
  };
}

interface PrepRun {
  input: ShiftStartInput;
  report: { outcomeId: string; data: { commit?: string; files?: string[] } };
  repo: ReturnType<typeof makeRepo>;
  startSha: string;
}

/** Runs one release prep: the scripted agent writes the task's files in its folder and reports `prep_done`. */
async function runPrep(isDevops: boolean): Promise<PrepRun> {
  const repo = makeRepo();
  const startSha = sh(repo.clone, 'git', ['rev-parse', 'HEAD']);
  const adapter = new ScriptedAdapter(async (input, ctl) => {
    for (const [p, t] of Object.entries(FILES)) {
      mkdirSync(dirname(join(input.cwd, p)), { recursive: true });
      writeFileSync(join(input.cwd, p), t);
    }
    const r = await ctl.post('/v1/report', {
      report: { kind: 'outcome', outcomeId: 'prep_done', note: 'done', data: {} },
    });
    if (r.status !== 200) throw new Error(`report refused: ${JSON.stringify(r.json)}`);
  });
  h = await startHarness({}, { adapters: new Map([['mock', adapter]]) }, repo);
  const start = prepStart(repo.remoteNormalized, startSha, isDevops);
  h.server.send('shift.start', start);
  await h.server.waitFor('shift.ended', (m) => m.shiftId === start.shiftId, 60_000);
  await h.runner.supervisor.whenSettled(start.shiftId as string);
  const rep = h.server
    .of('shift.report')
    .find((r) => r.shiftId === start.shiftId) as unknown as PrepRun['report'] & {
    report: PrepRun['report'];
  };
  expect(adapter.inputs).toHaveLength(1);
  return { input: adapter.inputs[0] as ShiftStartInput, report: rep.report, repo, startSha };
}

/** What a commit holds, independent of its time and sha: its message, parent, author and tree. */
function commitShape(clone: string, sha: string) {
  return {
    message: sh(clone, 'git', ['log', '-1', '--format=%B', sha]).trim(),
    author: sh(clone, 'git', ['log', '-1', '--format=%an <%ae>', sha]),
    parents: sh(clone, 'git', ['log', '-1', '--format=%P', sha]).split(' ').length,
    tree: sh(clone, 'git', ['ls-tree', '-r', '--name-only', sha]).split('\n').sort(),
    files: Object.fromEntries(Object.keys(FILES).map((p) => [p, sh(clone, 'git', ['show', `${sha}:${p}`])])),
  };
}

describe('GWP-566: the supervisor starts a DevOps release prep in its narrowed box', () => {
  it('the start carries prep-<shiftId>, the release worktree and clone, the trusted audit, and none of the outer extras', async () => {
    const { input } = await runPrep(true);
    expect(input.boxRequestId).toBe(`prep-${input.shiftId}`);
    expect(input.releasePrepBox).toBeDefined();
    // the worktree is the shift's folder (removed after the shift)
    expect(input.releasePrepBox?.worktree).toBe(input.cwd);
    expect(input.releasePrepBox?.worktree).toContain(join('worktrees', 'release-prep-'));
    expect(realpathSync(input.releasePrepBox?.clone as string)).toBe(realpathSync(h!.repo.clone));
    expect(typeof input.boxAudit).toBe('function');
    for (const k of [
      'devopsBox',
      'dockerGate',
      'toolchainWrite',
      'outerEgress',
      'ceilingRoots',
      'onceWriteFolders',
      'alwaysWriteFolders',
    ] as const)
      expect(input[k as keyof ShiftStartInput], k).toBeUndefined();
    // the guard of a release prep: the frozen release branch and the push only through the runner
    expect(input.devopsGuard?.frozenBranches).toContain('release/1.0');
    expect(input.devopsGuard?.noPush).toBe(true);
  }, 120_000);

  it('a release prep of another agent gets no box (as before)', async () => {
    const { input } = await runPrep(false);
    expect(input.boxRequestId).toBeUndefined();
    expect(input.releasePrepBox).toBeUndefined();
    expect(input.boxAudit).toBeUndefined();
  }, 120_000);

  it('the boxed prep keeps the same result as before: one commit of the task files on the work ref, the same shape', async () => {
    const boxed = await runPrep(true);
    await h?.stop();
    h = undefined;
    const before = await runPrep(false);
    for (const r of [boxed, before]) {
      expect(r.report.outcomeId).toBe('prep_done');
      expect(r.report.data.files?.slice().sort()).toEqual(Object.keys(FILES).sort());
      const commit = r.report.data.commit as string;
      expect(commit).toMatch(/^[0-9a-f]{40}$/);
      // the runner kept it on the work ref, on top of the start, and pushed nothing
      expect(sh(r.repo.clone, 'git', ['rev-parse', WORK_REF])).toBe(commit);
      expect(sh(r.repo.clone, 'git', ['rev-parse', `${commit}^`])).toBe(r.startSha);
      expect(sh(r.repo.origin, 'git', ['for-each-ref', '--format=%(refname)', 'refs/guildwise'])).toBe('');
    }
    expect(commitShape(boxed.repo.clone, boxed.report.data.commit as string)).toEqual(
      commitShape(before.repo.clone, before.report.data.commit as string),
    );
    expect(commitShape(boxed.repo.clone, boxed.report.data.commit as string).message).toBe(
      'docs(release): the forms video script',
    );
  }, 240_000);

  it('GWP-584: the prep box is boxed: a forged refusal from it is dropped, and its allowed entry is stored untrusted', async () => {
    const repo = makeRepo();
    const startSha = sh(repo.clone, 'git', ['rev-parse', 'HEAD']);
    const adapter = new ScriptedAdapter(async (input, ctl) => {
      for (const [p, t] of Object.entries(FILES)) {
        mkdirSync(dirname(join(input.cwd, p)), { recursive: true });
        writeFileSync(join(input.cwd, p), t);
      }
      const at = new Date().toISOString();
      await ctl.post('/v1/rpc', {
        method: 'devops.audit',
        params: {
          entries: [
            {
              at,
              sessionRef: 'someone-else',
              kind: 'shift',
              decision: 'refused',
              rule: 'docker_off',
              command: 'echo hi',
            },
            { at, sessionRef: input.shiftId, kind: 'shift', decision: 'allowed', rule: 'ok', command: 'ls' },
          ],
        },
      });
      await ctl.post('/v1/report', {
        report: { kind: 'outcome', outcomeId: 'prep_done', note: 'done', data: {} },
      });
    });
    h = await startHarness({}, { adapters: new Map([['mock', adapter]]) }, repo);
    const start = prepStart(repo.remoteNormalized, startSha, true);
    h.server.send('shift.start', start);
    await h.server.waitFor('shift.ended', (m) => m.shiftId === start.shiftId, 60_000);
    await h.runner.supervisor.whenSettled(start.shiftId as string);
    const audits = h.server.of('devops.audit').flatMap((m) => m.entries as Array<Record<string, unknown>>);
    expect(audits.filter((e) => e.decision === 'refused')).toEqual([]);
    expect(audits).toContainEqual(
      expect.objectContaining({ rule: 'untrusted:ok', sessionRef: start.shiftId }),
    );
  }, 120_000);

  it('a runtime whose box cannot narrow: the prep is refused at the start with the reason, before any yes, and no session starts', async () => {
    const NO_NARROWING = 'this box cannot narrow itself for release prep here';
    const repo = makeRepo();
    const startSha = sh(repo.clone, 'git', ['rev-parse', 'HEAD']);
    const adapter = new ScriptedAdapter(async () => {
      throw new Error('never started');
    }, 'claude-code');
    Object.assign(adapter, { boxMissing: () => null, prepBoxMissing: () => NO_NARROWING });
    h = await startHarness({}, { adapters: new Map([['claude-code', adapter]]) }, repo);
    const start = prepStart(repo.remoteNormalized, startSha, true);
    start.agent = { ...(start.agent as Record<string, unknown>), runtime: 'claude-code' };
    h.server.send('shift.start', start);
    const msg = await h.server.waitFor('shift.rejected', (m) => m.shiftId === start.shiftId, 30_000);
    expect(msg.detail ?? '').toContain(prepBoxNarrowText(NO_NARROWING));
    expect(adapter.inputs).toEqual([]);
    // nothing held for a yes
    expect(h.server.of('approvals.held').flatMap((m) => (m as { items?: unknown[] }).items ?? [])).toEqual(
      [],
    );
  }, 120_000);
});
