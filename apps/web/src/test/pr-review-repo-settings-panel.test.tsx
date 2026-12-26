import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PrReviewRepoSettingsPanel } from '../components/PrReviewRepoSettingsPanel.tsx';

afterEach(() => vi.unstubAllGlobals());

const REPO = '11111111-1111-4111-8111-111111111111';

function renderPanel(opts: { canChange?: boolean; settings?: unknown; response?: Response } = {}) {
  const fetchMock = vi.fn(async () => opts.response ?? new Response('{}', { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
  render(
    <QueryClientProvider client={new QueryClient()}>
      <PrReviewRepoSettingsPanel
        projectId="p1"
        repos={[{ id: REPO, name: 'app', prOnly: true, prReviewSettings: opts.settings ?? null } as never]}
        canChange={opts.canChange ?? true}
      />
    </QueryClientProvider>,
  );
  return fetchMock;
}

const putBody = (fetchMock: ReturnType<typeof vi.fn>) => {
  const call = fetchMock.mock.calls.find(
    (c: any[]) => c[0] === `/api/projects/p1/repos/${REPO}/pr-review-settings` && c[1]?.method === 'PUT',
  ) as any[] | undefined;
  return call ? JSON.parse(String(call[1].body)) : undefined;
};

describe('the per-repository review settings', () => {
  it('starts from the defaults for a repository without settings', () => {
    renderPanel();
    expect(screen.getByTestId('pr-review-repo-unset')).toBeTruthy();
    expect((screen.getByTestId('pr-review-trigger-pullRequest') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId('pr-review-trigger-merge') as HTMLInputElement).checked).toBe(false);
    expect((screen.getByTestId('pr-review-kind-bloat') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId('pr-review-pr-branches') as HTMLSelectElement).value).toBe('default');
    expect(screen.queryByTestId('pr-review-repo-reset')).toBeNull();
  });

  it('saves the changed value: bloat off, a test cap, opus at high effort', async () => {
    const fetchMock = renderPanel();
    fireEvent.click(screen.getByTestId('pr-review-kind-bloat'));
    fireEvent.change(screen.getByTestId('pr-review-cap-test'), { target: { value: '1' } });
    fireEvent.change(screen.getByTestId('pr-review-model'), { target: { value: 'opus' } });
    fireEvent.change(screen.getByTestId('pr-review-effort'), { target: { value: 'xhigh' } });
    fireEvent.click(screen.getByTestId('pr-review-repo-save'));
    await waitFor(() => expect(putBody(fetchMock)).toBeDefined());
    const body = putBody(fetchMock);
    expect(body.settings.postedKinds).toEqual(['defect', 'criteria', 'scope', 'test']);
    expect(body.settings.capPerKind).toEqual({ test: 1 });
    expect(body.settings).toMatchObject({ model: 'opus', effort: 'xhigh', pullRequestBranches: 'default' });
  });

  it('shows the problem inline for a negative cap and sends nothing', () => {
    const fetchMock = renderPanel();
    fireEvent.change(screen.getByTestId('pr-review-cap-defect'), { target: { value: '-1' } });
    fireEvent.click(screen.getByTestId('pr-review-repo-save'));
    expect(screen.getByTestId('pr-review-repo-problem').textContent).toBe(
      'capPerKind.defect: the cap cannot be negative',
    );
    expect(putBody(fetchMock)).toBeUndefined();
  });

  it("shows the server's refusal", async () => {
    renderPanel({
      response: new Response(
        JSON.stringify({
          error: {
            code: 'validation_error',
            message: 'request validation failed: settings.model: unknown model',
          },
        }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      ),
    });
    fireEvent.click(screen.getByTestId('pr-review-repo-save'));
    await waitFor(() => expect(screen.getByText(/unknown model/)).toBeTruthy());
  });

  it('effort follows the model: haiku has none, a model change resets an effort it does not offer', () => {
    renderPanel();
    fireEvent.change(screen.getByTestId('pr-review-model'), { target: { value: 'opus' } });
    fireEvent.change(screen.getByTestId('pr-review-effort'), { target: { value: 'xhigh' } });
    fireEvent.change(screen.getByTestId('pr-review-model'), { target: { value: 'sonnet' } });
    const effort = screen.getByTestId('pr-review-effort') as HTMLSelectElement;
    expect(effort.value).toBe('');
    expect([...effort.options].map((o) => o.value)).toEqual(['', 'low', 'medium', 'high']);
    fireEvent.change(screen.getByTestId('pr-review-model'), { target: { value: 'haiku' } });
    expect(screen.queryByTestId('pr-review-effort')).toBeNull();
  });

  it('a stored value is shown, can be reset, and a member only reads it', async () => {
    const settings = {
      triggers: { pullRequest: true, merge: true, schedule: false, manual: true },
      scheduleCron: null,
      pullRequestBranches: ['release'],
      mergeBranch: 'main',
      postedKinds: ['defect'],
      capPerKind: { defect: 2 },
      model: null,
      effort: null,
    };
    const fetchMock = renderPanel({ settings });
    expect((screen.getByTestId('pr-review-pr-branch-list') as HTMLInputElement).value).toBe('release');
    expect((screen.getByTestId('pr-review-merge-branch-name') as HTMLInputElement).value).toBe('main');
    expect((screen.getByTestId('pr-review-cap-defect') as HTMLInputElement).value).toBe('2');
    fireEvent.click(screen.getByTestId('pr-review-repo-reset'));
    await waitFor(() => expect(putBody(fetchMock)).toEqual({ settings: null }));
  });

  it('is read-only for a member', () => {
    renderPanel({ canChange: false });
    expect(screen.queryByTestId('pr-review-repo-save')).toBeNull();
    expect((screen.getByTestId('pr-review-kind-defect') as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByText('Only the project owner can change this.')).toBeTruthy();
  });
});
