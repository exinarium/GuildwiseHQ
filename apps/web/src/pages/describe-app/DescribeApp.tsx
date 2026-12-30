import { APP_DRAFT_EXAMPLES, type JourneyTemplate, LEAVE_REQUEST_EXAMPLE } from '@aom/shared';
import { useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { ApiError, errorMessage } from '../../api/client.ts';
import { useAppDrafts, useDiscardAppDraft, useStartAppDraft } from '../../api/queries/app-drafts.ts';
import { useCreateJourney, useJourneyTemplates } from '../../api/queries/journeys.ts';
import { useProjects } from '../../api/queries/projects.ts';
import { JourneyTemplateGallery } from '../../components/journeys/JourneyTemplateGallery.tsx';
import { Badge, Button, Callout, Dialog, Panel, Select, TextArea } from '../../components/ui.tsx';
import { usePageTitle } from '../../lib/usePageTitle.ts';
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
  usePageTitle(W.askTitle);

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
      <section data-testid="describe-hero" className="mb-4 rounded-card bg-ink px-5 py-6 sm:px-7">
        <h1 className="text-2xl font-semibold tracking-tight text-ink-strong sm:text-3xl">{W.askTitle}</h1>
        <p className="mt-1.5 max-w-3xl text-base text-ink-fg">{W.askLead}</p>
      </section>
      <div className="space-y-4">
        <Panel>
          <div className="space-y-4">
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
                  className="rounded-full"
                  data-testid={`example-${ex.id}`}
                  onClick={() => setText(ex.text)}
                >
                  {ex.label}
                </Button>
              ))}
            </div>
            <div className="flex flex-wrap justify-end gap-2">
              <Button
                variant="secondary"
                className="max-sm:flex-1"
                onClick={() => setGallery(true)}
                disabled={!projectId}
                data-testid="from-template"
              >
                {W.template}
              </Button>
              <Button
                variant="primary"
                className="max-sm:flex-1"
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
          </div>
        </Panel>
        <Callout tone="info" data-testid="describe-note">
          {W.note}
        </Callout>
        {(drafts.data ?? []).length > 0 && (
          <section aria-label={W.draftsTitle} data-testid="your-drafts">
            <h2 className="mb-2 text-sm font-semibold">{W.draftsTitle}</h2>
            <ul className="space-y-1">
              {(drafts.data ?? []).map((d) => (
                <li key={d.id} className="flex min-w-0 flex-wrap items-center gap-2">
                  <Link className="min-w-0 underline [overflow-wrap:anywhere]" to={`/apps/describe/${d.id}`}>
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
