import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  defaultOutDir,
  type RunDeps,
  reviewBenchmarkRun,
  unknownModelWarning,
} from '../src/review/benchmark/cli.ts';
import { findDefaultSet } from '../src/review/benchmark/manifest.ts';
import { cleanupTmp, tmp } from './helpers.ts';

const SET = join(import.meta.dirname, '../../../benchmarks/review-defects');
afterEach(() => cleanupTmp());

function deps(over: Partial<RunDeps> = {}) {
  const lines: string[] = [];
  const runtime = vi.fn(async () => {
    throw new Error('no adapter in this test');
  });
  const d: RunDeps = {
    env: {},
    isTTY: false,
    print: (l) => lines.push(l),
    confirm: async () => false,
    runtime,
    ...over,
  };
  return { d, lines, runtime };
}

describe('review-benchmark run guards', () => {
  it('refuses without --model', async () => {
    const { d } = deps();
    await expect(reviewBenchmarkRun({ set: SET }, d)).rejects.toThrow(/--model/);
  });
  it('refuses in CI', async () => {
    const { d, runtime } = deps({ env: { CI: '1' } });
    await expect(reviewBenchmarkRun({ set: SET, model: ['sonnet'], dryRun: true }, d)).rejects.toThrow(/CI/);
    expect(runtime).not.toHaveBeenCalled();
  });
  it('prints the number of review calls; a dry run starts no adapter', async () => {
    const { d, lines, runtime } = deps();
    expect(
      await reviewBenchmarkRun({ set: SET, model: ['sonnet', 'opus'], samples: '3', dryRun: true }, d),
    ).toBeNull();
    expect(lines).toContain('21 cases × 2 models × 3 samples = 126 review calls (timeout 10 min each)');
    expect(runtime).not.toHaveBeenCalled();
  });
  it('refuses on a non-terminal without --yes, and when the answer is no', async () => {
    const a = deps();
    await expect(reviewBenchmarkRun({ set: SET, model: ['sonnet'] }, a.d)).rejects.toThrow(/--yes/);
    expect(a.runtime).not.toHaveBeenCalled();
    const b = deps({ isTTY: true, confirm: async () => false });
    await expect(reviewBenchmarkRun({ set: SET, model: ['sonnet'] }, b.d)).rejects.toThrow(/not started/);
    expect(b.runtime).not.toHaveBeenCalled();
  });
  it('refuses a set changed without a new version', async () => {
    const copy = join(tmp(), 'set');
    cpSync(SET, copy, {
      recursive: true,
      filter: (p) => !p.includes('node_modules') && !p.includes('results'),
    });
    const card = join(copy, 'cases', 'edge-01', 'card.md');
    writeFileSync(card, `${readFileSync(card, 'utf8')}x`);
    const { d } = deps();
    await expect(reviewBenchmarkRun({ set: copy, model: ['sonnet'], dryRun: true }, d)).rejects.toThrow(
      /changed without a new version/,
    );
  });
  it('refuses when the reviewer sandbox is not enforced, before any review', async () => {
    const adapter = { accountGate: () => ({ state: 'ok' }) };
    const { d } = deps({
      runtime: async () => ({
        paths: {} as never,
        adapters: new Map([['claude-code', adapter as never]]),
        sandboxState: () => ({ state: 'unavailable', reason: 'no bwrap' }),
      }),
    });
    await expect(reviewBenchmarkRun({ set: SET, model: ['sonnet'], yes: true }, d)).rejects.toThrow(
      /not enforced/,
    );
  });
  it('rejects a sample count out of range', async () => {
    const { d } = deps();
    await expect(
      reviewBenchmarkRun({ set: SET, model: ['sonnet'], samples: '0', dryRun: true }, d),
    ).rejects.toThrow(/--samples/);
  });
});

describe('review-benchmark default set', () => {
  const RUNNER_DIR = resolve(import.meta.dirname, '..');

  it('finds the set from apps/runner (where pnpm --filter runs) without --set', async () => {
    const { d, lines, runtime } = deps({ cwd: RUNNER_DIR });
    expect(await reviewBenchmarkRun({ model: ['sonnet'], samples: 1, dryRun: true }, d)).toBeNull();
    expect(lines.some((l) => l.startsWith('Set '))).toBe(true);
    expect(lines.join('\n')).toMatch(/21 cases × 1 models? × 1 samples? = 21 review calls/);
    expect(runtime).not.toHaveBeenCalled();
  });

  it('finds the set from a folder outside the repository (through the module location)', async () => {
    const { d, lines } = deps({ cwd: tmp() });
    await reviewBenchmarkRun({ model: ['sonnet'], samples: 1, dryRun: true }, d);
    expect(lines.join('\n')).toMatch(/= 21 review calls/);
  });

  it('walks up from any start to the set root; null when there is none', () => {
    expect(findDefaultSet([RUNNER_DIR])).toBe(resolve(SET));
    expect(findDefaultSet([join(SET, 'cases', 'edge-01')])).toBe(resolve(SET));
    expect(findDefaultSet([tmp()])).toBeNull();
  });

  it('puts the default output in <set>/results (gitignored)', () => {
    const out = defaultOutDir(resolve(SET), new Date('2026-12-18T10:00:00.000Z'));
    expect(out).toBe(join(resolve(SET), 'results', '2026-12-18T10-00-00-000Z'));
    expect(readFileSync(join(SET, '../../.gitignore'), 'utf8')).toMatch(
      /^benchmarks\/review-defects\/results\/$/m,
    );
  });
});

describe('review-benchmark model ids', () => {
  it('accepts the known ids, full Claude ids and backend models', () => {
    expect(unknownModelWarning('claude-code', 'sonnet')).toBeNull();
    expect(unknownModelWarning('claude-code', 'opus')).toBeNull();
    expect(unknownModelWarning('claude-code', 'claude-opus-5-5')).toBeNull();
    expect(unknownModelWarning('claude-code', 'bedrock:us.anthropic.claude-opus-5-5')).toBeNull();
    expect(unknownModelWarning('claude-code', 'gateway:anything')).toBeNull();
    expect(unknownModelWarning('mock', 'mock')).toBeNull();
    expect(unknownModelWarning('some-runtime-without-a-list', 'x')).toBeNull();
  });
  it('warns on a typo, and the dry run prints the warning', async () => {
    expect(unknownModelWarning('claude-code', 'sonet')).toMatch(/not a known claude-code model/);
    const { d, lines } = deps();
    await reviewBenchmarkRun({ set: SET, model: ['sonet'], dryRun: true }, d);
    expect(lines.some((l) => l.startsWith('warning: model "sonet"'))).toBe(true);
  });
});
