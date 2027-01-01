import type { CopyAddressDto } from '@aom/shared';
import { type GroupableRun, groupRuns } from '../../components/runs/runGroups.ts';
import { addressOf } from './copies.ts';
import { W } from './words.ts';

export type ChipTone = 'green' | 'amber' | 'red' | 'neutral';
export interface Chip {
  label: string;
  tone: ChipTone;
}

/** A run of the project; repeated tries of the same thing (see groupRuns) make one row. */
export interface WhereRun extends GroupableRun {
  cardRef: string | null;
  expiresAt: string | null;
  lastError: string | null;
}

/** A site of the project (an environment with the role test or live), flattened by the page from the setup and status. */
export interface WhereSite {
  role: 'test' | 'live' | 'other';
  host: string | null;
  url: string | null;
  health: 'healthy' | 'unhealthy' | 'unknown' | 'updating';
  version: string | null;
  failure: string | null;
}

export interface CopyRowVm {
  key: string;
  ref: string | null;
  state: 'starting' | 'running' | 'failed';
  reason: string | null;
  stopsAt: string | null;
  address: CopyAddressDto | null;
}

export interface PlaceCardVm {
  id: 'copies' | 'test-site' | 'live-site';
  title: string;
  chip: Chip;
  text: string;
  link?: { label: string; href: string };
  rows?: CopyRowVm[];
  action?: { label: string; to: string; text: string };
}

const STARTING = new Set(['requested', 'preparing', 'queued', 'starting']);
const RUNNING = new Set(['healthy', 'degraded']);

const time = (iso: string | null) => {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

const firstLine = (s: string | null) => (s ? (s.split('\n')[0] ?? '').slice(0, 300) : null);

function copyRows(runs: WhereRun[], copies: CopyAddressDto[]): CopyRowVm[] {
  const rows: CopyRowVm[] = [];
  for (const { env: r } of groupRuns(runs)) {
    const state = STARTING.has(r.state)
      ? 'starting'
      : RUNNING.has(r.state)
        ? 'running'
        : r.state === 'failed'
          ? 'failed'
          : null;
    if (!state) continue;
    const address = addressOf(r, copies);
    const reason =
      state === 'failed'
        ? address?.state === 'failed'
          ? null // the address row says it in B7's words
          : firstLine(r.lastError)
        : state === 'starting'
          ? W.copyStarting
          : null;
    rows.push({
      key: r.id,
      ref: r.cardRef,
      state,
      reason,
      stopsAt: W.stops(time(r.expiresAt)),
      address,
    });
  }
  return rows;
}

const siteChip = (s: WhereSite): Chip =>
  s.health === 'healthy'
    ? { label: 'Healthy', tone: 'green' }
    : s.health === 'updating'
      ? { label: 'Updating', tone: 'amber' }
      : s.health === 'unhealthy'
        ? { label: W.failed, tone: 'red' }
        : { label: W.waiting, tone: 'neutral' };

/** The three places of w-15: test copies, the test site and the live site. */
export function whereItRuns(i: {
  projectKey: string;
  runs: WhereRun[];
  hasStartSteps: boolean;
  sites: WhereSite[];
  copies: CopyAddressDto[];
  computers: string[];
  devops: string | null;
}): { cards: PlaceCardVm[]; everLive: boolean } {
  const on = i.computers.length > 0 ? i.computers.join(' and ') : 'your computer';
  const rows = copyRows(i.runs, i.copies);
  const newest = [...i.runs].sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  const hasStarter = i.copies.some((c) => c.kind === 'starter' && c.state !== 'empty');
  const ready = i.hasStartSteps || hasStarter;
  const copiesChip: Chip =
    newest?.state === 'failed'
      ? { label: W.failed, tone: 'red' }
      : rows.some((r) => r.state === 'starting')
        ? { label: W.starting, tone: 'amber' }
        : ready
          ? { label: 'Ready', tone: 'green' }
          : { label: W.notSetUp, tone: 'neutral' };
  const copiesCard: PlaceCardVm = {
    id: 'copies',
    title: 'Test copies',
    chip: copiesChip,
    text: `One per card, on ${on}. You click through a change before approving it.`,
    rows,
    ...(ready
      ? {}
      : {
          action: {
            text: W.startSteps,
            label: W.setThemUp,
            to: `/p/${i.projectKey}/environments#start-steps`,
          },
        }),
  };

  const test = i.sites.find((s) => s.role === 'test');
  const testCard: PlaceCardVm = test
    ? {
        id: 'test-site',
        title: 'Test site',
        chip: siteChip(test),
        text:
          test.health === 'unhealthy' && test.failure
            ? test.failure
            : 'A shared address for people you invite.',
        ...(test.host && test.url ? { link: { label: test.host, href: test.url } } : {}),
      }
    : {
        id: 'test-site',
        title: 'Test site',
        chip: { label: 'Later', tone: 'neutral' },
        text: 'A shared address for people you invite. Not set up yet.',
      };

  const live = i.sites.find((s) => s.role === 'live');
  const devops = i.devops ?? W.devopsFallback;
  const liveCard: PlaceCardVm = live
    ? {
        id: 'live-site',
        title: 'Live site',
        chip:
          live.health === 'healthy' && live.version ? { label: live.version, tone: 'green' } : siteChip(live),
        text:
          live.health === 'unhealthy' && live.failure
            ? live.failure
            : `${live.host ?? ''}${live.version ? ` · version ${live.version}` : ''}`.replace(/^ · /, ''),
        ...(live.host && live.url ? { link: { label: live.host, href: live.url } } : {}),
      }
    : {
        id: 'live-site',
        title: 'Live site',
        chip: { label: 'Later', tone: 'neutral' },
        text: `${devops} offers hosting choices with costs when version 1 is ready.`,
      };
  return { cards: [copiesCard, testCard, liveCard], everLive: !!live };
}
