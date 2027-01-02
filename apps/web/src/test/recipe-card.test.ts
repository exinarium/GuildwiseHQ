import { describe, expect, it } from 'vitest';
import type { EnvStatusDto } from '../api/queries/environments.ts';
import { type RecipeCardInput, recipeCardInfo } from '../components/environments/recipe-card.ts';

const H = 'a'.repeat(64);
const H2 = 'b'.repeat(64);
const RUN = '22222222-2222-4222-8222-222222222222';

const status = (over: Partial<EnvStatusDto> = {}): EnvStatusDto => ({
  env: 'uat',
  version: null,
  commit: null,
  since: null,
  health: 'unknown',
  appUrl: null,
  lastRun: null,
  waitingRelease: null,
  approvalState: 'unapproved',
  handWritten: true,
  dryRunRequired: false,
  dryRuns: [],
  ...over,
});

const owner = { canApprove: true, canEdit: true, canRelease: true };
const input = (over: Partial<RecipeCardInput> = {}): RecipeCardInput => ({
  env: { name: 'uat', targets: ['uat-box'], triggers: ['on_request'] },
  status: status(),
  observedHash: H,
  approvedHash: null,
  lintErrors: 0,
  dryRunMissing: [],
  releasesOn: true,
  live: false,
  files: { status: 'done', current: true, result: { ok: true, vaultCommit: null, hash: H, files: [] } },
  filesLoading: false,
  viewer: owner,
  ...over,
});

describe('recipeCardInfo', () => {
  it('Owner with the files read: Approve binds to that hash, no dry run needed; Deploy waits for approval', () => {
    const c = recipeCardInfo(input());
    expect(c.versionHash).toBe(H);
    expect(c.approve).toEqual({ show: true, enabled: true, reason: null });
    expect(c.tried).toMatchObject({ state: 'not_tried', required: false, text: 'Not tried yet (optional).' });
    expect(c.dryRun.enabled).toBe(true);
    expect(c.deploy).toMatchObject({ show: true, enabled: false, reason: 'Approve this version first.' });
    expect(c.approval).toMatchObject({ state: 'not_approved' });
  });

  it('a non-Owner cannot approve or dry run, and is told why', () => {
    const c = recipeCardInfo(input({ viewer: { canApprove: false, canEdit: false, canRelease: false } }));
    expect(c.approve).toMatchObject({ enabled: false, reason: 'Only the Owner can approve this version.' });
    expect(c.dryRun).toMatchObject({
      enabled: false,
      reason: 'Only the Owner can dry run a script written by hand.',
    });
    expect(c.deploy.show).toBe(false);
  });

  it('an Admin may deploy an approved version but not approve', () => {
    const c = recipeCardInfo(
      input({
        viewer: { canApprove: false, canEdit: true, canRelease: true },
        approvedHash: H,
        status: status({ approvalState: 'approved' }),
      }),
    );
    expect(c.approve.show).toBe(false);
    expect(c.deploy).toMatchObject({ show: true, enabled: true, mode: 'direct' });
  });

  it('files not loaded, loading, or of another version keep Approve off', () => {
    expect(recipeCardInfo(input({ files: null })).approve.reason).toBe(
      'Load the files first: approval binds to what you read.',
    );
    expect(recipeCardInfo(input({ files: null, filesLoading: true })).approve.reason).toContain('Loading');
    const other = recipeCardInfo(
      input({
        files: {
          status: 'done',
          current: false,
          result: { ok: true, vaultCommit: null, hash: H2, files: [] },
        },
      }),
    );
    expect(other.approve.reason).toBe('A newer version is in the vault: review it first.');
    expect(other.versionHash).toBe(H);
    expect(other.filesCurrent).toBe(false);
  });

  it('lint errors and the server dry-run rule block approval with their reason', () => {
    expect(recipeCardInfo(input({ lintErrors: 1 })).approve.reason).toBe(
      'Fix the problems listed above first.',
    );
    const req = recipeCardInfo(input({ dryRunMissing: ['uat'], status: status({ dryRunRequired: true }) }));
    expect(req.approve.reason).toContain('Dry run uat first');
    expect(req.tried).toMatchObject({ required: true, text: 'Not tried yet.' });
  });

  it('approval states: approved, an older approved version, none', () => {
    expect(
      recipeCardInfo(input({ approvedHash: H, status: status({ approvalState: 'approved' }) })).approval
        .state,
    ).toBe('approved');
    const other = recipeCardInfo(input({ approvedHash: H2, status: status({ approvalState: 'changed' }) }));
    expect(other.approval.state).toBe('approved_other');
    expect(other.approval.text).toContain('bbbbbbb');
    expect(other.approve.enabled).toBe(true);
    expect(other.deploy.enabled).toBe(false);
  });

  it('dry run states from the newest run of this version', () => {
    const run = (s: string, current = true) => ({
      runId: RUN,
      target: 'uat-box',
      status: s,
      at: '2026-12-17T10:00:00.000Z',
      hash: current ? H : H2,
      current,
      summary: s === 'failed' ? 'exit 1' : null,
      logTail: null,
    });
    const t = (s: string, current = true) =>
      recipeCardInfo(input({ status: status({ dryRuns: [run(s, current)] }) })).tried;
    expect(t('running').state).toBe('running');
    expect(recipeCardInfo(input({ status: status({ dryRuns: [run('queued')] }) })).dryRun.enabled).toBe(
      false,
    );
    expect(t('succeeded').state).toBe('succeeded');
    expect(t('failed')).toMatchObject({ state: 'failed', text: 'Dry run failed: exit 1' });
    expect(t('refused').state).toBe('refused');
    expect(t('succeeded', false).state).toBe('older_version');
  });

  it('Deploy: paused releases, an update running, and a live site opening the release sheet', () => {
    const approved = { approvedHash: H, status: status({ approvalState: 'approved' }) };
    expect(recipeCardInfo(input({ ...approved, releasesOn: false })).deploy.reason).toContain(
      'Releases are paused',
    );
    expect(
      recipeCardInfo(
        input({ ...approved, status: status({ approvalState: 'approved', health: 'updating' }) }),
      ).deploy.reason,
    ).toBe('An update is running.');
    expect(recipeCardInfo(input({ ...approved, live: true })).deploy.mode).toBe('release_sheet');
  });
});
