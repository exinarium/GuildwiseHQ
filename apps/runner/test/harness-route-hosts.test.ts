import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EgressProxyOptions } from '../src/sandbox/egress-proxy.ts';

/**
 * A session in a box the runner builds reaches the upstream of its own model routes through those routes, whatever its
 * allow-list says (an agent box's model access lists no CLI host). Only a DevOps box also refuses those hosts to a CONNECT or a
 * plain request.
 */

const seen = vi.hoisted(() => ({ opts: [] as unknown[] }));

vi.mock('../src/sandbox/egress-proxy.ts', async (orig) => ({
  ...(await orig<typeof import('../src/sandbox/egress-proxy.ts')>()),
  startEgressProxy: vi.fn(async (o: unknown) => {
    seen.opts.push(o);
    return { close: async () => undefined, denied: () => [], asked: () => [] };
  }),
}));

const { launchInHarnessSandbox, routeUpstreamHosts } = await import('../src/adapters/harness-session.ts');
const { agentBoxPermissions } = await import('../src/adapters/claude-policy.ts');

const route = (upstream: string) => ({ prefix: '/m', upstream, headers: {} });

const launch = (o: { routes?: ReturnType<typeof route>[]; devopsBox?: boolean }) =>
  launchInHarnessSandbox({
    cliHosts: [],
    ...(o.routes ? { routes: o.routes } : {}),
    sandbox: {
      cwd: '/work',
      readOnlyCwd: false,
      home: '/home/a',
      scratch: '/scratch',
      tmp: '/tmp/a',
      writable: [],
      readonly: [],
      readDirs: [],
      gitDirs: [],
      mayCommit: false,
      ...(o.devopsBox ? { devopsBox: true } : {}),
    },
    cmd: { bin: 'claude', args: [], env: { PATH: '/usr/bin' } },
  } as never);

let base: string;
let savedTmp: string | undefined;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'route-hosts-'));
  savedTmp = process.env.TMPDIR;
  process.env.TMPDIR = base;
  seen.opts = [];
});
afterEach(() => {
  if (savedTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = savedTmp;
  rmSync(base, { recursive: true, force: true });
});

const last = () => seen.opts.at(-1) as EgressProxyOptions;

describe('the upstream hosts of a launch route', () => {
  it('an agent box (not DevOps) may reach its own route upstream, and nothing is refused outright', async () => {
    const l = await launch({ routes: [route('https://api.anthropic.com')] });
    expect(last().routeHosts).toEqual(['api.anthropic.com']);
    expect(last().allowedHosts).not.toContain('api.anthropic.com');
    expect(last().refuseHost).toBeUndefined();
    await l.cleanup();
  });

  it('a DevOps box keeps its route hosts and refuses them to a CONNECT or plain request (unchanged)', async () => {
    const l = await launch({ routes: [route('http://10.0.0.5:8080/v1')], devopsBox: true });
    expect(last().routeHosts).toEqual(['10.0.0.5']);
    expect(last().refuseHost?.('10.0.0.5')).toBe(true);
    expect(last().refuseHost?.('api.anthropic.com')).toBe(true);
    await l.cleanup();
  });

  it('a launch without routes gets no route hosts', async () => {
    const l = await launch({});
    expect(last().routeHosts).toBeUndefined();
    await l.cleanup();
  });

  it('routeUpstreamHosts skips a route without a valid upstream', () => {
    expect(routeUpstreamHosts([route('not a url'), route('https://gw.example.test/x')])).toEqual([
      'gw.example.test',
    ]);
  });
});

describe('agentBoxPermissions (Claude Code sandbox off, the box fences the shell)', () => {
  it('fences only the file tools and keeps every rule', () => {
    const p = {
      allow: ['Bash', 'Edit'],
      deny: ['Bash(git push:*)'],
      defaultMode: 'dontAsk' as const,
      blockReadsOutsideWorkingDirectories: true as const,
      additionalDirectories: ['/scratch'],
    };
    const out = agentBoxPermissions(p);
    expect(out).toEqual({
      allow: ['Bash', 'Edit'],
      deny: ['Bash(git push:*)'],
      defaultMode: 'dontAsk',
      blockFileToolReadsOutsideWorkingDirectories: true,
      additionalDirectories: ['/scratch'],
    });
    expect('blockReadsOutsideWorkingDirectories' in out).toBe(false);
    // pure: the input is unchanged
    expect(p.blockReadsOutsideWorkingDirectories).toBe(true);
  });
});
