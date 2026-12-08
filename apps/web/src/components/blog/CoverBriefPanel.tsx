import type { ArtDirection, BlogPost } from '@aom/shared';
import { useState } from 'react';
import { ApiError } from '../../api/client.ts';
import { useSuggestCoverBrief, useWriterBudget } from '../../api/queries/blog.ts';
import { useSaveCoverBrief } from '../../api/queries/cover.ts';
import { ext } from '../../extension/index.ts';
import { Button, Panel, useToast } from '../ui.tsx';

/** The hosted build adds the writer panel and the writer routes together (the same signal the blog page uses). */
export const hasBlogWriter = () => !!ext.PlatformBlogWriter;

export type BriefProblem = 'limit' | 'today' | 'busy' | 'unavailable';

/** What went wrong with a "Suggest a picture" request, in the four ways a person can act on. */
export function briefProblem(e: unknown): BriefProblem {
  if (e instanceof ApiError) {
    if (e.code === 'cap_reached') return 'limit';
    if (e.code === 'brief_post_limit' || e.code === 'brief_daily_limit') return 'today';
    if (e.status === 429 || e.code === 'already_running') return 'busy';
  }
  return 'unavailable';
}

const PROBLEM_TEXT: Record<BriefProblem, string> = {
  limit:
    'The writer has used its budget for this month. Picture suggestions start again next month, or when the limit is raised under Platform > Blog > Writer.',
  today: 'The writer has made as many picture suggestions as it may today. Try again tomorrow.',
  busy: 'The writer is busy right now. Try again in a minute.',
  unavailable: 'Picture suggestions are not available right now.',
};
const NONE_TEXT =
  'The writer could not suggest a picture for this article. Try again, or add more to the text first.';

const LINES: Array<[keyof ArtDirection, string]> = [
  ['subject', 'What the picture shows'],
  ['visualMetaphor', 'Visual idea'],
  ['mood', 'Mood'],
  ['compositionNotes', 'Layout notes'],
];

function BriefLines({ brief }: { brief: ArtDirection }) {
  return (
    <dl className="flex flex-col gap-1 text-sm">
      {LINES.filter(([k]) => brief[k]).map(([k, label]) => (
        <div key={k}>
          <dt className="inline font-medium text-fg">{label}: </dt>
          <dd className="inline text-muted">{brief[k]}</dd>
        </div>
      ))}
    </dl>
  );
}

const usd = (n: number) => `$${n.toFixed(2)}`;

/**
 * "Suggest a picture" in the article editor: the hosted blog writer reads the saved article and answers with a short
 * picture brief, which the person can keep with the article. Without the hosted writer and without a saved brief it
 * renders nothing.
 */
export function CoverBriefPanel({
  post,
  savedBrief,
  pending,
  prepare,
}: {
  post: BlogPost | undefined;
  savedBrief: ArtDirection | null;
  /** New cover pictures are being made. */
  pending: boolean;
  /** Saves unsaved changes first; resolves to the saved article, or null when that did not work. */
  prepare: () => Promise<BlogPost | null>;
}) {
  const writer = hasBlogWriter();
  const toast = useToast();
  const budget = useWriterBudget(writer && !!post);
  const suggest = useSuggestCoverBrief(post?.id ?? '');
  const save = useSaveCoverBrief(post?.id ?? '');
  const [suggestion, setSuggestion] = useState<ArtDirection | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [none, setNone] = useState(false);

  if (!writer && !savedBrief) return null;

  const b = budget.data;
  const capReached = !!b && b.spentMonthUsd >= b.capUsd;
  const notAvailable = !!b && (!b.keyConfigured || !b.blogEnabled);
  const working = suggest.isPending;
  const shown = suggestion ?? savedBrief;

  const onSuggest = async () => {
    setProblem(null);
    setNone(false);
    const saved = await prepare();
    if (!saved) return;
    try {
      const r = await suggest.mutateAsync();
      if (r.brief) setSuggestion(r.brief);
      else {
        setSuggestion(null);
        setNone(true);
      }
    } catch (e) {
      setSuggestion(null);
      setProblem(PROBLEM_TEXT[briefProblem(e)]);
    }
  };
  const onSave = async () => {
    if (!suggestion) return;
    setProblem(null);
    const saved = await prepare();
    if (!saved) return;
    try {
      await save.mutateAsync(suggestion);
      setSuggestion(null);
      toast.success('Picture brief saved');
    } catch (e) {
      setProblem(
        e instanceof ApiError && e.code === 'brief_not_allowed'
          ? 'This suggestion cannot be used for a cover. Ask for a new one.'
          : 'The picture brief could not be saved. Try again.',
      );
    }
  };

  const limitText = capReached ? PROBLEM_TEXT.limit : notAvailable ? PROBLEM_TEXT.unavailable : null;
  const statusText = working
    ? 'Reading the article and thinking of a picture. This takes a few seconds.'
    : (problem ?? (none ? NONE_TEXT : limitText));
  const isProblem = !working && !!(problem ?? (none ? NONE_TEXT : limitText));

  return (
    <Panel title="Cover picture">
      <div className="flex flex-col gap-3" data-testid="cover-brief">
        {savedBrief && !suggestion && (
          <div data-testid="cover-brief-saved" className="flex flex-col gap-1">
            <BriefLines brief={savedBrief} />
            <p className="text-xs text-subtle">
              Kept with the article. New cover pictures are made from it
              {pending ? ' (being made now)' : ''}.
            </p>
          </div>
        )}
        {writer && (
          <div className="flex flex-col gap-1">
            <div>
              <Button
                size="lg"
                loading={working}
                disabled={!post || working || save.isPending || capReached || notAvailable}
                onClick={() => void onSuggest()}
                data-testid="cover-brief-suggest"
              >
                {shown ? 'Suggest another' : 'Suggest a picture'}
              </Button>
            </div>
            {!post && (
              <p className="text-xs text-subtle">Save the draft first to get a picture suggestion.</p>
            )}
            {b && (
              <p className="text-xs text-subtle" data-testid="cover-brief-budget">
                The writer's budget this month: {usd(b.spentMonthUsd)} of {usd(b.capUsd)}.
              </p>
            )}
          </div>
        )}
        {statusText && (
          <p
            role={isProblem ? 'alert' : 'status'}
            className={`text-sm ${isProblem ? 'font-medium text-danger' : 'text-muted'}`}
            data-testid="cover-brief-status"
          >
            {statusText}
          </p>
        )}
        {suggestion && (
          <div
            className="flex flex-col gap-2 rounded-card border border-line bg-surface p-3"
            data-testid="cover-brief-suggestion"
          >
            <BriefLines brief={suggestion} />
            <p className="text-xs text-subtle">
              New cover pictures are made from it. Choose one under Cover when they are ready.
            </p>
            <div className="flex flex-wrap gap-2">
              <Button
                variant="primary"
                size="lg"
                loading={save.isPending}
                onClick={() => void onSave()}
                data-testid="cover-brief-save"
              >
                Save to the article
              </Button>
              <Button
                size="lg"
                disabled={save.isPending}
                onClick={() => {
                  setSuggestion(null);
                  setProblem(null);
                }}
                data-testid="cover-brief-discard"
              >
                Discard
              </Button>
            </div>
          </div>
        )}
      </div>
    </Panel>
  );
}
