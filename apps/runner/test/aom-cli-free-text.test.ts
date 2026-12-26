import { afterEach, describe, expect, it } from 'vitest';
import { type AomContext, freeText, runAom } from '../src/aom/aom-cli.ts';
import { IpcServer } from '../src/ipc/server.ts';

// Commands that take free text as loose words send every word, joined with single spaces; flags stay flags.

const servers: IpcServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.stop()));
});

async function setup() {
  const rpcs: Array<{ method: string; params: unknown }> = [];
  const ipc = new IpcServer();
  servers.push(ipc);
  await ipc.start();
  const token = ipc.registerShift({
    report: async () => ({ accepted: true, message: 'Recorded.' }) as never,
    rpc: async (r) => {
      rpcs.push({ method: r.method, params: r.params });
      return { ok: true, result: 'found it' };
    },
  });
  const out: string[] = [];
  const err: string[] = [];
  const ctx: AomContext = {
    env: { AOM_IPC_URL: ipc.url, AOM_SHIFT_TOKEN: token },
    io: { out: (s) => out.push(s), err: (s) => err.push(s) },
    fetch,
    readFile: (p) => {
      throw new Error(`ENOENT ${p}`);
    },
  };
  const run = (...argv: string[]) => runAom(argv, ctx);
  return { run, rpcs, out, err };
}

describe('freeText', () => {
  it('joins the positionals from an index with single spaces', () => {
    expect(freeText({ positionals: ['search'] }, 1)).toBeUndefined();
    expect(freeText({ positionals: ['search', 'a b'] }, 1)).toBe('a b');
    expect(freeText({ positionals: ['search', 'a', 'b', 'c'] }, 1)).toBe('a b c');
    expect(freeText({ positionals: ['fix', 'the', 'build'] }, 0)).toBe('fix the build');
    expect(freeText({ positionals: [''] }, 0)).toBe('');
  });
});

describe('aom ledger search keeps every word', () => {
  it('several words and one quoted argument send the same query; one word is unchanged', async () => {
    const t = await setup();
    expect(await t.run('ledger', 'search', 'a', 'b')).toBe(0);
    expect(await t.run('ledger', 'search', 'a b')).toBe(0);
    expect(await t.run('ledger', 'search', 'cookies')).toBe(0);
    expect(t.rpcs).toEqual([
      { method: 'ledger.search', params: { query: 'a b', scope: 'all' } },
      { method: 'ledger.search', params: { query: 'a b', scope: 'all' } },
      { method: 'ledger.search', params: { query: 'cookies', scope: 'all' } },
    ]);
  });
  it('a flag before, between or after the words stays a flag', async () => {
    const t = await setup();
    for (const argv of [
      ['ledger', 'search', '--scope', 'decision', 'a', 'b'],
      ['ledger', 'search', 'a', '--scope', 'decision', 'b'],
      ['ledger', 'search', 'a', 'b', '--scope', 'decision'],
      ['ledger', 'search', 'a', 'b', '--scope=decision'],
    ])
      expect(await t.run(...argv)).toBe(0);
    expect(t.rpcs.map((r) => r.params)).toEqual(Array(4).fill({ query: 'a b', scope: 'decision' }));
  });
  it('no query is still a usage error and sends nothing', async () => {
    const t = await setup();
    expect(await t.run('ledger', 'search')).toBe(1);
    expect(await t.run('ledger', 'search', '')).toBe(1);
    expect(await t.run('ledger', 'search', '--scope', 'decision')).toBe(1);
    expect(t.rpcs).toEqual([]);
    expect(t.err.join('')).toContain('usage: aom ledger search');
  });
});

describe('aom devops keeps every word', () => {
  it('several words and one quoted argument send the same request', async () => {
    const t = await setup();
    expect(await t.run('devops', 'fix', 'the', 'build')).toBe(0);
    expect(await t.run('devops', 'fix the build')).toBe(0);
    expect(t.rpcs).toEqual([
      { method: 'devops.request', params: { text: 'fix the build' } },
      { method: 'devops.request', params: { text: 'fix the build' } },
    ]);
  });
  it('repair flags between the words stay flags; --text still works', async () => {
    const t = await setup();
    expect(
      await t.run('devops', 'fix', '--repair', 'remove-stale-lock', 'the', '--lock', 'index', 'build'),
    ).toBe(0);
    expect(t.rpcs.at(-1)).toEqual({
      method: 'devops.request',
      params: { text: 'fix the build', repair: { action: 'remove-stale-lock', params: { lock: 'index' } } },
    });
    expect(await t.run('devops', '--text', 'start the app')).toBe(0);
    expect(t.rpcs.at(-1)).toEqual({ method: 'devops.request', params: { text: 'start the app' } });
  });
  it('devops install keeps its own branch; a quoted "install ..." is text', async () => {
    const t = await setup();
    expect(await t.run('devops', 'install', 'pnpm')).toBe(0);
    expect(t.rpcs.at(-1)).toEqual({
      method: 'devops.install',
      params: { tool: 'pnpm', action: 'install', packages: [], dev: false },
    });
    expect(await t.run('devops', 'install docker')).toBe(0);
    expect(t.rpcs.at(-1)).toEqual({ method: 'devops.request', params: { text: 'install docker' } });
  });
});

describe('a verb this version does not have', () => {
  it('aom hygiene run still answers "not available in this version" with exit 2', async () => {
    const t = await setup();
    expect(await t.run('hygiene', 'run')).toBe(2);
    expect(t.err.join('')).toContain('not available in this version');
    expect(t.rpcs).toEqual([]);
  });
});
