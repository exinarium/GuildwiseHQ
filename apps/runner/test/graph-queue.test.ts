import type { GraphIndexPayload, GraphIndexResult } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { type GraphJob, GraphJobQueue } from '../src/graph/queue.ts';

const payload = (repoKey: string, toCommit?: string, ref?: string): GraphIndexPayload =>
  ({
    repoKey,
    repoName: repoKey,
    remoteUrlNormalized: `github.com/acme/${repoKey}`,
    vault: { vaultId: 'v1', storage: 'local', kind: 'project', folder: 'projects/toy' },
    ...(toCommit ? { toCommit } : {}),
    ...(ref ? { merge: { ref, title: `title ${ref}`, at: '2026-12-25T08:00:00.000Z' } } : {}),
  }) as never;

function fakeRunner() {
  const calls: GraphJob[] = [];
  const release: Array<(r: GraphIndexResult) => void> = [];
  const run = (job: GraphJob) =>
    new Promise<GraphIndexResult>((resolve) => {
      calls.push(job);
      release.push(resolve);
    });
  const ok = (commit: string): GraphIndexResult =>
    ({
      ok: true,
      commit,
      files: 1,
      nodes: 1,
      edges: 0,
      modules: 1,
      indexerVersion: 't',
      durationMs: 1,
    }) as never;
  return { calls, release, run, ok };
}

const tick = () => new Promise<void>((r) => setImmediate(r));

describe('GraphJobQueue', () => {
  it('three quick updates: one runs, one waits at the newest commit, the middle one is absorbed', async () => {
    const f = fakeRunner();
    const q = new GraphJobQueue(f.run);
    const a = q.submit('k', payload('r', 'c1', 'TOY-1'), true);
    const b = q.submit('k', payload('r', 'c2', 'TOY-2'), true);
    const c = q.submit('k', payload('r', 'c3', 'TOY-3'), true);
    await tick();
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]?.payload.toCommit).toBe('c1');
    expect(q.running('k')).toBe(true);
    f.release[0]?.(f.ok('c1'));
    expect(await a).toMatchObject({ ok: true, commit: 'c1' });
    await tick();
    expect(f.calls).toHaveLength(2); // B never runs on its own
    expect(f.calls[1]?.payload.toCommit).toBe('c3');
    expect(f.calls[1]?.merges.map((m) => [m.ref, m.commit])).toEqual([
      ['TOY-2', 'c2'],
      ['TOY-3', 'c3'],
    ]);
    f.release[1]?.(f.ok('c3'));
    // the replaced request is answered with the result of the job that replaced it, never with a failure
    expect(await b).toMatchObject({ ok: true, commit: 'c3' });
    expect(await c).toMatchObject({ ok: true, commit: 'c3' });
    await tick();
    expect(f.calls).toHaveLength(2);
    expect(q.size).toBe(0);
  });

  it('runs one job runner-wide: another repository waits its turn, first come first served', async () => {
    const f = fakeRunner();
    const q = new GraphJobQueue(f.run);
    const a = q.submit('k1', payload('r1', 'c1'), true);
    const b = q.submit('k2', payload('r2', 'd1'), true);
    await tick();
    expect(f.calls.map((c) => c.key)).toEqual(['k1']);
    f.release[0]?.(f.ok('c1'));
    await a;
    await tick();
    expect(f.calls.map((c) => c.key)).toEqual(['k1', 'k2']);
    f.release[1]?.(f.ok('d1'));
    expect(await b).toMatchObject({ commit: 'd1' });
  });

  it('a waiting index replaced by an update becomes the update, and keeps the absorbed merges', async () => {
    const f = fakeRunner();
    const q = new GraphJobQueue(f.run);
    void q.submit('k', payload('r', 'c1', 'TOY-1'), true);
    const idx = q.submit('k', payload('r'), false);
    const upd = q.submit('k', payload('r', 'c2', 'TOY-2'), true);
    await tick();
    f.release[0]?.(f.ok('c1'));
    await tick();
    await tick();
    expect(f.calls[1]).toMatchObject({ isUpdate: true, payload: { toCommit: 'c2' } });
    f.release[1]?.(f.ok('c2'));
    expect(await idx).toMatchObject({ commit: 'c2' });
    expect(await upd).toMatchObject({ commit: 'c2' });
  });

  it('a job that throws answers error and the next one still runs', async () => {
    let n = 0;
    const q = new GraphJobQueue(async (job) => {
      n++;
      if (n === 1) throw new Error('boom');
      return { ok: true, commit: job.payload.toCommit } as never;
    });
    expect(await q.submit('k', payload('r', 'c1'), true)).toEqual({ ok: false, reason: 'error' });
    expect(await q.submit('k', payload('r', 'c2'), true)).toMatchObject({ ok: true, commit: 'c2' });
  });
});
