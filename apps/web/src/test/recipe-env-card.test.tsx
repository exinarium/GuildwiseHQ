import type { RecipeEnv } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EnvStatusDto } from '../api/queries/environments.ts';
import type { RecipeFilesState } from '../api/queries/recipe-review.ts';
import { RecipeEnvCard } from '../components/environments/RecipeEnvCard.tsx';
import { ToastProvider } from '../components/ui.tsx';

// The card of an environment of a recipe written by hand: the files to review, the hash, and Dry run / Approve / Deploy.
const PROJECT = '0192f3a0-0000-7000-8000-000000000001';
const H = 'a'.repeat(64);
const SCRIPT = '#!/usr/bin/env bash\necho "<script>alert(1)</script> ${AOM_DEPLOY_DRY_RUN}"\n';
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const calls: Array<{ method: string; url: string; body?: any }> = [];
let routes: Record<string, (init: RequestInit) => Response> = {};
beforeEach(() => {
  calls.length = 0;
  routes = {};
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      calls.push({
        method: init.method ?? 'GET',
        url,
        body: init.body ? JSON.parse(String(init.body)) : undefined,
      });
      return routes[`${init.method ?? 'GET'} ${String(url).split('?')[0]}`]?.(init) ?? json({});
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

const env: RecipeEnv = {
  name: 'uat',
  targets: ['uat-box'],
  script: 'deploy-uat.sh',
  args: [],
  triggers: ['on_request'],
  timeoutSec: 600,
  health: { kind: 'none' } as never,
  secrets: ['UAT_TOKEN'],
  docker: false,
  releasedBy: 'owner',
  gate: 'none',
};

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
  stateText: 'Waiting for the Owner to approve this version. A dry run is optional.',
  handWritten: true,
  dryRunRequired: false,
  dryRuns: [],
  ...over,
});

const files = (over: Partial<RecipeFilesState> = {}): RecipeFilesState => ({
  loading: false,
  error: null,
  refresh: vi.fn(),
  data: {
    commandId: 'c1',
    status: 'done',
    current: true,
    observedHash: H,
    result: {
      ok: true,
      vaultCommit: null,
      hash: H,
      files: [
        { path: 'recipe.yaml', mode: '644', sha256: H, size: 10, content: 'version: 1\n' },
        { path: 'deploy-uat.sh', mode: '755', sha256: H, size: SCRIPT.length, content: SCRIPT },
      ],
    },
  },
  ...over,
});

const owner = { canApprove: true, canEdit: true, canRelease: true };

function card(over: Partial<Parameters<typeof RecipeEnvCard>[0]> = {}): ReturnType<typeof render> {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <MemoryRouter>
          <ul>
            <RecipeEnvCard
              projectId={PROJECT}
              env={env}
              allEnvs={['uat']}
              status={status()}
              observedHash={H}
              approvedHash={null}
              lint={[]}
              dryRunMissing={[]}
              changes={[]}
              releasesOn
              live={false}
              files={files()}
              viewer={owner}
              {...over}
            />
          </ul>
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe('RecipeEnvCard', () => {
  it('shows the script as text (never HTML), the hash and the approval state; Approve on without any dry run', () => {
    card();
    expect(screen.getByTestId('recipe-script-text-uat').textContent).toBe(SCRIPT);
    expect(document.querySelector('script')).toBeNull();
    expect(screen.getByTestId('recipe-hash-uat').textContent).toBe(H);
    expect(screen.getByTestId('recipe-approval-uat').textContent).toBe('Not approved yet.');
    expect(screen.getByTestId('recipe-tried-uat').textContent).toBe('Not tried yet (optional).');
    expect(screen.getByTestId('recipe-approve-uat')).toBeEnabled();
    expect(screen.getByTestId('recipe-deploy-uat')).toBeDisabled();
    expect(screen.getByText('Approve this version first.')).toBeInTheDocument();
  });

  it('a non-Owner sees the files but no working Approve, with the reason', () => {
    card({ viewer: { canApprove: false, canEdit: false, canRelease: false } });
    expect(screen.getByTestId('recipe-script-text-uat')).toBeInTheDocument();
    expect(screen.getByTestId('recipe-approve-uat')).toBeDisabled();
    expect(screen.getByText('Only the Owner can approve this version.')).toBeInTheDocument();
    expect(screen.getByTestId('recipe-dry-run-uat')).toBeDisabled();
    expect(screen.queryByTestId('recipe-deploy-uat')).toBeNull();
  });

  it('Approve sends exactly the hash shown', async () => {
    routes[`POST /api/projects/${PROJECT}/delivery/approve`] = () => json({});
    card();
    await userEvent.click(screen.getByTestId('recipe-approve-uat'));
    await userEvent.click(screen.getByTestId('recipe-approve-confirm-uat'));
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/delivery/approve'))).toBe(true));
    expect(calls.find((c) => c.url.endsWith('/delivery/approve'))?.body).toEqual({ hash: H });
  });

  it('a changed recipe: nothing approved, the reason shown, and the files read again', async () => {
    routes[`POST /api/projects/${PROJECT}/delivery/approve`] = () =>
      json({ error: { code: 'recipe_changed', message: 'the recipe changed' } }, 409);
    const f = files();
    card({ files: f });
    await userEvent.click(screen.getByTestId('recipe-approve-uat'));
    await userEvent.click(screen.getByTestId('recipe-approve-confirm-uat'));
    expect(await screen.findByTestId('recipe-changed-uat')).toHaveTextContent('Nothing was approved');
    expect(f.refresh).toHaveBeenCalled();
    expect(screen.queryByTestId('recipe-approve-dialog-uat')).toBeNull();
  });

  it('Dry run posts the env and the hash; Deploy is on once the version is approved', async () => {
    routes[`POST /api/projects/${PROJECT}/delivery/recipe/dry-run`] = () =>
      json({ message: 'Dry run started', runs: [{ status: 'queued' }] });
    card({ approvedHash: H, status: status({ approvalState: 'approved' }) });
    expect(screen.getByTestId('recipe-deploy-uat')).toBeEnabled();
    expect(screen.queryByTestId('recipe-approve-uat')).toBeNull();
    await userEvent.click(screen.getByTestId('recipe-dry-run-uat'));
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/delivery/recipe/dry-run'))).toBe(true));
    expect(calls.find((c) => c.url.endsWith('/delivery/recipe/dry-run'))?.body).toEqual({
      env: 'uat',
      hash: H,
    });
  });

  it('shows the newest dry run with its log', () => {
    card({
      status: status({
        dryRuns: [
          {
            runId: '0192f3a0-0000-7000-8000-000000000009',
            target: 'uat-box',
            status: 'succeeded',
            at: '2026-12-17T10:00:00.000Z',
            hash: H,
            current: true,
            summary: 'dry run ok',
            logTail: 'dry-run flag: 1\nadmin: ****',
          },
        ],
      }),
    });
    expect(screen.getByTestId('recipe-dry-run-log-uat').textContent).toContain('dry-run flag: 1');
    expect(screen.getByTestId('recipe-tried-uat').textContent).toBe('Dry run of this version succeeded.');
  });

  it('paused releases keep Deploy off and say so', () => {
    card({ approvedHash: H, status: status({ approvalState: 'approved' }), releasesOn: false });
    expect(screen.getByTestId('recipe-deploy-uat')).toBeDisabled();
    expect(screen.getByText('Releases are paused: turn them on at the top of the page.')).toBeInTheDocument();
  });
});
