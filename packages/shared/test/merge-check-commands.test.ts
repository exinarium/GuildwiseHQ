import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  CommandPayloadSchemas,
  MERGE_CHECK_LOG_MAX,
  MergeCheckLandPayloadSchema,
  MergeCheckLandResultSchema,
  MergeCheckRunPayloadSchema,
  MergeCheckRunResultSchema,
} from '../src/index.ts';

const sha = (c: string): string => c.repeat(40);
const job = {
  jobId: randomUUID(),
  purpose: 'merge' as const,
  projectId: randomUUID(),
  projectKey: 'GWP',
  repo: { id: randomUUID(), name: 'GuildwiseHQ', remoteUrlNormalized: 'github.com/o/r' },
  base: { branch: 'development' },
  merges: [{ ref: 'GWP-1', branch: 'card/gwp-1', commit: sha('a') }],
  tests: [{ suite: { name: 'server', repoId: randomUUID(), cmd: ['pnpm', 'test'], kind: 'unit' } }],
};

describe('mergecheck.run payload', () => {
  it('takes a job without its base commit, and one with a given base commit', () => {
    expect(MergeCheckRunPayloadSchema.parse({ job }).job.base.commit).toBeUndefined();
    const withBase = { job: { ...job, base: { branch: 'development', commit: sha('b') } } };
    expect(MergeCheckRunPayloadSchema.parse(withBase).job.base.commit).toBe(sha('b'));
  });
  it('is registered as runner commands', () => {
    expect(CommandPayloadSchemas['mergecheck.run'].safeParse({ job }).success).toBe(true);
    expect(CommandPayloadSchemas['mergecheck.cancel'].safeParse({ jobId: job.jobId }).success).toBe(true);
  });
});

describe('mergecheck.run result', () => {
  it('adds the base tree and the logs, capped', () => {
    const r = {
      jobId: job.jobId,
      status: 'done',
      reason: null,
      reasonKind: null,
      tested: { base: sha('a'), merges: [], commit: sha('b'), tree: sha('c') },
      conflict: null,
      suites: [],
      attempts: 1,
      startedAt: 1,
      finishedAt: 2,
      durationMs: 1,
      baseTree: sha('d'),
      logs: [{ suite: 'server', text: 'x' }],
    };
    expect(MergeCheckRunResultSchema.parse(r).baseTree).toBe(sha('d'));
    const big = { ...r, logs: [{ suite: 'server', text: 'x'.repeat(MERGE_CHECK_LOG_MAX + 1) }] };
    expect(MergeCheckRunResultSchema.safeParse(big).success).toBe(false);
  });
});

describe('mergecheck.land', () => {
  const finalize = {
    cardId: randomUUID(),
    ref: 'GWP-1',
    title: 't',
    projectKey: 'GWP',
    action: 'merge',
    repoId: randomUUID(),
    remoteUrlNormalized: 'github.com/o/r',
    baseBranch: 'development',
    branchName: 'card/gwp-1',
    worktreePath: null,
  };
  it('carries the tested base, the tested tree and the chain in order', () => {
    const p = {
      landingId: randomUUID(),
      baseSha: sha('a'),
      tree: sha('c'),
      cards: [{ finalize, sha: sha('b') }],
    };
    expect(MergeCheckLandPayloadSchema.parse(p).cards).toHaveLength(1);
    expect(MergeCheckLandPayloadSchema.safeParse({ ...p, cards: [] }).success).toBe(false);
    expect(CommandPayloadSchemas['mergecheck.land'].safeParse(p).success).toBe(true);
  });
  it('answers per card, or that the base moved', () => {
    const res = MergeCheckLandResultSchema.parse({
      landingId: randomUUID(),
      baseMoved: true,
      baseNow: sha('e'),
      cards: [{ cardId: finalize.cardId, ok: false, action: 'merge' }],
    });
    expect(res.baseMoved).toBe(true);
  });
});
