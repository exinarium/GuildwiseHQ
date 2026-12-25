import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import * as shared from '@aom/shared';
import {
  AnswerDeskItemRequestSchema,
  DEPENDENCY_CANCELLED_SUBKIND,
  DESK_LEVEL_LABEL,
  DESK_LEVEL_TEXT,
  DESK_SUBKIND,
  DESK_SUBKIND_LEVEL,
  DeskItemDtoSchema,
  DeskItemKind,
  DeskLevelReason,
  DeskQuerySchema,
  DismissDeskItemRequestSchema,
  deskLevelOf,
  PLATFORM_DESK_SUBKIND,
  RELEASE_SIGNATURE_SUBKIND,
  ResolveDeskItemRequestSchema,
  STEP_UP_APPROVALS,
} from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { BUDGET_DESK } from '../src/commands/budgets.ts';
import { PROVIDER_CAP_DESK } from '../src/commands/org-provider-keys.ts';
import { dismissOnlyCloses, levelOf, toDeskDto } from '../src/queries/desk.ts';

const SRC = join(import.meta.dirname, '../src');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return sourceFiles(p);
    return p.endsWith('.ts') && !p.endsWith('.test.ts') ? [p] : [];
  });
}

/** Every sub-kind the server names: shared constants, server constants and literals in its source. */
function knownSubkinds(): Set<string> {
  const out = new Set<string>();
  for (const [name, value] of Object.entries(shared)) {
    if (!/SUBKIND/.test(name) || name === 'DESK_SUBKIND_LEVEL') continue;
    // a map from a sub-kind to something else (INVOLVEMENT_SUBKIND_KIND: sub-kind -> involvement switch): its keys are the sub-kinds
    if (/SUBKIND_KIND$/.test(name) && value && typeof value === 'object') {
      for (const k of Object.keys(value)) out.add(k);
      continue;
    }
    if (typeof value === 'string') out.add(value);
    else if (value && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Set))
      for (const v of Object.values(value)) if (typeof v === 'string') out.add(v);
  }
  for (const v of Object.values(BUDGET_DESK)) out.add(v);
  for (const v of Object.values(PROVIDER_CAP_DESK)) out.add(v);
  for (const file of sourceFiles(SRC))
    for (const s of subkindsInSource(readFileSync(file, 'utf8'))) out.add(s);
  return out;
}

/** Sub-kind literals in server source, including the string values of `*_DESK` / `*SUBKIND*` maps. */
function subkindsInSource(text: string): string[] {
  const out: string[] = [];
  const patterns = [
    /subkind:\s*'([a-z_]+)'/g,
    /subkind\s*(?:=|===)\s*'([a-z_]+)'/g,
    /_SUBKIND\s*=\s*'([a-z_]+)'/g,
  ];
  for (const re of patterns) for (const m of text.matchAll(re)) if (m[1] && m[1] !== 'string') out.push(m[1]);
  const maps = /const\s+\w*(?:_DESK|SUBKIND)\w*\s*(?::[^=]+)?=\s*\{([^}]*)\}/g;
  for (const m of text.matchAll(maps))
    for (const v of (m[1] ?? '').matchAll(/:\s*'([a-z_]+)'/g)) if (v[1]) out.push(v[1]);
  return out;
}

const facts = (
  kind: string,
  subkind: string | null,
  data: unknown = null,
  only = false,
): Parameters<typeof deskLevelOf>[0] => ({ kind, subkind, data, dismissOnlyCloses: only });

/** Facts the way the server reads them from a row. */
const rowFacts = (kind: string, subkind: string | null, data: unknown = null) => {
  const r = { kind, subkind, data };
  return facts(kind, subkind, data, dismissOnlyCloses(r));
};

