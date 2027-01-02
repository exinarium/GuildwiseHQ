import {
  COMPENSATION_WORDS,
  changeHref,
  chipText,
  choiceLabel,
  DECIDED_FOR_YOU,
  DEFAULT_CEO_NAME,
  type DecidedEntry,
  type DeskItemDto,
  withCeoName,
} from '@aom/shared';
import { Bot } from 'lucide-react';
import { useEffect } from 'react';
import { Link } from 'react-router';
import { useCeoStatus } from '../../api/queries/ceo.ts';
import { Reword } from '../../components/Reword.tsx';
import { agreementText, classLabel, MODE_LABEL, pct } from '../../lib/ceo.ts';
import { useActiveOrgRole } from '../../lib/orgRole.ts';
import { useOrgTerms } from '../../lib/terms.ts';
import { Badge, Button, Callout } from '../ui.tsx';
import { CorrectButton } from './CorrectDialog.tsx';
import { RepeatsSection } from './RepeatsSection.tsx';
import { TopicsReportSection } from './TopicReview.tsx';
import { UndoButton } from './UndoButton.tsx';
import { useCeoName } from './useCeoName.ts';

export const ceoName = (item: Pick<DeskItemDto, 'ceo'>): string => item.ceo?.agentName ?? DEFAULT_CEO_NAME;

/** "Answered by <name>: <reason> (confidence NN%)" with an Undo for the Owner while it can still be undone. */
export function CeoAnswered({ item }: { item: DeskItemDto }) {
  // Hooks only run for items the CEO handled: every other item costs nothing.
  return item.ceo?.actionId ? <CeoAnsweredBody item={item} actionId={item.ceo.actionId} /> : null;
}

function CeoAnsweredBody({ item, actionId }: { item: DeskItemDto; actionId: string }) {
  const owner = useActiveOrgRole() === 'owner';
  const c = item.ceo;
  if (!c) return null;
  // An item Ada only annotated is still open: it waits for a person, so it was not "answered".
  const open = item.status === 'open';
  return (
    <div
      className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-control border border-brand/25 bg-brand-soft p-3 text-sm text-brand-soft-fg"
      data-testid="ceo-answered"
    >
      <Bot aria-hidden="true" className="size-4 shrink-0" />
      <p className="min-w-0 flex-1">
        {open ? `${ceoName(item)}'s note` : `Answered by ${ceoName(item)}`}
        {c.reason ? `: ${c.reason}` : ''}
        {c.confidence !== null && ` (confidence ${pct(c.confidence)})`}
      </p>
      {!open && c.undoable && owner && (
        <UndoButton actionId={actionId} what="The answer is withdrawn and the item reopens" />
      )}
    </div>
  );
}

/** "<name> recommends: <option>" with the reason; the answer form preselects the option. */
export function CeoRecommendation({
  item,
  onAccept,
  accepting,
}: {
  item: DeskItemDto;
  /** Answer with the recommendation (question and escalation items). */
  onAccept?: (() => void) | undefined;
  accepting?: boolean;
}) {
  const r = item.ceo?.recommendation;
  if (!r) return null;
  const option =
    item.options.find((o) => o.id === r.option)?.label ?? choiceLabel(item.subkind, r.choice) ?? undefined;
  return (
    <div
      className="mt-3 rounded-control border border-brand/25 bg-brand-soft p-3 text-sm text-brand-soft-fg"
      role="note"
      data-testid="ceo-recommendation"
    >
      <p className="flex items-center gap-1.5 font-semibold">
        <Bot aria-hidden="true" className="size-4 shrink-0" />
        {ceoName(item)} recommends: {option ?? r.text ?? 'see the reason'}
      </p>
      <p className="mt-1">{r.reason}</p>
      <p className="mt-0.5 text-xs">Confidence {pct(r.confidence)}</p>
      {onAccept && (
        <div className="mt-2">
          <Button
            size="sm"
            variant="primary"
            loading={accepting ?? false}
            onClick={onAccept}
            data-testid="ceo-accept"
          >
            Accept recommendation
          </Button>
        </div>
      )}
    </div>
  );
}

