import type { CiComparisonReport } from '@aom/shared';
import { Badge } from './ui.tsx';

const SOURCE_NAME = { guildwise: 'Guildwise CI', hosted: 'GitHub Actions' } as const;

/**
 * What a failed regression run's failures were compared with in CI on the same commit (GWP-385): the counts, the
 * "Only on the computer" list (tests CI passed on that commit, so no bug card was filed) with links to the CI run, and which CI
 * sources had a result.
 */
export function CiComparisonBlock({
  comparison,
  testId,
}: {
  comparison: CiComparisonReport | null | undefined;
  testId: string;
}) {
  if (!comparison) return null;
  const { counts } = comparison;
  const other = counts.alreadyOpen + counts.overLimit;
  return (
    <div className="mt-2 text-xs text-muted" data-testid={testId}>
      <p className="flex flex-wrap items-center gap-1.5 font-medium text-fg">
        Compared with CI on {comparison.commit.slice(0, 12)}
        <Badge>Filed: {counts.filed}</Badge>
        <Badge>Only on the computer: {counts.sandboxOnly}</Badge>
        <Badge>Not filed for other reasons: {other}</Badge>
      </p>
      {comparison.sources.length > 0 && (
        <p>
          {comparison.sources
            .map(
              (s) =>
                `${SOURCE_NAME[s.source]}: ${s.state.replace('_', ' ')}${s.detail ? ` (${s.detail})` : ''}`,
            )
            .join('; ')}
        </p>
      )}
      {comparison.sandboxOnly.length > 0 && (
        <details>
          <summary className="cursor-pointer font-medium text-fg">
            Only on the computer ({comparison.sandboxOnly.length})
          </summary>
          <ul>
            {comparison.sandboxOnly.map((i) => (
              <li key={`${i.suite}:${i.test}`}>
                {i.test}
                {i.suite ? ` (${i.suite})` : ''}: {i.message.split('\n')[0]} (CI passed:{' '}
                {i.url ? (
                  <a href={i.url} target="_blank" rel="noreferrer" className="underline">
                    {i.job}
                  </a>
                ) : (
                  i.job
                )}
                )
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
