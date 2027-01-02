import { afterEach, describe, expect, it } from 'vitest';
import { type AomContext, runAom } from '../src/aom/aom-cli.ts';
import { IpcServer } from '../src/ipc/server.ts';
import { cleanupTmp } from './helpers.ts';

cleanupTmp();
const servers: IpcServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.stop()));
});

async function cli(reply: () => { ok: boolean; result?: unknown; error?: string }) {
  const rpcs: Array<{ method: string; params: Record<string, unknown> }> = [];
  const ipc = new IpcServer();
  servers.push(ipc);
  await ipc.start();
  const token = ipc.registerShift({
    report: async () => ({ accepted: true, message: '' }) as never,
    rpc: async (r) => {
      rpcs.push({ method: r.method, params: r.params });
      return reply() as never;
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
  return { run: (...a: string[]) => runAom(a, ctx), rpcs, out, err };
}

describe('aom git update-branch', () => {
  it('sends git.update_branch with the mode and prints the runner message', async () => {
    const t = await cli(() => ({ ok: true, result: { message: 'moved from 1111111 to 2222222.' } }));
    expect(await t.run('git', 'update-branch')).toBe(0);
    expect(await t.run('git', 'update-branch', '--resolve')).toBe(0);
    expect(await t.run('git', 'update-branch', '--abort')).toBe(0);
    expect(t.rpcs).toEqual([
      { method: 'git.update_branch', params: { mode: 'update' } },
      { method: 'git.update_branch', params: { mode: 'resolve' } },
      { method: 'git.update_branch', params: { mode: 'abort' } },
    ]);
    expect(t.out.join('')).toContain('moved from 1111111 to 2222222.');
  });

  it('--resolve and --abort together are a usage error, nothing is sent', async () => {
    const t = await cli(() => ({ ok: true, result: { message: 'x' } }));
    expect(await t.run('git', 'update-branch', '--resolve', '--abort')).not.toBe(0);
    expect(t.rpcs).toEqual([]);
  });

  it('a refusal from the runner exits non-zero with its message', async () => {
    const t = await cli(() => ({ ok: false, error: "This card is built on another card's branch" }));
    expect(await t.run('git', 'update-branch')).not.toBe(0);
    expect(t.err.join('')).toContain("another card's branch");
  });
});