/** The daily report: what the CEO did in the last 24 hours (Undo for the Owner) and the training scores. */
export function CeoReportBlock({ item }: { item: DeskItemDto }) {
  return item.ceoReport ? <CeoReportBody report={item.ceoReport} name={item.ceo?.agentName ?? ''} /> : null;
}

function CeoReportBody({ report: r, name }: { report: NonNullable<DeskItemDto['ceoReport']>; name: string }) {
  const { reword } = useOrgTerms();
  const owner = useActiveOrgRole() === 'owner';
  const totals = r.scores.reduce((a, s) => ({ agreed: a.agreed + s.agreed, total: a.total + s.total }), {
    agreed: 0,
    total: 0,
  });
  return (
    <div className="mt-3 flex flex-col gap-3" data-testid="ceo-report">
      {r.fallback && (
        <Callout tone="info" role="note">
          {name} could not write this report, so this is the plain summary.
        </Callout>
      )}
      {r.scores.length > 0 && (
        <div data-testid="ceo-report-scores">
          <h3 className="text-sm font-semibold text-fg">Training</h3>
          <p className="text-sm text-muted">You {agreementText(totals.agreed, totals.total)}.</p>
          <ul className="mt-1 text-sm text-muted">
            {r.scores.map((s) => (
              <li key={s.class}>
                {classLabel(s.class)}: {s.agreed} of {s.total}
              </li>
            ))}
          </ul>
        </div>
      )}
      {r.operator && <WhatIDidSection entries={r.operator} />}
      <div>
        <h3 className="text-sm font-semibold text-fg">The last 24 hours ({r.actions.length})</h3>
        {r.actions.length === 0 ? (
          <p className="text-sm text-subtle">Nothing.</p>
        ) : (
          <ul className="mt-1 divide-y divide-line">
            {r.actions.map((a) => (
              <li
                key={a.id}
                className="flex flex-wrap items-center justify-between gap-2 py-1.5 text-sm"
                data-testid="ceo-report-action"
              >
                <span className="min-w-0 text-fg">
                  {classLabel(a.class)}: {a.subject}{' '}
                  <Badge tone={a.mode === 'decided' ? 'green' : a.mode === 'refused' ? 'red' : 'blue'}>
                    {MODE_LABEL[a.mode as keyof typeof MODE_LABEL] ?? a.mode}
                  </Badge>
                  {a.status === 'undone' && (
                    <Badge className="ml-1" tone="amber">
                      Undone
                    </Badge>
                  )}
                </span>
                <span className="flex flex-wrap items-center gap-2">
                  {a.undoable && owner && a.status !== 'undone' && (
                    <UndoButton actionId={a.id} what={a.subject} />
                  )}
                  {a.mode === 'decided' && a.correctable !== false && (
                    <CorrectButton
                      testId={`report-correct-${a.id}`}
                      target={{
                        actionId: a.id,
                        label: `${classLabel(a.class)}: ${a.subject}`,
                        ...(a.undoable && owner && a.status !== 'undone' ? { undoLabel: '' } : {}),
                      }}
                    />
                  )}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
      <DecidedForYouSection entries={r.decidedForYou ?? []} owner={owner} name={name} />
      {r.orderTurns && r.orderTurns.length > 0 && (
        <div data-testid="ceo-report-order-turns">
          <h3 className="text-sm font-semibold text-fg">
            <Reword>{'Standing order turns'}</Reword>
          </h3>
          <ul className="mt-1 divide-y divide-line">
            {r.orderTurns.map((t) => (
              <li key={t.turnId} className="flex flex-wrap items-start justify-between gap-2 py-1.5 text-sm">
                <span className="min-w-0 text-fg">
                  {t.orderTitle}: {t.summary || t.ask || t.outcome}
                  {t.commands.length > 0 && (
                    <span className="block text-xs text-subtle">{t.commands.length} commands run</span>
                  )}
                </span>
                {t.corrected ? (
                  <span className="text-xs text-muted">Corrected</span>
                ) : (
                  owner && (
                    <CorrectButton
                      label="I'd rather you didn't"
                      testId={`report-correct-order-${t.turnId}`}
                      target={{
                        orderTurnId: t.turnId,
                        label: `${reword('Standing order:')} ${t.orderTitle}`,
                      }}
                    />
                  )
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      {r.consultations && r.consultations.entries.length > 0 && (
        <TeamConsultationsSection entries={r.consultations.entries} more={r.consultations.more} />
      )}
      {r.repeats && <RepeatsSection repeats={r.repeats} owner={owner} />}
      <TopicsReportSection />
    </div>
  );
}

type ConsultationEntry = NonNullable<
  NonNullable<DeskItemDto['ceoReport']>['consultations']
>['entries'][number];

const CONSULT_OUTCOME = { answer: 'Answer', decision: 'Decision', no_answer: 'No answer' } as const;

/** "Team consultations": what colleagues decided or answered among themselves; the outcome only, never the turns. */
export function TeamConsultationsSection({ entries, more }: { entries: ConsultationEntry[]; more: number }) {
  return (
    <div data-testid="report-consultations">
      <div className="text-xs font-medium text-muted">Team consultations</div>
      <ul className="mt-1 divide-y divide-border">
        {entries.map((e) => (
          <li key={e.consultationId} className="py-1.5 text-sm" data-testid="report-consultation">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={e.outcome.kind === 'no_answer' ? 'neutral' : 'blue'}>
                {CONSULT_OUTCOME[e.outcome.kind]}
              </Badge>
              <span>
                {e.asker} asked {e.answerers.join(', ') || 'colleagues'}
                {e.subjects.length ? ` about ${e.subjects.join(', ')}` : ''}: “{e.question}”
              </span>
            </div>
            {e.outcome.summary && <p className="text-muted">{e.outcome.summary}</p>}
            <Link
              to={`/consultations/${e.consultationId}`}
              className="text-xs text-brand-text hover:underline"
            >
              Read the conversation
            </Link>
          </li>
        ))}
      </ul>
      {more > 0 && <p className="text-xs text-muted">and {more} more in Organization settings → Audit log</p>}
    </div>
  );
}

type OperatorEntry = NonNullable<NonNullable<DeskItemDto['ceoReport']>['operator']>[number];

const CARD_REF = /^[A-Z][A-Z0-9_]*-\d+$/;

/** Where an entry of "What I did" leads: the card page, the DevOps request, or the Desk item. */
export function operatorHref(link: NonNullable<OperatorEntry['link']>): string | null {
  if (link.kind === 'card') return `/cards/${CARD_REF.test(link.label) ? link.label : link.id}`;
  if (link.kind === 'devops') return `/settings/computers?devopsRequest=${link.id}`;
  if (link.kind === 'desk') return `/desk/${link.id}`;
  return null;
}

/** "What I did" (GW2-07 operator loop): what Ada saw, what she did, the card or request, and why. */
export function WhatIDidSection({ entries }: { entries: OperatorEntry[] }) {
  return (
    <div data-testid="ceo-report-operator">
      <h3 className="text-sm font-semibold text-fg">What I did ({entries.length})</h3>
      {entries.length === 0 ? (
        <p className="text-sm text-subtle">Nothing needed me since the last report.</p>
      ) : (
        <ul className="mt-1 divide-y divide-line">
          {entries.map((e) => {
            const href = e.link ? operatorHref(e.link) : null;
            return (
              <li key={e.key} className="py-1.5 text-sm" data-testid="ceo-report-operator-entry">
                <p className="text-fg">
                  {e.outcome === 'left_for_owner' && (
                    <Badge className="mr-1" tone="amber">
                      Left for you
                    </Badge>
                  )}
                  Saw: {e.saw}. Did: {e.did}
                  {e.link && (
                    <>
                      {' '}
                      {href ? (
                        <Link to={href} className="font-medium underline">
                          {e.link.label}
                        </Link>
                      ) : (
                        <span className="font-medium">{e.link.label}</span>
                      )}
                    </>
                  )}
                </p>
                {e.why && <p className="text-xs text-muted">Why: {e.why}</p>}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/** "Decided for you" (GW2-07 4.2): each decision taken for the owner, with Correct this and Show the change. */
export function DecidedForYouSection({
  entries,
  owner,
  name = '',
}: {
  entries: DecidedEntry[];
  owner: boolean;
  name?: string;
}) {
  // The e-mail's "Correct this" link ends in #decided-<id>: bring that entry into view once the section is shown.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-run when the entries load
  useEffect(() => {
    const id = window.location.hash.replace(/^#/, '');
    if (id.startsWith('decided-')) document.getElementById(id)?.scrollIntoView?.({ block: 'center' });
  }, [entries]);
  return (
    <div data-testid="ceo-report-decided">
      <h3 className="text-sm font-semibold text-fg">{DECIDED_FOR_YOU.heading}</h3>
      {entries.length === 0 ? (
        <p className="text-sm text-subtle">{withCeoName(DECIDED_FOR_YOU.empty, name)}</p>
      ) : (
        <ul className="mt-1 divide-y divide-line">
          {entries.map((e) => {
            const href = changeHref(e);
            const chip = chipText(e, name);
            return (
              <li
                key={e.decisionId}
                id={`decided-${e.decisionId}`}
                className="py-1.5 text-sm target:bg-surface"
                data-testid="ceo-report-decided-entry"
              >
                <p className="text-fg">{e.what}</p>
                <p className="text-muted">{e.why}</p>
                <span className="flex flex-wrap items-center gap-2 text-xs text-subtle">
                  {chip && <span>{chip}</span>}
                  {!e.reversible && <Badge tone="amber">{DECIDED_FOR_YOU.cantUndoChip}</Badge>}
                  {e.corrected && <Badge tone="blue">Corrected</Badge>}
                  {e.compensation && (
                    <span className="text-xs text-muted" data-testid="decided-compensation">
                      {COMPENSATION_WORDS.wayBack}
                      {e.compensation.message}
                    </span>
                  )}
                </span>
                <span className="mt-1 flex flex-wrap items-center gap-2">
                  {owner && !e.corrected && (
                    <CorrectButton
                      label={DECIDED_FOR_YOU.correct}
                      testId={`report-decided-correct-${e.decisionId}`}
                      target={{
                        ...(e.actionId ? { actionId: e.actionId } : {}),
                        involvementDecisionId: e.decisionId,
                        ceoName: name,
                        ...(e.reversible ? {} : { irreversible: true }),
                        label: e.what,
                        ...(e.undoable && !e.undone ? { undoLabel: '' } : {}),
                        ...(e.instead.length ? { instead: e.instead } : {}),
                      }}
                    />
                  )}
                  {href && (
                    <a
                      className="text-sm text-accent underline"
                      href={href}
                      data-testid={`report-decided-change-${e.decisionId}`}
                    >
                      {DECIDED_FOR_YOU.showChange}
                    </a>
                  )}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/** Owner only, and only while the organization has (had) a CEO: keep this answer as an owner rule. */
export function RememberCheckbox({
  checked,
  onChange,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  const ceoName = useCeoName();
  const owner = useActiveOrgRole() === 'owner';
  const status = useCeoStatus(owner);
  if (!owner || status.data?.hired === false) return null;
  return (
    <label className="flex items-center gap-2 text-sm text-fg">
      <input
        type="checkbox"
        className="size-4"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        data-testid="ceo-remember"
      />
      Remember this for {ceoName}
    </label>
  );
}
