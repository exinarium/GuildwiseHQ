import {
  type DeskItemDto,
  type FloorDigest,
  formatMoney,
  highRiskApprovalOffText,
  highRiskWithoutApprovalText,
  holdAgeText,
  SIGNAL_LABEL,
} from '@aom/shared';
import { Link } from 'react-router';
import { ceoChatPath } from '../lib/openCeoChat.ts';
import { useCeoName } from './ceo/useCeoName.ts';
import { Badge } from './ui.tsx';

/** The link text of a CEO report: named after the CEO. */
function DiscussWithCeo() {
  return <>Discuss this with {useCeoName()}</>;
}

/** Part B: the BA's context on an item, how the routing handled it, and the link to the standing BA chat. */
export function BaNote({ item }: { item: DeskItemDto }) {
  const triage = item.triage ?? 'none';
  return (
    <>
      {triage === 'passed' && (
        <p className="mt-2 text-xs text-subtle" data-testid="triage-passed">
          Your BA looked at this first and passed it on.
        </p>
      )}
      {triage === 'released' && (
        <p className="mt-2 text-xs text-subtle" data-testid="triage-released">
          Your BA had not looked at this in time, so it reached you unchanged.
        </p>
      )}
      {item.baNote && (
        <div
          role="note"
          data-testid="ba-note"
          className="mt-3 rounded-control border border-brand/25 bg-brand-soft p-3 text-sm text-brand-soft-fg"
        >
          <p className="text-xs font-semibold">BA note</p>
          <p className="mt-0.5 whitespace-pre-wrap">{item.baNote}</p>
        </div>
      )}
      {item.chatThreadId && (
        <p className="mt-2 text-xs">
          <Link
            to={item.subkind === 'ceo_report' ? ceoChatPath(item.chatThreadId) : `/chat/${item.chatThreadId}`}
            className="font-medium text-brand-text hover:underline"
            data-testid="ba-chat-link"
          >
            {item.subkind === 'ceo_report' ? <DiscussWithCeo /> : 'Discuss this with your BA'}
          </Link>
        </p>
      )}
    </>
  );
}

const Section = ({ title, children, count }: { title: string; children: React.ReactNode; count: number }) => (
  <section className="mt-2">
    <h3 className="text-sm font-semibold text-fg">
      {title} <span className="font-normal normal-case">({count})</span>
    </h3>
    {count === 0 ? (
      <p className="text-sm text-subtle">None.</p>
    ) : (
      <ul className="list-disc pl-5 text-sm">{children}</ul>
    )}
  </section>
);

