import { ART_DIRECTION_LIMITS, type ArtDirection, type CoverState } from '@aom/shared';
import { Check } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Badge, Button, Dialog, Select, TextArea, TextInput } from '../ui.tsx';

export type CoverBusy = 'choose' | 'regenerate' | 'stock' | null;

type BriefFields = { subject: string; visualMetaphor: string; mood: string; compositionNotes: string };

const STATUS_TEXT = (noun: 'cover' | 'thumbnail') => {
  const many = noun === 'cover' ? 'covers' : 'thumbnails';
  return {
    queued: `Waiting to start making new ${many}.`,
    generating: `Making new ${many}. This can take a few minutes.`,
    ready: `New ${many} are ready. Choose one to use it.`,
    failed: `We could not make new ${many} this time.`,
  } as const;
};

const fieldsOf = (b: ArtDirection | null): BriefFields => ({
  subject: b?.subject ?? '',
  visualMetaphor: b?.visualMetaphor ?? '',
  mood: b?.mood ?? '',
  compositionNotes: b?.compositionNotes ?? '',
});

/** The brief to send: only the filled fields, trimmed. */
const briefOf = (f: BriefFields): Record<string, string> =>
  Object.fromEntries(
    Object.entries(f)
      .map(([k, v]) => [k, v.trim()])
      .filter(([, v]) => v),
  );

export interface CoverCandidatesProps {
  noun: 'cover' | 'thumbnail';
  state: CoverState;
  /** Blog: the stock covers to pick from. Video: no options (one button for the plain thumbnail). */
  stock: { options: { value: string; label: string }[]; label: string };
  onChoose(assetKey: string): Promise<unknown> | undefined;
  onRegenerate(brief?: Record<string, string>): Promise<unknown> | undefined;
  onStock(key: string): Promise<unknown> | undefined;
  busy?: CoverBusy;
  /** Disables every action and shows the text (unsaved changes, a scheduled video). */
  lockedReason?: string | undefined;
  /** Blog only: the description of the image in use. */
  alt?: { value: string; onChange(v: string): void; error?: string | undefined; inputId?: string };
  /** A plain message of the last failed action (from the server). */
  error?: string | null;
}

/**
 * The picker of a generated cover (blog) or thumbnail (video): every picture with the one in use marked, "Use this one",
 * "Make new ..." with an optional brief, the status of the requests (announced), and the stock fallback.
 */
