import { type FixResult, fixIdsFor } from '@aom/shared';
import { redactSecrets } from '../secrets/redact.ts';

/** One installer per runner fix; each says in one plain sentence what happened. */
export interface RunnerFixDeps {
  installPdfRenderer(): Promise<{ ok: boolean; detail: string }>;
  installYtDlp(): Promise<{ ok: boolean; detail: string }>;
}

const MAX_DETAIL = 600;

function plain(detail: string): string {
  const one = redactSecrets(detail).replace(/\s+/g, ' ').trim();
  return one.length > MAX_DETAIL ? `${one.slice(0, MAX_DETAIL - 1)}…` : one;
}

/** Runs one fix that the runner's own account may run. */
export async function runnerFix(id: string, deps: RunnerFixDeps): Promise<FixResult> {
  try {
    const run =
      id === 'install-pdf-renderer'
        ? deps.installPdfRenderer
        : id === 'install-yt-dlp'
          ? deps.installYtDlp
          : undefined;
    if (!run) return { id, ok: false, detail: 'The Guildwise app cannot run this fix itself.' };
    const r = await run();
    return { id, ok: r.ok, detail: plain(r.detail) };
  } catch (err) {
    return { id, ok: false, detail: plain(err instanceof Error ? err.message : String(err)) };
  }
}

/**
 * Runs the given runner fixes one after another (every id, even after one fails). Ids that are not runner fixes are
 * refused up front: nothing runs.
 */
export async function runRunnerFixes(
  ids: readonly string[],
  deps: RunnerFixDeps,
): Promise<{ refused: string[]; results: FixResult[] }> {
  const { allowed, refused } = fixIdsFor('runner', ids);
  if (refused.length) return { refused, results: [] };
  const results: FixResult[] = [];
  for (const id of [...new Set(allowed)]) results.push(await runnerFix(id, deps));
  return { refused: [], results };
}

/** `fix --json` output. */
export function renderFixJson(results: readonly FixResult[]): string {
  return `${JSON.stringify({ version: 1, results })}\n`;
}
