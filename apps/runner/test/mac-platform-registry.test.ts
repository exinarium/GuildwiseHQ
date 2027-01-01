import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { devopsMacRuntimeText } from '@aom/shared';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClaudeCodeAdapter } from '../src/adapters/claude-code.ts';
import { buildAdapters } from '../src/adapters/registry.ts';
import { DEVOPS_BOX_LINUX_ONLY, devopsBoxProbe } from '../src/box/devops-launch.ts';
import { RunnerConfigSchema } from '../src/config.ts';
import { runnerPaths } from '../src/paths.ts';
import { binHome } from './bin-home.ts';
import { cleanupTmp, tmp } from './helpers.ts';

/**
 * GWP-934: the app builds its adapters through registry.ts with no platform hook. On a Mac (`process.platform` 'darwin',
 * the only thing stubbed here) Claude Code's DevOps box must be the Seatbelt one, never the bubblewrap one, and no runtime
 * may point a Mac owner at apt or bubblewrap.
 */
const calls = vi.hoisted(() => ({ bwrap: 0, mac: 0 }));
const BWRAP_MISSING = 'bubblewrap is not installed (apt install bubblewrap)';
const MAC_STUB = 'stub: Seatbelt probe';

vi.mock('../src/box/bwrap.ts', async (orig) => ({
  ...(await orig<typeof import('../src/box/bwrap.ts')>()),
  probeBwrap: () => {
    calls.bwrap++;
    return { ok: false, reason: BWRAP_MISSING };
  },
}));
vi.mock('../src/box/macos-launch.ts', async (orig) => ({
  ...(await orig<typeof import('../src/box/macos-launch.ts')>()),
  macBoxMissing: () => {
    calls.mac++;
    return MAC_STUB;
  },
}));

// Linux: bwrap and socat count as on PATH, so the bubblewrap probe itself is what answers (host-independent)
vi.mock('../src/adapters/claude-policy.ts', async (orig) => {
  const m = await orig<typeof import('../src/adapters/claude-policy.ts')>();
  return {
    ...m,
    sandboxMissing: (p: NodeJS.Platform = process.platform, pathVar?: string) =>
      p === 'linux' ? null : m.sandboxMissing(p, pathVar),
  };
});

// the binary lookup is not under test (it refuses a folder above the fake binaries that is not root-owned on some hosts):
// registry.ts registers each CLI runtime with its configured binary, as on a computer that has them installed
vi.mock('../src/adapters/codex.ts', async (orig) => ({
  ...(await orig<typeof import('../src/adapters/codex.ts')>()),
  detectCodex: (c?: { bin?: string }) => c?.bin,
}));
vi.mock('../src/adapters/gemini.ts', async (orig) => ({
  ...(await orig<typeof import('../src/adapters/gemini.ts')>()),
  detectGemini: (c?: { bin?: string }) => c?.bin,
}));
vi.mock('../src/adapters/opencode.ts', async (orig) => ({
  ...(await orig<typeof import('../src/adapters/opencode.ts')>()),
  detectOpencode: (c?: { bin?: string }) => c?.bin,
}));

const real = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
const setPlatform = (p: NodeJS.Platform) => Object.defineProperty(process, 'platform', { ...real, value: p });

beforeEach(() => {
  calls.bwrap = 0;
  calls.mac = 0;
});
afterEach(() => Object.defineProperty(process, 'platform', real));
afterAll(() => cleanupTmp());

function fakeBin(name: string): string {
  const bin = join(binHome(), name);
  writeFileSync(bin, '#!/bin/sh\necho 1.0.0\n');
  chmodSync(bin, 0o755);
  return bin;
}

/** The runner config as the app parses it, with every CLI runtime installed. */
const cfg = () =>
  RunnerConfigSchema.parse({
    serverUrl: 'http://x',
    workstationId: 'w',
    runnerToken: 't',
    runtimes: {
      codex: { bin: fakeBin('codex') },
      gemini: { bin: fakeBin('gemini') },
      opencode: { bin: fakeBin('opencode') },
    },
  });

/** Exactly as the app builds them: registry.ts, no platform hook. */
const adapters = () => buildAdapters(cfg(), runnerPaths(tmp('aom-mac-registry-')));

