import type { E2eChangeEntry } from '@aom/shared';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { E2eChangesPanel } from '../components/E2eChangesPanel.tsx';

const ID = (n: number) => `0192f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const AT = '2026-12-05T10:00:00.000Z';
const SPEC = 'e2e/combined/specs/d-quiet.spec.ts';

const entry = (n: number, over: Partial<E2eChangeEntry> = {}): E2eChangeEntry => ({
  id: ID(n),
  paths: [SPEC],
  change: 'Remove `allowDocker: true` and reword the comment above it',
  source: 'reviewer',
  at: AT,
  status: 'open',
  ...over,
});

describe('E2E changes panel', () => {
  it('is hidden when the card has no entries', () => {
    const { container } = render(<E2eChangesPanel entries={[]} />);
    expect(container.textContent).toBe('');
    const r = render(<E2eChangesPanel entries={undefined} />);
    expect(r.container.textContent).toBe('');
  });

  it('lists each entry with its path, change, status, source, commit and reason', () => {
    render(
      <E2eChangesPanel
        entries={[
          entry(1),
          entry(2, { status: 'made', commit: 'abcdef0123456789', source: 'refused_builder_handoff' }),
          entry(3, { status: 'not_made', why: 'the spec was removed', source: 'planner' }),
        ]}
      />,
    );
    const items = screen.getAllByTestId('e2e-change');
    expect(items.map((i) => i.dataset.status)).toEqual(['open', 'made', 'not_made']);
    expect(items[0]?.textContent).toContain(SPEC);
    expect(items[0]?.textContent).toContain('Remove `allowDocker: true`');
    expect(items[0]?.textContent).toContain('Recorded by the reviewer');
    expect(screen.getByTestId('e2e-change-commit').textContent).toBe('abcdef0123');
    expect(items[1]?.textContent).toContain('a refused builder handoff');
    expect(screen.getByTestId('e2e-change-why').textContent).toBe('Not made: the spec was removed');
  });
});