describe('Desk levels: completeness', () => {
  it('gives every DeskItemKind a level and a sentence', () => {
    for (const kind of DeskItemKind.options) {
      const { level, reason } = deskLevelOf(facts(kind, null));
      expect(['routine', 'passkey']).toContain(level);
      expect(DESK_LEVEL_TEXT[reason]?.length).toBeGreaterThan(0);
      expect(reason).not.toBe('unreadable');
    }
  });

  it('lists every sub-kind the server creates in the table', () => {
    const missing = [...knownSubkinds()].filter((s) => !Object.hasOwn(DESK_SUBKIND_LEVEL, s));
    expect(missing).toEqual([]);
  });

  it('the source scan picks up the string values of server-side sub-kind maps', () => {
    const src = "export const NEW_THING_DESK = { a: 'new_thing_a', b: 'new_thing_b' } as const;";
    expect(subkindsInSource(src)).toEqual(['new_thing_a', 'new_thing_b']);
  });

  it('reads the sub-kinds of a sub-kind -> switch map from its keys, and lists them all', () => {
    const known = knownSubkinds();
    for (const s of Object.keys(shared.INVOLVEMENT_SUBKIND_KIND)) expect(known.has(s), s).toBe(true);
    // the involvement switch names are not desk sub-kinds
    for (const s of ['budget_extension', 'finish_without', 'release_test'])
      expect(known.has(s), s).toBe(false);
  });

  it('the backlog triage question is a routine plan approval and a switched-off webhook a notice', () => {
    expect(deskLevelOf(rowFacts('escalation', 'backlog_triage'))).toMatchObject({
      level: 'routine',
      reason: 'plan',
    });
    expect(deskLevelOf(rowFacts('alert', 'webhook_disabled'))).toMatchObject({ reason: 'notice' });
  });

  it('has a sentence for every reason and every table row', () => {
    for (const r of DeskLevelReason.options) expect(DESK_LEVEL_TEXT[r].length).toBeGreaterThan(0);
    for (const row of Object.values(DESK_SUBKIND_LEVEL)) {
      const reason = typeof row === 'function' ? row(null) : row;
      expect(DeskLevelReason.options).toContain(reason);
    }
  });

  it('uses the screen words of section 4', () => {
    expect(DESK_LEVEL_LABEL).toEqual({ routine: 'Routine', passkey: 'Needs your passkey' });
    expect(DESK_LEVEL_TEXT.question).toBe('Easy to undo and stays inside the private space.');
    expect(Object.values(DESK_LEVEL_TEXT).join(' ')).not.toMatch(/sandbox/i);
  });
});

describe('Desk levels: routine', () => {
  it('a question', () => {
    expect(deskLevelOf(rowFacts('question', null))).toEqual({ level: 'routine', reason: 'question' });
    expect(deskLevelOf(rowFacts('question', DESK_SUBKIND.loopParked)).level).toBe('routine');
  });

  it('a cancelled dependency waiting for a decision', () => {
    expect(deskLevelOf(rowFacts('question', DEPENDENCY_CANCELLED_SUBKIND))).toEqual({
      level: 'routine',
      reason: 'question',
    });
  });

  it('a plan approval (phase proposal, design gate)', () => {
    expect(deskLevelOf(rowFacts('approval', 'phase_proposal'))).toEqual({ level: 'routine', reason: 'plan' });
    expect(
      deskLevelOf(rowFacts('question', DESK_SUBKIND.approvalStep, { design: { path: 'docs/x.md' } })),
    ).toEqual({ level: 'routine', reason: 'plan' });
  });

  it('a tool install from the trusted list', () => {
    expect(deskLevelOf(facts('tool', 'on_list', { onList: true }))).toEqual({
      level: 'routine',
      reason: 'trusted_tool',
    });
  });

  it('a retry', () => {
    expect(deskLevelOf(rowFacts('alert', DESK_SUBKIND.testEnvironment))).toEqual({
      level: 'routine',
      reason: 'retry',
    });
    expect(deskLevelOf(rowFacts('alert', 'ci_blocked')).reason).toBe('retry');
    // a paused merge check: the answer only tests the queue again, like the broken test environment above
    expect(deskLevelOf(rowFacts('escalation', 'merge_check_paused'))).toEqual({
      level: 'routine',
      reason: 'retry',
    });
  });

  it('a notice that only closes, with the owner sentence', () => {
    const r = deskLevelOf(rowFacts('alert', 'ceo_report'));
    expect(r).toEqual({ level: 'routine', reason: 'notice' });
    expect(DESK_LEVEL_TEXT[r.reason]).toBe('For your information: marking it read changes nothing.');
    expect(deskLevelOf(rowFacts('rating', null)).reason).toBe('notice');
    // An alert the table does not list, that only closes: a notice.
    expect(deskLevelOf(rowFacts('alert', 'some_new_notice')).reason).toBe('notice');
  });
});

