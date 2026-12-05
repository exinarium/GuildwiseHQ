import { afterEach, describe, expect, it } from 'vitest';
import { type AomContext, runAom } from '../src/aom/aom-cli.ts';
import { IpcServer } from '../src/ipc/server.ts';

const servers: IpcServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.stop()));
});

async function setup() {
  const rpcs: Array<{ method: string; params: Record<string, unknown> }> = [];
  const reports: unknown[] = [];
  const ipc = new IpcServer();
  servers.push(ipc);
  await ipc.start();
  const token = ipc.registerShift({
    report: async (r) => {
      reports.push(r.report);
      return { accepted: true, message: 'ok' } as never;
    },
    rpc: async (r) => {
      rpcs.push({ method: r.method, params: r.params });
      return { ok: true, result: { message: 'Recorded as E2E change required (1) on GWP-1.' } };
    },
  });
  const out: string[] = [];
  const err: string[] = [];
  const ctx: AomContext = {
    env: { AOM_IPC_URL: ipc.url, AOM_SHIFT_TOKEN: token },
    io: { out: (s) => out.push(s), err: (s) => err.push(s) },
    fetch,
    readFile: () => 'from a file',
  };
  return { run: (...argv: string[]) => runAom(argv, ctx), rpcs, reports, out, err };
}

describe('aom e2e-change', () => {
  it('sends the paths and the change, and nothing else', async () => {
    const t = await setup();
    expect(
      await t.run(
        'e2e-change',
        '--path',
        'e2e/a.spec.ts',
        '--path',
        'e2e/b.spec.ts',
        '--change',
        'drop allowDocker',
      ),
    ).toBe(0);
    expect(t.rpcs).toEqual([
      {
        method: 'card.e2e_change',
        params: { paths: ['e2e/a.spec.ts', 'e2e/b.spec.ts'], change: 'drop allowDocker' },
      },
    ]);
    expect(t.out.join('')).toContain('E2E change required (1)');
  });

  it('needs a path and a change', async () => {
    const t = await setup();
    expect(await t.run('e2e-change', '--change', 'x')).not.toBe(0);
    expect(await t.run('e2e-change', '--path', 'e2e/a.spec.ts')).not.toBe(0);
    expect(t.rpcs).toEqual([]);
  });
});

describe('aom test pass|fail --e2e-change-made / --e2e-change-not-made', () => {
  it('sends the claims with the evidence', async () => {
    const t = await setup();
    expect(
      await t.run(
        'test',
        'pass',
        '--evidence',
        'd-quiet.spec.ts passed',
        '--e2e-change-made',
        '1',
        '--e2e-change-not-made',
        '2: the spec was removed on main',
      ),
    ).toBe(0);
    expect(t.reports[0]).toMatchObject({
      data: {
        e2eChangeClaims: [
          { n: 1, made: true },
          { n: 2, made: false, why: 'the spec was removed on main' },
        ],
      },
    });
  });

  it('refuses a malformed value', async () => {
    const t = await setup();
    expect(await t.run('test', 'pass', '--evidence', 'x', '--e2e-change-made', 'one')).not.toBe(0);
    expect(await t.run('test', 'pass', '--evidence', 'x', '--e2e-change-not-made', '2')).not.toBe(0);
    expect(t.reports).toEqual([]);
  });

  it('sends no claims when neither flag is given', async () => {
    const t = await setup();
    expect(await t.run('test', 'pass', '--evidence', 'ok')).toBe(0);
    expect((t.reports[0] as { data: Record<string, unknown> }).data.e2eChangeClaims).toBeUndefined();
  });
});
