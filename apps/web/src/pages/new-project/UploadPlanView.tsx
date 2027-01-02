import {
  PLAN_AGE_BANDS,
  type PlanAgeBand,
  type PlanDraftDto,
  type PlanRepository,
  type ProjectPlan,
  planCrewPreset,
  repoSlug,
} from '@aom/shared';
import { useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { useEditPlan, useStartFromPlan } from '../../api/queries/project-plan.ts';
import { Button, TextInput } from '../../components/ui.tsx';
import { DiscardButton } from './NewProject.tsx';
import { uploadErrorText } from './UploadStart.tsx';
import {
  U_AGE_HINT,
  U_AGE_TITLE,
  U_AGES,
  U_BUILT_WITH,
  U_KEPT_GITHUB,
  U_KEPT_GITHUB_LINE,
  U_KEPT_HERE,
  U_KEPT_HERE_LINE,
  U_KEPT_TITLE,
  U_LATER_GAMES,
  U_YOUR_GAME,
} from './upload-words.ts';
import * as W from './words.ts';

/**
 * The plan of a game from an upload (S3 → S4): Ada's name, key, team and first cards, plus where the game is kept (on
 * this computer by default, or in a private GitHub) and the age it is made for. No stack, tools or code words.
 */
export function UploadPlanView({ draft }: { draft: PlanDraftDto }) {
  const plan = draft.plan as ProjectPlan;
  const upload = plan.upload;
  const computer =
    draft.computers.find((c) => c.id === plan.runsOn.workstationId)?.name ??
    draft.computer?.name ??
    W.W_THIS_COMPUTER;
  const edit = useEditPlan();
  const start = useStartFromPlan();
  const navigate = useNavigate();
  const [name, setName] = useState(plan.name);
  const [key, setKey] = useState(plan.key);
  const starting = useRef(false);
  const src = draft.source.kind === 'upload' ? draft.source : null;

  const save = (next: ProjectPlan) => edit.mutate({ version: draft.version, plan: next });
  const keep = (kind: 'local' | 'new') => {
    const repository: PlanRepository =
      kind === 'local'
        ? { kind: 'local', name: repoSlug(plan.name) }
        : { kind: 'new', owner: draft.repoOwner, name: repoSlug(plan.name) };
    save({ ...plan, repository });
  };
  const setAge = (ageBand: PlanAgeBand) => upload && save({ ...plan, upload: { ...upload, ageBand } });
  const saveNames = () => {
    const k = key.trim().toUpperCase();
    if (name.trim() === plan.name && k === plan.key) return;
    const repository =
      plan.repository.kind === 'local' || plan.repository.kind === 'new'
        ? { ...plan.repository, name: repoSlug(name.trim() || plan.name) }
        : plan.repository;
    save({ ...plan, name: name.trim() || plan.name, key: k, repository });
  };
  const onStart = async () => {
    if (starting.current) return;
    starting.current = true;
    try {
      const { jobId } = await start.mutateAsync({ version: draft.version });
      navigate(`/new/${jobId}`);
    } catch {
      starting.current = false;
    }
  };
  const crew = planCrewPreset(plan.crew.preset);
  const message = uploadErrorText(start.error ?? edit.error);
  const kept = plan.repository.kind === 'new' ? 'new' : 'local';

  return (
    <section className="flex flex-col gap-4" data-testid="upload-plan">
      <h1 className="text-2xl font-semibold text-fg" data-testid="plan-heading">
        {W.W_PLAN_FOR(plan.name)}
      </h1>

      <div className="flex flex-col gap-2 rounded-card border border-line p-4" data-testid="upload-plan-game">
        <h2 className="font-semibold text-fg">{U_YOUR_GAME}</h2>
        <TextInput
          label={W.W_NAME}
          value={name}
          maxLength={120}
          onChange={(e) => setName(e.target.value)}
          onBlur={saveNames}
          data-testid="plan-name"
        />
        <TextInput
          label={W.W_KEY}
          value={key}
          maxLength={10}
          onChange={(e) => setKey(e.target.value.toUpperCase())}
          onBlur={saveNames}
          data-testid="plan-key"
        />
        <p className="text-sm text-muted">{U_BUILT_WITH}</p>
        {src?.shape === 'per_game' && src.game !== null && (
          <p className="text-sm text-muted" data-testid="upload-plan-game-of">
            {U_LATER_GAMES(src.game + 1, Math.max(src.game + 2, 2), plan.name)}
          </p>
        )}
      </div>

      <fieldset
        className="flex flex-col gap-2 rounded-card border border-line p-4"
        data-testid="upload-plan-kept"
      >
        <legend className="px-1 font-semibold text-fg">{U_KEPT_TITLE}</legend>
        {(
          [
            ['local', U_KEPT_HERE(computer), U_KEPT_HERE_LINE],
            ['new', U_KEPT_GITHUB, U_KEPT_GITHUB_LINE],
          ] as const
        ).map(([value, title, line]) => (
          <label key={value} className="flex items-start gap-2">
            <input
              type="radio"
              name="upload-kept"
              checked={kept === value}
              disabled={edit.isPending}
              onChange={() => keep(value)}
              data-testid={`upload-kept-${value}`}
              className="mt-1"
            />
            <span className="flex flex-col">
              <span className="text-fg">{title}</span>
              <span className="text-sm text-muted">{line}</span>
            </span>
          </label>
        ))}
      </fieldset>

      <fieldset
        className="flex flex-col gap-2 rounded-card border border-line p-4"
        data-testid="upload-plan-age"
      >
        <legend className="px-1 font-semibold text-fg">{U_AGE_TITLE}</legend>
        <p className="text-sm text-muted">{U_AGE_HINT}</p>
        <div className="flex flex-wrap gap-3">
          {PLAN_AGE_BANDS.map((b) => (
            <label key={b} className="flex items-center gap-2">
              <input
                type="radio"
                name="upload-age"
                checked={upload?.ageBand === b}
                disabled={edit.isPending}
                onChange={() => setAge(b)}
                data-testid={`upload-age-${b}`}
              />
              <span className="text-fg">{U_AGES[b]}</span>
            </label>
          ))}
        </div>
      </fieldset>

      <div className="flex flex-col gap-1 rounded-card border border-line p-4">
        <h2 className="font-semibold text-fg">{W.W_TEAM}</h2>
        <p className="text-sm text-muted">{crew?.name ?? plan.crew.preset}</p>
      </div>

      <div
        className="flex flex-col gap-1 rounded-card border border-line p-4"
        data-testid="upload-plan-cards"
      >
        <h2 className="font-semibold text-fg">{W.W_FIRST_CARDS}</h2>
        <ul className="list-disc pl-5 text-fg">
          {plan.firstCards.map((c) => (
            <li key={c.title}>{c.title}</li>
          ))}
        </ul>
      </div>

      {message && (
        <p role="alert" className="text-danger" data-testid="upload-plan-error">
          {message}
        </p>
      )}
      <div className="flex flex-col gap-2 sm:flex-row sm:justify-end">
        <DiscardButton />
        <Button
          variant="primary"
          size="lg"
          disabled={!upload?.ageBand || edit.isPending || start.isPending}
          onClick={() => void onStart()}
          data-testid="plan-start"
        >
          {W.W_START}
        </Button>
      </div>
    </section>
  );
}
