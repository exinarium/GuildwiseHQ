import { randomUUID } from 'node:crypto';
import { DeskItemDtoSchema } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { toDeskDto } from '../src/queries/desk.ts';

// No database: the desk row is built by hand, as the desk query returns it.
const row = (subkind: string, data: Record<string, unknown> | null) => ({
  id: randomUUID(),
  org_id: randomUUID(),
  project_id: randomUUID(),
  kind: 'approval',
  subkind,
  status: 'open',
  routed_to: 'manager',
  title: 'Ada recommends: Hire a junior tester for SHOP',
  body: 'Cards wait for a tester.',
  doing: '',
  options: [],
  recommendation: 'accept',
  blocking: false,
  pinned: false,
  affected_card_ids: [],
  asked_by_kind: 'agent',
  asked_by_agent_id: null,
  agent_name: 'Ada',
  asked_by_role: 'ceo',
  card_id: null,
  data,
  dedup_ledger_ids: [],
  answer: null,
  answer_option: null,
  answered_at: null,
  answered_by: null,
  answered_by_name: null,
  escalation_trail: [],
  triage: 'none',
  addressee_user_id: null,
  created_at: new Date('2026-12-16T10:00:00Z'),
  updated_at: new Date('2026-12-16T10:00:00Z'),
});

const dto = (r: ReturnType<typeof row>) => toDeskDto(r, randomUUID(), new Map(), new Map());

describe('desk DTO of a CEO recommendation', () => {
  it('names the action class and action, and nothing of its parameters', () => {
    const out = dto(
      row('ceo_recommendation', {
        actionId: randomUUID(),
        class: 'agent.hire',
        action: 'hire',
        params: { roleKey: 'tester', secretish: 'x' },
        subjectId: randomUUID(),
      }),
    );
    expect(out.data).toEqual({ actionClass: 'agent.hire', action: 'hire' });
    expect(DeskItemDtoSchema.safeParse(out).success).toBe(true);
  });

  it('adds no class to another subkind', () => {
    const out = dto(row('devops', { class: 'agent.hire', action: 'hire', workstationId: 'w1' }));
    expect(out.data).not.toHaveProperty('actionClass');
  });
});
