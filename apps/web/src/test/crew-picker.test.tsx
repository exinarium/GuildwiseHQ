import { type AiSeats, crewPreset } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { AiPlanCard } from '../components/crew/AiPlanCard.tsx';
import { CrewPicker, crewSummary } from '../components/crew/CrewPicker.tsx';
import { meNamed, withMe } from './ceo-fixtures.tsx';

const claude3: AiSeats = { state: 'known', seats: 3, label: 'Claude' };

const mount = (crewId: 'solo' | 'product' | 'full', seats: AiSeats) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <CrewPicker value={crewId} onChange={() => {}} seats={seats} computerName="Desk" />
        <AiPlanCard crew={crewPreset(crewId)} seats={seats} />
      </MemoryRouter>
    </QueryClientProvider>,
  );

describe('crew picker and the DevOps engineer by name', () => {
  it('names the DevOps engineer Forge, never Atlas', () => {
    const { container } = render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter>
          <CrewPicker
            value="product"
            onChange={() => {}}
            seats={claude3}
            computerName="Desk"
            devopsName="Forge"
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(screen.getByTestId('crew-summary')).toHaveTextContent('Product crew: 5 agents and Forge');
    expect(container.textContent).not.toMatch(/\bAtlas\b/);
  });
});

describe('crew picker and the seat warning', () => {
  it('warns for the full crew on a three-seat plan', () => {
    mount('full', claude3);
    expect(screen.getByTestId('crew-over-full')).toHaveTextContent('More than your plan runs at once');
    expect(screen.queryByTestId('crew-over-product')).toBeNull();
    expect(screen.queryByTestId('crew-over-solo')).toBeNull();
    expect(screen.getByTestId('crew-summary')).toHaveTextContent(
      'Full crew: 7 agents and the DevOps engineer · more than your plan runs at once',
    );
    const card = screen.getByTestId('ai-plan-card');
    expect(card).toHaveTextContent('3 agents at once');
    expect(card).toHaveTextContent(
      'This crew wants 5. With your plan they take turns, so it is slower, not more expensive.',
    );
    // the "needs more AI capacity" sentence shows only while over
    expect(screen.getByTestId('crew-option-full')).toHaveTextContent(
      'Needs more AI capacity than you have connected.',
    );
  });

  it('shows no warning for a crew that fits', () => {
    mount('product', claude3);
    expect(screen.queryByTestId('crew-over-product')).toBeNull();
    expect(screen.getByTestId('crew-summary')).toHaveTextContent(
      'Product crew: 5 agents and the DevOps engineer',
    );
    expect(screen.getByTestId('crew-summary')).not.toHaveTextContent('more than your plan');
    expect(screen.getByTestId('ai-plan-card')).toHaveTextContent('3 agents at once');
    expect(screen.getByTestId('ai-plan-card')).toHaveTextContent(
      'Fits your Claude plan. No extra AI charge from Guildwise.',
    );
    expect(screen.getByTestId('crew-option-product')).toHaveTextContent('Ada’s pick');
  });

  it('does not say the full crew needs more capacity on a plan that runs five', () => {
    mount('full', { state: 'known', seats: 5, label: 'AI' });
    expect(screen.queryByTestId('crew-over-full')).toBeNull();
    expect(screen.getByTestId('crew-option-full')).not.toHaveTextContent('Needs more AI capacity');
    expect(screen.getByTestId('ai-plan-card')).toHaveTextContent('5 agents at once');
  });

  it.each([
    ['unknown', { state: 'unknown' } as AiSeats, 'Not known yet'],
    ['none', { state: 'none' } as AiSeats, 'Sign in to your AI'],
    ['waiting', { state: 'waiting' } as AiSeats, ''],
  ])('shows no warning while the seat count is %s', (_n, seats, text) => {
    mount('full', seats);
    expect(screen.queryByTestId('crew-over-full')).toBeNull();
    expect(screen.getByTestId('crew-summary')).not.toHaveTextContent('more than your plan');
    const card = screen.getByTestId('ai-plan-card');
    expect(card).not.toHaveTextContent('This crew wants');
    expect(card).toHaveAttribute('data-state', seats.state);
    if (text) expect(card).toHaveTextContent(text);
  });

  it('lists the crew with names, titles and the DevOps engineer that comes with the computer', () => {
    mount('solo', claude3);
    const roles = screen.getByTestId('crew-roles');
    for (const n of ['Margaret', 'Linus', 'Edsger']) expect(within(roles).getByText(n)).toBeTruthy();
    expect(screen.getByTestId('crew-devops')).toHaveTextContent('DevOps, comes with Desk');
    expect(crewSummary(crewPreset('solo'), false)).toBe('Solo builder: 3 agents and the DevOps engineer');
    expect(crewSummary(crewPreset('solo'), false, 'Forge')).toBe('Solo builder: 3 agents and Forge');
  });

  it('chooses a crew', async () => {
    const onChange = vi.fn();
    render(
      <MemoryRouter>
        <CrewPicker value="solo" onChange={onChange} seats={claude3} />
      </MemoryRouter>,
      { wrapper: withMe() },
    );
    await userEvent.setup().click(screen.getByRole('radio', { name: /Full crew/ }));
    expect(onChange).toHaveBeenCalledWith('full');
  });
});

describe("the CEO's pick", () => {
  it("names the CEO's configured name", () => {
    render(
      <MemoryRouter>
        <CrewPicker value="product" onChange={() => {}} seats={claude3} computerName="Desk" />
      </MemoryRouter>,
      { wrapper: withMe(meNamed('Morgana')) },
    );
    expect(screen.getByTestId('crew-option-product')).toHaveTextContent('Morgana’s pick');
    expect(screen.getByTestId('crew-option-product')).not.toHaveTextContent('Ada’s pick');
  });
});
