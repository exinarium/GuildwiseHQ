import { describe, expect, it } from 'vitest';
import {
  CEO_READ_BOX_CAPABILITY,
  CeoShiftSchema,
  HARD_NEVER,
  OWNER_ONLY,
  OWNER_ONLY_LABEL,
  OWNER_ONLY_OF_CLASS,
  OWNER_RESERVED_KEYS,
  type OwnerReservedKey,
  ownerOnlyBriefText,
  ownerOnlyOf,
} from '../src/index.ts';

describe('ownerOnlyOf', () => {
  it('maps every HARD_NEVER class to a category', () => {
    for (const cls of HARD_NEVER) expect(ownerOnlyOf({ cls }), cls).toBe(OWNER_ONLY_OF_CLASS[cls]);
    expect(Object.keys(OWNER_ONLY_OF_CLASS).sort()).toEqual([...HARD_NEVER].sort());
  });

  it('gives the class first, then self, secret read, production, reserved key and the item', () => {
    expect(ownerOnlyOf({ cls: 'ceo.policy', targetsSelf: true, production: true })).toBe('own_rights');
    expect(ownerOnlyOf({ cls: 'billing', targetsSelf: true })).toBe('spending');
    expect(ownerOnlyOf({ cls: 'agent.model', targetsSelf: true, secretRead: true })).toBe('own_rights');
    expect(ownerOnlyOf({ cls: 'diag', secretRead: true, production: true })).toBe('secrets');
    expect(ownerOnlyOf({ cls: 'deploy.run', production: true, reservedKey: 'budget_paused' })).toBe(
      'production_release',
    );
    expect(
      ownerOnlyOf({
        cls: 'desk.answer',
        reservedKey: 'devops_destructive',
        item: { kind: 'alert', subkind: 'deploy_secret', data: null },
      }),
    ).toBe('deletion');
  });

  it('keeps reserved release keys owner-only (a delegation does not lift the floor)', () => {
    expect(ownerOnlyOf({ cls: 'deploy.run', reservedKey: 'production_deploy' })).toBe('production_release');
    expect(ownerOnlyOf({ cls: 'desk.answer', reservedKey: 'release_publish' })).toBe('production_release');
    expect(ownerOnlyOf({ cls: 'desk.answer', reservedKey: 'budget_paused' })).toBe('spending');
    expect(ownerOnlyOf({ cls: 'desk.answer', reservedKey: 'devops_destructive' })).toBe('deletion');
    expect(ownerOnlyOf({ cls: 'desk.answer', reservedKey: 'outbound' })).toBeNull();
  });

  it.each([
    ['deploy_secret', 'secrets'],
    ['claude_account_login', 'secrets'],
    ['provider_cap_paused', 'spending'],
    ['budget_paused', 'spending'],
    ['leftover_containers', 'deletion'],
    ['ship_release', 'production_release'],
    ['ceo_permission', 'own_rights'],
  ])('classifies a Desk item %s as %s', (subkind, cat) => {
    expect(ownerOnlyOf({ cls: 'desk.answer', item: { kind: 'alert', subkind, data: null } })).toBe(cat);
  });

  it('leaves the test release the owner hands over (deploy_release, ownerOnly false) to the policy', () => {
    expect(
      ownerOnlyOf({
        cls: 'desk.answer',
        item: { kind: 'approval', subkind: 'deploy_release', data: { ownerOnly: false } },
      }),
    ).toBeNull();
    expect(
      ownerOnlyOf({
        cls: 'desk.answer',
        item: { kind: 'approval', subkind: 'deploy_release', data: { ownerOnly: true } },
      }),
    ).toBe('production_release');
    expect(
      ownerOnlyOf({ cls: 'desk.answer', item: { kind: 'approval', subkind: 'deploy_release', data: null } }),
    ).toBe('production_release');
  });

  it('is null for ordinary work', () => {
    expect(ownerOnlyOf({ cls: 'agent.hire' })).toBeNull();
    expect(ownerOnlyOf({ cls: 'card.cancel' })).toBeNull();
    expect(ownerOnlyOf({ cls: 'deploy.run', production: false })).toBeNull();
    expect(
      ownerOnlyOf({ cls: 'desk.answer', item: { kind: 'question', subkind: null, data: null } }),
    ).toBeNull();
  });

  it('never changes with the delegated reserved keys (the floor is not part of the policy)', () => {
    const keys: OwnerReservedKey[] = [...OWNER_RESERVED_KEYS];
    for (const k of keys) {
      const once = ownerOnlyOf({ cls: 'desk.answer', reservedKey: k });
      expect(ownerOnlyOf({ cls: 'desk.answer', reservedKey: k })).toBe(once);
    }
    // ownerOnlyOf takes no policy at all: its input has no level, switch or delegation field.
    expect(ownerOnlyOf.length).toBe(1);
  });

  it('gives reserved DevOps work that names production its own reason; the fact alone makes nothing owner-only', () => {
    expect(
      ownerOnlyOf({ cls: 'devops.request', reservedKey: 'devops_destructive', devopsProduction: true }),
    ).toBe('production_devops');
    expect(ownerOnlyOf({ cls: 'devops.request', reservedKey: 'devops_destructive' })).toBe('deletion');
    expect(
      ownerOnlyOf({ cls: 'devops.request', reservedKey: 'devops_destructive', devopsProduction: false }),
    ).toBe('deletion');
    expect(ownerOnlyOf({ cls: 'devops.request', devopsProduction: true })).toBeNull();
    expect(
      ownerOnlyOf({ cls: 'devops.request', reservedKey: 'outbound', devopsProduction: true }),
    ).toBeNull();
    // the fact never moves another reserved key to another category, nor one that is not owner-only into the floor
    for (const k of OWNER_RESERVED_KEYS) {
      if (k === 'devops_destructive') continue;
      expect(ownerOnlyOf({ cls: 'desk.answer', reservedKey: k, devopsProduction: true }), k).toBe(
        ownerOnlyOf({ cls: 'desk.answer', reservedKey: k }),
      );
    }
    // the earlier rules still come first
    expect(
      ownerOnlyOf({
        cls: 'devops.request',
        reservedKey: 'devops_destructive',
        devopsProduction: true,
        production: true,
      }),
    ).toBe('production_release');
  });
});

