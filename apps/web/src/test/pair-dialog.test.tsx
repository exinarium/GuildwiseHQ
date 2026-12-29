import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const copyText = vi.fn(async (_t: string) => true);
vi.mock('../lib/secure.ts', () => ({ copyText: (t: string) => copyText(t) }));
vi.mock('../api/queries/workstations.ts', () => ({
  usePairingCode: () => ({
    data: { code: 'K7M2-Q9', expiresAt: '2026-12-29T12:00:00.000Z' },
    error: null,
    isPending: false,
    mutate: vi.fn(),
    reset: vi.fn(),
  }),
}));

import { ToastProvider } from '../components/ui.tsx';
import { PAIR_HELP, PairDialog, pairCommand } from '../components/workstations/PairDialog.tsx';

describe('pairCommand', () => {
  it('is the short command with the pairing part, no placeholder', () => {
    const cmd = pairCommand('K7M2-Q9', 'https://hq.example');
    expect(cmd).toBe('guildwise-runner pair --server https://hq.example --code K7M2-Q9 --name "My computer"');
    expect(cmd).not.toContain('<');
  });

  it('a named install uses its own short command', () => {
    expect(pairCommand('K7M2-Q9', 'https://hq.example', 'uat')).toBe(
      'guildwise-runner-uat pair --server https://hq.example --code K7M2-Q9 --name "My computer"',
    );
  });

  it('refuses a name that is not an install name', () => {
    expect(() => pairCommand('K7M2-Q9', 'https://hq.example', 'Bad Name')).toThrow();
    expect(() => pairCommand('K7M2-Q9', 'https://hq.example', 'x; rm -rf /')).toThrow();
  });
});

describe('the pair dialog', () => {
  beforeEach(() => copyText.mockClear());

  const open = () =>
    render(
      <MemoryRouter>
        <ToastProvider>
          <PairDialog open onOpenChange={() => {}} />
        </ToastProvider>
      </MemoryRouter>,
    );

  it('shows and copies only a command that runs as written', async () => {
    open();
    const shown = screen.getByTestId('pair-command').textContent ?? '';
    expect(shown).toBe(pairCommand('K7M2-Q9'));
    expect(shown).toMatch(/^guildwise-runner pair --server /);
    expect(shown).not.toContain('<');
    fireEvent.click(screen.getByRole('button', { name: 'Copy command' }));
    await waitFor(() => expect(copyText).toHaveBeenCalledWith(shown));
    // one copy button, for the real command only
    expect(screen.getAllByRole('button', { name: /^Cop(y|ied)/ })).toHaveLength(1);
  });

  it('says the Guildwise app beside it, and names the named-install form in words', () => {
    open();
    const help = screen.getByTestId('pair-command-help');
    expect(help.textContent).toContain('the Guildwise app');
    expect(help.textContent).toContain('guildwise-runner-uat pair');
    expect(help.textContent).not.toContain('<runner command>');
    const prose = (help.textContent ?? '').replace(/\S*guildwise-runner\S*/g, '');
    expect(prose).not.toMatch(/\brunner\b|installer/i);
    expect(screen.getByRole('link', { name: PAIR_HELP.restart })).toHaveAttribute(
      'href',
      '/help/troubleshooting#workstation-disconnected',
    );
  });
});
