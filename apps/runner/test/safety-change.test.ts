import { dirname } from 'node:path';
import { SafetyChangeSchema } from '@aom/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { gateCommand } from '../src/policy/gate.ts';
import { checkSeal } from '../src/policy/integrity.ts';
import { PolicyStore } from '../src/policy/store.ts';
import { parseSetupOptions } from '../src/setup/options.ts';
import {
  applySafetyChange,
  policyForPreset,
  SafetyChangeRefused,
  safetyHash,
} from '../src/setup/safety-apply.ts';
import { safetyState } from '../src/setup/safety-rows.ts';
import { runSetup } from '../src/setup/setup.ts';
import { AGENT_A, machine, ORG_A, ORG_B } from './safety-presets-machine.ts';

beforeEach(() => {
  delete process.env.AOM_SHIFT_TOKEN;
  delete process.env.AOM_SHIFT_ID;
});

async function fresh() {
  const m = machine();
  await runSetup(m.deps(null), parseSetupOptions({ yes: true }, {}));
  const store = new PolicyStore(dirname(m.file));
  const inp = {
    pairingDirs: [m.dataRoot],
    home: m.home,
    runnerRoot: m.dataRoot,
    policyFile: m.file,
    platform: 'linux' as const,
  };
  return { m, store, inp };
}

describe('A6: a proposed change of the safety settings', () => {
  it('is always held, as the kind that only the passkey or the terminal approves, and never runs', async () => {
    const { store } = await fresh();
    for (const standard of [false, true]) {
      const p = standard ? { ...store.get(), trustProfile: 'standard' as const } : store.get();
      const d = gateCommand(p, 'safety.request', {
        change: { kind: 'preset', preset: 'balanced' },
        requestedBy: 'Sam',
      });
      expect(d.action).toBe('hold');
      if (d.action === 'hold') {
        expect(d.kind).toBe('safety.change');
        expect(d.summary).toContain('Change the safety settings of this computer: the choice Balanced');
      }
    }
  });

  it('accepts only a preset or the listed settings (no free text, no extra field)', () => {
    expect(SafetyChangeSchema.safeParse({ kind: 'preset', preset: 'balanced' }).success).toBe(true);
    expect(SafetyChangeSchema.safeParse({ kind: 'preset', preset: 'standard' }).success).toBe(false);
    expect(SafetyChangeSchema.safeParse({ kind: 'preset' }).success).toBe(false);
    expect(SafetyChangeSchema.safeParse({ kind: 'settings', set: {} }).success).toBe(false);
    expect(SafetyChangeSchema.safeParse({ kind: 'settings', set: { docker: 'host' } }).success).toBe(false);
    expect(SafetyChangeSchema.safeParse({ kind: 'settings', set: { hygiene: 'run' } }).success).toBe(true);
  });

  it('applies a preset through the same code as setup, and a setting through the same functions as the CLI', async () => {
    const { store, inp } = await fresh();
    const base = store.get();
    const next = applySafetyChange(base, { kind: 'preset', preset: 'balanced' }, inp);
    expect(next).toEqual(policyForPreset(base, 'balanced', inp));
    expect(next.trustProfile).toBe('standard');
    const set = applySafetyChange(base, { kind: 'settings', set: { deploy: 'off', toolInstall: true } }, inp);
    expect(set.deploy).toBe('off');
    expect(set.toolInstall).toBe(true);
    expect(set.trustProfile).toBe(base.trustProfile);
  });

  it('the base hash moves when a setting moves, so a stale approval can be refused', async () => {
    const { store, inp } = await fresh();
    const before = safetyHash(store.get());
    expect(safetyHash(store.get())).toBe(before);
    store.update((p) => applySafetyChange(p, { kind: 'preset', preset: 'balanced' }, inp));
    expect(safetyHash(store.get())).not.toBe(before);
  });

  it('the applied change is written sealed', async () => {
    const { m, store, inp } = await fresh();
    store.update((p) => applySafetyChange(p, { kind: 'preset', preset: 'balanced' }, inp));
    const body = JSON.parse((await import('node:fs')).readFileSync(m.file, 'utf8'));
    expect(checkSeal(dirname(m.file), body).check).toBe('ok');
    expect(new PolicyStore(dirname(m.file)).read().error).toBeNull();
  });

  it('turns a helper on or off, only for an organisation offered with a helper', async () => {
    const { store, inp } = await fresh();
    const off = applySafetyChange(
      store.get(),
      { kind: 'settings', set: { helpers: { [ORG_A]: false } } },
      inp,
    );
    expect(off.devops.agents[ORG_A]).toBeUndefined();
    const on = applySafetyChange(off, { kind: 'settings', set: { helpers: { [ORG_A]: true } } }, inp);
    expect(on.devops.agents[ORG_A]).toBe(AGENT_A);
    // Beta has no helper here; an unknown organisation is not offered: the whole change is refused
    expect(() =>
      applySafetyChange(on, { kind: 'settings', set: { helpers: { [ORG_B]: true } } }, inp),
    ).toThrow(SafetyChangeRefused);
    expect(() =>
      applySafetyChange(
        on,
        { kind: 'settings', set: { helpers: { '55555555-5555-4555-8555-555555555555': true } } },
        inp,
      ),
    ).toThrow(SafetyChangeRefused);
  });

  it('turns install scripts on or off, only for an offered repository', async () => {
    const { store, inp } = await fresh();
    const on = applySafetyChange(
      store.get(),
      { kind: 'settings', set: { installScripts: { 'github.com/acme/api': true } } },
      inp,
    );
    expect(on.installScripts['github.com/acme/api']).toBe(true);
    const off = applySafetyChange(
      on,
      { kind: 'settings', set: { installScripts: { 'github.com/acme/api': false } } },
      inp,
    );
    expect(off.installScripts['github.com/acme/api']).toBeUndefined();
    expect(() =>
      applySafetyChange(
        off,
        { kind: 'settings', set: { installScripts: { 'github.com/evil/x': true } } },
        inp,
      ),
    ).toThrow(SafetyChangeRefused);
  });

  it('sets the ceiling switches and keeps the folders given to DevOps', async () => {
    const { store, inp } = await fresh();
    const before = store.get();
    const next = applySafetyChange(
      before,
      { kind: 'settings', set: { ceilingDocker: false, containerEgress: true } },
      inp,
    );
    expect(next.ceiling).toEqual({ ...before.ceiling, docker: false, containerEgress: true });
  });

  it('reports the twelve settings with the preset and the raw switches, read only', async () => {
    const { store, inp } = await fresh();
    const before = JSON.stringify(store.get());
    const st = safetyState(store.get(), inp, { choiceOpen: false, canChange: 'passkey' });
    expect(st.settings.map((r) => r.id)).toHaveLength(12);
    expect(st.preset).toBe(store.get().trustProfile === 'standard' ? 'balanced' : 'strict');
    expect(st.settings.find((r) => r.id === 'helpers')?.items?.map((i) => i.key)).toEqual([ORG_A]);
    expect(st.settings.find((r) => r.id === 'installScripts')?.items).toHaveLength(2);
    expect(JSON.stringify(store.get())).toBe(before);
  });

  it('names no organisation or repository of a pairing it was not given', async () => {
    const { store, inp } = await fresh();
    const st = safetyState(
      store.get(),
      { ...inp, pairingDirs: [] },
      { choiceOpen: false, canChange: 'terminal' },
    );
    expect(st.settings.find((r) => r.id === 'helpers')?.items ?? []).toHaveLength(0);
    expect(JSON.stringify(st)).not.toContain('acme');
  });
});