/** The structured facts behind a floor report. The BA reporter is retired: this renders historical items only (the CEO report has its own card). */
export function FloorReport({ digest }: { digest: FloorDigest }) {
  const stuck = digest.signals.filter((s) =>
    ['blocked', 'unclaimed', 'loop', 'high_risk_waiting', 'env_wait'].includes(s.kind),
  );
  const approvals = digest.signals.filter((s) => s.kind === 'repeated_approval');
  const failed = digest.signals.filter((s) =>
    ['rework', 'finalize_failures', 'repo_hygiene', 'budget'].includes(s.kind),
  );
  return (
    <div data-testid="floor-report" className="mt-2 border-t border-line pt-1">
      <Section title="Phases waiting or open" count={digest.phases.length}>
        {digest.phases.map((p) => (
          <li key={p.ref}>
            {p.ref} {p.name}: {p.status}
            {p.lateBugs.length > 0 && (
              <Badge tone="amber" title="Open bugs filed after the phase's work finished">
                held open by late bugs {p.lateBugs.join(', ')}
              </Badge>
            )}
          </li>
        ))}
      </Section>
      <Section title="Stuck, blocked and backing-off cards" count={stuck.length + digest.backingOff.length}>
        {stuck.map((s) => (
          <li key={s.id}>
            {s.subject.title}
            {s.subject.detail ? ` (${s.subject.detail})` : ''}
          </li>
        ))}
        {digest.backingOff.map((b) => (
          <li key={b.ref}>
            {b.ref} {b.title}: backing off after {b.failures} failed shifts
          </li>
        ))}
      </Section>
      <Section title="High-risk cards finished" count={(digest.highRiskMerges ?? []).length}>
        {(digest.highRiskMerges ?? []).map((m) => (
          <li key={m.ref}>
            {m.ref} {m.title} ({m.projectKey}){m.analysis ? `: ${m.analysis}` : ''}
          </li>
        ))}
        {(digest.highRiskMergesMore ?? 0) > 0 && <li>and {digest.highRiskMergesMore} more</li>}
      </Section>
      <Section
        title="Waiting for approval on a computer (over 1 hour)"
        count={(digest.localHolds ?? []).length}
      >
        {(digest.localHolds ?? []).map((h) => (
          <li key={`${h.workstation}:${h.kind}:${h.heldAt}`}>
            {h.kind} for {h.card ?? '-'} on {h.workstation}, waiting {holdAgeText(h.ageMinutes)}
          </li>
        ))}
      </Section>
      {(digest.highRiskApprovalOff ?? []).map((w) => (
        <p
          key={w.projectKey}
          role="note"
          data-testid="report-high-risk-approval-off"
          className="rounded-control border border-warning-fill/40 bg-warning-soft p-2 text-sm text-warning-soft-fg"
        >
          {highRiskApprovalOffText(w)}
        </p>
      ))}
      <Section
        title="High-risk changes merged without owner approval"
        count={(digest.highRiskWithoutApproval ?? []).length}
      >
        {(digest.highRiskWithoutApproval ?? []).map((m) => (
          <li key={m.ref}>{highRiskWithoutApprovalText(m)}</li>
        ))}
        {(digest.highRiskWithoutApprovalMore ?? 0) > 0 && (
          <li>and {digest.highRiskWithoutApprovalMore} more</li>
        )}
      </Section>
      <Section title="Repeated approvals" count={approvals.length}>
        {approvals.map((s) => (
          <li key={s.id}>
            {s.subject.title} ({s.count} times)
          </li>
        ))}
      </Section>
      <Section title="Failures" count={failed.length + digest.failures.length}>
        {failed.map((s) => (
          <li key={s.id}>
            {SIGNAL_LABEL[s.kind]}: {s.subject.title}
          </li>
        ))}
        {digest.failures.map((f) => (
          <li key={f.ref}>
            {f.ref} {f.title}: {f.failedShifts} failed shifts
          </li>
        ))}
      </Section>
      <Section
        title="Spend"
        count={Math.max(digest.spend.projects.length, digest.spend.monthMicros > 0 ? 1 : 0)}
      >
        <li data-testid="floor-spend-total" className="list-none -ml-5 mb-1 text-muted">
          This month {formatMoney(digest.spend.monthMicros, digest.spend.currency)}; since the last report{' '}
          {formatMoney(digest.spend.sinceMicros, digest.spend.currency)}
          {digest.spend.overheadMonthMicros > 0 &&
            `; org overhead ${formatMoney(digest.spend.overheadMonthMicros, digest.spend.currency)}`}
        </li>
        {digest.spend.projects.map((p) => (
          <li key={p.key}>
            {p.key} {p.name}: {formatMoney(p.monthMicros, digest.spend.currency)}
            {p.budgetMicros !== null && ` of ${formatMoney(p.budgetMicros, digest.spend.currency)}`}
            {p.state === 'paused' && ' (paused)'}
            {p.state === 'warning' && ` (${Math.round(p.percent ?? 0)}%)`}
          </li>
        ))}
      </Section>
      <Section title="DevOps requests that are open" count={digest.devopsOpen.length}>
        {digest.devopsOpen.map((r) => (
          <li key={r.id}>
            {r.summary} on {r.workstation}: {r.status}
          </li>
        ))}
      </Section>
      <Section title="Resolved by the BA without bothering you" count={digest.resolvedByBa.length}>
        {digest.resolvedByBa.map((r) => (
          <li key={r.id}>
            {r.title} ({r.how}
            {r.note ? `: ${r.note}` : ''})
          </li>
        ))}
      </Section>
    </div>
  );
}
