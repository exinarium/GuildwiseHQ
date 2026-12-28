import { Link } from 'react-router';
import { GITHUB_ACCESS_WORDS as G } from './words.ts';

const LINE = 'text-sm font-medium text-warning-soft-fg underline underline-offset-2';

/**
 * "Choose where the team may work": shown while a GitHub sign-in's two answers were never confirmed. A button where
 * the questions are on the same screen, a link (to Settings > Code hosting) elsewhere.
 */
export function GitHubConfirmLine(
  props: ({ onClick: () => void } | { to: string }) & { hint?: boolean; testId?: string },
) {
  const marker = <span aria-hidden className="inline-block h-2 w-2 shrink-0 rounded-full bg-warning" />;
  return (
    <span className="inline-flex flex-col gap-0.5" data-testid={props.testId}>
      <span className="inline-flex items-center gap-1.5">
        {marker}
        {'to' in props ? (
          <Link to={props.to} className={LINE} data-testid="github-confirm-line">
            {G.confirmLine}
          </Link>
        ) : (
          <button type="button" onClick={props.onClick} className={LINE} data-testid="github-confirm-line">
            {G.confirmLine}
          </button>
        )}
      </span>
      {props.hint && <span className="text-xs text-subtle">{G.confirmHint}</span>}
    </span>
  );
}
