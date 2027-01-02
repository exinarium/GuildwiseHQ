import type { OrgChartAgent } from '@aom/shared';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { AgentTile } from '../components/orgchart/AgentTile.tsx';

const U = (n: number) => `0192f3a0-0000-7000-8000-${n.toString().padStart(12, '0')}`;

const agent = (over: Partial<OrgChartAgent> = {}): OrgChartAgent => ({
  id: U(20),
  name: 'Bud',
  roleKey: 'builder',
  roleLabel: 'Builder',
  department: 'delivery',
  seniority: 'junior',
  isDevops: false,
  status: 'idle',
  avatarSeed: 'seed-bud',
  avatarStyle: 'notionists',
  runtime: 'claude-code',
  model: 'sonnet',
  capacity: 1,
  hiredAt: '2026-10-01T00:00:00.000Z',
  workstation: { id: U(90), name: 'Budget Box', online: true },
  reportsTo: { userId: U(1), name: 'Pieter', orgRole: 'owner' },
  escalatesTo: { level: 'ba', agentIds: [U(10)] },
  allowedProjectIds: null,
  focusProjectIds: [],
  activeCards: [],
  blockedCards: [],
  recentWork: [],
  spend: { monthMicros: 0, totalMicros: 0, currency: 'USD' },
  ...over,
});

const OFFLINE = agent({ status: 'offline', workstation: { id: U(90), name: 'Budget Box', online: false } });

/** Every class or inline style on the tile or inside it that dims it with opacity (SVG classes read as attributes). */
function opacityOn(tile: HTMLElement): string[] {
  const found: string[] = [];
  for (const el of [tile, ...Array.from(tile.querySelectorAll<HTMLElement | SVGElement>('*'))]) {
    const cls = el.getAttribute('class') ?? '';
    for (const c of cls.split(/\s+/)) if (/(^|:)opacity-/.test(c)) found.push(c);
    if ((el as HTMLElement).style?.opacity) found.push(`style opacity ${(el as HTMLElement).style.opacity}`);
  }
  return found;
}

describe('AgentTile', () => {
  it('draws an offline agent at full opacity, with the grey face, the word Offline and the computer name', async () => {
    render(<AgentTile agent={OFFLINE} onOpen={() => {}} />);
    const tile = screen.getByTestId('org-agent');
    expect(tile).toHaveAttribute('data-status', 'offline');
    expect(opacityOn(tile)).toEqual([]);
    expect(tile).toHaveTextContent('Offline');
    expect(tile).toHaveTextContent('Budget Box');
    expect(await screen.findByTestId('face')).toHaveClass('grayscale');
  });

  it('draws an online agent in colour, without the word Offline and without opacity', async () => {
    render(<AgentTile agent={agent()} onOpen={() => {}} />);
    const tile = screen.getByTestId('org-agent');
    expect(tile).toHaveAttribute('data-status', 'idle');
    expect(opacityOn(tile)).toEqual([]);
    expect(tile).not.toHaveTextContent('Offline');
    expect(await screen.findByTestId('face')).not.toHaveClass('grayscale');
  });

  it('marks a paused agent with a dashed border and the word Paused, not with opacity', () => {
    render(<AgentTile agent={agent()} onOpen={() => {}} paused />);
    const tile = screen.getByTestId('org-agent');
    expect(tile).toHaveClass('border-dashed');
    expect(tile).toHaveTextContent('Paused');
    expect(opacityOn(tile)).toEqual([]);
  });
});
