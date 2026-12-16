import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { buildAdapters } from '../src/adapters/registry.ts';
import { RunnerConfigSchema } from '../src/config.ts';
import { ProviderStore } from '../src/direct/store.ts';
import { runnerPaths } from '../src/paths.ts';
import { RunnerKeys } from '../src/secrets/keys.ts';
import { binHome } from './bin-home.ts';
import { cleanupTmp, tmp } from './helpers.ts';

afterAll(() => cleanupTmp());

function fakeBin(name: string): string {
  const bin = join(binHome(), name);
  writeFileSync(bin, '#!/bin/sh\necho 1.0.0\n');
  chmodSync(bin, 0o755);
  return bin;
}

const cfg = (mode?: 'full' | 'office') =>
  RunnerConfigSchema.parse({
    serverUrl: 'http://x',
    workstationId: 'w',
    runnerToken: 't',
    ...(mode ? { mode } : {}),
    ...(mode === 'office' ? { officeReason: 'no_admin' } : {}),
    runtimes: {
      mock: { enabled: true },
      codex: { bin: fakeBin('codex') },
      gemini: { bin: fakeBin('gemini') },
      opencode: { bin: fakeBin('opencode') },
    },
  });

function store() {
  const root = tmp('aom-office-');
  const keys = new RunnerKeys(join(root, 'secrets', 'runner-key.pem'));
  return new ProviderStore({ file: join(root, 'secrets', 'providers.json'), keys });
}

describe('office work only', () => {
  const paths = runnerPaths(tmp('aom-office-paths-'));

  it('defaults to full mode, so existing configs keep every runtime', () => {
    expect(cfg().mode).toBe('full');
    const keys = [
      ...buildAdapters(cfg(), paths, undefined, undefined, undefined, undefined, { store: store() }).keys(),
    ];
    expect(keys).toContain('claude-code');
    expect(keys).toContain('direct-model');
  });

  it('builds only the model-only runtime, even when coding CLIs are installed', () => {
    const c = cfg('office');
    expect(c.officeReason).toBe('no_admin');
    const adapters = buildAdapters(c, paths, undefined, undefined, undefined, undefined, { store: store() });
    expect([...adapters.keys()]).toEqual(['direct-model']);
  });

  it('builds nothing at all in office mode without a provider store', () => {
    expect([...buildAdapters(cfg('office'), paths).keys()]).toEqual([]);
  });

  it('rejects an unknown mode or reason', () => {
    expect(() =>
      RunnerConfigSchema.parse({ serverUrl: 'x', workstationId: 'w', runnerToken: 't', mode: 'half' }),
    ).toThrow();
    expect(() =>
      RunnerConfigSchema.parse({
        serverUrl: 'x',
        workstationId: 'w',
        runnerToken: 't',
        mode: 'office',
        officeReason: 'bored',
      }),
    ).toThrow();
  });
});
