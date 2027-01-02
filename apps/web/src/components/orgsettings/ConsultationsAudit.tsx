import { withCeoName } from '@aom/shared';
import { useState } from 'react';
import { Link } from 'react-router';
import { useAgents } from '../../api/queries/agents.ts';
import { type ConsultationFilters, useConsultationSearch } from '../../api/queries/consultations.ts';
import { useProjects } from '../../api/queries/projects.ts';
import { formatDateTime } from '../../lib/time.ts';
import { useCeoName } from '../ceo/useCeoName.ts';
import { Badge, Button, ErrorBox, Panel, Select, Spinner, TextInput } from '../ui.tsx';

export const OUTCOME_LABEL = { answer: 'Answer', decision: 'Decision', no_answer: 'No answer' } as const;

/**
 * Consultations in the audit log: who asked whom, when, about which project or card, and the outcome. Search by project,
 * card, agent or text; a row opens the full conversation. Read-only: a consultation is never edited or deleted.
 */
export function ConsultationsAudit() {
  const [f, setF] = useState<ConsultationFilters>({});
  const ceoName = useCeoName();
  const projects = useProjects();
  const agents = useAgents();
  const search = useConsultationSearch(f);
  const set = (k: keyof ConsultationFilters) => (e: { target: { value: string } }) =>
    setF((v) => ({ ...v, [k]: e.target.value || undefined }));
  const rows = search.data?.pages.flatMap((p) => p.rows) ?? [];
  return (
    <Panel title="Consultations">
      <div className="flex flex-col gap-4" data-testid="audit-consultations">
        <p className="text-sm text-muted">
          {withCeoName(
            'Every conversation agents had with each other or with Ada: the question, every turn and the outcome.',
            ceoName,
          )}{' '}
          You see the consultations of the projects you may see; anything that looks like a secret is masked.
        </p>
        <div className="grid gap-3 sm:grid-cols-3">
          <Select label="Project" value={f.projectId ?? ''} onChange={set('projectId')}>
            <option value="">Every project</option>
            {(projects.data ?? []).map((p) => (
              <option key={p.id} value={p.id}>
                {p.key} {p.name}
              </option>
            ))}
          </Select>
          <TextInput label="Card" placeholder="GWP-123" value={f.cardRef ?? ''} onChange={set('cardRef')} />
          <Select label="Agent" value={f.agentId ?? ''} onChange={set('agentId')}>
            <option value="">Every agent</option>
            {(agents.data ?? []).map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </Select>
          <TextInput label="Text" value={f.q ?? ''} onChange={set('q')} />
          <Select label="Outcome" value={f.outcome ?? ''} onChange={set('outcome')}>
            <option value="">Any</option>
            <option value="decision">Decision</option>
            <option value="answer">Answer</option>
            <option value="no_answer">No answer</option>
            <option value="open">Still open</option>
          </Select>
        </div>
        {search.isLoading && <Spinner />}
        {search.error ? <ErrorBox error={search.error} /> : null}
        {!search.isLoading && rows.length === 0 && (
          <p className="text-sm text-muted" data-testid="consultations-empty">
            No consultations match.
          </p>
        )}
        {rows.length > 0 && (
          <ul className="divide-y divide-border rounded border border-border">
            {rows.map((c) => (
              <li key={c.id} className="px-3 py-2 text-sm" data-testid="consultation-row">
                <div className="flex flex-wrap items-center gap-2 text-xs text-subtle">
                  <span>{formatDateTime(c.openedAt)}</span>
                  <span>
                    {c.asker.name} → {c.answerers.map((a) => a.name).join(', ')}
                  </span>
                  {c.subjects.projects.map((p) => (
                    <span key={p.id} className="font-mono">
                      {p.key}
                    </span>
                  ))}
                  {c.subjects.cards.map((k) => (
                    <span key={k.id} className="font-mono">
                      {k.ref}
                    </span>
                  ))}
                  <Badge tone={c.outcome ? (c.outcome.kind === 'no_answer' ? 'neutral' : 'blue') : 'amber'}>
                    {c.outcome ? OUTCOME_LABEL[c.outcome.kind] : 'Open'}
                  </Badge>
                  {c.untrusted && <Badge tone="amber">outside text</Badge>}
                </div>
                <Link to={`/consultations/${c.id}`} className="mt-1 block text-brand-text hover:underline">
                  {c.question || '(no question text)'}
                </Link>
                {c.outcome?.summary && <p className="mt-1 text-muted">{c.outcome.summary}</p>}
              </li>
            ))}
          </ul>
        )}
        {search.hasNextPage && (
          <div>
            <Button loading={search.isFetchingNextPage} onClick={() => void search.fetchNextPage()}>
              Load more
            </Button>
          </div>
        )}
      </div>
    </Panel>
  );
}
