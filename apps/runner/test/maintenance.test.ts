import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DevopsAuditEntrySchema, MAINTENANCE_FEATURE, SafetyStateSchema } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { FileAuthority } from '../src/policy/authority.ts';
import { devopsRevoke, maintenanceOff, maintenanceOn } from '../src/policy/grants.ts';
import { ensurePolicyKey } from '../src/policy/integrity.ts';
import {
  MAINTENANCE_KINDS,
  maintenanceAllowed,
  maintenanceOnFor,
  maintenanceRefusal,
  switchMaintenance,
} from '../src/policy/maintenance.ts';
import {
  maintenanceState,
  pendingMaintenanceLog,
  serverTakesMaintenance,
  withMaintenanceState,
} from '../src/policy/maintenance-log.ts';
import { DEFAULT_POLICY, PolicySchema } from '../src/policy/schema.ts';
import { PolicyStore } from '../src/policy/store.ts';
import { applyEdit, editableKeys, initialChoices, presetChoices } from '../src/setup/choices.ts';
import { SETUP_OFFERS_FILE } from '../src/setup/offers.ts';
import { safetyHash } from '../src/setup/safety-apply.ts';
import { maintenanceView } from '../src/setup/safety-service.ts';
import { renderScreen } from '../src/setup/screen.ts';
import { readAudit } from '../src/window/audit.ts';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const KIND = 'test.container.cleanup';

function sealedStore(setupDone = true): PolicyStore {
  const dir = mkdtempSync(join(tmpdir(), 'mnt-'));
  ensurePolicyKey(dir);
  const store = new PolicyStore(dir);
  store.update((p) => ({ ...p, setupDone }));
  return store;
}

describe('maintenance permission: storage', () => {
  it('is absent (off) by default and on/off are pure, per organization', () => {
    expect(DEFAULT_POLICY.devops.maintenance).toBeUndefined();
    const on = maintenanceOn(DEFAULT_POLICY, A, Date.parse('2026-12-20T10:00:00Z'));
    expect(on.devops.maintenance).toEqual({ [A]: { at: '2026-12-20T10:00:00.000Z' } });
    expect(maintenanceOnFor(on, A)).toBe(true);
    expect(maintenanceOnFor(on, B)).toBe(false);
    // a repeat keeps the original time
    expect(maintenanceOn(on, A, Date.parse('2027-01-01T00:00:00Z'))).toBe(on);
    // off removes the key and the empty record: the policy is as before
    const off = maintenanceOff(on, A);
    expect(off.devops).toEqual(DEFAULT_POLICY.devops);
    expect('maintenance' in off.devops).toBe(false);
    expect(() => maintenanceOn(DEFAULT_POLICY, 'not-a-uuid')).toThrow();
  });

  it('upgrading from a policy without the field reads as off; safetyHash is unchanged by it', () => {
    const old = PolicySchema.parse({ devops: { agents: {} }, setupDone: true });
    expect(maintenanceOnFor(old, A)).toBe(false);
    expect(safetyHash(maintenanceOn(old, A))).toBe(safetyHash(old));
  });

  it('a DevOps revoke leaves it as it is', () => {
    const on = maintenanceOn({ ...DEFAULT_POLICY, devops: { agents: { [A]: B } } }, A);
    expect(maintenanceOnFor(devopsRevoke(on, A), A)).toBe(true);
  });

  it('survives a restart (a new store on the same folder) and a preset never touches it', () => {
    const store = sealedStore();
    switchMaintenance(store, A, true, { method: 'cli' }, null);
    const again = new PolicyStore(store.dir);
    expect(again.read().error).toBeNull();
    expect(maintenanceOnFor(again.get(), A)).toBe(true);
    expect(maintenanceOnFor(again.get(), B)).toBe(false);
  });
});

