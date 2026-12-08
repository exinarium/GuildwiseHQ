import type { CardDto } from '@aom/shared';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { BacklogItemsPanel } from '../components/BacklogItemsPanel.tsx';

const ID = (n: number) => `0192f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const card = (backlogItems?: CardDto['backlogItems']) => ({ ref: 'GWP-12', backlogItems }) as CardDto;

describe('backlog items on the card page', () => {
  it('lists the items the card closes with their status, linking to the project backlog', () => {
    render(
      <MemoryRouter>
        <BacklogItemsPanel
          card={card([
            { id: ID(1), title: 'Dark mode', status: 'open' },
            { id: ID(2), title: 'Light mode', status: 'dropped' },
          ])}
        />
      </MemoryRouter>,
    );
    const lines = screen.getAllByTestId('card-backlog-item');
    expect(lines.map((l) => l.textContent)).toEqual(['OpenDark mode', 'DroppedLight mode']);
    expect(screen.getByRole('link', { name: 'Dark mode' }).getAttribute('href')).toBe('/p/GWP/backlog');
  });

  it('renders nothing without linked items', () => {
    const { container } = render(
      <MemoryRouter>
        <BacklogItemsPanel card={card()} />
      </MemoryRouter>,
    );
    expect(container.textContent).toBe('');
  });
});
