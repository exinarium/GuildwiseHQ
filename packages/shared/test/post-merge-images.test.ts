import { describe, expect, it } from 'vitest';
import {
  IntegrationTestsSchema,
  PostMergeImageSchema,
  PostMergeRunPayloadSchema,
  PostMergeRunResultSchema,
  postMergeImages,
  postMergeVerdict,
  validateIntegrationTests,
} from '../src/index.ts';

const REPO = '11111111-1111-4111-8111-111111111111';
const image = (name: string) => ({ name, repoId: REPO, source: { from: 'dockerfile' } });

describe('post-merge images', () => {
  it('old settings without images still parse, and an image gets defaults', () => {
    expect(IntegrationTestsSchema.parse({}).images).toEqual([]);
    const i = PostMergeImageSchema.parse(image('app'));
    expect(i.minFreeGb).toBe(10);
    expect(i.confirmed).toBe(true);
  });
  it('refuses a path that leaves the repository', () => {
    expect(
      PostMergeImageSchema.safeParse({ ...image('a'), source: { from: 'dockerfile', context: '../x' } })
        .success,
    ).toBe(false);
  });
  it('refuses a compose source with a clear message', () => {
    const r = PostMergeImageSchema.safeParse({
      ...image('a'),
      source: { from: 'compose', file: 'compose.yml', service: 'web' },
    });
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error?.issues)).toMatch(/compose services are not built/);
  });
  it('image names are unique across suites and images', () => {
    const s = IntegrationTestsSchema.parse({
      suites: [{ name: 'Core', repoId: REPO, cmd: ['x'] }],
      images: [image('core')],
    });
    expect(validateIntegrationTests(s, [REPO]).join()).toMatch(/same name|appears twice/);
  });
  it('only confirmed images of the repository are used', () => {
    const s = IntegrationTestsSchema.parse({ images: [image('a'), { ...image('b'), confirmed: false }] });
    expect(postMergeImages(s, REPO).map((i) => i.name)).toEqual(['a']);
  });
  it('old payloads and results parse without images', () => {
    expect(
      PostMergeRunResultSchema.parse({
        runId: '22222222-2222-4222-8222-222222222222',
        status: 'done',
        commit: null,
        reason: null,
        reasonKind: null,
        suites: [],
        durationMs: 0,
      }).images,
    ).toEqual([]);
    expect(PostMergeRunPayloadSchema.shape.images).toBeDefined();
  });
  it('the verdict counts images, but not skipped ones', () => {
    expect(postMergeVerdict('done', [], [{ outcome: 'failed' }])).toBe('failed');
    expect(postMergeVerdict('done', [{ outcome: 'passed' }], [{ outcome: 'skipped' }])).toBe('passed');
    expect(postMergeVerdict('done', [], [{ outcome: 'could_not_run' }])).toBe('could_not_run');
  });
});