export function CoverCandidates({
  noun,
  state,
  stock,
  onChoose,
  onRegenerate,
  onStock,
  busy = null,
  lockedReason,
  alt,
  error,
}: CoverCandidatesProps) {
  const Noun = noun === 'cover' ? 'Cover' : 'Thumbnail';
  const many = noun === 'cover' ? 'covers' : 'thumbnails';
  const locked = !!lockedReason;
  const n = state.candidates.length;
  const inUseKey = state.inUse.kind === 'generated' ? state.inUse.assetKey : null;
  const stockInUse = state.inUse.kind === 'stock';
  const [stockKey, setStockKey] = useState(state.stockKey || stock.options[0]?.value || '');
  const [dialog, setDialog] = useState(false);
  const [fields, setFields] = useState<BriefFields>(fieldsOf(state.brief));
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const latest = state.requests[0];

  useEffect(() => {
    setStockKey(state.stockKey || stock.options[0]?.value || '');
  }, [state.stockKey, stock.options]);

  // after a choice, focus stays on the chosen picture (its button now reads "In use")
  useEffect(() => {
    if (focusKey && focusKey === inUseKey) {
      buttons.current.get(focusKey)?.focus();
      setFocusKey(null);
    }
  }, [focusKey, inUseKey]);

  const choose = async (key: string) => {
    if (locked || busy) return;
    await onChoose(key);
    setFocusKey(key);
  };

  const openDialog = () => {
    setFields(fieldsOf(state.brief));
    setDialogError(null);
    setDialog(true);
  };

  const submitBrief = async () => {
    const unchanged = JSON.stringify(briefOf(fields)) === JSON.stringify(briefOf(fieldsOf(state.brief)));
    const brief = unchanged ? undefined : briefOf(fields);
    if (
      brief &&
      Object.keys(brief).length &&
      (brief.subject ?? '').length < ART_DIRECTION_LIMITS.subjectMin
    ) {
      setDialogError(
        `Describe what the picture shows in at least ${ART_DIRECTION_LIMITS.subjectMin} characters.`,
      );
      return;
    }
    try {
      await onRegenerate(brief && Object.keys(brief).length ? brief : undefined);
      setDialog(false);
    } catch (e) {
      setDialogError(e instanceof Error ? e.message : 'Something went wrong. Try again.');
    }
  };

  const set = (k: keyof BriefFields) => (e: { target: { value: string } }) =>
    setFields((f) => ({ ...f, [k]: e.target.value }));

  return (
    <section aria-label={`${Noun} picture`} className="flex flex-col gap-3">
      {state.sharedWith && (
        <p className="text-sm text-muted">Pictures shared with the article “{state.sharedWith}”.</p>
      )}
      {locked && <p className="text-sm font-medium text-warning">{lockedReason}</p>}
      {n > 0 && (
        <ul aria-label={`Generated ${many}`} className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          {state.candidates.map((c, i) => {
            const inUse = c.assetKey === inUseKey;
            const label = `${Noun} option ${i + 1} of ${n}${inUse ? ', in use' : ''}`;
            return (
              <li
                key={c.assetKey}
                role="group"
                aria-label={label}
                className={`flex flex-col gap-2 rounded-control border p-2 ${inUse ? 'border-brand' : 'border-line'}`}
              >
                <img src={c.previewUrl} alt="" className="aspect-video w-full rounded object-cover" />
                {inUse ? (
                  <div className="flex items-center gap-2">
                    <Badge tone="success">
                      <Check aria-hidden="true" className="mr-1 inline size-3" />
                      In use
                    </Badge>
                    <Button
                      size="sm"
                      variant="secondary"
                      aria-pressed="true"
                      aria-disabled="true"
                      aria-label={`${Noun} option ${i + 1} of ${n} is in use`}
                      ref={(el) => {
                        if (el) buttons.current.set(c.assetKey, el);
                      }}
                      onClick={(e) => e.preventDefault()}
                    >
                      In use
                    </Button>
                  </div>
                ) : (
                  <Button
                    size="sm"
                    variant="secondary"
                    aria-pressed="false"
                    aria-label={`Use ${noun} option ${i + 1} of ${n}`}
                    disabled={locked || !!busy}
                    ref={(el) => {
                      if (el) buttons.current.set(c.assetKey, el);
                    }}
                    onClick={() => void choose(c.assetKey).catch(() => {})}
                  >
                    Use this one
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}

      <p role="status" aria-live="polite" className="text-sm text-muted">
        {latest ? STATUS_TEXT(noun)[latest.status] : ''}
      </p>
      {state.rerenderNeeded && (
        <p className="text-sm text-muted">
          The preview still shows the old thumbnail. Make a new preview to see the new one.
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm font-medium text-danger">
          {error}
        </p>
      )}

      <div className="flex flex-wrap gap-2">
        {latest?.status === 'failed' && (
          <Button
            size="sm"
            disabled={locked || !!busy || state.pending}
            onClick={() =>
              void Promise.resolve(
                onRegenerate(latest.brief ? briefOf(fieldsOf(latest.brief)) : undefined),
              ).catch(() => {})
            }
          >
            Try again
          </Button>
        )}
        <Button
          size="sm"
          variant="secondary"
          disabled={locked || !!busy || state.pending}
          onClick={openDialog}
        >
          Make new {many}
        </Button>
      </div>

      <div className="flex flex-wrap items-end gap-2">
        {stock.options.length > 0 && (
          <div className="min-w-48">
            <Select
              label={stock.label}
              value={stockKey}
              disabled={locked || !!busy}
              onChange={(e) => setStockKey(e.target.value)}
            >
              {stock.options.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </Select>
          </div>
        )}
        {stockInUse && (stock.options.length === 0 || stockKey === state.stockKey) ? (
          <Badge tone="success">
            <Check aria-hidden="true" className="mr-1 inline size-3" />
            In use: {stock.options.length ? 'stock cover' : 'plain thumbnail'}
          </Badge>
        ) : (
          <Button
            size="sm"
            variant="secondary"
            disabled={locked || !!busy}
            onClick={() => void Promise.resolve(onStock(stockKey)).catch(() => {})}
          >
            {noun === 'cover' ? 'Use a stock cover instead' : 'Use the plain thumbnail instead'}
          </Button>
        )}
      </div>

      {alt && (
        <TextInput
          id={alt.inputId}
          label="Cover description (alt text)"
          required
          value={alt.value}
          maxLength={200}
          error={alt.error}
          hint="Describe the picture for people who cannot see it."
          onChange={(e) => alt.onChange(e.target.value)}
        />
      )}

      <Dialog
        open={dialog}
        onOpenChange={setDialog}
        title={`Make new ${many}`}
        description="Pictures never contain text, logos or people. Leave the fields as they are to use the current description."
        footer={
          <>
            <Button variant="secondary" onClick={() => setDialog(false)}>
              Cancel
            </Button>
            <Button onClick={() => void submitBrief()} disabled={busy === 'regenerate'}>
              Make new {many}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-3">
          <TextInput
            label="What the picture shows"
            value={fields.subject}
            maxLength={ART_DIRECTION_LIMITS.subjectMax}
            hint={`${fields.subject.length}/${ART_DIRECTION_LIMITS.subjectMax}`}
            onChange={set('subject')}
          />
          <TextInput
            label="Visual idea (optional)"
            value={fields.visualMetaphor}
            maxLength={ART_DIRECTION_LIMITS.visualMetaphorMax}
            hint={`${fields.visualMetaphor.length}/${ART_DIRECTION_LIMITS.visualMetaphorMax}`}
            onChange={set('visualMetaphor')}
          />
          <TextInput
            label="Mood (optional)"
            value={fields.mood}
            maxLength={ART_DIRECTION_LIMITS.moodMax}
            hint={`${fields.mood.length}/${ART_DIRECTION_LIMITS.moodMax}`}
            onChange={set('mood')}
          />
          <TextArea
            label="Layout notes (optional)"
            value={fields.compositionNotes}
            maxLength={ART_DIRECTION_LIMITS.compositionNotesMax}
            hint={`${fields.compositionNotes.length}/${ART_DIRECTION_LIMITS.compositionNotesMax}`}
            onChange={set('compositionNotes')}
          />
          {dialogError && (
            <p role="alert" className="text-sm font-medium text-danger">
              {dialogError}
            </p>
          )}
        </div>
      </Dialog>
    </section>
  );
}

/** Whether a post has anything for the picker (pictures or requests); otherwise the page shows today's controls. */
export const hasCoverPicker = (s: CoverState | undefined): s is CoverState =>
  // a reply that does not match the schema is logged, not refused: anything else means "no picker"
  !!s &&
  Array.isArray(s.candidates) &&
  Array.isArray(s.requests) &&
  (s.candidates.length > 0 || s.requests.length > 0);
