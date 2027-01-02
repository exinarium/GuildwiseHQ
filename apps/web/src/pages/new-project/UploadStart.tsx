import type { GameUploadSummary, PlanDraftDto } from '@aom/shared';
import { useState } from 'react';
import { ApiError } from '../../api/client.ts';
import { Button, TextArea } from '../../components/ui.tsx';
import { useSendPlanSource } from './NewProject.tsx';
import {
  U_DRAFT,
  U_ERRORS,
  U_LATER_GAMES,
  U_NO_PAGE,
  U_ONE_APP,
  U_ONE_APP_LINE,
  U_PER_GAME,
  U_PER_GAME_LINE,
  U_SHAPE_LEGEND,
  U_START_TITLE,
  U_TEXT_LABEL,
} from './upload-words.ts';

type Shape = 'one_app' | 'per_game';

/** The refusal in plain words: this flow's own codes, else the server's sentence. */
export function uploadErrorText(error: unknown): string | null {
  if (!error) return null;
  if (error instanceof ApiError) return U_ERRORS[error.code] ?? error.message;
  return error instanceof Error ? error.message : String(error);
}

/**
 * S3, the last block: the several-games choice (only with 2 games or more; nothing is sent before a choice), the
 * person's own sentence and "Draft the plan". Nothing is created until Start on the plan.
 */
export function UploadStart({
  uploadId,
  summary,
  draft,
  onDrafted,
}: {
  uploadId: string;
  summary: GameUploadSummary;
  draft: PlanDraftDto | null | undefined;
  onDrafted: () => void;
}) {
  const n = summary.games.length;
  const [shape, setShape] = useState<Shape | null>(n > 1 ? null : 'one_app');
  const [text, setText] = useState('');
  const { send, busy, error } = useSendPlanSource(draft, onDrafted);
  if (n === 0)
    return (
      <div className="rounded-card border border-line p-4" data-testid="upload-start">
        <p className="text-fg" data-testid="upload-no-page">
          {U_NO_PAGE}
        </p>
      </div>
    );
  const first = summary.games[0];
  const message = uploadErrorText(error);
  return (
    <form
      className="flex flex-col gap-3 rounded-card border border-line p-4"
      data-testid="upload-start"
      onSubmit={(e) => {
        e.preventDefault();
        if (!shape) return;
        const t = text.trim();
        void send({
          kind: 'upload',
          uploadId,
          shape,
          game: shape === 'per_game' ? 0 : null,
          ...(t ? { text: t } : {}),
        });
      }}
    >
      <h2 className="font-semibold text-fg">{U_START_TITLE}</h2>
      {n > 1 && (
        <fieldset className="flex flex-col gap-2" data-testid="upload-shape">
          <legend className="mb-1 text-fg">{U_SHAPE_LEGEND}</legend>
          {(
            [
              ['per_game', U_PER_GAME(n), U_PER_GAME_LINE],
              ['one_app', U_ONE_APP, U_ONE_APP_LINE(n)],
            ] as const
          ).map(([value, title, line]) => (
            <label key={value} className="flex items-start gap-2 rounded border border-line p-3">
              <input
                type="radio"
                name="upload-shape"
                value={value}
                checked={shape === value}
                onChange={() => setShape(value)}
                data-testid={`upload-shape-${value}`}
                className="mt-1"
              />
              <span className="flex flex-col">
                <span className="text-fg">{title}</span>
                <span className="text-sm text-muted">{line}</span>
              </span>
            </label>
          ))}
          {shape === 'per_game' && first && (
            <p className="text-sm text-muted" data-testid="upload-per-game-note">
              {U_LATER_GAMES(1, n, first.title ?? first.page)}
            </p>
          )}
        </fieldset>
      )}
      <TextArea
        label={U_TEXT_LABEL}
        value={text}
        maxLength={500}
        onChange={(e) => setText(e.target.value)}
        data-testid="upload-text"
      />
      {message && (
        <p className="text-danger" role="alert" data-testid="upload-error">
          {message}
        </p>
      )}
      <div>
        <Button type="submit" variant="primary" disabled={busy || !shape} data-testid="upload-draft">
          {U_DRAFT}
        </Button>
      </div>
    </form>
  );
}
