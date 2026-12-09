import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { DEFAULT_POLICY, type Policy } from '../src/policy/schema.ts';
import {
  acceptStandard,
  applyChoices,
  applyEdit,
  type Choices,
  chooseStrict,
  initialChoices,
  standardPresetRows,
} from '../src/setup/choices.ts';
import { parseSetupOptions } from '../src/setup/options.ts';
import type { Prompter } from '../src/setup/prompt.ts';
import { editTrustProfile } from '../src/setup/trust.ts';

/** Narrowing item 0 back to Strict puts back what the Standard acceptance of this run turned on. */

const ORG_A = randomUUID();
const ORG_B = randomUUID();
const ORG_C = randomUUID();
const AGENT_A = randomUUID();
const AGENT_B = randomUUID();
const orgs = [
  { orgId: ORG_A, orgName: 'Acme Law', role: 'Owner', devopsAgentId: AGENT_A, devopsAgentName: 'Dana' },
  { orgId: ORG_B, orgName: 'Smith & Co', role: 'Member', devopsAgentId: AGENT_B, devopsAgentName: 'Sam' },
  { orgId: ORG_C, orgName: 'Gamma', role: 'Admin' },
];
const repos = [{ url: 'https://github.com/acme/website.git', name: 'acme-website' }];
const policy = (over: Partial<Policy> = {}): Policy => ({ ...structuredClone(DEFAULT_POLICY), ...over });
const init = (current = policy(), devopsOrgs?: string) =>
  initialChoices({
    current,
    orgs,
    repos,
    opts: parseSetupOptions(devopsOrgs ? { devopsOrgs } : {}, {}),
    platform: 'linux',
  });

const allows = (c: Choices) => c.orgs.map((o) => o.allow);
const item7 = (c: Choices) => ({ value: c.devopsInstall, chosen: c.devopsInstallChosen });

/** Every field except the ones narrowing may change. */
const others = (c: Choices) => {
  const {
    orgs: o,
    devopsInstall: _d,
    devopsInstallChosen: _dc,
    trustProfile: _t,
    standardAccepted: _s,
    depsRepoIds: _r,
    standardPreset: _p,
    ...rest
  } = c;
  return { ...rest, orgs: o.map(({ allow: _a, ...x }) => x) };
};

function chooser(answer: '1' | '2'): Prompter {
  return {
    async confirm(_q, def) {
      return def;
    },
    async choose() {
      return answer as never;
    },
    async text() {
      return '';
    },
    async secret() {
      return '';
    },
  };
}

