import { describe, expect, it } from 'vitest';
import { consultationEvents } from '../src/events/consultation.ts';
import { ConsultationEndReason, groupApprovalLines } from '../src/index.ts';

const base = { requestedAt: '2026-12-24T14:00:00.000Z', deadlineAt: '2026-12-24T14:15:00.000Z' };

describe('the approval of a group an agent asks for', () => {
  it('shows one line per step: asked, then approved, refused or fallen back, then each ignored late decision', () => {
    expect(groupApprovalLines({ ...base, status: 'pending' })).toEqual([
      "Asked for a group; waiting for Ada's approval until 2026-12-24T14:15:00.000Z.",
    ]);
    expect(groupApprovalLines({ ...base, status: 'approved', decidedAt: 'T1' })[1]).toBe(
      'Ada approved the group at T1.',
    );
    expect(groupApprovalLines({ ...base, status: 'refused', reason: 'Ask Kim alone' })[1]).toBe(
      'Ada refused the group: Ask Kim alone',
    );
    const fell = groupApprovalLines(
      {
        ...base,
        status: 'fallback',
        fallback: { reason: 'group_not_approved', why: 'no_ada', consultationId: 'C2' },
        ignored: [{ by: 'ada', at: 'T2', attempted: 'refuse' }],
      },
      (id) => (id === 'ada' ? 'Ada' : id),
    );
    expect(fell[1]).toBe(
      'Not approved (no active Ada): the first colleague was asked alone in consultation C2.',
    );
    expect(fell[2]).toBe('A late refuse by Ada at T2 was ignored (already decided).');
    expect(
      groupApprovalLines({
        ...base,
        status: 'fallback',
        fallback: {
          reason: 'group_not_approved',
          why: 'timeout',
          consultationId: null,
          refused: 'over the limit',
        },
      })[1],
    ).toContain('could not be asked (over the limit)');
  });

  it('has the two end reasons and the events of every step', () => {
    expect(ConsultationEndReason.options).toEqual(
      expect.arrayContaining(['group_refused', 'group_not_approved']),
    );
    const names = consultationEvents.map((e) => e.shape.type.value);
    expect(names).toEqual(
      expect.arrayContaining([
        'ConsultationGroupApprovalRequested',
        'ConsultationGroupApproved',
        'ConsultationGroupRefused',
        'ConsultationGroupFellBack',
        'ConsultationGroupDecisionIgnored',
      ]),
    );
  });
});
