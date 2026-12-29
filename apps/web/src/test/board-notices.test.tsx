import type { BoardCard } from '@aom/shared';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { CardTile } from '../components/BoardView.tsx';
import { formatClockTime } from '../lib/time.ts';

const PROJECT = '0192f3a0-0000-7000-8000-000000000001';

const tile = (extra: Partial<BoardCard> = {}): BoardCard => ({
  id: '0192f3a0-0000-7000-8000-000000000101',
  ref: 'TOY-1',
  title: 'Big refactor',
  cardType: 'feature',
  stage: 'build',
  status: 'queued',
  assignee: null,
  updatedAt: new Date().toISOString(),
  queuedAt: null,
  riskTier: null,
  blocked: false,
  reworkRound: 0,
  priority: 2,
  ...extra,
});

const renderTile = (card: BoardCard) =>
  render(
    <MemoryRouter>
      <ul>
        <CardTile card={card} projectId={PROJECT} />
      </ul>
    </MemoryRouter>,
  );

describe('board card notices', () => {
  it('shows none for a plain card', () => {
    renderTile(tile());
    for (const id of ['blocked-reason', 'budget-warning', 'hygiene-warning', 'group-reservation'])
      expect(screen.queryByTestId(id)).toBeNull();
  });

  it('says a BA task waits for a free shift, and since when', () => {
    const since = '2026-12-25T10:20:00.000Z';
    renderTile(tile({ status: 'draft', stage: 'draft', baWait: { reason: 'shift_limit', since } }));
    expect(screen.getByTestId('ba-wait-text').textContent).toBe(
      `BA task waits for a free shift since ${formatClockTime(since)}`,
    );
  });

  it('shows no BA wait notice without a wait', () => {
    renderTile(tile({ status: 'draft', stage: 'draft' }));
    expect(screen.queryByTestId('ba-wait')).toBeNull();
  });

  it('writes the reason behind Blocked and links to the desk', () => {
    renderTile(
      tile({
        status: 'blocked',
        blocked: true,
        blockedReason: { deskItemId: PROJECT, kind: 'question', title: 'Which database?', others: 1 },
      }),
    );
    expect(screen.getByTestId('blocked-reason-text').textContent).toBe(
      'Blocked: Which database? (and 1 more)',
    );
    expect(screen.getByTestId('blocked-reason-fix').getAttribute('href')).toBe('/desk');
  });

  it('says a blocking question with an agent waits for a free shift, without a desk link', () => {
    const since = '2026-12-25T14:05:00.000Z';
    renderTile(
      tile({
        status: 'blocked',
        blocked: true,
        blockedReason: {
          deskItemId: PROJECT,
          kind: 'question',
          title: 'Which database?',
          others: 0,
          wait: { reason: 'shift_limit', since },
        },
      }),
    );
    expect(screen.getByTestId('blocked-reason-text').textContent).toBe(
      `Blocked: Which database? (waits for a free shift since ${formatClockTime(since)})`,
    );
    expect(screen.queryByTestId('blocked-reason-fix')).toBeNull();
  });

  it('names the builder a group reservation holds the card for, and what that builder works on', () => {
    const reservation = {
      agentId: '0192f3a0-0000-7000-8000-000000000201',
      name: 'Niklaus',
      workingOn: { id: '0192f3a0-0000-7000-8000-000000000102', ref: 'TOY-4' },
      online: true,
      until: new Date(Date.now() + 3_600_000).toISOString(),
    };
    const { unmount } = renderTile(tile({ groupReservation: reservation }));
    expect(screen.getByTestId('group-reservation-text').textContent).toBe(
      'Reserved for Niklaus, who works on TOY-4 of the same group',
    );
    expect(screen.getByTestId('group-reservation').getAttribute('title')).toContain(
      'If Niklaus starts other work, any builder who may take this card can claim it.',
    );
    unmount();
    const free = renderTile(tile({ groupReservation: { ...reservation, workingOn: null } }));
    expect(screen.getByTestId('group-reservation-text').textContent).toBe(
      'Reserved for Niklaus (free, will be offered next)',
    );
    free.unmount();
    renderTile(tile({ groupReservation: { ...reservation, workingOn: null, online: false } }));
    expect(screen.getByTestId('group-reservation-text').textContent).toMatch(
      /^Reserved for Niklaus, who is offline \(until .+ at the latest\)$/,
    );
  });

  it('a card held for a busy builder shows one notice: who it waits for and until when, not the reservation', () => {
    const until = new Date(Date.now() + 5 * 60_000).toISOString();
    const time =
      new Date(until).toDateString() === new Date().toDateString()
        ? formatClockTime(until)
        : new Date(until).toLocaleString();
    const agentId = '0192f3a0-0000-7000-8000-000000000201';
    const workingOn = { id: '0192f3a0-0000-7000-8000-000000000102', ref: 'TOY-4' };
    renderTile(
      tile({
        groupReservation: { agentId, name: 'Niklaus', workingOn, online: true, until },
        workability: {
          ok: false,
          level: 'waiting',
          reason: 'Waits for Niklaus, who works on TOY-4, until 14:30 UTC at the latest.',
          heldFor: { agentId, name: 'Niklaus', hold: 'group', state: 'busy', workingOn, until },
        },
      }),
    );
    expect(screen.queryByTestId('group-reservation')).toBeNull();
    expect(screen.getByTestId('workability-warning-text').textContent).toBe(
      `Waits for Niklaus, who works on TOY-4, until ${time} at the latest.`,
    );
  });

  it('says until when a card waits for a free builder whose workstation is offline', () => {
    const waitsUntil = new Date(Date.now() + 5 * 60_000).toISOString();
    const time = new Date(waitsUntil).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
    renderTile(
      tile({
        groupReservation: {
          agentId: '0192f3a0-0000-7000-8000-000000000201',
          name: 'Niklaus',
          workingOn: null,
          online: false,
          until: new Date(Date.now() + 3_600_000).toISOString(),
          waitsUntil,
        },
      }),
    );
    expect(screen.getByTestId('group-reservation-text').textContent).toBe(
      `Reserved for Niklaus, who is offline. Waits until ${time}, then any builder may take it.`,
    );
  });

  it('shows the hygiene problem with a link to the repository settings', () => {
    renderTile(tile({ hygiene: [{ kind: 'conflict', repoName: 'toy', detail: 'conflict in a.ts' }] }));
    expect(screen.getByTestId('hygiene-warning-text').textContent).toBe('toy: Conflict while updating');
    expect(screen.getByTestId('hygiene-fix').getAttribute('href')).toBe(
      `/projects/${PROJECT}/settings#repos`,
    );
  });

  it('shows the budget notice; the fix link only for those who can edit the budget', () => {
    const budget = { state: 'paused' as const, percent: 104, resetsAt: new Date().toISOString() };
    const { unmount } = renderTile(tile({ budget: { ...budget, canEdit: true } }));
    expect(screen.getByTestId('budget-warning-text').textContent).toContain(
      'monthly budget is used up (104% spent)',
    );
    expect(screen.getByTestId('budget-fix').getAttribute('href')).toBe(
      `/projects/${PROJECT}/settings#budget`,
    );
    unmount();
    renderTile(tile({ budget: { ...budget, percent: null, canEdit: false } }));
    expect(screen.getByTestId('budget-warning-text').textContent).not.toContain('%');
    expect(screen.queryByTestId('budget-fix')).toBeNull();
  });
});
