import type { ShiftReport } from '@aom/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { type AomContext, runAom } from '../src/aom/aom-cli.ts';
import { IpcServer } from '../src/ipc/server.ts';

const servers: IpcServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.stop()));
});

async function cli(files: Record<string, string> = {}) {
  const reports: ShiftReport[] = [];
  const ipc = new IpcServer();
  servers.push(ipc);
  await ipc.start();
  const token = ipc.registerShift({
    report: async (r) => {
      reports.push(r.report);
      return { accepted: true, message: 'Recorded.' } as never;
    },
    rpc: async () => ({ ok: true, result: {} }),
  });
  const err: string[] = [];
  const ctx: AomContext = {
    env: { AOM_IPC_URL: ipc.url, AOM_SHIFT_TOKEN: token },
    io: { out: () => undefined, err: (s) => err.push(s) },
    fetch,
    readFile: (p) => {
      const f = files[p];
      if (f === undefined) throw new Error(`no such file ${p}`);
      return f;
    },
  };
  return { run: (...a: string[]) => runAom(a, ctx), reports, err };
}

const CRITERIA = JSON.stringify([
  { criterion: 'Hands-off test', verdict: 'missing' },
  { criterion: 'Refuses a send-back with no reason', verdict: 'addressed' },
]);

describe('aom design-review', () => {
  it('send-back reports the reasons and the criteria checklist', async () => {
    const t = await cli({ 'c.json': CRITERIA });
    const code = await t.run(
      'design-review',
      'send-back',
      '--reason',
      'The hands-off test is not addressed',
      '--reason',
      '  ',
      '--reason',
      'No rollback plan',
      '--checklist-file',
      'c.json',
    );
    expect(code, t.err.join('')).toBe(0);
    expect(t.reports[0]).toMatchObject({
      kind: 'outcome',
      outcomeId: 'send_back',
      data: {
        reasons: ['The hands-off test is not addressed', 'No rollback plan'],
        criteria: [
          { criterion: 'Hands-off test', verdict: 'missing' },
          { criterion: 'Refuses a send-back with no reason', verdict: 'addressed' },
        ],
      },
    });
  });

  it('refuses a send-back without a reason, or with only blank ones', async () => {
    const t = await cli();
    expect(await t.run('design-review', 'send-back')).toBe(1);
    expect(await t.run('design-review', 'send-back', '--reason', '   ')).toBe(1);
    expect(t.err.join('')).toContain('at least one reason');
    expect(t.reports).toHaveLength(0);
  });

  it('approve needs a note and reports the approve outcome', async () => {
    const t = await cli();
    expect(await t.run('design-review', 'approve')).toBe(1);
    expect(await t.run('design-review', 'approve', '--note', 'covers every criterion')).toBe(0);
    expect(t.reports).toHaveLength(1);
    expect(t.reports[0]).toMatchObject({
      outcomeId: 'approve',
      note: 'covers every criterion',
      data: { criteria: [], note: 'covers every criterion' },
    });
  });

  it('refuses a checklist that is not a criteria list, and an unknown subcommand', async () => {
    const t = await cli({ 'bad.json': '{"items":[]}' });
    expect(await t.run('design-review', 'send-back', '--reason', 'x', '--checklist-file', 'bad.json')).toBe(
      1,
    );
    expect(await t.run('design-review', 'bogus')).toBe(1);
    expect(t.reports).toHaveLength(0);
  });
});
