import type { GitConnection, WorkstationDto } from '@aom/shared';
import { useEffect, useState } from 'react';
import { useRecheckGit } from '../../api/queries/forges.ts';
import {
  computerWaitKey,
  integrationErrorMessage,
  isRequestTerminal,
  useBeginIntegrationSession,
  useCancelIntegrationSession,
  useIntegrationRequest,
  useRemoveIntegration,
} from '../../api/queries/integrations.ts';
import { githubAccessUnconfirmed } from '../../lib/integrations.ts';
import { copyText, newId } from '../../lib/secure.ts';
import { useAnswerWait, useWaitTimeout } from '../../lib/useAnswerWait.ts';
import { WAIT_WORDS } from '../health/words.ts';
import { WaitStatus } from '../ui/WaitStatus.tsx';
import { Badge, Button, ErrorBox, useToast } from '../ui.tsx';
import { GitHubAccessCard } from './GitHubAccessCard.tsx';
import { GitHubConfirmLine } from './GitHubConfirmLine.tsx';
import { GITHUB_ACCESS_WORDS as G } from './words.ts';

export type GitHubFailure = 'expired' | 'denied' | 'cancelled' | 'gh_missing' | 'network' | 'other';

/** Which drawn failure a finished sign-in is, from the session state and the words the runner sent. */
export function githubFailureOf(state: string, error: string | null | undefined): GitHubFailure {
  const e = error ?? '';
  if (state === 'cancelled') return 'cancelled';
  if (state === 'expired' || /ran out before it was approved/.test(e)) return 'expired';
  if (/was not authorized/.test(e)) return 'denied';
  if (/sign-in tool is not on/.test(e)) return 'gh_missing';
  if (/could not reach GitHub/.test(e)) return 'network';
  return 'other';
}

/** The failed states' words (one title, one line, one retry button). */
export function githubFailureWords(
  f: GitHubFailure,
  computer: string,
): { title: string; line: string; button: string } {
  switch (f) {
    case 'expired':
      return {
        title: 'The code ran out before it was approved.',
        line: 'Codes last a few minutes. Get a new one and approve it on GitHub.',
        button: 'Get a new code',
      };
    case 'denied':
      return {
        title: 'GitHub was not authorized.',
        line: 'Nothing was connected. If that was a mistake, try again and choose Authorize.',
        button: 'Try again',
      };
    case 'cancelled':
      return {
        title: 'Connecting GitHub was cancelled.',
        line: 'Nothing was connected.',
        button: 'Connect GitHub',
      };
    case 'gh_missing':
      return {
        title: `GitHub's sign-in tool is not on ${computer} yet.`,
        line: 'Guildwise installs it for you. If this keeps failing, the download was blocked.',
        button: 'Install it and try again',
      };
    case 'network':
      return {
        title: `${computer} could not reach GitHub.`,
        line: 'Check that it is online, then try again.',
        button: 'Try again',
      };
    default:
      return {
        title: 'The GitHub sign-in did not finish.',
        line: 'Nothing was connected.',
        button: 'Try again',
      };
  }
}

/** GitHub's device page with the code filled in where GitHub accepts it (the code is copied either way). */
export function deviceUrl(url: string | undefined, code: string | undefined): string {
  let base = 'https://github.com/login/device';
  try {
    const u = new URL(url ?? base);
    if (u.protocol === 'https:') base = `${u.origin}${u.pathname}`;
  } catch {
    // keep github.com's device page
  }
  return code ? `${base}?user_code=${encodeURIComponent(code)}` : base;
}

const WAITING = new Set(['pending', 'starting', 'awaiting_user', 'awaiting_code', 'completing']);

/**
 * Connect GitHub with the computer's own sign-in tool (fr-15 to fr-18): not connected, approve on GitHub (the code,
 * Copy, Open GitHub, Cancel), connected, and the failed states, each with a retry. Only the code and the state pass
 * through this page; the GitHub access stays on the computer.
 */
