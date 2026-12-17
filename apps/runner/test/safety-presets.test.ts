import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { checkSeal } from '../src/policy/integrity.ts';
import { PolicyStore } from '../src/policy/store.ts';
import { STANDARD_ACCEPT_PHRASE, STANDARD_ALLOWS } from '../src/policy/trust-profile.ts';
import { acceptStandard, initialChoices, presetChoices } from '../src/setup/choices.ts';
import {
  chooseFirst,
  FIRST_CHOICE_FILE,
  type FirstChoiceDeps,
  firstChoiceOpen,
} from '../src/setup/first-choice.ts';
import { parseSetupOptions } from '../src/setup/options.ts';
import type { SafetyInputs } from '../src/setup/safety-apply.ts';
import { runSetup } from '../src/setup/setup.ts';
import { machine, portable, typed } from './safety-presets-machine.ts';

const FIX = join(import.meta.dirname, 'fixtures', 'safety-presets');
/** The committed files are formatted by the repository formatter: compare the parsed content, in one canonical text. */
const fixture = (n: string) =>
  `${JSON.stringify(JSON.parse(readFileSync(join(FIX, `${n}.policy.json`), 'utf8')), null, 2)}\n`;

beforeEach(() => {
  delete process.env.AOM_SHIFT_TOKEN;
  delete process.env.AOM_SHIFT_ID;
});

/** A fresh computer as the app flow leaves it: `setup --yes` has run, a ticket exists. */
async function fresh(opts: { ticket?: string | false; passkeys?: number; now?: () => number } = {}) {
  const m = machine();
  await runSetup(m.deps(null), parseSetupOptions({ yes: true }, {}));
  const ticket = opts.ticket === undefined ? new Date().toISOString() : opts.ticket;
  if (ticket)
    writeFileSync(join(m.dataRoot, FIRST_CHOICE_FILE), JSON.stringify({ version: 1, createdAt: ticket }));
  const store = new PolicyStore(dirname(m.file));
  const inputs: SafetyInputs = {
    pairingDirs: [m.dataRoot],
    home: m.home,
    runnerRoot: m.dataRoot,
    policyFile: m.file,
    platform: 'linux',
  };
  const deps: FirstChoiceDeps = {
    root: m.dataRoot,
    store,
    inputs: () => inputs,
    localPasskeys: () => opts.passkeys ?? 0,
    ...(opts.now ? { now: opts.now } : {}),
  };
  return { m, store, deps, inputs };
}

describe('A6: the one choice writes exactly what today writes', () => {
  it('Balanced equals the Standard fixture, byte for byte in the same root, and is sealed', async () => {
    const { m, deps } = await fresh();
    expect(chooseFirst(deps, { preset: 'balanced' })).toEqual({ ok: true, preset: 'balanced' });
    expect(portable(m.file, m.home)).toBe(fixture('standard'));
    expect(checkSeal(dirname(m.file), JSON.parse(readFileSync(m.file, 'utf8'))).check).toBe('ok');
    // the same root, the same key: the file of today's typed path is byte-equal
    const today = machine();
    await runSetup(today.deps(typed(STANDARD_ACCEPT_PHRASE)), parseSetupOptions({}, {}));
    const norm = (f: string, root: string) => readFileSync(f, 'utf8').split(root).join('<ROOT>');
    const a = JSON.parse(norm(m.file, m.home)) as Record<string, unknown>;
    const b = JSON.parse(norm(today.file, today.home)) as Record<string, unknown>;
    delete a.integrity;
    delete b.integrity;
    expect(a).toEqual(b);
  });

  it('Strict equals the Strict fixture and does not write the policy at all', async () => {
    const { m, deps } = await fresh();
    const before = readFileSync(m.file, 'utf8');
    expect(chooseFirst(deps, { preset: 'strict' })).toEqual({ ok: true, preset: 'strict' });
    expect(readFileSync(m.file, 'utf8')).toBe(before);
    expect(portable(m.file, m.home)).toBe(fixture('strict'));
  });

  it('Balanced keeps dependency installs outside Standard (fac4e247)', () => {
    expect(STANDARD_ALLOWS.dependencyInstalls).toBe(false);
  });

  it('presetChoices(balanced) is the typed acceptance; strict on Strict changes nothing', async () => {
    const { m, store, inputs } = await fresh();
    const c = initialChoices({
      current: store.get(),
      orgs: [],
      repos: [],
      opts: parseSetupOptions({}, {}),
      platform: 'linux',
    });
    expect(presetChoices(c, 'balanced')).toEqual(acceptStandard(c));
    expect(presetChoices(c, 'strict')).toBe(c);
    expect(() => presetChoices(c, 'standard' as never)).toThrow();
    expect(m.home).toBe(inputs.home);
  });

  it('Balanced then Strict later narrows like item 0 under Standard (profile strict, list dropped)', async () => {
    const { store, deps, inputs } = await fresh();
    chooseFirst(deps, { preset: 'balanced' });
    const { policyForPreset } = await import('../src/setup/safety-apply.ts');
    const next = policyForPreset(store.get(), 'strict', inputs);
    expect(next.trustProfile).toBe('strict');
    expect(next.dependencyInstallRepos).toBeUndefined();
  });
});