describe('OWNER_ONLY_LABEL', () => {
  it('names the real reason of each category', () => {
    expect(OWNER_ONLY_LABEL).toEqual({
      production_release: 'Releases and deploys to production or a live environment',
      production_devops: 'DevOps work that destroys or changes production',
      secrets: 'Reading or changing secrets, sign-ins and keys',
      spending: 'Spending money or changing a budget',
      deletion: 'Deleting projects, data or anything that cannot be brought back',
      members: 'Members, permissions and who can act',
      own_rights: "Ada's own rights, policy and involvement level",
    });
    expect([...OWNER_ONLY].sort()).toEqual(Object.keys(OWNER_ONLY_LABEL).sort());
  });
});

describe('ownerOnlyBriefText', () => {
  it('lists every category label once', () => {
    const text = ownerOnlyBriefText();
    expect(text).toContain("## Always the owner's");
    for (const c of OWNER_ONLY) expect(text).toContain(OWNER_ONLY_LABEL[c]);
    expect(text).toContain('aom ceo notify --kind needs_you');
  });
});

describe('read box wiring', () => {
  it('has a capability string and an optional readBox on the CEO shift', () => {
    expect(CEO_READ_BOX_CAPABILITY).toBe('ceo-read-box:1');
    const base = {
      purpose: 'wake' as const,
      batchId: '00000000-0000-4000-8000-000000000001',
      wakeIds: [],
      reasons: [],
      brief: 'b',
    };
    expect(CeoShiftSchema.parse(base).readBox).toBeUndefined();
    expect(CeoShiftSchema.parse({ ...base, readBox: true }).readBox).toBe(true);
  });
});
