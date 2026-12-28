import {
  GITHUB_LIMIT_LABELS,
  GITHUB_LIMIT_MODES,
  type GitHubAccessFacts,
  type GitHubAccessPayload,
  type GitHubLimitMode,
} from '@aom/shared';
import { useEffect, useRef, useState } from 'react';
import {
  useGitHubAccessStatus,
  useGitReportWait,
  useRepoPicker,
  useSetGitHubAccess,
} from '../../api/queries/forges.ts';
import { useWorkstations } from '../../api/queries/workstations.ts';
import { WAIT_WORDS } from '../health/words.ts';
import { WaitStatus } from '../ui/WaitStatus.tsx';
import { Button, ErrorBox } from '../ui.tsx';
import { GITHUB_ACCESS_WORDS as G } from './words.ts';

const LIMIT_LINES: Record<GitHubLimitMode, string> = {
  created: 'Safest start. Your existing code is untouched.',
  chosen: 'Pick from your repositories next.',
  all: 'Includes ones you create later.',
};

/**
 * Where the team may work on GitHub (fr-17, s-06): the three limits, the repositories to choose, and where new
 * repositories are created. Kept on the computer; GitHub does not enforce it.
 */
export function GitHubAccessCard({
  workstationId,
  host,
  access,
  onSkip,
  onSaved,
  onAnswered,
  workstationName,
}: {
  workstationId: string;
  host: string;
  access: GitHubAccessFacts;
  /** Shows "Skip for now" next to Finish (after a sign-in). Sends nothing: the safe default stays, unconfirmed. */
  onSkip?: () => void;
  /** Called after Finish was accepted (the request went to the computer). */
  onSaved?: () => void;
  /** Called once the computer reported the access that was sent. */
  onAnswered?: () => void;
  /** The computer's name, for "Saved on …" and "… has not answered yet". */
  workstationName?: string;
}) {
  const set = useSetGitHubAccess();
  const picker = useRepoPicker(workstationId, 'github');
  const [mode, setMode] = useState<GitHubLimitMode>(access.limit.mode);
  const [chosen, setChosen] = useState<string[]>(access.limit.repos);
  const [owner, setOwner] = useState(access.defaultOwner ?? access.owners[0] ?? '');
  const repos = picker.result?.repos ?? [];
  const stamp = useWorkstations().data?.find((x) => x.id === workstationId)?.git?.checkedAt;
  // The command of the last Finish: a refusal or an expiry ends the wait with its reason. Without an id (an older
  // server) or when its status cannot be read, the wait ends only on the next report, as before.
  const [cmdId, setCmdId] = useState<string | null>(null);
  const status = useGitHubAccessStatus(workstationId, cmdId).data;
  const refused = cmdId && status?.state === 'refused' ? (status.reason ?? 'other') : null;
  const expired = !!cmdId && status?.state === 'expired';
  const wait = useGitReportWait(stamp, refused !== null || expired);
  const sentRef = useRef<GitHubAccessPayload['limit'] & { owner?: string }>(null);
  const computer = workstationName ?? 'the computer';
  const sent = sentRef.current;
  const taken =
    !sent ||
    (access.limit.mode === sent.mode &&
      [...access.limit.repos].sort().join('\n') === [...sent.repos].sort().join('\n') &&
      (sent.owner === undefined || access.defaultOwner === sent.owner));
  const problem =
    wait.phase !== 'answered'
      ? null
      : refused
        ? G.accessRefused(computer, refused)
        : expired || !taken
          ? WAIT_WORDS.notTaken(computer)
          : null;
  const answeredOk = wait.phase === 'answered' && !problem;
  const onAnsweredRef = useRef(onAnswered);
  onAnsweredRef.current = onAnswered;
  useEffect(() => {
    if (answeredOk) onAnsweredRef.current?.();
  }, [answeredOk]);

  const finish = () => {
    const limit = { mode, repos: mode === 'chosen' ? chosen : [] };
    sentRef.current = { ...limit, ...(owner ? { owner } : {}) };
    setCmdId(null);
    wait.start();
    set.mutate(
      { workstationId, host, limit, ...(owner ? { defaultOwner: owner } : {}) },
      {
        onSuccess: (r) => {
          setCmdId(r?.commandId ?? null);
          onSaved?.();
        },
        onError: wait.cancel,
      },
    );
  };

  const toggle = (name: string) =>
    setChosen((list) => (list.includes(name) ? list.filter((x) => x !== name) : [...list, name]));

  return (
    <div
      id={`github-access-${workstationId}`}
      className="mt-3 flex flex-col gap-3 border-t border-line pt-3"
      data-testid="github-access"
    >
      <fieldset>
        <legend className="font-medium text-fg">Where may the team work?</legend>
        <p className="mb-2 text-xs text-muted">
          Your GitHub sign-in can reach all your repositories. This sets which ones Guildwise lets the team
          touch. You can change it any time.
        </p>
        {GITHUB_LIMIT_MODES.map((m) => (
          <label key={m} className="flex items-start gap-2 py-1">
            <input
              type="radio"
              name={`github-limit-${workstationId}`}
              checked={mode === m}
              onChange={() => {
                setMode(m);
                if (m === 'chosen' && !picker.result) picker.ask(undefined);
              }}
              data-testid={`github-limit-${m}`}
            />
            <span>
              <span className="text-fg">{GITHUB_LIMIT_LABELS[m]}</span>
              {m === 'created' && <span className="ml-2 text-xs text-subtle">Recommended</span>}
              <span className="block text-xs text-muted">{LIMIT_LINES[m]}</span>
            </span>
          </label>
        ))}
        {mode === 'chosen' && (
          <div className="ml-6 mt-1 max-h-48 overflow-auto" data-testid="github-limit-picker">
            <WaitStatus
              phase={picker.phase === 'answered' ? 'idle' : picker.phase}
              label={WAIT_WORDS.asking('GitHub')}
              {...(workstationName ? { computer: workstationName } : {})}
              onTryAgain={picker.retry}
              className="text-xs"
              data-testid="github-picker-status"
            />
            {picker.result?.error && <p className="text-xs text-danger">{picker.result.error}</p>}
            {[...new Set([...chosen, ...repos.map((r) => r.fullName)])].map((name) => (
              <label key={name} className="flex items-center gap-2 py-0.5 text-xs">
                <input type="checkbox" checked={chosen.includes(name)} onChange={() => toggle(name)} />
                <span className="font-mono">{name}</span>
              </label>
            ))}
          </div>
        )}
      </fieldset>
      {access.owners.length > 0 && (
        <label className="flex flex-col gap-1 text-sm">
          <span className="font-medium text-fg">Create new repositories in</span>
          <select
            className="w-64 rounded-control border border-line bg-surface px-2 py-1"
            value={owner}
            onChange={(e) => setOwner(e.target.value)}
            data-testid="github-default-owner"
          >
            {access.owners.map((o, i) => (
              <option key={o} value={o}>
                {o} {i === 0 ? '(personal)' : '(organization)'}
              </option>
            ))}
          </select>
          <span className="text-xs text-subtle">
            Some organizations ask an owner to approve GitHub’s sign-in tool once.
          </span>
        </label>
      )}
      {access.commitAs && (
        <p className="text-sm" data-testid="github-commit-as">
          <span className="font-medium text-fg">Commits appear as</span> {access.commitAs.name} &lt;
          {access.commitAs.email}&gt;
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          disabled={wait.phase === 'waiting'}
          data-testid="github-access-save"
          onClick={finish}
        >
          Finish
        </Button>
        {onSkip && (
          <Button size="sm" variant="ghost" data-testid="github-access-skip" onClick={onSkip}>
            {G.skip}
          </Button>
        )}
        <WaitStatus
          phase={wait.phase}
          label={WAIT_WORDS.saving}
          {...(workstationName ? { computer: workstationName } : {})}
          answered={WAIT_WORDS.savedOn(computer)}
          problem={problem}
          onTryAgain={finish}
          data-testid="github-access-status"
        />
      </div>
      <ErrorBox error={set.error} />
    </div>
  );
}
