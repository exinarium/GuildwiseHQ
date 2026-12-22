import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { PRODUCTION_RENDERERS, type ReviewerRenderers } from '../run.ts';

export const sha256 = (data: string | Buffer): string =>
  `sha256:${createHash('sha256').update(data).digest('hex')}`;

export interface PromptFingerprint {
  promptHash: string;
  instructionsHash: string;
  combinedHash: string;
}

/** The template input the prompt hash is taken over: placeholders only, so the hash names the template. */
export const PROMPT_HASH_INPUT = {
  diffPath: '<DIFF>',
  title: '<TITLE>',
  changedFiles: 2,
  // every block present, so the template hash covers the description, work item and guide blocks too
  prBody: { state: 'present', text: '<BODY>' },
  workItem: { source: 'card', title: '<TITLE>', description: '<DESCRIPTION>', criteria: ['<C1>'] },
  guide: { file: 'CLAUDE.md', text: '<GUIDE>' },
} as const;

/** A small diff whose formatted form is folded into the combined hash when a renderer set formats the diff. */
export const SAMPLE_DIFF = [
  'diff --git a/src/cart.ts b/src/cart.ts',
  '--- a/src/cart.ts',
  '+++ b/src/cart.ts',
  '@@ -40,6 +52,9 @@ export function setQuantity(',
  ' export function setQuantity(cart: Cart, sku: string, quantity: number) {',
  '   const line = cart.lines.find((l) => l.sku === sku);',
  '-  if (!line) return;',
  "+  if (!line) throw new Error('unknown sku');",
  '+  if (quantity <= 0) {',
  '+    cart.lines = cart.lines.filter((l) => l !== line);',
  '+    return;',
  '+  }',
  '   line.quantity = quantity;',
  ' }',
  '',
].join('\n');

/**
 * Hashes of what the review stage renders, computed by calling the render functions: the production ones unless a
 * pinned set is given (an earlier renderer ignores the input keys it does not know).
 */
export function promptFingerprint(renderers: ReviewerRenderers = PRODUCTION_RENDERERS): PromptFingerprint {
  const instructions = renderers.instructions();
  const prompt = renderers.prompt(PROMPT_HASH_INPUT);
  // the diff format is part of what the reviewer reads; a set without one keeps the earlier formula (and hash)
  const combined = renderers.formatDiff
    ? `${prompt}\0${instructions}\0${renderers.formatDiff(SAMPLE_DIFF)}`
    : `${prompt}\0${instructions}`;
  return {
    promptHash: sha256(prompt),
    instructionsHash: sha256(instructions),
    combinedHash: sha256(combined),
  };
}

/** Folders whose local edits would change what is measured: a dirty tree is flagged in the report. */
export const MEASURED_PATHS = [
  'apps/runner/src/review',
  'packages/shared/src/review',
  'benchmarks/review-defects/src',
];

export interface SourceState {
  commit: string | null;
  dirty: boolean;
  dirtyPaths: string[];
}

/** The commit of the source tree that holds `dir`, and whether the measured folders have local changes. */
export function sourceState(dir: string): SourceState {
  try {
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, encoding: 'utf8' }).trim();
    const status = execFileSync('git', ['status', '--porcelain', '--', ...MEASURED_PATHS], {
      cwd: top,
      encoding: 'utf8',
    });
    const dirtyPaths = status
      .split('\n')
      .map((l) => l.slice(3).trim())
      .filter(Boolean);
    return { commit, dirty: dirtyPaths.length > 0, dirtyPaths };
  } catch {
    return { commit: null, dirty: false, dirtyPaths: [] };
  }
}
