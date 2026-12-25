import type { ShiftReport } from '@aom/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { type AomContext, runAom } from '../src/aom/aom-cli.ts';
import { IpcServer } from '../src/ipc/server.ts';
import { registerSecret, unregisterSecret } from '../src/secrets/redact.ts';
import { redactConsultParams } from '../src/shifts/supervisor.ts';

const servers: IpcServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.stop()));
});

async function setup() {
  const reports: ShiftReport[] = [];
  const rpcs: Array<{ method: string; params: unknown }> = [];
  const ipc = new IpcServer();
  servers.push(ipc);
  await ipc.start();
  const token = ipc.registerShift({
    report: async (r) => {
      reports.push(r.report);
      return { accepted: true, message: 'Recorded.' } as never;
    },
    rpc: async (r) => {
      rpcs.push({ method: r.method, params: r.params });
      return { ok: true, result: { consultationId: '0190b2d4-8a3e-7c5b-9f1e-2a4b6c8d0e1f' } };
    },
  });
  const ctx: AomContext = {
    env: { AOM_IPC_URL: ipc.url, AOM_SHIFT_TOKEN: token },
    io: { out: () => {}, err: () => {} },
    fetch,
    readFile: () => {
      throw new Error('ENOENT');
    },
    sleep: async () => {},
    now: () => 0,
  };
  return { run: (...argv: string[]) => runAom(argv, ctx), reports, rpcs };
}

describe('aom consult --share and --force', () => {
  it('flags an answer or a decision as shared', async () => {
    const t = await setup();
    expect(await t.run('consult', 'decide', '--text', 'TOY-1 goes first.', '--share')).toBe(0);
    expect(await t.run('consult', 'answer', '--text', 'It affects questions.ts.')).toBe(0);
    expect(t.reports).toEqual([
      { kind: 'consult', op: 'decision', text: 'TOY-1 goes first.', share: true },
      { kind: 'consult', op: 'answer', text: 'It affects questions.ts.' },
    ]);
  });

  it('asks again past the ledger check with --force', async () => {
    const t = await setup();
    expect(await t.run('consult', 'ask', '--question', 'Which queue library?', '--force')).toBe(0);
    expect(await t.run('consult', 'ask', '--question', 'Which queue library?')).toBe(0);
    expect(t.rpcs.map((r) => r.params)).toEqual([
      { question: 'Which queue library?', force: true },
      { question: 'Which queue library?' },
    ]);
  });
});

describe('redactConsultParams', () => {
  it('masks a registered secret in a consult question and reply before the RPC leaves', () => {
    registerSecret('s3cr3t-value-123456');
    try {
      const ask = redactConsultParams({
        method: 'consult.ask',
        params: { question: 'Is s3cr3t-value-123456 still valid?', agent: 'Kim' },
      });
      expect(JSON.stringify(ask)).not.toContain('s3cr3t-value-123456');
      expect(ask.params.agent).toBe('Kim');
      const reply = redactConsultParams({
        method: 'consult.reply',
        params: { id: 'x', text: 'the key is s3cr3t-value-123456' },
      });
      expect(JSON.stringify(reply)).not.toContain('s3cr3t-value-123456');
    } finally {
      unregisterSecret('s3cr3t-value-123456');
    }
  });
});
