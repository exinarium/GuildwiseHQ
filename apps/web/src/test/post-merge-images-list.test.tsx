import type { PostMergeRepo } from '@aom/shared';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { PostMergeRepoLine } from '../components/PostMergeUnitsPanel.tsx';

const img = (over: Record<string, unknown>) => ({
  name: 'video-worker',
  outcome: 'passed',
  reason: null,
  sizeBytes: 300 * 1024 * 1024,
  commit: 'abcdef1234',
  shortCommit: 'abcdef1',
  finishedAt: '2026-12-09T10:00:00.000Z',
  failing: [],
  known: 0,
  ...over,
});
const repo = (images: unknown[]): PostMergeRepo =>
  ({
    repoId: '0192f3a0-0000-7000-8000-0000000000b1',
    repoName: 'cloud',
    branch: 'development',
    current: null,
    latest: {
      runId: '0192f3a0-0000-7000-8000-0000000000c1',
      status: 'done',
      verdict: 'failed',
      commit: 'abcdef1234',
      shortCommit: 'abcdef1',
      cardRef: 'TOY-1',
      cardRefs: ['TOY-1'],
      workstationName: 'devbox',
      finishedAt: '2026-12-09T10:00:00.000Z',
      reason: null,
      suites: [],
      images,
    },
  }) as unknown as PostMergeRepo;

describe('the images of a post-merge result', () => {
  it('shows a built image with its size, a failed one with its failing check, and one never built', () => {
    render(
      <ul>
        <PostMergeRepoLine
          repo={repo([
            img({}),
            img({
              name: 'renderer',
              outcome: 'failed',
              failing: [{ label: 'scripts/check.sh > check weights', known: null }],
            }),
            img({ name: 'api', outcome: 'not_built', sizeBytes: null, commit: null, shortCommit: null }),
          ])}
        />
      </ul>,
    );
    expect(screen.getByTestId('post-merge-repo-cloud-image-video-worker').textContent).toContain(
      'built and checked at abcdef1, 300 MB',
    );
    const failed = screen.getByTestId('post-merge-repo-cloud-image-renderer');
    expect(failed.textContent).toContain('failed at abcdef1');
    expect(failed.textContent).toContain('check weights');
    expect(screen.getByTestId('post-merge-repo-cloud-image-api').textContent).toContain('not built yet');
  });
  it('shows no image list when the repository has no images', () => {
    render(
      <ul>
        <PostMergeRepoLine repo={repo([])} />
      </ul>,
    );
    expect(screen.queryByTestId('post-merge-repo-cloud-images')).toBeNull();
  });
});