describe('maintenance permission: the check', () => {
  it('allows only when on for this organization, setup done, file readable and a known kind', () => {
    const store = sealedStore();
    expect(maintenanceAllowed(store, A, KIND)).toBe(false); // no setting yet
    switchMaintenance(store, A, true, { method: 'cli' }, null);
    for (const k of MAINTENANCE_KINDS) expect(maintenanceAllowed(store, A, k)).toBe(true);
    expect(maintenanceAllowed(store, A.toUpperCase(), KIND)).toBe(true);
    expect(maintenanceAllowed(store, B, KIND)).toBe(false); // other organization
    expect(maintenanceAllowed(store, A, 'card.delete')).toBe(false); // unknown kind
    expect(maintenanceAllowed(store, '', KIND)).toBe(false);
    expect(maintenanceRefusal(store, B, KIND)).toMatch(/off for this organization/);
  });

  it('a missing policy file is not allowed', () => {
    const store = new PolicyStore(mkdtempSync(join(tmpdir(), 'mnt-')));
    expect(maintenanceAllowed(store, A, KIND)).toBe(false);
  });

  it('a corrupt or hand-edited (bad seal) file is not allowed', () => {
    const store = sealedStore();
    switchMaintenance(store, A, true, { method: 'cli' }, null);
    const file = join(store.dir, 'policy.json');
    const good = readFileSync(file, 'utf8');
    writeFileSync(file, good.replace('"setupDone": true', '"setupDone": true, "deploy": "off"'));
    expect(maintenanceAllowed(new PolicyStore(store.dir), A, KIND)).toBe(false);
    writeFileSync(file, '{ not json');
    expect(maintenanceAllowed(store, A, KIND)).toBe(false);
    expect(maintenanceRefusal(store, A, KIND)).toMatch(/cannot be read/);
  });

  it('setup not finished is not allowed', () => {
    const store = sealedStore(false);
    switchMaintenance(store, A, true, { method: 'cli' }, null);
    expect(maintenanceAllowed(store, A, KIND)).toBe(false);
  });

  it('a read that throws counts as off', () => {
    expect(
      maintenanceAllowed(
        {
          read: () => {
            throw new Error('io');
          },
        },
        A,
        KIND,
      ),
    ).toBe(false);
  });

  it('switching off is seen by the very next check, in this store and in another process', () => {
    const store = sealedStore();
    const other = new PolicyStore(store.dir);
    const authority = new FileAuthority(other);
    switchMaintenance(store, A, true, { method: 'cli' }, null);
    expect(maintenanceAllowed(store, A, KIND)).toBe(true);
    expect(authority.maintenanceAllowed(A, KIND)).toBe(true);
    switchMaintenance(store, A, false, { method: 'paired-browser' }, null);
    expect(maintenanceAllowed(store, A, KIND)).toBe(false);
    expect(authority.maintenanceAllowed(A, KIND)).toBe(false);
  });
});

describe('maintenance permission: the log', () => {
  it('on and off each write one audit line; a repeat writes none', () => {
    const store = sealedStore();
    expect(switchMaintenance(store, A, true, { method: 'cli' }, null).changed).toBe(true);
    expect(switchMaintenance(store, A, true, { method: 'cli' }, null).changed).toBe(false);
    expect(switchMaintenance(store, A, false, { method: 'cli' }, null).changed).toBe(true);
    expect(switchMaintenance(store, B, false, { method: 'cli' }, null).changed).toBe(false);
    const lines = readAudit(store.dir).filter((l) => String(l.action).startsWith('maintenance.'));
    expect(lines.map((l) => [l.action, l.target])).toEqual([
      ['maintenance.on', A],
      ['maintenance.off', A],
    ]);
  });

  it('forwards each switch once, only for the offered organizations, as valid devops.audit entries', () => {
    const store = sealedStore();
    const cursor = join(mkdtempSync(join(tmpdir(), 'mnt-pair-')), 'maintenance-log-sent.json');
    expect(pendingMaintenanceLog(store.dir, cursor, new Set([A]))).toBeNull();
    switchMaintenance(store, A, true, { method: 'setup-passkey', device: 'passkey:abc' }, null);
    switchMaintenance(store, B, true, { method: 'cli' }, null);
    const batch = pendingMaintenanceLog(store.dir, cursor, new Set([A]));
    expect(batch?.entries).toHaveLength(1);
    const e = batch?.entries[0];
    expect(e).toMatchObject({
      kind: 'maintenance',
      orgId: A,
      decision: 'allowed',
      rule: 'maintenance.on',
      command: 'Maintenance permission switched on (in Settings, with the approval passkey)',
    });
    expect(JSON.stringify(e)).not.toContain('passkey:abc');
    expect(DevopsAuditEntrySchema.safeParse(e).success).toBe(true);
    batch?.commit();
    expect(pendingMaintenanceLog(store.dir, cursor, new Set([A]))).toBeNull();
    switchMaintenance(store, A, false, { method: 'cli' }, null);
    const next = pendingMaintenanceLog(store.dir, cursor, new Set([A]));
    expect(next?.entries.map((x) => [x.rule, x.command])).toEqual([
      ['maintenance.off', 'Maintenance permission switched off (in the terminal)'],
    ]);
  });

  it('a maintenance entry must name its organization; older kinds are unchanged', () => {
    const base = {
      at: '2026-12-20T10:00:00.000Z',
      sessionRef: 'x',
      decision: 'allowed',
      rule: 'r',
      command: 'c',
    };
    expect(DevopsAuditEntrySchema.safeParse({ ...base, kind: 'maintenance' }).success).toBe(false);
    expect(DevopsAuditEntrySchema.safeParse({ ...base, kind: 'shift' }).success).toBe(true);
  });

  it('the reported state lists the offered organizations only and parses', () => {
    const p = maintenanceOn(DEFAULT_POLICY, A);
    const m = maintenanceState(p, [A, B]);
    expect(m).toEqual({ [A]: true, [B]: false });
    const state = {
      preset: 'strict',
      choiceOpen: false,
      settings: [],
      canChange: 'terminal',
      switches: {
        devopsRequests: 'ask',
        deploy: 'ask',
        devopsInstall: false,
        toolInstall: false,
        hygiene: 'run',
        ceilingDocker: true,
        containerEgress: false,
      },
    };
    expect(SafetyStateSchema.safeParse({ ...state, maintenance: m }).success).toBe(true);
    expect(SafetyStateSchema.safeParse(state).success).toBe(true);
  });
});

