import { COMPENSATION_WORDS, type CompensationOffer, type CompensationResult } from '@aom/shared';
import { Link } from 'react-router';
import { Callout } from '../ui.tsx';

/** Where an accepted way back shows: the revert card, the Team page, or the project's Environments page. */
export function compensationHref(r: CompensationResult): string | null {
  if (r.card) return `/cards/${encodeURIComponent(r.card.ref)}`;
  if (r.agent) return '/agents';
  if (r.runs?.length && r.projectKey) return `/p/${encodeURIComponent(r.projectKey)}/environments`;
  return null;
}

const linkText = (r: CompensationResult): string =>
  r.card ? r.card.ref : r.agent ? r.agent.name : r.env ? `${r.env} environment` : 'Open';

/** The way back on offer: a tick box, unticked by default (unticked is a decline), or what an earlier accept made. */
export function CompensationOfferBox({
  offer,
  checked,
  disabled = false,
  onChange,
  testId,
}: {
  offer: CompensationOffer;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
  testId: string;
}) {
  if (offer.taken) {
    const href = compensationHref(offer.taken);
    return (
      <p className="text-sm text-muted" data-testid={`${testId}-taken`}>
        {COMPENSATION_WORDS.already}
        {offer.taken.message}{' '}
        {href && (
          <Link to={href} className="text-brand underline">
            {linkText(offer.taken)}
          </Link>
        )}
      </p>
    );
  }
  return (
    <label className="flex items-start gap-2 text-sm text-fg" data-testid={testId}>
      <input
        type="checkbox"
        className="mt-0.5 size-4"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        data-testid={`${testId}-box`}
      />
      <span>
        {offer.label}
        <span className="block text-muted">{offer.detail}</span>
      </span>
    </label>
  );
}

/** What the accepted way back made (or why it was not made), with a link to it. */
export function CompensationResultView({ result, testId }: { result: CompensationResult; testId: string }) {
  const href = compensationHref(result);
  return (
    <Callout tone={result.status === 'refused' ? 'warning' : 'success'} role="status" data-testid={testId}>
      {result.message}{' '}
      {href && result.status !== 'refused' && (
        <Link to={href} className="underline">
          {linkText(result)}
        </Link>
      )}
    </Callout>
  );
}
