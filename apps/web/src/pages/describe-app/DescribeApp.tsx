import { APP_DRAFT_EXAMPLES, type JourneyTemplate, LEAVE_REQUEST_EXAMPLE } from '@aom/shared';
import { Info } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { ApiError, errorMessage } from '../../api/client.ts';
import { useAppDrafts, useDiscardAppDraft, useStartAppDraft } from '../../api/queries/app-drafts.ts';
import { useCreateJourney, useJourneyTemplates } from '../../api/queries/journeys.ts';
import { useProjects } from '../../api/queries/projects.ts';
import { JourneyTemplateGallery } from '../../components/journeys/JourneyTemplateGallery.tsx';
import { Badge, Button, Dialog, PageHeader, Select, TextArea } from '../../components/ui.tsx';
import { draftStateWord, W } from './words.ts';

/** "What should the app do?": one text field, three examples, templates, and Draft the app. */
export function DescribeApp() {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const projects = useProjects();
  const owned = (projects.data ?? []).filter((p) => p.myRole === 'owner');
  const [chosen, setChosen] = useState(params.get('project') ?? '');
  const projectId = chosen || owned[0]?.id || '';
  const [text, setText] = useState('');
  const [gallery, setGallery] = useState(false);
  const start = useStartAppDraft();
  const drafts = useAppDrafts();
  const templates = useJourneyTemplates();
  const create = useCreateJourney();
  const discard = useDiscardAppDraft();

  const error = (() => {
    const e = start.error;
    if (!e) return undefined;
    if (e instanceof ApiError && e.code === 'no_computer') return W.noComputer;
    return errorMessage(e);
  })();

  const pickTemplate = (t: JourneyTemplate) =>
    create.mutate({ projectId, templateId: t.id }, { onSuccess: (r) => navigate(`/journeys/${r.id}`) });

  return (
    <div data-testid="describe-app-page">
      <PageHeader title={W.askTitle} sub={W.askLead} />
      <div className="max-w-2xl space-y-4">
        {owned.length > 1 && (
          <Select label="Project" value={projectId} onChange={(e) => setChosen(e.target.value)}>
            {owned.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </Select>
        )}
        <TextArea
          label={W.ideaLabel}
          rows={5}
          value={text}
          maxLength={2000}
          placeholder={LEAVE_REQUEST_EXAMPLE}
          onChange={(e) => setText(e.target.value)}
          error={error}
          data-testid="idea"
        />
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm text-fg-muted">{W.tryLabel}</span>
          {APP_DRAFT_EXAMPLES.map((ex) => (
            <Button
              key={ex.id}
              size="sm"
              variant="secondary"
              data-testid={`example-${ex.id}`}
              onClick={() => setText(ex.text)}
            >
              {ex.label}
            </Button>
          ))}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="secondary"
            onClick={() => setGallery(true)}
            disabled={!projectId}
            data-testid="from-template"
          >
            {W.template}
          </Button>
          <Button
            variant="primary"
            data-testid="draft-the-app"
            disabled={text.trim().length < 3 || !projectId}
            loading={start.isPending}
            onClick={() =>
              start.mutate(
                { description: text.trim(), projectId },
                { onSuccess: (d) => navigate(`/apps/describe/${d.id}`) },
              )
            }
          >
            {W.draftIt}
          </Button>
        </div>
        {error === W.noComputer && (
          <Link className="text-sm underline" to="/settings/computers">
            Computers
          </Link>
        )}
        <p className="flex items-start gap-2 text-sm text-fg-muted" data-testid="describe-note">
          <Info aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          {W.note}
        </p>
        {(drafts.data ?? []).length > 0 && (
          <section aria-label={W.draftsTitle} data-testid="your-drafts">
            <h2 className="mb-2 text-sm font-semibold">{W.draftsTitle}</h2>
            <ul className="space-y-1">
              {(drafts.data ?? []).map((d) => (
                <li key={d.id} className="flex items-center gap-2">
                  <Link className="underline" to={`/apps/describe/${d.id}`}>
                    {d.name ?? 'Untitled draft'}
                  </Link>
                  <Badge tone={d.state === 'live' ? 'success' : d.state === 'failed' ? 'danger' : 'neutral'}>
                    {draftStateWord(d.state)}
                  </Badge>
                  {d.state !== 'live' && (
                    <Button
                      size="sm"
                      variant="ghost"
                      loading={discard.isPending && discard.variables === d.id}
                      data-testid={`discard-${d.id}`}
                      onClick={() => discard.mutate(d.id)}
                    >
                      {W.discard}
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
      <Dialog
        open={gallery}
        onOpenChange={setGallery}
        size="xl"
        title={W.template}
        description="Start from a journey template."
      >
        <JourneyTemplateGallery
          templates={templates.data ?? []}
          busy={create.isPending}
          onPick={(t) => t && pickTemplate(t)}
        />
      </Dialog>
    </div>
  );
}
