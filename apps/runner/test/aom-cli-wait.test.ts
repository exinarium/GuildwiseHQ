import type { IpcRpcRequest, ShiftReport } from '@aom/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { type AomContext, parseArgs, runAom } from '../src/aom/aom-cli.ts';
import { IpcServer } from '../src/ipc/server.ts';

// `--wait <n>` on the commands that wait, `--wait` as a switch on `aom run`, and loose words (GWP-716)

const servers: IpcServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.stop()));
});

/** An IPC server answering each RPC with `answer`, a fake clock that moves only when the CLI sleeps. */
async function cli(answer: (req: IpcRpcRequest) => unknown = () => ({})) {
  const calls: IpcRpcRequest[] = [];
  const reports: ShiftReport[] = [];
  const ipc = new IpcServer();
  servers.push(ipc);
  await ipc.start();
  const token = ipc.registerShift({
    report: async (r) => {
      reports.push(r.report);
      return { accepted: true, message: 'Recorded.' } as never;
    },
    rpc: async (req) => {
      calls.push(req);
      if (req.method === 'question.status')
        return { ok: true, result: { state: 'answered', remainingMs: 600_000, answer: 'Yes.' } };
      return { ok: true, result: answer(req) };
    },
  });
  const out: string[] = [];
  const err: string[] = [];
  const sleeps: number[] = [];
  const t = { clock: 0 };
  const ctx: AomContext = {
    env: { AOM_IPC_URL: ipc.url, AOM_SHIFT_TOKEN: token },
    io: { out: (s) => out.push(s), err: (s) => err.push(s) },
    fetch,
    readFile: () => {
      throw new Error('ENOENT');
    },
    sleep: async (ms) => {
      sleeps.push(ms);
      t.clock += ms;
    },
    now: () => t.clock,
  };
  return {
    run: (...a: string[]) => runAom(a, ctx),
    calls,
    reports,
    out,
    err,
    sleeps,
    get clock() {
      return t.clock;
    },
  };
}

/** A repair status that answers `running` `runningFor` times, then `done` (never done when runningFor is Infinity). */
const repairAnswer = (runningFor: number) => {
  let n = 0;
  return (req: IpcRpcRequest) => {
    if (req.method !== 'devops.repair.status') return {};
    n++;
    return n <= runningFor
      ? { running: true, since: '2026-12-25T10:00:00Z' }
      : { running: false, decision: 'done', report: 'reinstall-packages: done' };
  };
};

const repairStatusCalls = (calls: IpcRpcRequest[]) =>
  calls.filter((c) => c.method === 'devops.repair.status').length;

describe('aom repair status --wait', () => {
  it('--wait 5s waits up to 5 seconds and returns early when the repair finishes', async () => {
    const t = await cli(repairAnswer(1));
    expect(await t.run('repair', 'status', '--id', 'R1', '--wait', '5s')).toBe(0);
    expect(t.out.join('')).toContain('reinstall-packages: done');
    expect(t.sleeps).toEqual([5000]);
    expect(repairStatusCalls(t.calls)).toBe(2);
  });

  it('--wait 5s on a repair that keeps running gives up after 5 seconds', async () => {
    const t = await cli(repairAnswer(Number.POSITIVE_INFINITY));
    expect(await t.run('repair', 'status', '--id', 'R1', '--wait', '5s')).toBe(1);
    expect(t.out.join('')).toContain('R1 is still running');
    expect(t.clock).toBeGreaterThanOrEqual(5000);
    expect(t.clock).toBeLessThan(15_000);
  });

  it('--wait 5 counts in minutes (as the DevOps role text says) and returns as soon as the repair ends', async () => {
    const t = await cli(repairAnswer(2));
    expect(await t.run('repair', 'status', '--id', 'R1', '--wait', '5')).toBe(0);
    expect(t.sleeps).toEqual([5000, 5000]);
    const long = await cli(repairAnswer(Number.POSITIVE_INFINITY));
    expect(await long.run('repair', 'status', '--id', 'R1', '--wait', '5')).toBe(1);
    expect(long.clock).toBe(5 * 60_000);
  });

  it('a wait over 10 minutes is cut to 10', async () => {
    const t = await cli(repairAnswer(Number.POSITIVE_INFINITY));
    expect(await t.run('repair', 'status', '--id', 'R1', '--wait', '60')).toBe(1);
    expect(t.clock).toBe(10 * 60_000);
  });

  it('without --wait, and with --wait 0, it checks once', async () => {
    for (const extra of [[], ['--wait', '0']]) {
      const t = await cli(repairAnswer(Number.POSITIVE_INFINITY));
      expect(await t.run('repair', 'status', '--id', 'R1', ...extra)).toBe(1);
      expect(t.sleeps).toEqual([]);
      expect(repairStatusCalls(t.calls)).toBe(1);
    }
  });

  it('--wait with no number is a usage error naming --wait (repair status has no default)', async () => {
    const t = await cli(repairAnswer(0));
    expect(await t.run('repair', 'status', '--id', 'R1', '--wait')).toBe(1);
    expect(t.err.join('')).toMatch(/--wait needs a number/);
    expect(t.calls).toHaveLength(0);
  });

  it.each([['abc'], ['-1'], ['5x']])('--wait %s is a usage error naming --wait', async (v) => {
    const t = await cli(repairAnswer(0));
    expect(await t.run('repair', 'status', '--id', 'R1', '--wait', v)).toBe(1);
    expect(t.err.join('')).toContain(`--wait "${v}"`);
    expect(t.calls).toHaveLength(0);
  });

  it('a loose word is a usage error naming the word and the command', async () => {
    const t = await cli(repairAnswer(0));
    expect(await t.run('repair', 'status', '--id', 'R1', 'extra')).toBe(1);
    expect(t.err.join('')).toContain('aom repair status does not take "extra"');
    expect(t.calls).toHaveLength(0);
    expect(await t.run('repair', 'list', 'extra')).toBe(1);
    expect(t.err.join('')).toContain('aom repair list does not take "extra"');
    expect(t.calls).toHaveLength(0);
  });
});