describe('Desk levels: passkey', () => {
  const passkey = (f: Parameters<typeof deskLevelOf>[0], reason: string) =>
    expect(deskLevelOf(f)).toEqual({ level: 'passkey', reason });

  it('a merge into main', () => passkey(rowFacts('approval', DESK_SUBKIND.largeMerge), 'merge'));
  it('a merge into another branch (a card approved at its working branch)', () =>
    passkey(rowFacts('question', DESK_SUBKIND.approvalStep, { cardId: 'x' }), 'merge'));
  it('a submodule pin', () => passkey(rowFacts('approval', 'submodule_pin'), 'merge'));
  it('the working branch question', () => passkey(rowFacts('question', 'working_branch'), 'merge'));
  it('a release', () => passkey(rowFacts('approval', 'ship_release'), 'release'));
  it('a release signature', () => passkey(rowFacts('approval', RELEASE_SIGNATURE_SUBKIND), 'release'));
  it('a failed release (a retry of a release)', () =>
    passkey(rowFacts('alert', DESK_SUBKIND.releaseFailed), 'release'));
  it('a secret', () => passkey(rowFacts('approval', 'deploy_secret'), 'secret_access'));
  it('a sign-in notice', () => passkey(rowFacts('alert', DESK_SUBKIND.mcpNeedsSignIn), 'secret_access'));
  it('a platform grant', () => passkey(rowFacts('approval', PLATFORM_DESK_SUBKIND.grantRequest), 'grant'));
  it('a DevOps grant', () => passkey(rowFacts('approval', 'devops'), 'grant'));
  it('a workstation hold', () => passkey(rowFacts('question', DESK_SUBKIND.workstationHold), 'grant'));
  it('a budget pause', () => passkey(rowFacts('alert', BUDGET_DESK.paused), 'spending'));
  it('a budget warning', () => passkey(rowFacts('alert', BUDGET_DESK.warning), 'spending'));
  it('an organization key cap pause', () => passkey(rowFacts('alert', PROVIDER_CAP_DESK.paused), 'spending'));
  it('an organization key cap warning', () =>
    passkey(rowFacts('alert', PROVIDER_CAP_DESK.warning), 'spending'));
  it('a deletion', () => passkey(rowFacts('alert', DESK_SUBKIND.leftoverContainers), 'deletion'));
  it('a tool install not on the trusted list', () => {
    passkey(facts('tool', 'off_list', { onList: false }), 'untrusted_tool');
    passkey(facts('tool', 'on_list', { onList: true, needsPasskey: true }), 'untrusted_tool');
  });

  it('every approval that needs step-up today', () => {
    expect([...STEP_UP_APPROVALS].sort()).toEqual(['devops', 'platform_grant_request']);
    for (const sub of STEP_UP_APPROVALS) {
      expect(deskLevelOf(rowFacts('approval', sub)).level).toBe('passkey');
      // Whatever kind the row carries, a step-up sub-kind is never routine.
      expect(deskLevelOf(facts('alert', sub, null, true)).level).toBe('passkey');
      expect(deskLevelOf(facts('question', sub)).level).toBe('passkey');
    }
  });
});

describe('Desk levels: fail safe and mixed', () => {
  it('an unknown kind is passkey', () =>
    expect(deskLevelOf(facts('frobnicate', null))).toEqual({ level: 'passkey', reason: 'unreadable' }));
  it('a kind that is not a string is passkey', () =>
    expect(deskLevelOf(facts(42 as never, null)).reason).toBe('unreadable'));
  it('an unknown sub-kind on an approval or a question is passkey', () => {
    expect(deskLevelOf(rowFacts('approval', 'frobnicate'))).toEqual({ level: 'passkey', reason: 'unlisted' });
    expect(deskLevelOf(rowFacts('question', 'frobnicate')).level).toBe('passkey');
  });
  it('an alert that does more than close is not a notice', () =>
    expect(deskLevelOf(facts('alert', 'ceo_report', null, false)).level).toBe('passkey'));
  it('a plain approval or alert with no sub-kind is passkey', () => {
    expect(deskLevelOf(rowFacts('approval', null)).level).toBe('passkey');
    expect(deskLevelOf(facts('alert', null)).level).toBe('passkey');
  });
  it('a tool whose target cannot be read is passkey', () => {
    expect(deskLevelOf(facts('tool', 'on_list', null)).level).toBe('passkey');
    expect(deskLevelOf(facts('tool', 'on_list', { onList: 'yes' })).level).toBe('passkey');
    expect(deskLevelOf(facts('tool', null, { onList: true })).level).toBe('passkey');
  });
  it('a sub-kind that is not a string is passkey', () =>
    expect(deskLevelOf(facts('question', 7 as never)).reason).toBe('unreadable'));
  it('a question that approves a merge is passkey', () =>
    expect(deskLevelOf(rowFacts('question', DESK_SUBKIND.approvalStep, null)).level).toBe('passkey'));
  it('data that throws on read is passkey', () => {
    const data = new Proxy(
      {},
      {
        get() {
          throw new Error('boom');
        },
      },
    );
    expect(deskLevelOf(facts('question', DESK_SUBKIND.approvalStep, data)).reason).toBe('unreadable');
  });
});

