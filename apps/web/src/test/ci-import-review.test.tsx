import type { CiDefinition, CiImportProposalDto } from '@aom/shared';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { envLines, parseEnvLines } from '../components/delivery/CiChecksBlock.tsx';
import { CiImportReview } from '../components/delivery/CiImportReview.tsx';

vi.mock('../api/queries/ci-checks.ts', () => ({}));

const def = (): CiDefinition => ({
  version: 1,
  repo: 'acme/web',
  jobs: [
    {
      name: 'Tests',
      env: { NODE_ENV: 'test' },
      services: [{ kind: 'postgres', version: '17', database: 'app_test', urlEnv: 'APP_DB_URL' }],
      secrets: [],
      steps: [{ name: 'Test', workdir: 'apps/web', run: 'pnpm test' }],
    },
  ],
});

const proposal = (over: Partial<CiImportProposalDto> = {}): CiImportProposalDto => ({
  source: 'github-actions',
  sourceLabel: 'GitHub Actions',
  repoId: '0192f3a0-0000-7000-8000-000000000001',
  repoName: 'acme/web',
  branch: 'main',
  commit: { sha: 'a'.repeat(40), shortSha: 'aaaaaaa' },
  status: 'proposal',
  message: null,
  definition: def(),
  items: [
    {
      decision: 'skipped',
      kind: 'uses',
      file: '.github/workflows/ci.yml',
      job: 'test',
      step: 'step 1',
      stepIndex: 0,
      detail: 'actions/checkout: Guildwise checks out the commit itself',
      countsStep: true,
    },
    {
      decision: 'needs_decision',
      kind: 'service',
      file: '.github/workflows/ci.yml',
      job: 'test',
      step: null,
      stepIndex: null,
      detail: 'service mailpit (axllent/mailpit) is not supported: only a test Postgres is',
      countsStep: false,
    },
  ],
  files: [{ path: '.github/workflows/ci.yml', jobs: 1, steps: 2, importedSteps: 1, triggers: ['push'] }],
  skippedFiles: [],
  totals: { workflowSteps: 2, importedSteps: 1, listedSteps: 1 },
  existing: null,
  changes: [],
  ...over,
});

describe('CiImportReview', () => {
  it('shows the counts and the skipped / needs your decision list, decisions first', () => {
    render(<CiImportReview proposal={proposal()} onSave={vi.fn()} onCancel={vi.fn()} />);
    expect(screen.getByTestId('ci-import-counts').textContent).toBe(
      '1 steps imported, 1 listed below, of 2 steps in 1 workflow file',
    );
    const items = screen.getAllByTestId('ci-import-item');
    expect(items.map((i) => i.getAttribute('data-decision'))).toEqual(['needs_decision', 'skipped']);
    expect(items[0]?.textContent).toContain('ci.yml → test');
    expect(items[0]?.textContent).toContain('imported, check it');
    expect(items[1]?.textContent).toContain('ci.yml → test → step 1');
    expect(items[1]?.textContent).toContain('not imported');
    expect(screen.queryByTestId('ci-import-changes')).toBeNull();
  });

  it('seeds the editor with the proposal and saves it as edited', async () => {
    const onSave = vi.fn();
    render(<CiImportReview proposal={proposal()} onSave={onSave} onCancel={vi.fn()} />);
    expect((screen.getByLabelText('Job name') as HTMLInputElement).value).toBe('Tests');
    expect((screen.getByLabelText('Step 1 folder') as HTMLInputElement).value).toBe('apps/web');
    await userEvent.click(screen.getByTestId('ci-editor-save'));
    expect(onSave).toHaveBeenCalledWith(def());
  });

  it('over an existing definition: shows what changes and needs the Replace confirmation', async () => {
    const onSave = vi.fn();
    render(
      <CiImportReview
        proposal={proposal({
          existing: { sha256: 'b'.repeat(64), definition: def(), status: 'approved' },
          changes: ['Job Tests: step 1 renamed to Install'],
        })}
        onSave={onSave}
        onCancel={vi.fn()}
      />,
    );
    expect(screen.getByTestId('ci-import-changes').textContent).toContain(
      'Job Tests: step 1 renamed to Install',
    );
    const save = screen.getByTestId('ci-editor-save') as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    await userEvent.click(screen.getByTestId('ci-import-replace'));
    expect(save.disabled).toBe(false);
    await userEvent.click(save);
    expect(onSave).toHaveBeenCalled();
  });

  it('no workflows: an information message, not an error', () => {
    render(
      <CiImportReview
        proposal={proposal({
          status: 'no_workflows',
          message: 'No GitHub Actions workflows found in .github/workflows of acme/web on main (aaaaaaa).',
          definition: null,
          items: [],
          files: [],
        })}
        onSave={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    expect(screen.getByTestId('ci-import-none').textContent).toContain('No GitHub Actions workflows found');
    expect(screen.queryByTestId('ci-editor')).toBeNull();
  });

  it('file errors are shown and nothing proposed starts from an empty job', () => {
    render(
      <CiImportReview
        proposal={proposal({
          definition: null,
          items: [],
          files: [
            {
              path: '.github/workflows/bad.yml',
              jobs: 0,
              steps: 0,
              importedSteps: 0,
              triggers: [],
              error: 'bad.yml line 3, column 1: Map keys must be unique',
            },
          ],
          skippedFiles: [{ path: '.github/workflows/link.yml', reason: 'a symbolic link, not read' }],
        })}
        onSave={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    expect(screen.getByTestId('ci-import-file-error').textContent).toContain('line 3');
    expect(screen.getByTestId('ci-import-file-skipped').textContent).toContain('symbolic link');
    expect((screen.getByLabelText('Job name') as HTMLInputElement).value).toBe('Job 1');
  });
});

describe('variables as NAME=value lines', () => {
  it('parses and prints them', () => {
    expect(parseEnvLines('A=1\n\n B = x=y\nC')).toEqual({ A: '1', B: ' x=y', C: '' });
    expect(parseEnvLines('  \n')).toBeUndefined();
    expect(envLines({ A: '1', B: '2' })).toBe('A=1\nB=2');
  });
});
