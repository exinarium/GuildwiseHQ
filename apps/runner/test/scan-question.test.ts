import { isDevopsQuestion, type ShiftReport } from '@aom/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { type AomContext, runAom } from '../src/aom/aom-cli.ts';
import { classifyCommand, deleteRootsFor, type GuardConfig } from '../src/devops/guard.ts';
import { IpcServer } from '../src/ipc/server.ts';
import { type Harness, startHarness } from './harness.ts';
import { cleanupTmp } from './helpers.ts';
import { ScriptedAdapter } from './scripted-adapter.ts';
import { makeDevopsStart } from './vault-fixtures.ts';

// A read-only DevOps scan can ask a question: the guard allows the flags the CLI reads (--text, --reason), the CLI
// reports it as a DevOps question, and a scan shift passes it on to the server.

const ROOT = '/home/u/.aom-runner';
const SCRATCH = `${ROOT}/agents/devops/scratch`;
const scanCfg: GuardConfig = {
  sessionRef: 'shift-1',
  kind: 'shift',
  deleteRoots: deleteRootsFor(ROOT, '/tmp'),
  home: '/home/u',
  protectedBranches: [],
  approvedCommands: [],
  readOnlyScan: true,
};
const judge = (line: string) => classifyCommand(line, scanCfg, SCRATCH);

const ASK = 'aom devops-question --text "which folder is the app?" --reason "A) web B) site"';

cleanupTmp();
const servers: IpcServer[] = [];
let h: Harness | undefined;
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.stop()));
  await h?.stop();
  h = undefined;
});

describe('a read-only scan asks a question', () => {
  it('the guard allows --text and --reason, in both spellings', () => {
    expect(judge(ASK).decision).toBe('allowed');
    expect(judge('aom devops-question --text=which --reason=because').decision).toBe('allowed');
  });

  it.each([
    'aom devops-question --question "which folder?"',
    'aom devops-question --question "which folder?" --reason "A or B"',
    'aom devops-question --message "which folder?"',
    'aom devops-question --text "which folder?" --message "A or B"',
  ])('the guard refuses a flag the CLI does not read: %s', (line) => {
    const v = judge(line);
    expect(v.decision).toBe('refused');
    expect(v.rule).toBe('scan_read_only');
    expect(v.reason).toMatch(/`aom devops-question --(question|message)`/);
  });

  it('the guard still refuses a secret path in the question', () => {
    expect(judge('aom devops-question --text /home/u/.ssh/id_rsa --reason x').decision).toBe('refused');
  });

  it('the CLI reports the allowed form as a DevOps question', async () => {
    const reports: ShiftReport[] = [];
    const ipc = new IpcServer();
    servers.push(ipc);
    await ipc.start();
    const token = ipc.registerShift({
      report: async (r) => {
        reports.push(r.report);
        return { accepted: true, message: 'Recorded.' } as never;
      },
      rpc: async () => ({ ok: true, result: null }),
    });
    const out: string[] = [];
    const ctx: AomContext = {
      env: { AOM_IPC_URL: ipc.url, AOM_SHIFT_TOKEN: token },
      io: { out: (s) => out.push(s), err: (s) => out.push(s) },
      fetch,
      readFile: () => {
        throw new Error('no files');
      },
    };
    const argv = ['devops-question', '--text', 'which folder is the app?', '--reason', 'A) web B) site'];
    expect(await runAom(argv, ctx)).toBe(0);
    const r = reports.at(-1) as Extract<ShiftReport, { kind: 'outcome' }>;
    expect(r.outcomeId).toBe('devops_approval');
    const data = r.data as { action: string; reason: string };
    expect(isDevopsQuestion(data.action)).toBe(true);
    expect(data).toMatchObject({ action: 'Question: which folder is the app?', reason: 'A) web B) site' });
    // the guard-only flags were never CLI flags: the CLI refuses that form
    expect(await runAom(['devops-question', '--question', 'which folder?'], ctx)).toBe(1);
  });

  it.each(['run_scan', 'deploy_scan'])('%s: the question reaches the server', async (scanKind) => {
    const adapter = new ScriptedAdapter(async (_i, ctl) => {
      await ctl.post('/v1/report', {
        report: {
          kind: 'outcome',
          outcomeId: 'devops_approval',
          note: 'Question: which folder is the app?',
          data: { action: 'Question: which folder is the app?', reason: 'A) web B) site', commands: [] },
        },
      });
    });
    h = await startHarness({}, { adapters: new Map([['mock', adapter]]) });
    const base = makeDevopsStart({ summary: 'Scan with DevOps' }) as Record<string, any>;
    const msg: Record<string, any> = { ...base, devops: { ...base.devops, scanKind } };
    h.server.send('shift.start', msg);
    const sent = await h.server.waitFor('shift.report', (m) => m.shiftId === msg.shiftId, 30_000);
    const report = (sent as unknown as { report: Extract<ShiftReport, { kind: 'outcome' }> }).report;
    expect(report.outcomeId).toBe('devops_approval');
    expect(isDevopsQuestion((report.data as { action: string }).action)).toBe(true);
  });
});