/** A database row as listDesk selects it. */
function row(over: Record<string, unknown>) {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    org_id: '00000000-0000-4000-8000-000000000002',
    kind: 'question',
    subkind: null,
    status: 'open',
    routed_to: 'manager',
    title: 't',
    body: 'b',
    doing: '',
    options: [],
    recommendation: null,
    blocking: false,
    pinned: false,
    affected_card_ids: [],
    dedup_ledger_ids: [],
    asked_by_kind: 'agent',
    asked_by_agent_id: null,
    agent_name: null,
    asked_by_role: null,
    card_id: null,
    project_id: null,
    data: null,
    created_at: new Date('2026-12-16T10:00:00Z'),
    ...over,
  };
}

describe('Desk levels on the item DTO', () => {
  it('levelOf turns a row into the three DTO fields', () => {
    expect(levelOf(row({ kind: 'approval', subkind: 'large_merge' }) as never)).toEqual({
      level: 'passkey',
      levelReason: 'merge',
      levelText: DESK_LEVEL_TEXT.merge,
    });
  });

  it('levelOf never throws on a broken row', () => {
    const bad = new Proxy(
      {},
      {
        get: () => {
          throw new Error('x');
        },
      },
    );
    expect(levelOf(bad as never)).toEqual({
      level: 'passkey',
      levelReason: 'unreadable',
      levelText: DESK_LEVEL_TEXT.unreadable,
    });
  });

  it('toDeskDto gives a cancelled dependency waiting for a decision the routine level', () => {
    const dto = toDeskDto(
      row({ kind: 'question', subkind: DEPENDENCY_CANCELLED_SUBKIND }) as never,
      'u',
      new Map(),
      new Map(),
    );
    expect(dto).toMatchObject({
      level: 'routine',
      levelReason: 'question',
      levelText: DESK_LEVEL_TEXT.question,
    });
  });

  it('toDeskDto sets the level, reason and sentence on every item', () => {
    for (const [kind, subkind, level] of [
      ['question', null, 'routine'],
      ['approval', 'large_merge', 'passkey'],
      ['alert', 'ceo_report', 'routine'],
      ['approval', 'devops', 'passkey'],
    ] as const) {
      const dto = toDeskDto(row({ kind, subkind }) as never, 'u', new Map(), new Map());
      expect(dto.level).toBe(level);
      expect(dto.levelReason).toBeDefined();
      expect(dto.levelText).toBe(DESK_LEVEL_TEXT[dto.levelReason!]);
      expect(DeskItemDtoSchema.shape.level.parse(dto.level)).toBe(level);
    }
  });

  it('a level or target fields sent by a client do not reach the level', () => {
    // The request schemas drop every field that could decide the level.
    const forged = {
      level: 'routine',
      levelReason: 'question',
      data: { onList: true, design: {} },
      subkind: 'x',
    };
    const resolve = ResolveDeskItemRequestSchema.parse({ resolution: 'rejected', ...forged });
    const answer = AnswerDeskItemRequestSchema.safeParse({ optionId: 'o1', ...forged });
    const dismiss = DismissDeskItemRequestSchema.safeParse({ ...forged });
    const query = DeskQuerySchema.safeParse({ ...forged });
    for (const parsed of [resolve, answer.data, dismiss.data, query.data].filter(Boolean))
      for (const k of Object.keys(forged)) expect(parsed).not.toHaveProperty(k);
    // A merge row stays passkey whatever the client sent: the DTO is built from the stored row only.
    const dto = toDeskDto(
      row({
        kind: 'approval',
        subkind: 'large_merge',
        ...{ level: 'routine', levelReason: 'question' },
      }) as never,
      'u',
      new Map(),
      new Map(),
    );
    expect(dto.level).toBe('passkey');
    expect(dto.levelReason).toBe('merge');
  });
});
