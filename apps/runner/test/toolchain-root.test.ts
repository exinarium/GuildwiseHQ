import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  accountHome,
  mockToolchainsRoot,
  TOOLCHAINS_REL,
  TOOLCHAINS_ROOT_ENV,
  toolchainsRoot,
} from '../src/toolchain/user-install.ts';

describe('toolchainsRoot', () => {
  const saved = { mock: process.env.AOM_RUNNER_MOCK, root: process.env[TOOLCHAINS_ROOT_ENV] };
  const restore = (k: string, v: string | undefined) => {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  };
  beforeEach(() => {
    delete process.env.AOM_RUNNER_MOCK;
    delete process.env[TOOLCHAINS_ROOT_ENV];
  });
  afterEach(() => {
    restore('AOM_RUNNER_MOCK', saved.mock);
    restore(TOOLCHAINS_ROOT_ENV, saved.root);
  });

  const dflt = () => join(accountHome(), ...TOOLCHAINS_REL);

  it('keeps its default when no override is set', () => {
    expect(toolchainsRoot()).toBe(dflt());
  });

  it('uses the override for a mock runner with an absolute path', () => {
    process.env.AOM_RUNNER_MOCK = '1';
    process.env[TOOLCHAINS_ROOT_ENV] = '/tmp/run-1-toolchains';
    expect(toolchainsRoot()).toBe('/tmp/run-1-toolchains');
  });

  it('ignores the override without AOM_RUNNER_MOCK', () => {
    process.env[TOOLCHAINS_ROOT_ENV] = '/tmp/run-1-toolchains';
    expect(toolchainsRoot()).toBe(dflt());
    expect(mockToolchainsRoot()).toBeNull();
  });

  it('ignores a relative override', () => {
    process.env.AOM_RUNNER_MOCK = '1';
    process.env[TOOLCHAINS_ROOT_ENV] = 'relative/dir';
    expect(toolchainsRoot()).toBe(dflt());
  });

  it('ignores the override when a home is given', () => {
    process.env.AOM_RUNNER_MOCK = '1';
    process.env[TOOLCHAINS_ROOT_ENV] = '/tmp/run-1-toolchains';
    expect(toolchainsRoot('/home/x')).toBe(join('/home/x', ...TOOLCHAINS_REL));
  });
});
