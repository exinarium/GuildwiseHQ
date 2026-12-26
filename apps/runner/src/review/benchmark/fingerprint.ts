import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import type { RoleDefinition } from '@aom/shared';
import { PRODUCTION_RENDERERS, type ReviewerRenderers } from '../run.ts';
import { buildCardReviewBrief, cardReviewAgent, cardReviewTexts, cardShiftStart } from './card-brief.ts';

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

/**
 * Hashes of what a card Review shift receives (instructions and prompt), rendered by the production path over a
 * placeholder card, so the hash names the role text, the workflow stage and the renderers, not a case.
 */
export function cardReviewFingerprint(role?: RoleDefinition): PromptFingerprint {
  const at = '2000-01-01T00:00:00.000Z';
  const brief = buildCardReviewBrief({
    ref: 'SHOP-100',
    card: { title: '<TITLE>', description: '<DESCRIPTION>', criteria: ['<CRITERION>'] },
    headSha: '<HEAD>',
    evidence: { command: '<EVIDENCE>', status: 'passed', result: '<EVIDENCE>' },
    runId: '00000000-0000-4000-8000-00000000f001',
    at,
    ...(role ? { role } : {}),
  });
  const agent = cardReviewAgent({
    agentId: '00000000-0000-4000-8000-00000000f002',
    runtime: 'claude-code',
    model: 'opus',
    ...(role ? { role } : {}),
  });
  const msg = cardShiftStart({ brief, branch: 'shop/shop-100-title', agent, at });
  const { instructions, prompt } = cardReviewTexts(msg, '<BASE>');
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

/** The same for the card-review target: the role text, the shift renderers and the runner's shift texts too. */
export const MEASURED_PATHS_CARD = [
  ...MEASURED_PATHS,
  'packages/shared/src/roles',
  'packages/shared/src/prompt',
  'apps/runner/src/devops/requests.ts',
  'apps/runner/src/shifts/review-report-rules.ts',
];

export interface SourceState {
  commit: string | null;
  dirty: boolean;
  dirtyPaths: string[];
}

/** The commit of the source tree that holds `dir`, and whether the measured folders have local changes. */
export function sourceState(dir: string, measured: readonly string[] = MEASURED_PATHS): SourceState {
  try {
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, encoding: 'utf8' }).trim();
    const status = execFileSync('git', ['status', '--porcelain', '--', ...measured], {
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
