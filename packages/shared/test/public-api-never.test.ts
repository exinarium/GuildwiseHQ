import { describe, expect, it } from 'vitest';
import {
  API_SCOPES,
  type ApiScope,
  DESK_SUBKIND,
  DESK_SUBKIND_LEVEL,
  deskLevelOf,
  ENVIRONMENT_DESK_SUBKINDS,
  KEY_NEVER_SUBKINDS,
  keyMayCloseDeskItem,
  reservedKeyOfDesk,
} from '../src/index.ts';

const SCOPE_SETS: Array<[string, Set<ApiScope>]> = [
  ['environment', new Set<ApiScope>(['desk:answer:environment'])],
  ['all', new Set<ApiScope>(['desk:answer:all', 'desk:answer:environment'])],
  ['every scope', new Set<ApiScope>(API_SCOPES)],
];

const facts = (subkind: string | null, kind = 'question') => ({
  kind,
  subkind,
  data: {},
  dismissOnlyCloses: false,
  ownerKeeps: () => true,
});

describe('keyMayCloseDeskItem', () => {
  const subkinds = Object.keys(DESK_SUBKIND_LEVEL);

  it.each(SCOPE_SETS)(
    'refuses every passkey-level, reserved and never-listed sub-kind for %s',
    (_n, scopes) => {
      for (const sub of subkinds) {
        for (const kind of ['question', 'escalation', 'approval', 'alert']) {
          const f = facts(sub, kind);
          const r = keyMayCloseDeskItem(f, scopes);
          if (deskLevelOf(f).level === 'passkey') expect(r, `${kind}:${sub}`).not.toBeNull();
          if (reservedKeyOfDesk(kind, sub)) expect(r, `${kind}:${sub}`).not.toBeNull();
          if (KEY_NEVER_SUBKINDS.has(sub)) expect(r, `${kind}:${sub}`).not.toBeNull();
        }
      }
    },
  );

  it('refuses a recipe_approval item as a security approval (a passkey-level grant)', () => {
    expect(
      keyMayCloseDeskItem(facts('recipe_approval', 'approval'), SCOPE_SETS[1]?.[1] as Set<ApiScope>),
    ).toBe('security_approval');
  });

  it('lets desk:answer:environment close only environment items', () => {
    const scopes = SCOPE_SETS[0]?.[1] as Set<ApiScope>;
    for (const sub of subkinds) {
      const r = keyMayCloseDeskItem(facts(sub), scopes);
      if (r === null) expect(ENVIRONMENT_DESK_SUBKINDS.has(sub), sub).toBe(true);
    }
    expect(keyMayCloseDeskItem(facts(DESK_SUBKIND.environmentProblem), scopes)).toBeNull();
    expect(keyMayCloseDeskItem(facts('spec_needed'), scopes)).toBe('not_environment');
  });

  it('desk:answer:all passes a plain routine question, still not an owner-reserved one', () => {
    const all = SCOPE_SETS[1]?.[1] as Set<ApiScope>;
    expect(keyMayCloseDeskItem(facts(DESK_SUBKIND.environmentProblem), all)).toBeNull();
    expect(keyMayCloseDeskItem(facts('manual_qa'), all)).not.toBeNull();
    expect(keyMayCloseDeskItem(facts('spec_needed'), all)).toBeNull();
  });

  it('refuses an unknown kind and sub-kind (fail safe)', () => {
    for (const [, s] of SCOPE_SETS) {
      expect(keyMayCloseDeskItem(facts('nope', 'weird'), s)).not.toBeNull();
      expect(keyMayCloseDeskItem(facts('nope'), s)).not.toBeNull();
    }
  });
});