describe('A6: the first choice ticket', () => {
  it.each([undefined, null, {}, { preset: 'standard' }, { preset: '' }, { preset: 1 }])(
    'a missing or unknown preset (%j) is refused: there is no default',
    async (body) => {
      const { m, deps } = await fresh();
      const before = readFileSync(m.file, 'utf8');
      const r = chooseFirst(deps, body);
      expect(r).toMatchObject({ ok: false, status: 400 });
      expect(readFileSync(m.file, 'utf8')).toBe(before);
    },
  );

  it('no ticket: closed', async () => {
    const { deps } = await fresh({ ticket: false });
    expect(chooseFirst(deps, { preset: 'balanced' })).toMatchObject({
      ok: false,
      status: 409,
      reason: 'closed',
    });
  });

  it('is single use', async () => {
    const { m, deps } = await fresh();
    expect(chooseFirst(deps, { preset: 'balanced' }).ok).toBe(true);
    const after = readFileSync(m.file, 'utf8');
    expect(chooseFirst(deps, { preset: 'strict' })).toMatchObject({
      ok: false,
      status: 409,
      reason: 'closed',
    });
    expect(readFileSync(m.file, 'utf8')).toBe(after);
  });

  it('ends after 7 days and the file is removed', async () => {
    const old = new Date(Date.now() - 8 * 24 * 3600_000).toISOString();
    const { m, deps } = await fresh({ ticket: old });
    expect(chooseFirst(deps, { preset: 'balanced' })).toMatchObject({ ok: false, reason: 'closed' });
    expect(() => readFileSync(join(m.dataRoot, FIRST_CHOICE_FILE))).toThrow();
  });

  it('ends when any approval passkey exists', async () => {
    const { deps, store } = await fresh({ passkeys: 1 });
    expect(firstChoiceOpen(deps, store.get())).toBe(false);
    expect(chooseFirst(deps, { preset: 'balanced' })).toMatchObject({ ok: false, reason: 'closed' });
  });

  it('ends when the policy already holds a profile', async () => {
    const { deps, store } = await fresh();
    store.update((p) => ({ ...p, trustProfile: 'strict' }));
    expect(chooseFirst(deps, { preset: 'balanced' })).toMatchObject({ ok: false, reason: 'closed' });
  });

  it('a garbled ticket is no ticket', async () => {
    const { m, deps } = await fresh();
    mkdirSync(m.dataRoot, { recursive: true });
    writeFileSync(join(m.dataRoot, FIRST_CHOICE_FILE), 'nope');
    expect(chooseFirst(deps, { preset: 'balanced' })).toMatchObject({ ok: false, reason: 'closed' });
  });

  it('refuses while nothing is paired (Balanced needs the same offers as today)', async () => {
    const { m, deps } = await fresh();
    writeFileSync(join(m.dataRoot, 'setup-offers.json'), JSON.stringify({ orgs: [], repos: [] }));
    const before = readFileSync(m.file, 'utf8');
    expect(chooseFirst(deps, { preset: 'balanced' })).toMatchObject({
      ok: false,
      status: 409,
      reason: 'not_paired',
    });
    expect(readFileSync(m.file, 'utf8')).toBe(before);
  });

  it('refuses from an agent session', async () => {
    const { deps } = await fresh();
    process.env.AOM_SHIFT_ID = 'x';
    expect(() => chooseFirst(deps, { preset: 'balanced' })).toThrow(/never written/);
  });

  it('a failed write answers 500 and leaves the policy as it was', async () => {
    const { m, deps } = await fresh();
    const before = readFileSync(m.file, 'utf8');
    deps.store.update = () => {
      throw new Error('disk full');
    };
    const r = chooseFirst(deps, { preset: 'balanced' });
    expect(r).toMatchObject({ ok: false, status: 500, reason: 'write_failed' });
    expect(readFileSync(m.file, 'utf8')).toBe(before);
  });
});
