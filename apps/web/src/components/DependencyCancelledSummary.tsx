import { DEPENDENCY_KIND_LABEL, dependencyKindOf } from '@aom/shared';

interface Data {
  cancelledRef?: unknown;
  cancelledTitle?: unknown;
  kind?: unknown;
  builtOnSha?: unknown;
  viaRef?: unknown;
}

/**
 * The facts behind a `dependency_cancelled` question on the Desk: which card was cancelled, how this card depended on it,
 * and whether its branch carries the cancelled card's commit (then dropping the dependency is not offered: that commit
 * never lands through this card).
 */
export function DependencyCancelledSummary({ data }: { data: unknown }) {
  const d = (data ?? {}) as Data;
  if (typeof d.cancelledRef !== 'string') return null;
  const kind = DEPENDENCY_KIND_LABEL[dependencyKindOf(typeof d.kind === 'string' ? d.kind : undefined)];
  const sha = typeof d.builtOnSha === 'string' ? d.builtOnSha : null;
  const via = typeof d.viaRef === 'string' ? d.viaRef : null;
  return (
    <ul data-testid="dependency-cancelled-summary" className="mt-2 list-disc pl-5 text-sm text-muted">
      <li>
        Cancelled: <span className="font-mono">{d.cancelledRef}</span>
        {typeof d.cancelledTitle === 'string' ? ` ${d.cancelledTitle}` : ''} ({kind})
      </li>
      {sha ? (
        <li data-testid="dependency-cancelled-carries">
          This card's branch carries its commit <span className="font-mono">{sha.slice(0, 12)}</span>
          {via ? ` through ${via}` : ''}: it never lands through this card, so the branch is rebuilt, the card
          waits for a replacement, or it is cancelled.
        </li>
      ) : (
        <li>This card's branch carries none of its code.</li>
      )}
      <li>Until this is decided the card waits at its stage and does not merge.</li>
    </ul>
  );
}