describe('aom ceo devops --wait', () => {
  const devopsAnswer = (req: IpcRpcRequest) =>
    (req.params as { op: string }).op === 'act'
      ? { status: 'executed', message: 'sent', result: { requestId: 'r9' } }
      : { status: 'running' };

  it('--wait <seconds> gives up after that many seconds', async () => {
    const t = await cli(devopsAnswer);
    expect(await t.run('ceo', 'devops', '--text', 'long job', '--wait', '30')).toBe(0);
    expect(t.clock).toBe(30_000);
    expect(t.out.join('')).toContain('still running: request r9');
  });

  it('--wait alone uses the default of 600 seconds', async () => {
    const t = await cli(devopsAnswer);
    expect(await t.run('ceo', 'devops', '--text', 'long job', '--wait')).toBe(0);
    expect(t.clock).toBe(600_000);
  });

  it('--wait 2m is 120 seconds', async () => {
    const t = await cli(devopsAnswer);
    expect(await t.run('ceo', 'devops', '--text', 'long job', '--wait', '2m')).toBe(0);
    expect(t.clock).toBe(120_000);
  });

  it.each([['abc'], ['-1']])('--wait %s is a usage error naming --wait and files nothing', async (v) => {
    const t = await cli(devopsAnswer);
    expect(await t.run('ceo', 'devops', '--text', 'long job', '--wait', v)).toBe(1);
    expect(t.err.join('')).toContain(`--wait "${v}"`);
    expect(t.calls).toHaveLength(0);
  });

  it('a loose word is a usage error and files nothing', async () => {
    const t = await cli(devopsAnswer);
    expect(await t.run('ceo', 'devops', '--text', 'long job', 'now')).toBe(1);
    expect(t.err.join('')).toContain('aom ceo devops does not take "now"');
    expect(t.calls).toHaveLength(0);
  });
});

describe('aom question --wait and aom consult ask --wait', () => {
  it('question: --wait 1m and --wait alone both wait; abc and -1 are usage errors; a loose word too', async () => {
    const t = await cli();
    expect(await t.run('question', '--text', 'x?', '--wait', '1m')).toBe(0);
    expect(await t.run('question', '--text', 'x?', '--wait')).toBe(0);
    expect(t.reports.map((r) => (r as { wait?: boolean }).wait)).toEqual([true, true]);
    for (const v of ['abc', '-1', '0']) {
      expect(await t.run('question', '--text', 'x?', '--wait', v)).toBe(1);
      expect(t.err.join('')).toContain(`--wait "${v}"`);
    }
    expect(await t.run('question', '--text', 'x?', 'extra')).toBe(1);
    expect(t.err.join('')).toContain('aom question does not take "extra"');
    expect(t.reports).toHaveLength(2);
  });

  const consultAnswer = (req: IpcRpcRequest) =>
    req.method === 'consult.ask'
      ? { consultationId: 'c1' }
      : { status: 'open', turns: [], approval_status: null };

  it('consult ask: --wait 1m waits a minute, --wait alone the default 10 minutes', async () => {
    const t = await cli(consultAnswer);
    expect(await t.run('consult', 'ask', '--agent', 'Kate', '--question', 'q', '--wait', '1m')).toBe(0);
    expect(t.clock).toBe(60_000);
    const d = await cli(consultAnswer);
    expect(await d.run('consult', 'ask', '--agent', 'Kate', '--question', 'q', '--wait')).toBe(0);
    expect(d.clock).toBe(10 * 60_000);
  });

  it.each([['abc'], ['-1']])('consult ask --wait %s is a usage error and asks nobody', async (v) => {
    const t = await cli(consultAnswer);
    expect(await t.run('consult', 'ask', '--agent', 'Kate', '--question', 'q', '--wait', v)).toBe(1);
    expect(t.err.join('')).toContain(`--wait "${v}"`);
    expect(t.calls).toHaveLength(0);
  });

  it('consult ask: a loose word is refused; the second card of --propose-order is not a loose word', async () => {
    const t = await cli(consultAnswer);
    expect(await t.run('consult', 'ask', '--agent', 'Kate', '--question', 'q', 'extra')).toBe(1);
    expect(t.err.join('')).toContain('aom consult ask does not take "extra"');
    expect(t.calls).toHaveLength(0);
    expect(
      await t.run('consult', 'ask', '--agent', 'Kate', '--question', 'q', '--propose-order', 'P-1', 'P-2'),
    ).toBe(0);
    expect(t.calls[0]?.params).toMatchObject({ proposeOrder: { first: 'P-1', after: 'P-2' } });
  });
});

