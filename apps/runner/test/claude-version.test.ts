import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CLAUDE_MIN_VERSION,
  CLAUDE_SANDBOX_MIN_VERSION,
  ClaudeCodeAdapter,
  claudeVersionSupported,
} from '../src/adapters/claude-code.ts';
import { ClaudeRuntimeConfigSchema } from '../src/config.ts';
import { runnerPaths } from '../src/paths.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

describe('the Claude Code minimum version', () => {
  it('keeps the named minimums', () => {
    expect(CLAUDE_MIN_VERSION).toBe('2.1');
    expect(CLAUDE_SANDBOX_MIN_VERSION).toBe('2.1.257');
  });

  // The 2.2.x, 2.3.0 and 2.10.0 rows fail on the old comparison (patch >= 257 applied to every minor of major 2).
  it.each([
    ['2.0.999', false],
    ['2.1', false],
    ['2.1.256', false],
    ['2.1.257', true],
    ['2.1.300', true],
    ['2.2', true],
    ['2.2.0', true],
    ['2.2.100', true],
    ['2.2.256', true],
    ['2.3.0', true],
    ['2.10.0', true],
    ['3.0.0', true],
  ])('with the sandbox on, %s is supported: %s', (v, ok) => {
    expect(claudeVersionSupported(v, 'required')).toBe(ok);
    expect(claudeVersionSupported(v, 'best_effort')).toBe(ok);
  });

  it.each([
    ['2.0.999', false],
    ['2.1.0', true],
    ['2.2.0', true],
  ])('with the sandbox off, %s is supported: %s', (v, ok) => {
    expect(claudeVersionSupported(v, 'off')).toBe(ok);
  });
});

describe('capabilities() and the version gate', () => {
  const prev = process.env.AOM_CLAUDE_SMOKE;
  afterEach(() => {
    if (prev === undefined) delete process.env.AOM_CLAUDE_SMOKE;
    else process.env.AOM_CLAUDE_SMOKE = prev;
  });

  const probe = async (version: string) => {
    process.env.AOM_CLAUDE_SMOKE = '1';
    const t = tmp();
    const home = join(t, 'home');
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(
      join(home, '.claude', '.credentials.json'),
      JSON.stringify({
        claudeAiOauth: { accessToken: 'A', refreshToken: 'R', expiresAt: 5_000_000_000_000 },
      }),
    );
    const bin = join(t, 'fakeclaude');
    writeFileSync(
      bin,
      `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${version} (Claude Code)"; exit 0; fi\nexit 0\n`,
    );
    chmodSync(bin, 0o755);
    const empty = join(t, 'empty');
    mkdirSync(empty, { recursive: true });
    const cfg = ClaudeRuntimeConfigSchema.parse({ bin, sandbox: 'best_effort', allowUnsandboxed: true });
    const adapter = new ClaudeCodeAdapter(cfg, runnerPaths(join(t, 'data')), { home, pathVar: empty });
    return adapter.capabilities();
  };

  it.each([
    ['2.2.0', true],
    ['2.2.256', true],
    ['3.0.0', true],
    ['2.1.257', true],
    ['2.1.256', false],
    ['2.0.999', false],
  ])('%s is available: %s', async (v, ok) => {
    const c = await probe(v);
    expect(c.available).toBe(ok);
    expect(c.version).toBe(v);
  });

  it('reports the same sandbox fields below and above the minimum', async () => {
    const low = await probe('2.1.256');
    const high = await probe('2.1.257');
    expect(low.sandbox).toEqual(high.sandbox);
    expect(low.sandboxReason).toEqual(high.sandboxReason);
  });
});