describe('item 0 narrowed back to Strict', () => {
  it('resets the helper rows and item 7 the acceptance turned on to the fresh Strict values', () => {
    const c = init();
    const s = acceptStandard(c);
    expect(allows(s)).toEqual([true, true, false]);
    expect(item7(s)).toEqual({ value: true, chosen: true });
    expect(standardPresetRows(s)).toEqual(['1a', '1b', '7']);
    const n = chooseStrict(s);
    expect(allows(n)).toEqual(allows(c));
    expect(item7(n)).toEqual(item7(c));
    expect(item7(n)).toEqual({ value: false, chosen: false });
    expect(n.trustProfile).toBe('strict');
    expect(n.standardAccepted).toBe(false);
    expect(n.depsRepoIds).toEqual([]);
    expect(n.standardPreset).toBeUndefined();
    expect(standardPresetRows(n)).toEqual([]);
    // the input is not changed
    expect(s.standardPreset).toBeDefined();
  });

  it.each([true, false])('keeps a helper row set by hand (%s), resets the rest', (value) => {
    const s = applyEdit(acceptStandard(init()), '1a', value);
    expect(standardPresetRows(s)).toEqual(['1b', '7']);
    const n = chooseStrict(s);
    expect(allows(n)).toEqual([value, false, false]);
    expect(item7(n)).toEqual({ value: false, chosen: false });
  });

  it.each([true, false])('keeps item 7 set by hand (%s), resets the helpers', (value) => {
    const s = applyEdit(acceptStandard(init()), '7', value);
    expect(standardPresetRows(s)).toEqual(['1a', '1b']);
    const n = chooseStrict(s);
    expect(allows(n)).toEqual([false, false, false]);
    expect(item7(n)).toEqual({ value, chosen: true });
  });

  it('editing other rows keeps the record', () => {
    const s = applyEdit(applyEdit(acceptStandard(init()), '8', false), '5a', true);
    expect(standardPresetRows(s)).toEqual(['1a', '1b', '7']);
    const n = chooseStrict(s);
    expect(n.toolInstall).toBe(false);
    expect(n.repos[0]?.allow).toBe(true);
  });

  it('choosing Standard again pre-sets both rows again, and narrowing again resets them again', () => {
    const c = init();
    const again = acceptStandard(chooseStrict(acceptStandard(c)));
    expect(allows(again)).toEqual([true, true, false]);
    expect(item7(again)).toEqual({ value: true, chosen: true });
    expect(again.trustProfile).toBe('standard');
    expect(again.standardAccepted).toBe(true);
    const n = chooseStrict(again);
    expect(allows(n)).toEqual(allows(c));
    expect(item7(n)).toEqual(item7(c));
  });

  it('leaves every other field as it was', () => {
    const c = applyEdit(applyEdit(init(), '2', 'auto'), '10b', true);
    const s = acceptStandard(c);
    const n = chooseStrict(s);
    expect(others(n)).toEqual(others(s));
    expect(others(n)).toEqual(others(c));
  });

  it('a held grant is not recorded and stays Yes (the fresh Strict value); applyChoices keeps it', () => {
    const current = policy({ devops: { ...DEFAULT_POLICY.devops, agents: { [ORG_A]: AGENT_A } } });
    const c = init(current);
    expect(allows(c)).toEqual([true, false, false]);
    const s = acceptStandard(c);
    expect(standardPresetRows(s)).toEqual(['1b', '7']);
    const n = chooseStrict(s);
    expect(allows(n)).toEqual([true, false, false]);
    const next = structuredClone(current);
    applyChoices(n, next);
    expect(next.devops.agents).toEqual({ [ORG_A]: AGENT_A });
    expect('devopsInstall' in next).toBe(false);
    expect('trustProfile' in next).toBe(false);
  });

  it('a helper given by --devops-orgs and an item 7 already Yes are not recorded', () => {
    const c = init(policy({ devopsInstall: true }), 'Acme Law');
    const s = acceptStandard(c);
    expect(standardPresetRows(s)).toEqual(['1b']);
    const n = chooseStrict(s);
    expect(allows(n)).toEqual([true, false, false]);
    expect(item7(n)).toEqual({ value: true, chosen: true });
  });

  it('item 7 chosen No before the sentence goes back to No (chosen)', () => {
    const s = acceptStandard(init(policy({ devopsInstall: false })));
    expect(item7(chooseStrict(s))).toEqual({ value: false, chosen: true });
  });

  it('never raises a value', () => {
    const cases: Choices[] = [
      acceptStandard(init()),
      applyEdit(acceptStandard(init()), '1a', false),
      applyEdit(acceptStandard(init()), '7', true),
      acceptStandard(init(policy({ devopsInstall: true }))),
      init(),
    ];
    for (const s of cases) {
      const n = chooseStrict(s);
      n.orgs.forEach((o, i) => {
        if (o.allow) expect(s.orgs[i]?.allow).toBe(true);
      });
      if (n.devopsInstallChosen && n.devopsInstall) expect(item7(s)).toEqual({ value: true, chosen: true });
    }
  });

  it('a re-run that started under Standard has nothing recorded', () => {
    const s = acceptStandard(init(policy({ trustProfile: 'standard' })));
    expect(s.standardPreset).toBeUndefined();
    expect(standardPresetRows(s)).toEqual([]);
  });
});

describe('editTrustProfile: the reset line', () => {
  it('names the rows it set back', async () => {
    const out: string[] = [];
    const n = await editTrustProfile(acceptStandard(init()), chooser('2'), (l) => out.push(l));
    expect(out).toEqual(['Strict: rows 1a, 1b, 7 were set back to their defaults.']);
    expect(allows(n)).toEqual([false, false, false]);
  });

  it('one row: singular line', async () => {
    const out: string[] = [];
    const s = applyEdit(applyEdit(acceptStandard(init()), '1a', true), '1b', true);
    await editTrustProfile(s, chooser('2'), (l) => out.push(l));
    expect(out).toEqual(['Strict: row 7 was set back to its default.']);
  });

  it('no line when nothing was reset, and keep Standard changes nothing', async () => {
    const out: string[] = [];
    const s = applyEdit(applyEdit(applyEdit(acceptStandard(init()), '1a', true), '1b', true), '7', true);
    const n = await editTrustProfile(s, chooser('2'), (l) => out.push(l));
    expect(out).toEqual([]);
    expect(n.trustProfile).toBe('strict');
    const kept = await editTrustProfile(acceptStandard(init()), chooser('1'), (l) => out.push(l));
    expect(out).toEqual([]);
    expect(kept).toEqual(acceptStandard(init()));
  });
});
