import {
  FINDING_KINDS,
  FINDINGS_CAP_MAX,
  type FindingKind,
  KIND_LABEL,
  MODEL_CHOICES,
  PR_REVIEW_REPO_SETTINGS_DEFAULT,
  type ProjectRepoDto,
  type PrReviewRepoSettings,
  PrReviewRepoSettingsSchema,
  prReviewRepoSettingsProblem,
  REVIEWER_RUNTIME,
  reviewerEffortLevels,
  SCHEDULE_PRESETS,
} from '@aom/shared';
import { useState } from 'react';
import { useSetPrReviewRepoSettings } from '../api/queries/pr-reviews.ts';
import { Badge, Button, ErrorBox, Panel, Select, TextInput } from './ui.tsx';

type Repo = ProjectRepoDto;

/** The form's own state: text fields stay text until saved, so a half-typed value can be shown with its error. */
interface Draft {
  triggers: PrReviewRepoSettings['triggers'];
  scheduleCron: string;
  prMode: 'default' | 'any' | 'list';
  prList: string;
  mergeMode: 'default' | 'name';
  mergeName: string;
  posted: Record<FindingKind, boolean>;
  caps: Record<FindingKind, string>;
  model: string;
  effort: string;
}

function toDraft(s: PrReviewRepoSettings): Draft {
  const list = Array.isArray(s.pullRequestBranches) ? s.pullRequestBranches : null;
  return {
    triggers: { ...s.triggers },
    scheduleCron: s.scheduleCron ?? '',
    prMode: list ? 'list' : (s.pullRequestBranches as 'default' | 'any'),
    prList: list ? list.join(', ') : '',
    mergeMode: s.mergeBranch === 'default' ? 'default' : 'name',
    mergeName: s.mergeBranch === 'default' ? '' : s.mergeBranch,
    posted: Object.fromEntries(FINDING_KINDS.map((k) => [k, s.postedKinds.includes(k)])) as Draft['posted'],
    caps: Object.fromEntries(
      FINDING_KINDS.map((k) => [k, s.capPerKind[k] == null ? '' : String(s.capPerKind[k])]),
    ) as Draft['caps'],
    model: s.model ?? '',
    effort: s.effort ?? '',
  };
}

/** The value the form stands for (unchecked: the schema says what is wrong). */
export function fromDraft(d: Draft): unknown {
  const caps: Record<string, number | null> = {};
  for (const k of FINDING_KINDS) {
    const t = d.caps[k].trim();
    if (t !== '') caps[k] = Number(t);
  }
  return {
    triggers: d.triggers,
    scheduleCron: d.scheduleCron || null,
    pullRequestBranches:
      d.prMode === 'list'
        ? d.prList
            .split(',')
            .map((b) => b.trim())
            .filter(Boolean)
        : d.prMode,
    mergeBranch: d.mergeMode === 'default' ? 'default' : d.mergeName.trim(),
    postedKinds: FINDING_KINDS.filter((k) => d.posted[k]),
    capPerKind: caps,
    model: d.model || null,
    effort: d.effort || null,
  };
}

const TRIGGERS: Array<[keyof Draft['triggers'], string]> = [
  ['pullRequest', 'Pull request opened or updated'],
  ['merge', 'Merge into a branch'],
  ['schedule', 'On a schedule'],
  ['manual', 'By hand'],
];

/**
 * "Review settings per repository": triggers, branches, which finding kinds are posted and how many of each, and the
 * reviewer's model and effort. A repository without settings is reviewed as before. Only the project owner changes it.
 */
