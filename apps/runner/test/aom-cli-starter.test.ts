import { afterEach, describe, expect, it } from 'vitest';
import { type AomContext, runAom } from '../src/aom/aom-cli.ts';
import { IpcServer } from '../src/ipc/server.ts';

const servers: IpcServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.stop()));
});

async function setup(answer: unknown) {
  const rpcs: Array<{ method: string; params: Record<string, unknown> }> = [];
  const ipc = new IpcServer();
  servers.push(ipc);
  await ipc.start();
  const token = ipc.registerShift({
    report: async () => ({ accepted: true, message: 'ok' }) as never,
    rpc: async (r) => {
      rpcs.push({ method: r.method, params: r.params });
      return { ok: true, result: answer } as never;
    },
  });
  const out: string[] = [];
  const err: string[] = [];
  const ctx: AomContext = {
    env: { AOM_IPC_URL: ipc.url, AOM_SHIFT_TOKEN: token },
    io: { out: (s) => out.push(s), err: (s) => err.push(s) },
    fetch,
    readFile: () => '',
  };
  return { run: (...argv: string[]) => runAom(argv, ctx), rpcs, out, err };
}

describe('aom starter add', () => {
  it('sends only the starter name and prints the answer with its exit code', async () => {
    const { run, rpcs, out } = await setup({
      status: 'added',
      exitCode: 0,
      message: 'capacitor-web-game was added',
    });
    expect(await run('starter', 'add', 'capacitor-web-game')).toBe(0);
    expect(rpcs).toEqual([{ method: 'starter.add', params: { starter: 'capacitor-web-game' } }]);
    expect(out.join('')).toContain('capacitor-web-game was added');
  });

  it('returns 1 for a refused, conflicting or failed run', async () => {
    const { run, out } = await setup({
      status: 'conflict',
      exitCode: 1,
      message: 'files in the way:\n  package.json',
    });
    expect(await run('starter', 'add', 'capacitor-web-game')).toBe(1);
    expect(out.join('')).toContain('package.json');
  });

  it.each([
    [['starter', 'add', 'capacitor-web-game', '--path', 'x']],
    [['starter', 'add', 'capacitor-web-game', 'second']],
    [['starter', 'add', '../x']],
    [['starter', 'add', 'a/b']],
    [['starter', 'add', 'a:b']],
    [['starter', 'add', 'https://x.test/y']],
    [['starter', 'add']],
    [['starter', 'remove', 'capacitor-web-game']],
  ])('%j is a usage error and sends nothing', async (argv) => {
    const { run, rpcs } = await setup({ status: 'added', exitCode: 0, message: 'no' });
    expect(await run(...argv)).not.toBe(0);
    expect(rpcs).toEqual([]);
  });

  it('is listed in the help', async () => {
    const { run, out } = await setup({});
    await run('--help');
    expect(out.join('')).toContain('starter add <starter>');
  });
});
