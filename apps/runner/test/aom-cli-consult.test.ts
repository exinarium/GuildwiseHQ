import type { ShiftReport } from '@aom/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { type AomContext, parseArgs, runAom } from '../src/aom/aom-cli.ts';
import { IpcServer } from '../src/ipc/server.ts';

const servers: IpcServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.stop()));
});

const ID = '0190b2d4-8a3e-7c5b-9f1e-2a4b6c8d0e1f';

/** An IPC server whose `consult.show` replies come from `shows` (the last one repeats). */
async function setup(shows: unknown[] = [{ status: 'open', turns: [] }]) {
  const reports: ShiftReport[] = [];
  const rpcs: Array<{ method: string; params: unknown }> = [];
  const ipc = new IpcServer();
  servers.push(ipc);
  await ipc.start();
  let polled = 0;
  const token = ipc.registerShift({
    report: async (r) => {
      reports.push(r.report);
      return { accepted: true, message: 'Recorded.' } as never;
    },
    rpc: async (r) => {
      rpcs.push({ method: r.method, params: r.params });
      if (r.method === 'consult.ask') return { ok: true, result: { consultationId: ID } };
      if (r.method === 'consult.show') {
        const s = shows[Math.min(polled, shows.length - 1)];
        polled++;
        return { ok: true, result: s };
      }
      return { ok: true, result: {} };
    },
  });
  const out: string[] = [];
  const err: string[] = [];
  const sleeps: number[] = [];
  let clock = 1_000_000;
  const ctx: AomContext = {
    env: { AOM_IPC_URL: ipc.url, AOM_SHIFT_TOKEN: token },
    io: { out: (s) => out.push(s), err: (s) => err.push(s) },
    fetch,
    readFile: () => {
      throw new Error('ENOENT');
    },
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    now: () => clock,
  };
  const run = (...argv: string[]) => runAom(argv, ctx);
  return { run, reports, rpcs, out, err, sleeps };
}

describe('aom consult', () => {
  it('answer, decide, no-answer and clarify send a consult report', async () => {
    const t = await setup();
    expect(await t.run('consult', 'answer', '--text', 'It affects questions.ts.')).toBe(0);
    expect(await t.run('consult', 'decide', '--text', 'TOY-1 goes first.')).toBe(0);
    expect(await t.run('consult', 'no-answer', '--text', 'Not in the code.')).toBe(0);
    expect(await t.run('consult', 'clarify', '--text', 'Which branch?')).toBe(0);
    expect(t.reports).toEqual([
      { kind: 'consult', op: 'answer', text: 'It affects questions.ts.' },
      { kind: 'consult', op: 'decision', text: 'TOY-1 goes first.' },
      { kind: 'consult', op: 'no_answer', text: 'Not in the code.' },
      { kind: 'consult', op: 'clarify', text: 'Which branch?' },
    ]);
  });

  it('refuses an unknown sub-command and ask without an agent', async () => {
    const t = await setup();
    expect(await t.run('consult', 'push')).not.toBe(0);
    expect(await t.run('consult', 'ask', '--question', 'x')).not.toBe(0);
    expect(t.reports).toHaveLength(0);
    expect(t.rpcs).toHaveLength(0);
  });

  it('ask without --wait prints the opened consultation and does not poll', async () => {
    const t = await setup();
    expect(await t.run('consult', 'ask', '--agent', 'Kate', '--question', 'Who goes first?')).toBe(0);
    expect(t.rpcs).toEqual([
      { method: 'consult.ask', params: { agent: 'Kate', question: 'Who goes first?' } },
    ]);
    expect(t.out.join('')).toContain(ID);
  });

  it('show asks the server for the consultation', async () => {
    const t = await setup();
    expect(await t.run('consult', 'show', ID)).toBe(0);
    expect(t.rpcs).toEqual([{ method: 'consult.show', params: { id: ID } }]);
  });
});

describe('aom consult ask --wait', () => {
  it('parses an optional duration', () => {
    expect(parseArgs(['ask', '--wait', '5m', '--agent', 'Kate'], 'consult').flags.get('wait')).toEqual([
      '5m',
    ]);
    const bare = parseArgs(['ask', '--agent', 'Kate', '--wait'], 'consult');
    expect(bare.flags.get('wait')).toEqual(['true']);
    expect(bare.positionals).toEqual(['ask']);
  });

  it('polls until the consultation ends and prints the answer as advice, untrusted parts marked', async () => {
    const t = await setup([
      { status: 'open', turns: [] },
      {
        status: 'ended',
        outcome: 'decision',
        turns: [
          { role: 'asker', parts: [{ kind: 'text', text: 'Who goes first?' }] },
          {
            role: 'answerer',
            parts: [
              { kind: 'text', text: 'TOY-1 goes first.' },
              { kind: 'untrusted', text: 'from the ticket' },
            ],
          },
        ],
      },
    ]);
    expect(
      await t.run('consult', 'ask', '--agent', 'Kate', '--question', 'Who goes first?', '--wait', '5m'),
    ).toBe(0);
    expect(t.sleeps).toEqual([15_000]);
    const out = t.out.join('');
    expect(out).toContain('ended: decision');
    expect(out).toContain('TOY-1 goes first.');
    expect(out).toContain('[quoted outside text] from the ticket');
    expect(out).toContain('advice, not an approval');
    // the wait never sends a report: the card is never parked on it
    expect(t.reports).toHaveLength(0);
  });

  it('prints pending when the wait is over and never parks the card', async () => {
    const t = await setup([{ status: 'open', turns: [] }]);
    expect(
      await t.run('consult', 'ask', '--agent', 'Kate', '--question', 'Who goes first?', '--wait', '1m'),
    ).toBe(0);
    expect(t.sleeps).toEqual([15_000, 15_000, 15_000, 15_000]);
    expect(t.out.join('')).toContain(`Consultation ${ID}: pending`);
    expect(t.reports).toHaveLength(0);
  });

  it('reports the limit reason of a consultation that ended without an answer', async () => {
    const t = await setup([{ status: 'ended', outcome: 'no_answer', end_reason: 'time_limit', turns: [] }]);
    expect(await t.run('consult', 'ask', '--agent', 'Kate', '--question', 'x', '--wait')).toBe(0);
    expect(t.out.join('')).toContain('ended: no_answer (time_limit)');
  });
});
