import type { CiChecksDto, CiDefinition, CiRepoChecksDto } from '@aom/shared';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { CiChecksView, CiJobEditor, coverageText } from '../components/delivery/CiChecksBlock.tsx';

const mutate = vi.hoisted(() => vi.fn());
vi.mock('../api/queries/ci-checks.ts', () => {
  const m = () => ({ mutate, isPending: false, error: null });
  return {
    useCiChecks: () => ({ data: undefined }),
    useInspectCi: m,
    useImportCi: m,
    useSaveCiDefinition: m,
    useApproveCiDefinition: m,
    useRemoveCiDefinition: m,
    useSetCiSecretGrant: m,
    useRunCi: m,
  };
});

const def = (): CiDefinition => ({
  version: 1,
  repo: 'acme/web',
  jobs: [
    {
      name: 'test',
      services: [{ kind: 'postgres', version: '16', database: 'test', urlEnv: 'DATABASE_URL' }],
      secrets: ['NPM_TOKEN'],
      steps: [
        { name: 'Install', run: 'pnpm install' },
        { name: 'Test', run: 'pnpm test' },
      ],
    },
  ],
});

const repo = (over: Partial<CiRepoChecksDto> = {}): CiRepoChecksDto => ({
  repoId: '0192f3a0-0000-7000-8000-000000000001',
  repoName: 'acme/web',
  path: 'ci/acme__web.yml',
  status: 'awaiting_approval',
  covered: false,
  observedSha256: 'a'.repeat(64),
  approvedSha256: null,
  approvedAt: null,
  approvedBy: null,
  definition: def(),
  approvedDefinition: null,
  parseError: null,
  lint: [],
  changes: [],
  secrets: [{ job: 'test', name: 'NPM_TOKEN', granted: false }],
  pendingWrite: null,
  lastWriteError: null,
  ...over,
});

const none = (): CiRepoChecksDto =>
  repo({
    repoId: '0192f3a0-0000-7000-8000-000000000002',
    repoName: 'acme/core',
    path: 'ci/acme__core.yml',
    status: 'none',
    observedSha256: null,
    definition: null,
    secrets: [],
  });

const dto = (over: Partial<CiChecksDto> = {}): CiChecksDto => ({
  repos: [repo(), none()],
  canEdit: true,
  canApprove: true,
  workstationProblem: null,
  ...over,
});

describe('CI checks block', () => {
  it('shows one section per repository with jobs, ordered steps, services and secrets', () => {
    render(<CiChecksView projectId="p1" data={dto()} />);
    const web = screen.getByTestId('ci-repo-acme__web');
    expect(
      within(web)
        .getAllByTestId('ci-step')
        .map((s) => s.textContent),
    ).toEqual(['Install: pnpm install', 'Test: pnpm test']);
    expect(within(web).getByTestId('ci-service').textContent).toBe('Test Postgres 16');
    expect(within(web).getByTestId('ci-secret').textContent).toContain("needs the Owner's grant");
    expect(within(web).getByTestId('ci-status').textContent).toBe("Waiting for the Owner's approval");
    const core = screen.getByTestId('ci-repo-acme__core');
    expect(within(core).getByTestId('ci-status').textContent).toBe('Not checked');
  });

  it('lists covered and not covered repositories', () => {
    const text = coverageText([repo({ status: 'approved', covered: true }), none()]);
    expect(text).toBe('Checked: acme/web. Not checked: acme/core (no CI checks).');
    render(<CiChecksView projectId="p1" data={dto()} />);
    expect(screen.getByTestId('ci-coverage').textContent).toContain(
      'Checked: none yet. Not checked: acme/core (no CI checks). Waiting for approval: acme/web.',
    );
  });

  it('shows Approve only to the Owner and sends the observed hash', async () => {
    const { unmount } = render(<CiChecksView projectId="p1" data={dto({ canApprove: false })} />);
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Grant' })).toBeNull();
    unmount();
    render(<CiChecksView projectId="p1" data={dto()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(mutate).toHaveBeenCalledWith({ repoId: repo().repoId, sha256: 'a'.repeat(64) });
  });

  it('shows Approved for an approved definition and no Approve button', () => {
    render(
      <CiChecksView projectId="p1" data={dto({ repos: [repo({ status: 'approved', covered: true })] })} />,
    );
    expect(screen.getByTestId('ci-status').textContent).toBe('Approved');
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
  });
});

describe('CI job editor', () => {
  it('adds, edits, reorders and removes steps', async () => {
    const onSave = vi.fn();
    render(<CiJobEditor initial={def()} onSave={onSave} onCancel={() => undefined} />);
    await userEvent.click(screen.getByRole('button', { name: 'Add step' }));
    await userEvent.type(screen.getByLabelText('Step 3 command'), 'pnpm lint');
    await userEvent.click(screen.getByRole('button', { name: 'Move step 3 up' }));
    await userEvent.click(screen.getByRole('button', { name: 'Remove step 1' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSave).toHaveBeenCalledTimes(1);
    const saved = onSave.mock.calls[0]?.[0] as CiDefinition;
    expect(saved.jobs[0]?.steps).toEqual([
      { name: 'Step 3', run: 'pnpm lint' },
      { name: 'Test', run: 'pnpm test' },
    ]);
  });

  it('blocks Save on an empty command with the message', async () => {
    const onSave = vi.fn();
    render(<CiJobEditor initial={def()} onSave={onSave} onCancel={() => undefined} />);
    await userEvent.clear(screen.getByLabelText('Step 2 command'));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByTestId('ci-editor-problem').textContent).toBe(
      'job "test", step 2 ("Test"): the command is empty',
    );
  });
});
