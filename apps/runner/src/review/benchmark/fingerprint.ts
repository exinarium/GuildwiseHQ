import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { renderReviewerInstructions, renderReviewerPrompt } from '../instructions.ts';
import type { ReviewerRenderers } from '../run.ts';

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

/**
 * Hashes of what the review stage renders, computed by calling the render functions: the production ones unless a
 * pinned set is given (an earlier renderer ignores the input keys it does not know).
 */
export function promptFingerprint(
  renderers: ReviewerRenderers = { instructions: renderReviewerInstructions, prompt: renderReviewerPrompt },
): PromptFingerprint {
  const instructions = renderers.instructions();
  const prompt = renderers.prompt(PROMPT_HASH_INPUT);
  return {
    promptHash: sha256(prompt),
    instructionsHash: sha256(instructions),
    combinedHash: sha256(`${prompt}\0${instructions}`),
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
