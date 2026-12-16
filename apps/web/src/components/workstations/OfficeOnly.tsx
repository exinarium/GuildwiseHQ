import {
  OFFICE_HELP_HREF,
  OFFICE_REASON_TEXT,
  OFFICE_TEXT,
  type OfficeRefusalKind,
  officeRefusal,
  type WorkstationDto,
} from '@aom/shared';
import { Link } from 'react-router';
import { Badge } from '../ui.tsx';

/** Is this workstation office work only (business agents on an API key, no code work)? */
export const isOfficeOnly = (w: Pick<WorkstationDto, 'mode'> | null | undefined): boolean =>
  w?.mode === 'office';

/** Did the server refuse code work because the workstation is office only (409 `office_only_workstation`)? */
export const isOfficeRefusalError = (e: unknown): boolean =>
  !!e && typeof e === 'object' && (e as { code?: unknown }).code === 'office_only_workstation';

/** "Office work only" with the reason, on the workstation card; nothing for a full workstation. */
export function OfficeOnlyBadge({ w }: { w: Pick<WorkstationDto, 'mode' | 'officeReason'> }) {
  if (!isOfficeOnly(w)) return null;
  const reason = w.officeReason ? OFFICE_REASON_TEXT[w.officeReason] : null;
  return (
    <span className="inline-flex flex-wrap items-center gap-2" data-testid="office-only">
      <Badge tone="neutral" title={reason ?? OFFICE_TEXT.office.detail}>
        {OFFICE_TEXT.badge}
      </Badge>
      {reason && <span className="text-xs text-slate-500">{reason}</span>}
      <Link
        className="text-xs underline"
        to={w.officeReason ? OFFICE_HELP_HREF[w.officeReason] : OFFICE_HELP_HREF.office}
      >
        {OFFICE_TEXT.setUpLinux}
      </Link>
    </span>
  );
}

/**
 * The explanation shown instead of failing when code work (a code project, a repository or a code role) targets an
 * office-only workstation: what is needed, why this PC does not have it, and what to do.
 */
export function OfficeRefusalNotice({
  kind,
  reason,
}: {
  kind: OfficeRefusalKind;
  reason?: WorkstationDto['officeReason'];
}) {
  const r = officeRefusal(kind, reason ?? null);
  return (
    <div
      role="alert"
      className="rounded border border-amber-300 bg-amber-50 p-3 text-sm"
      data-testid="office-refusal"
    >
      <p className="font-semibold">{r.title}</p>
      <p className="mt-1">{r.body}</p>
      <p className="mt-1">{r.fix}</p>
      <Link className="mt-1 inline-block underline" to={r.helpHref}>
        {OFFICE_TEXT.setUpLinux}
      </Link>
    </div>
  );
}