/** A DevOps request in the inner box, through the private boxed start (the binary lookup is stubbed, as elsewhere). */
async function boxedStart(adapter: ClaudeCodeAdapter): Promise<string> {
  const t = tmp();
  Object.assign(adapter, { boxedBin: () => ({ path: '/nonexistent/claude', real: '/nonexistent/claude' }) });
  const dir = join(t, 'worktrees', 'w1');
  mkdirSync(dir, { recursive: true });
  const input = {
    shiftId: 's1',
    kind: 'devops',
    cwd: dir,
    agent: { isDevops: true, model: 'm' },
    sandbox: { configDir: dir, home: join(t, 'agents', 'a1', 'home'), tmp: join(t, 'tmp') },
    boxRequestId: 'req-1',
    devopsBox: true,
  };
  const start = (
    adapter as unknown as { startBoxedSession: (i: object, a: unknown) => Promise<unknown> }
  ).startBoxedSession.bind(adapter);
  return start(input, { main: true }).then(
    () => '',
    (e: Error) => e.message,
  );
}

const NO_LINUX_ADVICE = /\bapt\b|bubblewrap/i;

describe('GWP-934: a Mac, with the adapters built as the app builds them', () => {
  it('Claude Code boxMissing asks the Seatbelt probe and never bubblewrap', () => {
    setPlatform('darwin');
    const claude = adapters().get('claude-code') as ClaudeCodeAdapter;
    expect(claude.boxMissing()).toBe(MAC_STUB);
    expect(calls.mac).toBe(1);
    expect(calls.bwrap).toBe(0);
  });

  it('Claude Code startBoxedSession takes the Seatbelt start, not the bubblewrap one', async () => {
    setPlatform('darwin');
    const claude = adapters().get('claude-code') as ClaudeCodeAdapter;
    const err = await boxedStart(claude);
    expect(err).toBe(`the DevOps safety box cannot start on this computer: ${MAC_STUB}`);
    expect(err).not.toMatch(NO_LINUX_ADVICE);
    expect(calls.mac).toBe(1);
    expect(calls.bwrap).toBe(0);
  });

  it.each([
    ['codex', 'Codex'],
    ['gemini', 'Gemini CLI'],
    ['opencode', 'opencode'],
  ])('%s has no Mac DevOps box: says so plainly and recommends Claude Code', (runtime, short) => {
    setPlatform('darwin');
    const a = adapters().get(runtime);
    expect(a).toBeDefined();
    const why = a?.boxMissing?.({ model: 'm' }) ?? '';
    expect(why).toBe(devopsMacRuntimeText(runtime));
    expect(why).toBe(`The DevOps engineer cannot run on ${short} on a Mac yet. Use Claude Code.`);
    expect(why).not.toMatch(NO_LINUX_ADVICE);
    expect(calls.bwrap).toBe(0);
  });

  it('devopsBoxProbe on a Mac (no platform passed) names no Linux package and never probes bubblewrap', () => {
    setPlatform('darwin');
    expect(devopsBoxProbe()).toBe(DEVOPS_BOX_LINUX_ONLY);
    expect(devopsBoxProbe('darwin')).toBe(DEVOPS_BOX_LINUX_ONLY);
    expect(DEVOPS_BOX_LINUX_ONLY).not.toMatch(NO_LINUX_ADVICE);
    expect(calls.bwrap).toBe(0);
  });
});

describe('GWP-934: Linux is unchanged', () => {
  it('Claude Code boxMissing asks bubblewrap and never the Seatbelt probe', () => {
    setPlatform('linux');
    const claude = adapters().get('claude-code') as ClaudeCodeAdapter;
    expect(claude.boxMissing()).toBe(BWRAP_MISSING);
    expect(calls.bwrap).toBe(1);
    expect(calls.mac).toBe(0);
  });

  it('Claude Code startBoxedSession takes the bubblewrap start', async () => {
    setPlatform('linux');
    const claude = adapters().get('claude-code') as ClaudeCodeAdapter;
    const err = await boxedStart(claude);
    expect(err).toBe(`the DevOps safety box cannot start on this computer: ${BWRAP_MISSING}`);
    expect(calls.bwrap).toBe(1);
    expect(calls.mac).toBe(0);
  });

  it('devopsBoxProbe on Linux still runs the bubblewrap probe with its hint', () => {
    setPlatform('linux');
    expect(devopsBoxProbe()).toBe(BWRAP_MISSING);
    expect(calls.bwrap).toBe(1);
    expect(calls.mac).toBe(0);
  });
});
