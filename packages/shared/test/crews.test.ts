import { describe, expect, it } from 'vitest';
import {
  type AiSeats,
  BUILTIN_ROLES,
  CREW_PRESETS,
  crewPreset,
  HireCrewRequestSchema,
  seatCheck,
} from '../src/index.ts';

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
