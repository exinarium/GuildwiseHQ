import type { DesignApprovalDto } from '@aom/shared';
import { render as rtlRender, screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import { describe, expect, it } from 'vitest';
import { ApprovalDesign, DesignApprovalHistory } from '../components/DesignGatePanel.tsx';
import { withMe } from './ceo-fixtures.tsx';

/** The panel shows the CEO's name, read from the signed-in person (nobody here: Ada). */
const render = (ui: ReactElement) => rtlRender(ui, { wrapper: withMe() });

const dto = (over: Partial<DesignApprovalDto> = {}): DesignApprovalDto => ({
  route: 'architect',
  state: 'approved',
  sendBacks: 0,
  limit: 2,
  decidedBy: {
    role: 'architect',
    name: 'Grace',
    at: '2026-12-22T00:00:00.000Z',
    note: 'covers every criterion',
  },
  lastSendBack: null,
  ...over,
});

describe('DesignApprovalHistory', () => {
  it('shows the architect who approved the design', () => {
    render(<DesignApprovalHistory approval={dto()} />);
    expect(screen.getByTestId('design-approved-by').textContent).toBe(
      'Design approved by Grace (architect): covers every criterion',
    );
  });

  it('shows Ada and the owner as the approver', () => {
    const { unmount } = render(
      <DesignApprovalHistory
        approval={dto({
          route: 'ada',
          decidedBy: { role: 'ada', name: 'Ada', at: '2026-12-22T00:00:00.000Z', note: null },
        })}
      />,
    );
    expect(screen.getByTestId('design-approved-by').textContent).toBe('Design approved by Ada (Ada)');
    unmount();
    render(
      <DesignApprovalHistory
        approval={dto({
          route: 'owner',
          decidedBy: { role: 'owner', name: 'Pieter', at: '2026-12-22T00:00:00.000Z', note: null },
        })}
      />,
    );
    expect(screen.getByTestId('design-approved-by').textContent).toBe('Design approved by you (you)');
  });

  it('shows the reasons of the last send-back and the count while the design is open', () => {
    render(
      <DesignApprovalHistory
        approval={dto({
          route: 'ada',
          state: 'with_ada',
          sendBacks: 2,
          decidedBy: null,
          lastSendBack: {
            role: 'architect',
            name: 'Grace',
            reasons: ['The hands-off test is not addressed', 'No rollback plan'],
            at: '2026-12-22T00:00:00.000Z',
          },
        })}
      />,
    );
    expect(screen.queryByTestId('design-approved-by')).toBeNull();
    expect(screen.getByTestId('design-approval-state').textContent).toContain('Ada decides the design.');
    expect(screen.getByTestId('design-approval-state').textContent).toContain('Send-backs: 2 of 2.');
    const reasons = screen.getByTestId('design-sendback-reasons');
    expect(reasons.textContent).toContain('The hands-off test is not addressed');
    expect(reasons.textContent).toContain('No rollback plan');
  });

  it('is shown above the design report on the approval panel', () => {
    render(
      <ApprovalDesign
        defaultOpen={false}
        design={{ reportPath: 'docs/x.md', summary: 'Build it', highRiskPaths: [] } as never}
        designApproval={dto({
          state: 'with_ada',
          route: 'ada',
          sendBacks: 2,
          decidedBy: null,
          lastSendBack: {
            role: 'architect',
            name: 'Grace',
            reasons: ['Gap'],
            at: '2026-12-22T00:00:00.000Z',
          },
        })}
      />,
    );
    expect(screen.getByTestId('design-sendback-reasons').textContent).toContain('Gap');
  });
});
