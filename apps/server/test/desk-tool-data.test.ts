import { randomUUID } from 'node:crypto';
import { DeskItemDtoSchema } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { toDeskDto } from '../src/queries/desk.ts';

// No database: the desk row is built by hand, as the desk query returns it.
const row = (kind: string, subkind: string, data: Record<string, unknown> | null) => ({
  id: randomUUID(),
  org_id: randomUUID(),
  project_id: randomUUID(),
  kind,
  subkind,
  status: 'open',
  routed_to: 'manager',
  title: 'Install Node.js 22 on Sam’s PC',
  body: '',
  doing: '',
  options: [],
  recommendation: null,
  blocking: false,
  pinned: false,
  affected_card_ids: [],
  asked_by_kind: 'system',
  asked_by_agent_id: null,
  agent_name: null,
  asked_by_role: null,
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

const stored = (over: Record<string, unknown> = {}) => ({
  workstationId: randomUUID(),
  workstationName: 'Sam’s PC',
  requestId: randomUUID(),
  toolId: 'node',
  toolLabel: 'Node.js 22',
  toolVersion: '22.23.5',
  toolSizeBytes: 31_000_000,
  onList: true,
  needsPasskey: false,
  toolWhy: 'the Next.js project can build',
  agentName: 'Ken',
  ...over,
});

describe('desk DTO of tool items', () => {
  it('keeps the tool, the trusted-list flag and the passkey flag the Desk renders', () => {
    const data = stored({ onList: false, needsPasskey: true });
    const out = dto(row('tool', 'off_list', data));
    expect(out.data).toEqual({
      workstationId: data.workstationId,
      workstationName: 'Sam’s PC',
      toolId: 'node',
      toolLabel: 'Node.js 22',
      toolVersion: '22.23.5',
      toolSizeBytes: 31_000_000,
      onList: false,
      needsPasskey: true,
      toolWhy: 'the Next.js project can build',
      agentName: 'Ken',
    });
  });

  it('an on-list item keeps onList true and passes the response schema', () => {
    const out = dto(row('tool', 'on_list', stored()));
    const parsed = DeskItemDtoSchema.safeParse(out);
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.data?.onList).toBe(true);
    expect(parsed.success && parsed.data.data?.needsPasskey).toBe(false);
  });

  it('never passes the request id or anything the runner did not send as tool data', () => {
    const out = dto(
      row('tool', 'on_list', stored({ url: 'https://example.test/node.tar.gz', sha256: 'ab', path: '/x' })),
    );
    expect(out.data).not.toHaveProperty('requestId');
    expect(out.data).not.toHaveProperty('url');
    expect(out.data).not.toHaveProperty('sha256');
    expect(out.data).not.toHaveProperty('path');
  });

  it('drops tool values of the wrong type or length', () => {
    const out = dto(
      row(
        'tool',
        'on_list',
        stored({ toolLabel: 'x'.repeat(81), toolSizeBytes: 1.5, onList: 'yes', needsPasskey: 1 }),
      ),
    );
    expect(out.data).not.toHaveProperty('toolLabel');
    expect(out.data).not.toHaveProperty('toolSizeBytes');
    expect(out.data).not.toHaveProperty('onList');
    expect(out.data).not.toHaveProperty('needsPasskey');
    expect(DeskItemDtoSchema.safeParse(out).success).toBe(true);
  });

  it('another kind with the same keys does not get the tool data', () => {
    const out = dto(row('question', 'something', stored()));
    expect(out.data).not.toHaveProperty('onList');
    expect(out.data).not.toHaveProperty('needsPasskey');
  });
});
