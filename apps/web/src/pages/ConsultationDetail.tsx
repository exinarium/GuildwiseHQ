import type { ConsultationPart } from '@aom/shared';
import { Link, useParams } from 'react-router';
import { ApiError } from '../api/client.ts';
import { useConsultation, useShareConsultation } from '../api/queries/consultations.ts';
import { OUTCOME_LABEL } from '../components/orgsettings/ConsultationsAudit.tsx';
import { Badge, Button, ErrorBox, Panel, Spinner } from '../components/ui.tsx';
import { formatDateTime } from '../lib/time.ts';

/** One part of a turn as plain text; outside text keeps its badge, so it is never read as the organization's own. */
function Parts({ parts }: { parts: ConsultationPart[] }) {
  return (
    <div className="flex flex-col gap-2">
      {parts.map((p, i) => (
        <div
          // biome-ignore lint/suspicious/noArrayIndexKey: parts have no id and never reorder
          key={i}
          className={p.kind === 'untrusted' ? 'rounded border border-amber-300 p-2' : ''}
          data-testid={p.kind === 'untrusted' ? 'consultation-untrusted' : undefined}
        >
          {p.kind === 'untrusted' && <Badge tone="amber">outside text{p.label ? `: ${p.label}` : ''}</Badge>}
          <p className="whitespace-pre-wrap text-sm">{p.text}</p>
        </div>
      ))}
    </div>
  );
}

/** The full record of a consultation: question, limits, routing, every turn and the outcome. Read-only. */
export function ConsultationDetail() {
  const { id } = useParams();
  const c = useConsultation(id);
  const share = useShareConsultation(id ?? '');
  if (c.isLoading) return <Spinner />;
  if (c.error instanceof ApiError && c.error.status === 404)
    return (
      <Panel title="Consultation not found">
        <p className="text-sm text-muted" data-testid="consultation-not-found">
          This consultation does not exist, or it belongs to a project you cannot see.
        </p>
      </Panel>
    );
  if (c.error || !c.data) return <ErrorBox error={c.error} />;
  const d = c.data;
  return (
    <div className="flex flex-col gap-4 p-4" data-testid="consultation-detail">
      <Panel title="Consultation">
        <div className="flex flex-col gap-2 text-sm">
          <Parts parts={d.questionParts} />
          <div className="flex flex-wrap gap-2 text-xs text-subtle">
            <span>
              {d.asker.name} asked {d.answerers.map((a) => a.name).join(', ')}
            </span>
            <span>opened {formatDateTime(d.openedAt)}</span>
            {d.endedAt && <span>ended {formatDateTime(d.endedAt)}</span>}
            {d.subjects.projects.map((p) => (
              <span key={p.id} className="font-mono">
                {p.key}
              </span>
            ))}
            {d.subjects.cards.map((k) => (
              <Link key={k.id} to={`/cards/${k.ref}`} className="font-mono text-brand-text hover:underline">
                {k.ref}
              </Link>
            ))}
            {d.subjects.branch && <span>branch {d.subjects.branch}</span>}
            {d.subjects.file && <span>file {d.subjects.file}</span>}
            <span>
              {d.limits.roundsUsed} of {d.limits.maxRounds} rounds, until{' '}
              {formatDateTime(d.limits.deadlineAt)}
            </span>
          </div>
          {d.routing.map((r) => (
            <p key={r.agentName} className="text-xs text-muted">
              {r.text}
            </p>
          ))}
          {d.order && (
            <p className="text-xs" data-testid="consultation-order">
              Agreed order: {d.order.first} first, then {d.order.after}
              {d.order.applied
                ? ' (applied)'
                : ` (not applied${d.order.reason ? `: ${d.order.reason}` : ''})`}
            </p>
          )}
        </div>
      </Panel>
      <Panel title="Outcome">
        <div className="flex flex-col gap-2" data-testid="consultation-outcome">
          {d.outcomeDetail ? (
            <>
              <div className="flex items-center gap-2">
                <Badge tone={d.outcomeDetail.kind === 'no_answer' ? 'neutral' : 'blue'}>
                  {OUTCOME_LABEL[d.outcomeDetail.kind]}
                </Badge>
                {d.outcomeDetail.reason && (
                  <span className="text-xs text-subtle">{d.outcomeDetail.reason.replace(/_/g, ' ')}</span>
                )}
              </div>
              <Parts parts={d.outcomeDetail.parts} />
            </>
          ) : (
            <p className="text-sm text-muted">Still open.</p>
          )}
          {d.ledger.map((l) => (
            <Link
              key={l.entryId}
              to={`/ledger#${l.entryId}`}
              className="text-sm text-brand-text hover:underline"
              data-testid="consultation-ledger-link"
            >
              In the ledger{l.projectKey ? ` of ${l.projectKey}` : ''}
            </Link>
          ))}
          {d.canShare && d.ledger.length === 0 && (
            <div>
              <p className="text-xs text-muted">
                Recording it shows the question and the outcome to everyone on{' '}
                {d.subjects.projects.length
                  ? d.subjects.projects.map((p) => p.key).join(' and ')
                  : 'every project of the organization'}
                .
              </p>
              <Button
                loading={share.isPending}
                onClick={() => share.mutate()}
                data-testid="consultation-share"
              >
                Record in the ledger
              </Button>
              <ErrorBox error={share.error} />
            </div>
          )}
        </div>
      </Panel>
      <Panel title="Conversation">
        <ol className="flex flex-col gap-3">
          {d.turns.map((t, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: turns are in the order they were recorded
            <li key={i} data-testid="consultation-turn" className="border-l-2 border-border pl-3">
              <div className="text-xs text-subtle">
                {t.author.name} · {t.kind.replace(/_/g, ' ')} · round {t.round} · {formatDateTime(t.at)}
              </div>
              <Parts parts={t.parts} />
            </li>
          ))}
        </ol>
      </Panel>
    </div>
  );
}
