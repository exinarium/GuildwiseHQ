import { GITHUB_LIMIT_LABELS, type GitConnection, type WorkstationDto } from '@aom/shared';
import { useEffect, useState } from 'react';
import { githubAccessUnconfirmed } from '../../lib/integrations.ts';
import { Badge, Button } from '../ui.tsx';
import { GitHubAccessCard } from './GitHubAccessCard.tsx';
import { GitHubConfirmLine } from './GitHubConfirmLine.tsx';
import { GITHUB_ACCESS_WORDS as G } from './words.ts';

/**
 * One computer's GitHub sign-in in Settings > Code hosting (s-06-code): where Guildwise keeps to, where new
 * repositories go, who commits appear as, and the two questions to change them. "Choose where the team may work"
 * while the answers were never confirmed; saving hides it.
 */
export function GitHubAccessSummary({
  w,
  c,
  initialOpen = false,
}: {
  w: Pick<WorkstationDto, 'id' | 'name'>;
  c: GitConnection;
  initialOpen?: boolean;
}) {
  const [open, setOpen] = useState(initialOpen);
  const [saved, setSaved] = useState(false);
  const access = c.access;
  useEffect(() => {
    if (initialOpen)
      document
        .getElementById(`github-access-${w.id}`)
        ?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
  }, [initialOpen, w.id]);
  if (!access) return null;
  const unconfirmed = githubAccessUnconfirmed(c) && !saved;
  const owner = access.defaultOwner ?? access.owners[0] ?? c.account ?? '';
  return (
    <section className="rounded-[10px] border border-line p-4 text-sm" data-testid={`github-summary-${w.id}`}>
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="font-medium text-fg">GitHub{c.account ? ` · ${c.account}` : ''}</h2>
        <Badge tone="green">Connected</Badge>
      </div>
      <p className="mt-1 text-subtle">{G.signedIn(w.name)}</p>
      {unconfirmed && (
        <div className="mt-2">
          <GitHubConfirmLine hint onClick={() => setOpen(true)} />
        </div>
      )}
      <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
        <dt className="text-subtle">{G.keepsTo}</dt>
        <dd className="flex flex-wrap items-center gap-2" data-testid="github-summary-limit">
          {GITHUB_LIMIT_LABELS[access.limit.mode]}
          {!open && (
            <Button
              size="sm"
              variant="ghost"
              data-testid="github-summary-change"
              onClick={() => setOpen(true)}
            >
              {G.change}
            </Button>
          )}
        </dd>
        {owner && (
          <>
            <dt className="text-subtle">{G.newRepos}</dt>
            <dd data-testid="github-summary-owner">{G.newReposValue(owner)}</dd>
          </>
        )}
        {access.commitAs && (
          <>
            <dt className="text-subtle">{G.commitsAs}</dt>
            <dd>{access.commitAs.name}</dd>
          </>
        )}
        <dt className="text-subtle">{G.keys}</dt>
        <dd>{G.keysNone}</dd>
      </dl>
      {open && (
        <GitHubAccessCard
          workstationId={w.id}
          host={c.host}
          access={access}
          workstationName={w.name}
          onSaved={() => setSaved(true)}
          onAnswered={() => setOpen(false)}
        />
      )}
    </section>
  );
}