describe('aom maintenance benchmark-status --wait', () => {
  it('--wait 5 sends 5 minutes, --wait 90s sends 1.5, and more than 30 is cut to 30', async () => {
    const t = await cli(() => ({ state: 'done' }));
    expect(await t.run('maintenance', 'benchmark-status', 'B1', '--wait', '5')).toBe(0);
    expect(await t.run('maintenance', 'benchmark-status', 'B1', '--wait', '90s')).toBe(0);
    expect(await t.run('maintenance', 'benchmark-status', 'B1', '--wait', '45')).toBe(0);
    expect(await t.run('maintenance', 'benchmark-status', 'B1')).toBe(0);
    expect(t.calls.map((c) => c.params)).toEqual([
      { runId: 'B1', wait: 5 },
      { runId: 'B1', wait: 1.5 },
      { runId: 'B1', wait: 30 },
      { runId: 'B1' },
    ]);
  });

  it('--wait alone, abc, -1 and a loose word are usage errors and send nothing', async () => {
    const t = await cli(() => ({ state: 'done' }));
    expect(await t.run('maintenance', 'benchmark-status', 'B1', '--wait')).toBe(1);
    expect(t.err.join('')).toMatch(/--wait needs a number/);
    for (const v of ['abc', '-1']) {
      expect(await t.run('maintenance', 'benchmark-status', 'B1', '--wait', v)).toBe(1);
      expect(t.err.join('')).toContain(`--wait "${v}"`);
    }
    expect(await t.run('maintenance', 'benchmark-status', 'B1', 'B2')).toBe(1);
    expect(t.err.join('')).toContain('aom maintenance benchmark-status does not take "B2"');
    expect(t.calls).toHaveLength(0);
  });
});

describe('aom run: --wait stays a switch', () => {
  it('parses --wait as a switch and never takes the next word', () => {
    expect(parseArgs(['step', '--name', 'b', '--wait', 'x'], 'run').flags.get('wait')).toEqual(['true']);
    expect(parseArgs(['step', '--name', 'b', '--wait', '5'], 'run').positionals).toEqual(['step', '5']);
  });

  it('run step --wait sends wait: true; with a command and no --wait it sends wait: false', async () => {
    const t = await cli(() => ({ message: 'ok', exitCode: 0 }));
    expect(await t.run('run', 'step', '--name', 'b', '--wait')).toBe(0);
    expect(await t.run('run', 'step', '--name', 'b', '--', 'npm', 'test', 'extra')).toBe(0);
    expect(t.calls.map((c) => [c.method, c.params])).toEqual([
      ['run.step', expect.objectContaining({ name: 'b', wait: true })],
      ['run.step', expect.objectContaining({ name: 'b', wait: false, cmd: ['npm', 'test', 'extra'] })],
    ]);
  });

  it('run logs takes the service; a loose word after --wait or after the service is refused', async () => {
    const t = await cli(() => ({ message: 'ok', exitCode: 0 }));
    expect(await t.run('run', 'logs', 'web')).toBe(0);
    expect(await t.run('run', 'logs', 'web', 'api')).toBe(1);
    expect(t.err.join('')).toContain('aom run logs does not take "api"');
    expect(await t.run('run', 'step', '--name', 'b', '--wait', 'extra')).toBe(1);
    expect(t.err.join('')).toContain('aom run step does not take "extra"');
    expect(t.calls).toHaveLength(1);
  });
});

describe('aom devops-done and aom devops-question take no loose word', () => {
  it('refuses a loose word and sends no report; the flags alone still work', async () => {
    const t = await cli();
    expect(await t.run('devops-done', '--summary', 's', 'extra')).toBe(1);
    expect(t.err.join('')).toContain('aom devops-done does not take "extra"');
    expect(await t.run('devops-question', '--text', 'q', '--reason', 'r', 'extra')).toBe(1);
    expect(t.err.join('')).toContain('aom devops-question does not take "extra"');
    expect(t.reports).toHaveLength(0);
    expect(await t.run('devops-question', '--text', 'which folder?', '--reason', 'r')).toBe(0);
    expect(t.reports[0]).toMatchObject({
      kind: 'outcome',
      outcomeId: 'devops_approval',
      data: { action: 'Question: which folder?' },
    });
  });
});
