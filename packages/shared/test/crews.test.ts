import { describe, expect, it } from 'vitest';
import {
  type AiSeats,
  aiSeatsOf,
  BUILTIN_ROLES,
  CREW_PRESETS,
  crewPreset,
  HireCrewRequestSchema,
  type RuntimeInfo,
  seatCheck,
} from '../src/index.ts';

const claude = (
  accounts: Array<{ key?: string; email?: string; plan?: string; source?: string; login?: string }>,
): RuntimeInfo =>
  ({
    id: 'claude-code',
    version: '1',
    available: true,
    capabilities: [],
    accounts: accounts.map((a, i) => ({
      key: a.key ?? `acct${i}`,
      main: i === 0,
      source: a.source ?? 'default',
      email: a.email,
      plan: a.plan,
      login: a.login ?? 'ok',
      usage: 'ok',
    })),
  }) as RuntimeInfo;

const rt = (id: string, extra: Partial<RuntimeInfo> = {}): RuntimeInfo => ({
  id,
  version: '1',
  available: true,
  capabilities: [],
  ...extra,
});

const ws = (runtimes: RuntimeInfo[], id = 'w1', status = 'active') => ({ id, status, runtimes });

describe('crew presets', () => {
  it('has the three crews with their words, sizes and seat needs', () => {
    expect(CREW_PRESETS.map((c) => c.id)).toEqual(['solo', 'product', 'full']);
    expect(CREW_PRESETS.map((c) => c.name)).toEqual(['Solo builder', 'Product crew', 'Full crew']);
    expect(CREW_PRESETS.map((c) => c.slots.length)).toEqual([3, 5, 7]);
    expect(CREW_PRESETS.map((c) => c.seatNeed)).toEqual([1, 3, 5]);
    expect(crewPreset('solo').whenToUse).toBe('One builder and a reviewer. For small sites and scripts.');
    expect(crewPreset('product').adasPick).toBe(true);
    expect(crewPreset('full').slots.map((s) => s.name)).toEqual([
      'Margaret',
      'Olga',
      'Linus',
      'Grace',
      'Edsger',
      'Barbara',
      'Hopper',
    ]);
  });

  it('only uses built-in roles that can be hired, at a seniority the role has', () => {
    for (const c of CREW_PRESETS)
      for (const s of c.slots) {
        const role = BUILTIN_ROLES.find((r) => r.key === s.roleKey);
        expect(role, s.roleKey).toBeTruthy();
        expect(['devops', 'ceo']).not.toContain(s.roleKey);
        expect(role?.seniorityLevels).toContain(s.seniority);
      }
  });

  it('has unique names within a crew', () => {
    for (const c of CREW_PRESETS) expect(new Set(c.slots.map((s) => s.name)).size).toBe(c.slots.length);
  });

  it('accepts a crew hire request', () => {
    expect(HireCrewRequestSchema.safeParse({ crewId: 'full' }).success).toBe(true);
    expect(HireCrewRequestSchema.safeParse({ crewId: 'huge' }).success).toBe(false);
  });
});

describe('seatCheck', () => {
  const known3: AiSeats = { state: 'known', seats: 3, label: 'Claude' };
  it('warns for the full crew on three seats and not for a crew that fits', () => {
    expect(seatCheck(crewPreset('full'), known3)).toBe('over');
    expect(seatCheck(crewPreset('product'), known3)).toBe('fits');
    expect(seatCheck(crewPreset('solo'), known3)).toBe('fits');
  });
  it('never warns when the seat count is not known', () => {
    for (const s of [{ state: 'unknown' }, { state: 'none' }, { state: 'waiting' }] as AiSeats[])
      expect(seatCheck(crewPreset('full'), s)).toBe('unknown');
  });
});

describe('aiSeatsOf', () => {
  it('sizes one Claude Max account at three', () => {
    expect(aiSeatsOf([ws([claude([{ email: 'a@x.io', plan: 'claude_max' }])])])).toEqual({
      state: 'known',
      seats: 3,
      label: 'Claude',
    });
  });
  it('counts the same account on two computers once', () => {
    const r = claude([{ email: 'a@x.io', plan: 'claude_max' }]);
    expect(aiSeatsOf([ws([r], 'w1'), ws([r], 'w2')])).toMatchObject({ state: 'known', seats: 3 });
  });
  it('adds accounts of different providers and calls the label AI', () => {
    expect(aiSeatsOf([ws([claude([{ email: 'a@x.io', plan: 'claude_max' }]), rt('codex')])])).toEqual({
      state: 'known',
      seats: 5,
      label: 'AI',
    });
  });
  it('sizes an API key at four', () => {
    expect(aiSeatsOf([ws([claude([{ source: 'api_key' }])])])).toEqual({
      state: 'known',
      seats: 4,
      label: 'An API key',
    });
  });
  it('is unknown for a plan it cannot size, even beside a known one', () => {
    expect(aiSeatsOf([ws([claude([{ email: 'a@x.io' }])])])).toEqual({ state: 'unknown' });
    expect(aiSeatsOf([ws([claude([{ email: 'a@x.io', plan: 'mystery' }]), rt('codex')])])).toEqual({
      state: 'unknown',
    });
  });
  it('is none without a usable sign-in', () => {
    expect(aiSeatsOf([])).toEqual({ state: 'none' });
    expect(aiSeatsOf([ws([claude([{ email: 'a@x.io', plan: 'claude_max', login: 'expired' }])])])).toEqual({
      state: 'none',
    });
    expect(aiSeatsOf([ws([rt('codex', { auth: 'expired' })])])).toEqual({ state: 'none' });
    expect(aiSeatsOf([ws([claude([{ plan: 'claude_max', email: 'a@x.io' }])], 'w1', 'revoked')])).toEqual({
      state: 'none',
    });
  });
  it('counts a limited runtime', () => {
    const r = claude([{ email: 'a@x.io', plan: 'claude_team' }]);
    expect(aiSeatsOf([ws([{ ...r, usage: 'limited', available: false }])])).toMatchObject({ seats: 3 });
  });
});
