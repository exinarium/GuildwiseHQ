import type { BoardCard, MergeCheckBrief } from '@aom/shared';
import { Link } from 'react-router';
import { durationLabel } from '../lib/time.ts';
import { useTick } from '../lib/useTick.ts';
import { Badge } from './ui.tsx';

const ordinal = (n: number): string => {
  const t = n % 100;
  if (t >= 11 && t <= 13) return `${n}th`;
  return `${n}${({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[n % 10] ?? 'th'}`;
};

/**
 * The text of a card's merge check: "Merge check · 2nd in queue of 3", "Merge check running · 4m · batch of 4",
 * "Merge check green · 6m", "Merge check red · 3 failing · 6m". `inQueue` false (the card left the queue): a finished
 * check reads "Last merge check: …".
 */
export function mergeCheckLabel(m: MergeCheckBrief, now: number, inQueue = true): string {
  const parts: string[] = [];
  const took = m.durationMs !== null ? durationLabel(m.durationMs) : null;
  switch (m.state) {
    case 'queued': {
      const place =
        m.place === null ? 'in queue' : m.place === 1 ? 'next in queue' : `${ordinal(m.place)} in queue`;
      parts.push(
        'Merge check',
        `${place}${m.queueLength && m.queueLength > 1 ? ` of ${m.queueLength}` : ''}`,
      );
      if (m.retest === 'split') parts.push('split');
      if (m.paused) parts.push(`paused: ${m.paused}`);
      break;
    }
    case 'running': {
      const since = m.runningSince ?? m.startedAt;
      parts.push(
        since
          ? `Merge check running · ${durationLabel(now - new Date(since).getTime())}`
          : 'Merge check running',
      );
      if (m.batchSize && m.batchSize > 1) parts.push(`batch of ${m.batchSize}`);
      if (m.retest === 'confirm') parts.push('confirming a failure');
      if (m.paused) parts.push(`paused: ${m.paused}`);
      break;
    }
    case 'landing':
      parts.push('Merge check green', 'landing');
      if (took) parts.push(took);
      break;
    case 'passed':
    case 'failed': {
      const verdict = m.state === 'passed' ? 'green' : 'red';
      parts.push(inQueue ? `Merge check ${verdict}` : `Last merge check: ${verdict}`);
      if (m.state === 'failed' && m.failingCount > 0) parts.push(`${m.failingCount} failing`);
      if (took) parts.push(took);
      break;
    }
  }
  return parts.join(' · ');
}

const TONE = {
  queued: 'neutral',
  running: 'info',
  landing: 'success',
  passed: 'success',
  failed: 'danger',
} as const;

/** A card's merge check under its board tile: the state, links to the failures and the fix cards. Read only. */
export function MergeCheckRow({ card }: { card: BoardCard }) {
  const m = card.mergeCheck;
  const now = useTick(30_000, m?.state === 'running');
  if (!m) return null;
  return (
    <div data-testid="merge-check" className="space-y-1 border-t border-line px-3 py-1.5 text-xs">
      <Badge
        tone={m.state === 'queued' && m.paused ? 'warning' : TONE[m.state]}
        title={m.note ?? `Tested on ${m.repoName} ${m.branch} before it lands`}
      >
        {mergeCheckLabel(m, now, card.waitingFor === 'merge_check')}
      </Badge>
      {m.state === 'failed' && (
        <Link
          to={`/cards/${card.id}?check=${m.checkId}`}
          data-testid="merge-check-details"
          className="block text-brand-text underline"
        >
          Failing tests and log
        </Link>
      )}
      {m.fixCards.map((f) => (
        <Link
          key={f.id}
          to={`/cards/${f.id}`}
          data-testid={`merge-check-fix-card-${f.ref}`}
          className="block text-brand-text underline"
        >
          also fails on {m.branch} · fix: {f.ref}
        </Link>
      ))}
    </div>
  );
}

/** The compact phone badge: the label only, no links. */
export function MergeCheckCompactBadge({ card }: { card: BoardCard }) {
  const m = card.mergeCheck;
  const now = useTick(30_000, m?.state === 'running');
  if (!m) return null;
  return (
    <span data-testid="merge-check-compact">
      <Badge tone={m.state === 'queued' && m.paused ? 'warning' : TONE[m.state]}>
        {mergeCheckLabel(m, now, card.waitingFor === 'merge_check')}
      </Badge>
    </span>
  );
}
