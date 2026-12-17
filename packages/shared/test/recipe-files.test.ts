import { describe, expect, it } from 'vitest';
import {
  CommandPayloadSchemas,
  EnvironmentStatusDtoSchema,
  RECIPE_FILES_CAPABILITY,
  RecipeDryRunRequestSchema,
  RecipeFilesPayloadSchema,
  RecipeFilesResultSchema,
  RecipeFilesStatusDtoSchema,
} from '../src/index.ts';

const H = 'a'.repeat(64);
const PROJECT = '11111111-1111-4111-8111-111111111111';
const RUN = '22222222-2222-4222-8222-222222222222';

describe('recipe.files wire', () => {
  it('is a registered runner command with a capability', () => {
    expect(RECIPE_FILES_CAPABILITY).toBe('recipe-files:1');
    const p = CommandPayloadSchemas['recipe.files'].parse({
      projectId: PROJECT,
      vault: { vaultId: 'v1', storage: 'git', folder: 'projects/gwp' },
      commit: 'abcdef1',
      expectHash: H,
    });
    expect(p.commit).toBe('abcdef1');
  });

  it('refuses a commit that is not a hex id', () => {
    const r = RecipeFilesPayloadSchema.safeParse({
      projectId: PROJECT,
      vault: { vaultId: 'v1', storage: 'git', folder: 'projects/gwp' },
      commit: 'HEAD; rm',
    });
    expect(r.success).toBe(false);
  });

  it('round-trips a result with shown and omitted files', () => {
    const result = {
      ok: true as const,
      vaultCommit: 'abc1234',
      hash: H,
      files: [
        { path: 'recipe.yaml', mode: '644' as const, sha256: H, size: 10, content: 'version: 1\n' },
        {
          path: 'deploy-uat.sh',
          mode: '755' as const,
          sha256: H,
          size: 9_000_000,
          omitted: 'too_big' as const,
        },
      ],
    };
    expect(RecipeFilesResultSchema.parse(result)).toEqual(result);
    expect(RecipeFilesResultSchema.parse({ ok: false, error: 'offline' })).toEqual({
      ok: false,
      error: 'offline',
    });
    const dto = RecipeFilesStatusDtoSchema.parse({
      commandId: 'c1',
      status: 'done',
      result,
      current: true,
      observedHash: H,
    });
    expect(dto.current).toBe(true);
  });

  it('binds a dry run request to a full hash', () => {
    expect(RecipeDryRunRequestSchema.safeParse({ env: 'uat', hash: H }).success).toBe(true);
    expect(RecipeDryRunRequestSchema.safeParse({ env: 'uat', hash: 'abc' }).success).toBe(false);
    expect(RecipeDryRunRequestSchema.safeParse({ env: 'uat' }).success).toBe(false);
  });
});

describe('environment status with hand-written fields', () => {
  const base = {
    env: 'uat',
    label: 'UAT',
    role: 'test',
    hosting: 'this_computer',
    runtime: 'direct',
    placeId: null,
    placeName: 'This computer',
    appUrl: null,
    releasedBy: 'owner',
    updates: 'When you press Release',
    rules: [],
    current: null,
    health: { state: 'unknown', at: null, detail: null },
    lastRun: null,
    waitingRelease: null,
    blockedBy: [],
    savedState: 'saved',
    triedState: 'needs_try',
    approvalState: 'unapproved',
    openQuestions: 0,
    state: 'waiting_approval',
    stateText: 'Waiting for the Owner to approve this version.',
  };

  it('parses without the new optional fields (older servers)', () => {
    const r = EnvironmentStatusDtoSchema.parse(base);
    expect(r.handWritten).toBeUndefined();
    expect(r.dryRuns).toBeUndefined();
  });

  it('parses the hand-written fields', () => {
    const r = EnvironmentStatusDtoSchema.parse({
      ...base,
      handWritten: true,
      dryRunRequired: false,
      dryRuns: [
        {
          runId: RUN,
          target: 'local',
          status: 'succeeded',
          at: '2026-12-17T10:00:00.000Z',
          hash: H,
          current: true,
          summary: 'dry run ok',
          logTail: null,
        },
      ],
    });
    expect(r.handWritten).toBe(true);
    expect(r.dryRuns?.[0]?.current).toBe(true);
  });
});
