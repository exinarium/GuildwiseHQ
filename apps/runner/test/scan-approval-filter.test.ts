import type { ShiftReport } from '@aom/shared';
import { afterEach, describe, expect, it } from 'vitest';
import type { Logger } from '../src/log.ts';
import { SCAN_APPROVAL_REFUSAL } from '../src/shifts/supervisor.ts';
import { type Harness, startHarness } from './harness.ts';
import { cleanupTmp } from './helpers.ts';
import { ScriptedAdapter } from './scripted-adapter.ts';
import { makeDevopsStart } from './vault-fixtures.ts';

// GWP-716: the runner's report filter is a second layer behind the scan guard. A read-only scan's `devops_approval`
// that is not a question is refused, logged and never sent; a question, and any report of a shift that is not a
// scan, go through as before.

cleanupTmp();
let h: Harness | undefined;
afterEach(async () => {
  await h?.stop();
  h = undefined;
});

const approval = (action: string) => ({
  report: {
    kind: 'outcome',
    outcomeId: 'devops_approval',
    note: action,
    data: { action, reason: 'needed for the build', commands: [] },
  },
});

type Answer = { status: number; json: Record<string, any> };

/** Runs one DevOps shift (a scan when `scanKind` is set) that posts `action` as an approval; returns the IPC answer. */
async function postApproval(action: string, scanKind?: string) {
  const warn: string[] = [];
  const log: Logger = { info() {}, warn: (m: string) => void warn.push(m), error() {} };
  // The agent's post returns only after the server's verdict, which can come after the report reaches the server.
  // The test waits for this answer, not for the report alone.
  let answered!: (a: Answer) => void;
  let failed!: (e: unknown) => void;
  const answer = new Promise<Answer>((resolve, reject) => {
    answered = resolve;
    failed = reject;
  });
  answer.catch(() => undefined);
  const adapter = new ScriptedAdapter(async (_i, ctl) => {
    try {
      const a = await ctl.post('/v1/report', approval(action));
      answered(a);
      if (!a.json.accepted)
        await ctl.post('/v1/report', {
          report: {
            kind: 'outcome',
            outcomeId: 'devops_done',
            note: 'done',
            data: { summary: 'done', commands: [] },
          },
        });
    } catch (e) {
      failed(e);
      throw e;
    }
  });
  h = await startHarness({}, { log, adapters: new Map([['mock', adapter]]) });
  const base = makeDevopsStart({ summary: 'Scan with DevOps' }) as Record<string, any>;
  const msg: Record<string, any> = scanKind ? { ...base, devops: { ...base.devops, scanKind } } : base;
  h.server.send('shift.start', msg);
  await h.server.waitFor('shift.report', (m) => m.shiftId === msg.shiftId, 30_000);
  const posted = await answer;
  const approvalsSent = h.server
    .of('shift.report')
    .filter((m) => m.shiftId === msg.shiftId)
    .map((m) => (m as unknown as { report: ShiftReport }).report)
    .filter((r) => r.kind === 'outcome' && (r as { outcomeId?: string }).outcomeId === 'devops_approval');
  return { answer: posted, approvalsSent, warn, msg };
}

describe('report filter: approvals from a read-only scan', () => {
  it.each(['run_scan', 'deploy_scan'])(
    '%s: an approval that is not a question is refused, not sent, and logged',
    async (scanKind) => {
      const r = await postApproval('install pwsh with apt', scanKind);
      expect(r.answer?.json.accepted).toBe(false);
      expect(r.answer?.json.message).toBe(`Report rejected: ${SCAN_APPROVAL_REFUSAL}`);
      expect(r.approvalsSent).toHaveLength(0);
      const line = r.warn.find((w) => w.includes('approval refused in a read-only scan'));
      expect(line).toBeDefined();
      expect(line).toContain(`shift ${r.msg.shiftId}`);
      expect(line).toContain(`devops request ${r.msg.devops.requestId}`);
      expect(line).toContain('install pwsh with apt');
    },
  );

  it('a question from a scan goes through to the server', async () => {
    const r = await postApproval('Question: which folder is the app?', 'run_scan');
    expect(r.answer?.json.accepted).toBe(true);
    expect(r.approvalsSent).toHaveLength(1);
    expect(r.warn.some((w) => w.includes('read-only scan'))).toBe(false);
  });

  it('the same approval from a DevOps shift that is not a scan goes through as before', async () => {
    const r = await postApproval('install pwsh with apt');
    expect(r.answer?.json.accepted).toBe(true);
    expect(r.approvalsSent).toHaveLength(1);
    expect(r.warn.some((w) => w.includes('read-only scan'))).toBe(false);
  });
});
