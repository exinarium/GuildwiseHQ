import { afterEach, describe, expect, it } from 'vitest';
import { type AomContext, runAom } from '../src/aom/aom-cli.ts';
import { IpcServer } from '../src/ipc/server.ts';

const servers: IpcServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.stop()));
});

async function setup(answer: (method: string, params: Record<string, unknown>) => unknown) {
  const rpcs: Array<{ method: string; params: Record<string, unknown> }> = [];
  const ipc = new IpcServer();
  servers.push(ipc);
  await ipc.start();
  const token = ipc.registerShift({
    report: async () => ({ accepted: true, message: 'ok' }) as never,
    rpc: async (r) => {
      rpcs.push({ method: r.method, params: r.params });
      return { ok: true, result: answer(r.method, r.params) };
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

describe('aom block --on dependency --kind', () => {
  it('sends the kind when it is given', async () => {
    const { run, rpcs, out } = await setup(() => ({
      message: 'GWP-2 now depends on GWP-1 (only the order).',
    }));
    expect(await run('block', '--on', 'dependency', 'GWP-1', '--kind', 'order')).toBe(0);
    expect(rpcs).toEqual([{ method: 'card.depend', params: { on: 'GWP-1', kind: 'order' } }]);
    expect(out.join('')).toContain('only the order');
  });

  it('sends no kind when none is given (the server reads it as needs the code)', async () => {
    const { run, rpcs } = await setup(() => ({ message: 'ok' }));
    expect(await run('block', '--on', 'dependency', 'GWP-1', '--card', 'GWP-3')).toBe(0);
    expect(rpcs).toEqual([{ method: 'card.depend', params: { on: 'GWP-1', card: 'GWP-3' } }]);
  });

  it('accepts code', async () => {
    const { run, rpcs } = await setup(() => ({ message: 'ok' }));
    expect(await run('block', '--on', 'dependency', 'GWP-1', '--kind', 'code')).toBe(0);
    expect(rpcs[0]?.params).toEqual({ on: 'GWP-1', kind: 'code' });
  });

  it('refuses an unknown kind before calling the server', async () => {
    const { run, rpcs, err } = await setup(() => ({ message: 'ok' }));
    expect(await run('block', '--on', 'dependency', 'GWP-1', '--kind', 'later')).not.toBe(0);
    expect(rpcs).toEqual([]);
    expect(err.join('')).toContain('--kind is code or order');
  });
});
