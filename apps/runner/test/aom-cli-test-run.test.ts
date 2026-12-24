import type { AgentTestRunDto } from '@aom/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { type AomContext, runAom } from '../src/aom/aom-cli.ts';
import { IpcServer } from '../src/ipc/server.ts';

const servers: IpcServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.stop()));
});

const RUN = '018f0000-0000-7000-8000-0000000000aa';
const run = (over: Partial<AgentTestRunDto>): AgentTestRunDto => ({
  runId: RUN,
  status: 'queued',
  reason: null,
  files: ['test/a.test.ts'],
  place: 1,
  headSha: 'c'.repeat(40),
  agentId: null,
  agentName: null,
  role: null,
  suites: [],
  tested: null,
  conflict: null,
  requestedAt: '2026-12-24T00:00:00Z',
  startedAt: null,
  finishedAt: null,
  durationMs: null,
  logAttachmentIds: {},
  ...over,
});

async function setup(statuses: AgentTestRunDto[], request: { ok: boolean; error?: string } = { ok: true }) {
  const rpcs: Array<{ method: string; params: Record<string, unknown> }> = [];
  const ipc = new IpcServer();
  servers.push(ipc);
  await ipc.start();
  const token = ipc.registerShift({
    report: async () => ({ accepted: true, message: 'ok' }) as never,
    rpc: async (r) => {
      rpcs.push({ method: r.method, params: r.params });
      if (r.method === 'test.files')
        return request.ok
          ? { ok: true, result: { runId: RUN } }
          : { ok: false, error: request.error ?? 'refused' };
      const next = statuses.length > 1 ? statuses.shift() : statuses[0];
      return { ok: true, result: { runs: next ? [next] : [] } };
    },
  });
  const out: string[] = [];
  const err: string[] = [];
  let clock = 0;
  const ctx: AomContext = {
    env: { AOM_IPC_URL: ipc.url, AOM_SHIFT_TOKEN: token },
    io: { out: (s) => out.push(s), err: (s) => err.push(s) },
    fetch,
    readFile: () => '',
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  };
  return { run: (...argv: string[]) => runAom(argv, ctx), rpcs, out, err };
}

describe('aom test run', () => {
  it('sends only the files, waits and prints the result (exit 0 passed)', async () => {
    const t = await setup([
      run({}),
      run({ status: 'running', place: null }),
      run({ status: 'passed', durationMs: 5_000 }),
    ]);
    expect(await t.run('test', 'run', 'test/a.test.ts', './test/b.test.ts')).toBe(0);
    expect(t.rpcs[0]).toEqual({
      method: 'test.files',
      params: { files: ['test/a.test.ts', './test/b.test.ts'] },
    });
    expect(t.rpcs.slice(1).every((r) => r.method === 'test.files.status' && r.params.runId === RUN)).toBe(
      true,
    );
    expect(t.out.join('')).toContain('PASSED');
  });

  it('exits 1 when the run failed', async () => {
    const t = await setup([run({ status: 'failed' })]);
    expect(await t.run('test', 'run', 'test/a.test.ts')).toBe(1);
    expect(t.out.join('')).toContain('FAILED');
  });

  it('stops waiting in time and says where the run is', async () => {
    const t = await setup([run({ status: 'queued', place: 2 })]);
    expect(await t.run('test', 'run', 'test/a.test.ts', '--wait', '1m')).toBe(0);
    expect(t.out.join('')).toContain('still queued (place 3)');
    expect(t.out.join('')).toContain(`aom test runs ${RUN}`);
  });

  it('--no-wait returns the run id at once', async () => {
    const t = await setup([]);
    expect(await t.run('test', 'run', 'test/a.test.ts', '--no-wait')).toBe(0);
    expect(t.rpcs.map((r) => r.method)).toEqual(['test.files']);
  });

  it('refuses --card, --repo, --cmd and --suite and sends nothing', async () => {
    for (const flag of ['--card', '--repo', '--cmd', '--suite']) {
      const t = await setup([]);
      expect(await t.run('test', 'run', 'test/a.test.ts', flag, 'x')).not.toBe(0);
      expect(t.rpcs).toEqual([]);
    }
  });

  it('prints the refusal of the runner or server', async () => {
    const t = await setup([], { ok: false, error: 'no confirmed suite can run e2e/a.spec.ts' });
    expect(await t.run('test', 'run', 'e2e/a.spec.ts')).not.toBe(0);
    expect(t.err.join('')).toContain('no confirmed suite can run e2e/a.spec.ts');
  });

  it('aom test runs lists the runs of the card', async () => {
    const t = await setup([run({ status: 'passed' })]);
    expect(await t.run('test', 'runs')).toBe(0);
    expect(t.rpcs).toEqual([{ method: 'test.files.status', params: {} }]);
    expect(t.out.join('')).toContain('PASSED');
  });
});
