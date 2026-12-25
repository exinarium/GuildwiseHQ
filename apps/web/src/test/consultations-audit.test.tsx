import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TeamConsultationsSection } from '../components/ceo/DeskCeo.tsx';
import { ConsultationsAudit } from '../components/orgsettings/ConsultationsAudit.tsx';
import { ToastProvider } from '../components/ui.tsx';
import { ConsultationDetail } from '../pages/ConsultationDetail.tsx';

afterEach(() => vi.unstubAllGlobals());

const json = (status: number, body: unknown = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function wrap(ui: React.ReactNode, path = '/') {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={[path]}>
        <ToastProvider>
          <Routes>
            <Route path="/consultations/:id" element={ui} />
            <Route path="*" element={ui} />
          </Routes>
        </ToastProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const ID = '11111111-1111-4111-8111-111111111111';
const SUMMARY = {
  id: ID,
  kind: 'order',
  status: 'ended',
  openedAt: '2026-12-24T10:00:00.000Z',
  endedAt: '2026-12-24T10:20:00.000Z',
  asker: { kind: 'agent', id: 'a1', name: 'Tom' },
  answerers: [{ id: 'a2', name: 'Kim', role: 'builder' }],
  subjects: {
    projects: [{ id: 'p1', key: 'TOY' }],
    cards: [{ id: 'k1', ref: 'TOY-1' }],
    branch: null,
    file: 'src/a.ts',
  },
  question: 'Who goes first on src/a.ts?',
  outcome: { kind: 'decision', reason: 'answered', summary: 'TOY-1 goes first.' },
  sharedEntryIds: [],
  untrusted: true,
};
const DETAIL = {
  ...SUMMARY,
  questionParts: [{ kind: 'text', text: 'Who goes first on src/a.ts?' }],
  limits: { maxRounds: 2, roundsUsed: 1, deadlineAt: '2026-12-24T11:00:00.000Z', depth: 0, parentId: null },
  routing: [{ agentName: 'Kim', text: 'Kim builds TOY-2' }],
  order: { first: 'TOY-1', after: 'TOY-2', applied: true, reason: null },
  outcomeDetail: {
    kind: 'decision',
    reason: 'answered',
    detail: null,
    parts: [{ kind: 'text', text: 'TOY-1 goes first.' }],
  },
  turns: [
    {
      round: 0,
      at: '2026-12-24T10:00:00.000Z',
      role: 'asker',
      kind: 'question',
      author: { id: 'a1', name: 'Tom' },
      parts: [{ kind: 'text', text: 'Who goes first on src/a.ts?' }],
    },
    {
      round: 1,
      at: '2026-12-24T10:10:00.000Z',
      role: 'answerer',
      kind: 'agree',
      author: { id: 'a2', name: 'Kim' },
      parts: [{ kind: 'untrusted', label: 'Ticket', text: 'from the ticket' }],
    },
  ],
  ledger: [{ entryId: '22222222-2222-4222-8222-222222222222', projectKey: 'TOY' }],
  canShare: true,
};

describe('consultations in the audit log', () => {
  it('lists consultations with a link to each one', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        String(url).includes('/api/consultations')
          ? json(200, { rows: [SUMMARY], next: null })
          : json(200, { projects: [], agents: [] }),
      ),
    );
    wrap(<ConsultationsAudit />);
    const row = await screen.findByTestId('consultation-row');
    expect(row.textContent).toContain('Tom → Kim');
    expect(row.textContent).toContain('Decision');
    expect(screen.getByRole('link', { name: 'Who goes first on src/a.ts?' }).getAttribute('href')).toBe(
      `/consultations/${ID}`,
    );
  });

  it('shows the full text, the untrusted part and the outcome, with no edit or delete control', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json(200, DETAIL)),
    );
    wrap(<ConsultationDetail />, `/consultations/${ID}`);
    expect(await screen.findAllByTestId('consultation-turn')).toHaveLength(2);
    expect(screen.getByTestId('consultation-untrusted').textContent).toContain('outside text');
    expect(screen.getByTestId('consultation-outcome').textContent).toContain('TOY-1 goes first.');
    expect(screen.getByTestId('consultation-ledger-link').getAttribute('href')).toContain('/ledger');
    expect(screen.getByTestId('consultation-order').textContent).toContain('TOY-1 first, then TOY-2');
    expect(screen.queryByRole('button', { name: /delete|edit/i })).toBeNull();
  });

  it('shows the not-found state to someone who may not read it', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        json(404, { error: { code: 'consultation_not_found', message: 'consultation not found' } }),
      ),
    );
    wrap(<ConsultationDetail />, `/consultations/${ID}`);
    await waitFor(() => expect(screen.getByTestId('consultation-not-found')).toBeTruthy());
  });
});

describe("the owner's report", () => {
  it('lists the outcomes of team consultations, never the turns', () => {
    wrap(
      <TeamConsultationsSection
        entries={[
          {
            consultationId: ID,
            kind: 'order',
            endedAt: '2026-12-24T10:20:00.000Z',
            asker: 'Tom',
            answerers: ['Kim'],
            subjects: ['TOY-1'],
            question: 'Who goes first on src/a.ts?',
            outcome: { kind: 'decision', summary: 'TOY-1 goes first.' },
            ledgerEntryId: null,
          },
        ]}
        more={0}
      />,
    );
    const section = screen.getByTestId('report-consultations');
    expect(section.textContent).toContain('TOY-1 goes first.');
    expect(section.textContent).toContain('Decision');
    expect(screen.getByRole('link', { name: 'Read the conversation' }).getAttribute('href')).toBe(
      `/consultations/${ID}`,
    );
  });
});