export function PrReviewRepoSettingsPanel({
  projectId,
  repos,
  canChange,
}: {
  projectId: string;
  repos: Repo[];
  canChange: boolean;
}) {
  const [repoId, setRepoId] = useState(repos[0]?.id ?? '');
  const repo = repos.find((r) => r.id === repoId) ?? repos[0];
  if (!repo) return null;
  return (
    <Panel>
      <h2 className="mb-3 text-lg font-semibold text-fg">Review settings per repository</h2>
      {repos.length > 1 && (
        <div className="mb-3 w-72">
          <Select
            label="Repository"
            value={repo.id}
            onChange={(e) => setRepoId(e.target.value)}
            data-testid="pr-review-repo-select"
          >
            {repos.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </Select>
        </div>
      )}
      <RepoForm key={repo.id} projectId={projectId} repo={repo} canChange={canChange} />
    </Panel>
  );
}

function RepoForm({ projectId, repo, canChange }: { projectId: string; repo: Repo; canChange: boolean }) {
  const set = useSetPrReviewRepoSettings(projectId);
  const stored = (repo.prReviewSettings ?? null) as PrReviewRepoSettings | null;
  const [draft, setDraft] = useState<Draft>(() => toDraft(stored ?? PR_REVIEW_REPO_SETTINGS_DEFAULT));
  const [problem, setProblem] = useState<string | null>(null);
  const patch = (p: Partial<Draft>) => {
    setProblem(null);
    setDraft((d) => ({ ...d, ...p }));
  };
  const models = MODEL_CHOICES[REVIEWER_RUNTIME] ?? [];
  const levels = reviewerEffortLevels(draft.model || null);
  const off = !canChange;

  const save = () => {
    const parsed = PrReviewRepoSettingsSchema.safeParse(fromDraft(draft));
    if (!parsed.success) {
      setProblem(prReviewRepoSettingsProblem(parsed.error));
      return;
    }
    set.mutate({ repoId: repo.id, settings: parsed.data });
  };

  return (
    <form
      aria-label="Review settings per repository"
      noValidate
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (canChange) save();
      }}
    >
      {stored === null && (
        <p className="text-sm text-muted" data-testid="pr-review-repo-unset">
          Not set: this repository is reviewed as before.
        </p>
      )}
      <fieldset>
        <legend className="mb-1 text-sm font-semibold text-fg">Triggers</legend>
        <div className="flex flex-wrap gap-4">
          {TRIGGERS.map(([key, label]) => (
            <label key={key} className="flex items-center gap-2 text-sm text-fg">
              <input
                type="checkbox"
                checked={draft.triggers[key]}
                disabled={off}
                onChange={(e) => patch({ triggers: { ...draft.triggers, [key]: e.target.checked } })}
                data-testid={`pr-review-trigger-${key}`}
              />
              {label}
            </label>
          ))}
        </div>
        {draft.triggers.schedule && (
          <div className="mt-2 w-64">
            <Select
              label="Schedule"
              value={draft.scheduleCron}
              disabled={off}
              onChange={(e) => patch({ scheduleCron: e.target.value })}
              data-testid="pr-review-schedule"
            >
              <option value="">Choose a schedule</option>
              {SCHEDULE_PRESETS.map((p) => (
                <option key={p.id} value={p.cron}>
                  {p.label}
                </option>
              ))}
            </Select>
          </div>
        )}
      </fieldset>
      <fieldset>
        <legend className="mb-1 text-sm font-semibold text-fg">Branches</legend>
        <div className="flex flex-wrap items-end gap-4">
          <div className="w-56">
            <Select
              label="Pull requests into"
              value={draft.prMode}
              disabled={off}
              onChange={(e) => patch({ prMode: e.target.value as Draft['prMode'] })}
              data-testid="pr-review-pr-branches"
            >
              <option value="default">The main branch</option>
              <option value="any">Any branch</option>
              <option value="list">These branches</option>
            </Select>
          </div>
          {draft.prMode === 'list' && (
            <div className="w-72">
              <TextInput
                label="Branch names, comma separated"
                value={draft.prList}
                disabled={off}
                autoCapitalize="off"
                spellCheck={false}
                onChange={(e) => patch({ prList: e.target.value })}
                data-testid="pr-review-pr-branch-list"
              />
            </div>
          )}
          <div className="w-56">
            <Select
              label="Review merges into"
              value={draft.mergeMode}
              disabled={off}
              onChange={(e) => patch({ mergeMode: e.target.value as Draft['mergeMode'] })}
              data-testid="pr-review-merge-branch"
            >
              <option value="default">The main branch</option>
              <option value="name">A named branch</option>
            </Select>
          </div>
          {draft.mergeMode === 'name' && (
            <div className="w-56">
              <TextInput
                label="Branch name"
                value={draft.mergeName}
                disabled={off}
                autoCapitalize="off"
                spellCheck={false}
                onChange={(e) => patch({ mergeName: e.target.value })}
                data-testid="pr-review-merge-branch-name"
              />
            </div>
          )}
        </div>
      </fieldset>
      <fieldset>
        <legend className="mb-1 text-sm font-semibold text-fg">Finding kinds</legend>
        <p className="mb-2 text-sm text-muted">
          Empty uses the default (defects: 1 per 100 changed lines, other kinds: 2). A review never posts more
          than 1 finding per 100 changed lines of one kind, up to {FINDINGS_CAP_MAX}.
        </p>
        <div className="space-y-2">
          {FINDING_KINDS.map((k) => (
            <div key={k} className="flex items-end gap-4">
              <label className="flex w-32 items-center gap-2 pb-2 text-sm text-fg">
                <input
                  type="checkbox"
                  checked={draft.posted[k]}
                  disabled={off}
                  onChange={(e) => patch({ posted: { ...draft.posted, [k]: e.target.checked } })}
                  data-testid={`pr-review-kind-${k}`}
                />
                Post {KIND_LABEL[k]}
              </label>
              <div className="w-28">
                <TextInput
                  label={`${KIND_LABEL[k]} cap`}
                  type="number"
                  inputMode="numeric"
                  min={0}
                  max={FINDINGS_CAP_MAX}
                  placeholder="Default"
                  value={draft.caps[k]}
                  disabled={off || !draft.posted[k]}
                  onChange={(e) => patch({ caps: { ...draft.caps, [k]: e.target.value } })}
                  data-testid={`pr-review-cap-${k}`}
                />
              </div>
            </div>
          ))}
        </div>
      </fieldset>
      <fieldset className="flex flex-wrap items-end gap-4">
        <legend className="mb-1 text-sm font-semibold text-fg">Reviewer</legend>
        <div className="w-48">
          <Select
            label="Model"
            value={draft.model}
            disabled={off}
            onChange={(e) => {
              const model = e.target.value;
              const ok = reviewerEffortLevels(model || null).includes(draft.effort);
              patch({ model, effort: ok ? draft.effort : '' });
            }}
            data-testid="pr-review-model"
          >
            <option value="">Default (Sonnet)</option>
            {models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
          </Select>
        </div>
        {levels.length > 0 && (
          <div className="w-48">
            <Select
              label="Effort"
              value={draft.effort}
              disabled={off}
              onChange={(e) => patch({ effort: e.target.value })}
              data-testid="pr-review-effort"
            >
              <option value="">Model default</option>
              {levels.map((l) => (
                <option key={l} value={l}>
                  {l}
                </option>
              ))}
            </Select>
          </div>
        )}
      </fieldset>
      {problem && (
        <p className="text-sm text-danger" role="alert" data-testid="pr-review-repo-problem">
          {problem}
        </p>
      )}
      {canChange ? (
        <div className="flex gap-2">
          <Button type="submit" variant="primary" disabled={set.isPending} data-testid="pr-review-repo-save">
            Save
          </Button>
          {stored !== null && (
            <Button
              type="button"
              disabled={set.isPending}
              onClick={() =>
                set.mutate(
                  { repoId: repo.id, settings: null },
                  { onSuccess: () => setDraft(toDraft(PR_REVIEW_REPO_SETTINGS_DEFAULT)) },
                )
              }
              data-testid="pr-review-repo-reset"
            >
              Reset
            </Button>
          )}
          {stored !== null && <Badge tone="brand">Custom settings</Badge>}
        </div>
      ) : (
        <p className="text-sm text-muted">Only the project owner can change this.</p>
      )}
      <ErrorBox error={set.error} />
    </form>
  );
}