describe('maintenance permission: terminal setup item 12', () => {
  const offer = (orgId: string, orgName: string) => ({ orgId, orgName, role: 'owner' }) as never;
  const input = (current = DEFAULT_POLICY) => ({
    current,
    orgs: [offer(A, 'Acme'), offer(B, 'Beta')],
    repos: [],
    opts: {} as never,
    platform: 'linux' as const,
  });

  it('is shown off by default for every offered organization and only an edit turns it on', () => {
    const c = initialChoices(input());
    expect(c.maintenance?.map((m) => [m.key, m.on])).toEqual([
      ['12a', false],
      ['12b', false],
    ]);
    expect(editableKeys(c)).toEqual(expect.arrayContaining(['12a', '12b']));
    const text = renderScreen(c).join('\n');
    expect(text).toContain('Maintenance permission');
    expect(text).toMatch(/12a {2}Acme .+ No \(you can change it here or in Settings\)/);
    const edited = applyEdit(c, '12a', true);
    expect(edited.maintenance?.find((m) => m.key === '12a')?.on).toBe(true);
    expect(edited.maintenance?.find((m) => m.key === '12b')?.on).toBe(false);
  });

  it('a preset never changes it, and a policy with it on shows Yes', () => {
    const c = initialChoices(input(maintenanceOn(DEFAULT_POLICY, B)));
    expect(c.maintenance?.map((m) => m.on)).toEqual([false, true]);
    expect(presetChoices(c, 'balanced').maintenance).toEqual(c.maintenance);
    expect(presetChoices(c, 'strict').maintenance).toEqual(c.maintenance);
  });
});

describe('maintenance permission: only to a server that takes it', () => {
  it('an older server gets neither the state field nor the log entries', () => {
    const p = maintenanceOn(DEFAULT_POLICY, A);
    const base = { preset: 'strict' };
    expect(serverTakesMaintenance(new Set())).toBe(false);
    expect(withMaintenanceState(base, new Set(['other:1']), p, [A])).toBe(base);
    expect(serverTakesMaintenance(new Set([MAINTENANCE_FEATURE]))).toBe(true);
    expect(withMaintenanceState(base, new Set([MAINTENANCE_FEATURE]), p, [A, B])).toEqual({
      preset: 'strict',
      maintenance: { [A]: true, [B]: false },
    });
  });
});

describe('maintenance permission: the setup window view', () => {
  it('lists each offered organization, off by default, on once switched on', () => {
    const pairing = mkdtempSync(join(tmpdir(), 'mnt-pair-'));
    writeFileSync(
      join(pairing, SETUP_OFFERS_FILE),
      JSON.stringify({
        orgs: [
          { orgId: A, orgName: 'Acme', role: 'owner' },
          { orgId: B, orgName: 'Beta', role: 'owner' },
        ],
        repos: [],
      }),
    );
    const inp = {
      pairingDirs: [pairing],
      home: pairing,
      runnerRoot: pairing,
      policyFile: join(pairing, 'p.json'),
    };
    expect(maintenanceView(DEFAULT_POLICY, inp)).toEqual([
      { orgId: A, orgName: 'Acme', on: false },
      { orgId: B, orgName: 'Beta', on: false },
    ]);
    expect(maintenanceView(maintenanceOn(DEFAULT_POLICY, A), inp).map((m) => m.on)).toEqual([true, false]);
    expect(maintenanceView(DEFAULT_POLICY, { ...inp, pairingDirs: [] })).toEqual([]);
  });
});
