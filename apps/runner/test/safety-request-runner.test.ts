import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { SAFETY_STATE_FEATURE } from '@aom/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkSeal } from '../src/policy/integrity.ts';
import { PolicyStore } from '../src/policy/store.ts';
import { parseSetupOptions } from '../src/setup/options.ts';
import { safetyHash } from '../src/setup/safety-apply.ts';
import { runSetup } from '../src/setup/setup.ts';
import { makeConfig } from './helpers.ts';
import { machine, ORG_A } from './safety-presets-machine.ts';

/**
 * A6: the runner's own branch for an approved `safety.request` (after the passkey of this computer or the terminal said
 * yes). The base hash the gate stamped must still match, the change goes through the same code as setup and is sealed,
 * and a change the runner refuses writes nothing.
 */

type Sent = { type: string; payload: Record<string, unknown> };

const savedHome = process.env.AOM_RUNNER_HOME;

beforeEach(() => {
  delete process.env.AOM_SHIFT_TOKEN;
  delete process.env.AOM_SHIFT_ID;
});

afterEach(() => {
  if (savedHome === undefined) delete process.env.AOM_RUNNER_HOME;
  else process.env.AOM_RUNNER_HOME = savedHome;
});

async function runnerOn() {
  const m = machine();
  await runSetup(m.deps(null), parseSetupOptions({ yes: true }, {}));
  // the runner reads the offers of every pairing under its data root
  process.env.AOM_RUNNER_HOME = m.dataRoot;
  const { Runner } = await import('../src/runner.ts');
  const r = new Runner({
    config: makeConfig('ws://127.0.0.1:9'),
    dataDir: m.dataRoot,
    policyDir: dirname(m.file),
  });
  const sent: Sent[] = [];
  const internals = r as unknown as {
    runCommand: (commandId: string, command: string, payload: Record<string, unknown>) => Promise<void>;
    client: { send: (type: string, payload: Record<string, unknown>) => void };
    serverFeatures: Set<string>;
  };
  internals.client.send = (type, payload) => {
    sent.push({ type, payload });
  };
  Object.defineProperty(internals.client, 'isReady', { get: () => true });
  internals.serverFeatures = new Set([SAFETY_STATE_FEATURE]);
  const store = new PolicyStore(dirname(m.file));
  const run = (payload: Record<string, unknown>) => internals.runCommand('c1', 'safety.request', payload);
  const result = () => sent.find((s) => s.type === 'command.result')?.payload;
  return { m, store, sent, run, result };
}

describe('A6: the runner applies an approved safety.request', () => {
  it('a base that no longer matches answers stale and leaves policy.json as it was', async () => {
    const { m, store, sent, run, result } = await runnerOn();
    const base = safetyHash(store.get());
    // the settings moved after the change was asked (here: the terminal turned deploys off)
    store.update((p) => ({ ...p, deploy: 'off' }));
    expect(safetyHash(store.get())).not.toBe(base);
    const before = readFileSync(m.file, 'utf8');
    await run({ change: { kind: 'preset', preset: 'balanced' }, requestedBy: 'Sam', base });
    expect(result()).toMatchObject({ commandId: 'c1', ok: true, result: { ok: false, state: 'stale' } });
    expect(readFileSync(m.file, 'utf8')).toBe(before);
    expect(sent.filter((s) => s.type === 'safety.state')).toEqual([]);
  });

  it('a terminal write that lands as the change is written is caught: compare-and-set, nothing overwritten', async () => {
    const { m, store, sent, run, result } = await runnerOn();
    const base = safetyHash(store.get());
    const original = PolicyStore.prototype.update;
    const spy = vi.spyOn(PolicyStore.prototype, 'update').mockImplementationOnce(function (
      this: PolicyStore,
      change,
      opts,
    ) {
      // the terminal writes after the runner started on the request and before its own write
      original.call(new PolicyStore(dirname(m.file)), (p) => ({ ...p, deploy: 'off' }));
      return original.call(this, change, opts);
    });
    try {
      await run({ change: { kind: 'preset', preset: 'balanced' }, requestedBy: 'Sam', base });
    } finally {
      spy.mockRestore();
    }
    expect(result()).toMatchObject({ ok: true, result: { ok: false, state: 'stale' } });
    const after = new PolicyStore(dirname(m.file)).get();
    expect(after.deploy).toBe('off');
    expect(after.trustProfile).toBeUndefined();
    expect(sent.filter((s) => s.type === 'safety.state')).toEqual([]);
  });

  it('a matching base applies the change as a sealed write and reports the settings again', async () => {
    const { m, store, sent, run, result } = await runnerOn();
    expect(store.get().trustProfile).toBeUndefined();
    await run({
      change: { kind: 'preset', preset: 'balanced' },
      requestedBy: 'Sam',
      base: safetyHash(store.get()),
    });
    expect(result()).toMatchObject({ commandId: 'c1', ok: true, result: { ok: true, state: 'applied' } });
    const body = JSON.parse(readFileSync(m.file, 'utf8'));
    expect(body.trustProfile).toBe('standard');
    expect(checkSeal(dirname(m.file), body).check).toBe('ok');
    expect(new PolicyStore(dirname(m.file)).read().error).toBeNull();
    const states = sent.filter((s) => s.type === 'safety.state');
    expect(states).toHaveLength(1);
    expect(states[0]?.payload).toMatchObject({ preset: 'balanced' });
  });

  it('a change naming an organisation that is not offered here answers failed and writes nothing', async () => {
    const { m, store, run, result } = await runnerOn();
    const before = readFileSync(m.file, 'utf8');
    await run({
      change: { kind: 'settings', set: { helpers: { '55555555-5555-4555-8555-555555555555': true } } },
      requestedBy: 'Sam',
      base: safetyHash(store.get()),
    });
    expect(result()).toMatchObject({ commandId: 'c1', ok: true, result: { ok: false, state: 'failed' } });
    const answer = (result()?.result ?? {}) as { reason?: string };
    expect(String(answer.reason)).toMatch(/Nothing changed\.$/);
    expect(readFileSync(m.file, 'utf8')).toBe(before);
  });

  it('an offered organisation in the same kind of change is applied (the refusal above is about the offer)', async () => {
    const { store, run, result } = await runnerOn();
    await run({
      change: { kind: 'settings', set: { helpers: { [ORG_A]: false } } },
      requestedBy: 'Sam',
      base: safetyHash(store.get()),
    });
    expect(result()).toMatchObject({ result: { ok: true, state: 'applied' } });
    expect(store.get().devops.agents[ORG_A]).toBeUndefined();
  });
});