export function GitHubConnect({
  w,
  c,
  focusAccess = false,
}: {
  w: Pick<WorkstationDto, 'id' | 'name' | 'connected'>;
  c?: GitConnection;
  /** Scroll the access questions into view once they show (a link to this computer's GitHub questions). */
  focusAccess?: boolean;
}) {
  const toast = useToast();
  const begin = useBeginIntegrationSession(w.id);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const req = useIntegrationRequest(w.id, sessionId);
  const cancel = useCancelIntegrationSession(w.id, sessionId ?? '');
  const remove = useRemoveIntegration(w.id);
  const recheck = useRecheckGit();
  const [error, setError] = useState<string | null>(null);
  // the two questions are on screen (after a sign-in, and in Manage); Skip hides them, the line brings them back
  const [asking, setAsking] = useState(true);
  // Finish was accepted: the line goes away now, the computer's next report confirms it
  const [saved, setSaved] = useState(false);
  const host = c?.host ?? 'github.com';

  const state = sessionId ? (req.data?.state ?? 'starting') : null;
  const done = state === 'done' || state === 'connected';
  // the computer reports the new connection: refresh the workstation so the card turns connected without a reload
  // biome-ignore lint/correctness/useExhaustiveDependencies: ask once when the sign-in finishes
  useEffect(() => {
    if (done) recheck.mutate(w.id);
  }, [done, w.id]);

  const start = async () => {
    setError(null);
    setAsking(true);
    try {
      const r = await begin.mutateAsync({ kind: 'github', instance: host, method: 'device' });
      setSessionId(r.id);
    } catch (e) {
      setError(integrationErrorMessage(e));
    }
  };

  const connected = done || (!state && c?.state === 'connected');
  const accessShown = connected && !!c?.access && asking;
  const [focused, setFocused] = useState(false);
  useEffect(() => {
    if (!focusAccess || focused || !accessShown) return;
    setFocused(true);
    document.getElementById(`github-access-${w.id}`)?.scrollIntoView?.({ block: 'center' });
  }, [focusAccess, focused, accessShown, w.id]);
  const waiting = !!state && WAITING.has(state);
  const failed = !!state && !waiting && !done;

  // the access facts after a sign-in: a wait that starts by itself
  const [accessRetry, setAccessRetry] = useState(0);
  const accessLate = useWaitTimeout(done && !c?.access ? `access:${w.id}:${accessRetry}` : null);
  // the sign-in itself: the time-out only while the computer must act
  const signInLate = useWaitTimeout(computerWaitKey(sessionId, state));
  const tryAgainSignIn = async () => {
    try {
      await cancel.mutateAsync();
    } catch {
      // the session may have ended already; begin a new one either way
    }
    await start();
  };
  // Disconnect: the remove request this click owns
  const [removeId, setRemoveId] = useState<string | null>(null);
  const removeReq = useIntegrationRequest(w.id, removeId);
  const removeState = removeReq.data?.state;
  const removeWait = useAnswerWait({ done: !!removeId && isRequestTerminal(removeState) });
  const removeEnded = removeWait.phase === 'answered';
  // biome-ignore lint/correctness/useExhaustiveDependencies: ask once when the removal ends
  useEffect(() => {
    if (removeEnded) recheck.mutate(w.id);
  }, [removeEnded, w.id]);
  const disconnect = () => {
    setRemoveId(null);
    removeWait.start();
    remove.mutate(
      { requestId: newId(), kind: 'github', instance: host },
      {
        onSuccess: (r) => {
          setSessionId(null);
          setRemoveId(r.id);
        },
        onError: removeWait.cancel,
      },
    );
  };
  const removeFailed = removeEnded && (removeState === 'failed' || removeState === 'expired');

  if (connected) {
    const account = req.data?.status?.account ?? c?.account;
    const unconfirmed = githubAccessUnconfirmed(c) && !saved;
    return (
      <div
        className="mt-2 rounded-control border border-line bg-sunken p-3 text-sm"
        data-testid="github-connected"
      >
        <div className="flex items-center gap-2">
          <p className="font-medium text-fg">GitHub is connected</p>
          <Badge tone="green">Connected</Badge>
        </div>
        <p className="mt-1 text-muted">
          No keys were made and nothing was pasted. Access is stored on {w.name} only, and you can switch it
          off here or on GitHub.
        </p>
        {account && (
          <p className="mt-1" data-testid="github-account">
            GitHub · {account}
          </p>
        )}
        <p className="mt-1 text-xs text-subtle">
          Signed in on {w.name} with GitHub's own sign-in tool. Keys: None.
        </p>
        {done && !c?.access && asking && (
          <div className="mt-3 flex flex-wrap items-center gap-2" data-testid="github-access-waiting">
            <p className="text-muted">
              <WaitStatus
                phase={accessLate ? 'no_answer' : 'waiting'}
                label={G.waiting(w.name)}
                computer={w.name}
                onTryAgain={() => {
                  setAccessRetry((n) => n + 1);
                  recheck.mutate(w.id);
                }}
              />
            </p>
            <Button
              size="sm"
              variant="ghost"
              data-testid="github-access-skip"
              onClick={() => setAsking(false)}
            >
              {G.skip}
            </Button>
          </div>
        )}
        {unconfirmed && (
          <div className="mt-2">
            <GitHubConfirmLine
              hint
              onClick={() => {
                if (!asking) setAsking(true);
                else document.getElementById(`github-access-${w.id}`)?.scrollIntoView?.({ block: 'center' });
              }}
            />
          </div>
        )}
        {c?.access && asking && (
          <GitHubAccessCard
            key={c.account ?? ''}
            workstationId={w.id}
            host={host}
            access={c.access}
            workstationName={w.name}
            {...(done ? { onSkip: () => setAsking(false) } : {})}
            onSaved={() => setSaved(true)}
          />
        )}
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="secondary"
            disabled={!w.connected || removeWait.phase === 'waiting'}
            data-testid="github-disconnect"
            onClick={disconnect}
          >
            Disconnect
          </Button>
          <WaitStatus
            phase={removeEnded ? 'idle' : removeWait.phase}
            label={WAIT_WORDS.signingOut}
            computer={w.name}
            onTryAgain={disconnect}
            data-testid="github-disconnect-status"
          />
        </div>
        {removeFailed && (
          <p className="mt-1 text-xs text-danger" data-testid="github-disconnect-failed">
            {removeReq.data?.error ?? `${w.name} could not sign out of GitHub.`}
          </p>
        )}
        <ErrorBox error={remove.error} />
      </div>
    );
  }

  if (waiting) {
    const code = req.data?.prompt?.userCode;
    return (
      <div
        className="mt-2 rounded-control border border-line bg-sunken p-3 text-sm"
        data-testid="github-waiting"
      >
        <p className="font-medium text-fg">Approve on GitHub</p>
        <p className="mt-1 text-muted">
          GitHub opened in a new window with this code already filled in. Check that it matches, then choose
          Authorize. GitHub names its own sign-in tool, “GitHub CLI”, which Guildwise installed for you.
        </p>
        <p className="mt-3 text-xs font-medium text-subtle">YOUR CODE</p>
        {code ? (
          <div className="mt-1 flex flex-wrap items-center gap-2">
            <code
              className="rounded bg-surface px-3 py-1 font-mono text-lg tracking-widest"
              data-testid="github-code"
            >
              {code}
            </code>
            <Button
              size="sm"
              variant="secondary"
              onClick={async () => {
                if (await copyText(code)) toast.success('Code copied');
              }}
            >
              Copy
            </Button>
            <Button
              size="sm"
              data-testid="github-open"
              onClick={async () => {
                await copyText(code);
                window.open(deviceUrl(req.data?.prompt?.url, code), '_blank', 'noopener,noreferrer');
              }}
            >
              Open GitHub
            </Button>
          </div>
        ) : null}
        <WaitStatus
          phase={signInLate ? 'no_answer' : 'waiting'}
          label={
            state === 'completing'
              ? WAIT_WORDS.signingIn
              : state === 'awaiting_user' || state === 'awaiting_code'
                ? 'Waiting for GitHub…'
                : `Preparing the sign-in on ${w.name}…`
          }
          computer={w.name}
          onTryAgain={() => void tryAgainSignIn()}
          className="mt-3 text-muted"
          data-testid="github-wait-status"
        />
        <p className="mt-1 text-xs text-subtle">
          The code goes from GitHub straight to {w.name}. It does not pass through Guildwise.
        </p>
        <div className="mt-2">
          <Button
            size="sm"
            variant="ghost"
            data-testid="github-cancel"
            disabled={cancel.isPending}
            onClick={() => cancel.mutate()}
          >
            Cancel
          </Button>
        </div>
      </div>
    );
  }

  if (failed) {
    const words = githubFailureWords(githubFailureOf(state ?? '', req.data?.error), w.name);
    return (
      <div
        className="mt-2 rounded-control border border-line bg-sunken p-3 text-sm"
        data-testid="github-failed"
        data-reason={githubFailureOf(state ?? '', req.data?.error)}
      >
        <p className="font-medium text-fg">{words.title}</p>
        <p className="mt-1 text-muted">{words.line}</p>
        <div className="mt-2">
          <Button
            size="sm"
            disabled={!w.connected || begin.isPending}
            onClick={start}
            data-testid="github-retry"
          >
            {words.button}
          </Button>
        </div>
        {error && <p className="mt-1 text-xs text-danger">{error}</p>}
      </div>
    );
  }

  return (
    <div className="mt-2 rounded-control border border-line bg-sunken p-3 text-sm" data-testid="github-empty">
      <p className="font-medium text-fg">GitHub</p>
      <p className="mt-1 text-muted">Approve in your browser. Takes about 20 seconds.</p>
      <div className="mt-2">
        <Button
          size="sm"
          disabled={!w.connected || begin.isPending}
          onClick={start}
          data-testid="github-connect"
        >
          Connect GitHub
        </Button>
      </div>
      {error && <p className="mt-1 text-xs text-danger">{error}</p>}
    </div>
  );
}
