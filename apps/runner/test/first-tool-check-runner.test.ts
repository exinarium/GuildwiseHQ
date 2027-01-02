import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { uuidv7 } from '@aom/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FirstToolCheck } from '../src/box/first-tool-check.ts';
import { TreePins } from '../src/box/tool-box.ts';
import { ensurePolicyKey } from '../src/policy/integrity.ts';
import { TOOLS_CHECK_LINE, waitsWhileToolsRead } from '../src/shifts/supervisor.ts';
import type { ToolchainRegistry } from '../src/toolchain/registry.ts';
import { makeShiftStart } from './fixtures.ts';
import { type Harness, startHarness } from './harness.ts';
import { cleanupTmp, makeRepo, tmp, waitUntil } from './helpers.ts';
import { type Ctl, ScriptedAdapter } from './scripted-adapter.ts';

cleanupTmp();

/**
 * GWP-541: sessions resumed right after a start wait for the first tool-folder check, then take their toolchains.
 * The check is delayed by patching `TreePins.warm` with a deferred the test releases.
 */

let h: Harness | undefined;
afterEach(async () => {
  await h?.stop();
  h = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
// pinning is refused inside an agent session
beforeEach(() => {
  vi.stubEnv('AOM_SHIFT_TOKEN', '');
  vi.stubEnv('AOM_SHIFT_ID', '');
});

const outcome = { report: { kind: 'outcome', outcomeId: 'handoff', note: 'n', data: {} } };

/** A pinned tool folder with a bin, a delayed first check, a runner started on it and a registry entry for the bin. */
async function setup(
  opts: {
    change?: boolean;
    delay?: boolean;
    heartbeatSec?: number;
    script?: (ctl: Ctl) => Promise<void>;
  } = {},
) {
  const policyDir = tmp('aom-ftcr-policy-');
  ensurePolicyKey(policyDir);
  const tc = join(tmp('aom-ftcr-'), 'toolchains');
  mkdirSync(join(tc, 'bin'), { recursive: true });
  writeFileSync(join(tc, 'bin', 'tool'), '#!/bin/sh\n', { mode: 0o755 });
  new TreePins(policyDir, () => {}, { racyMs: 0 }).pin([tc]);
  if (opts.change) writeFileSync(join(tc, 'bin', 'tool'), '#!/bin/sh\necho planted\n', { mode: 0o755 });
  let release: () => void = () => {};
  let warmCalls = 0;
  if (opts.delay !== false) {
    const gate = new Promise<void>((r) => (release = r));
    const orig = TreePins.prototype.warm;
    vi.spyOn(TreePins.prototype, 'warm').mockImplementation(function (this: TreePins, root: string) {
      warmCalls++;
      return gate.then(() => orig.call(this, root));
    });
  }
  const adapter = new ScriptedAdapter(async (_i, ctl) => {
    if (opts.script) await opts.script(ctl);
    else await ctl.post('/v1/report', outcome);
  });
  const repo = makeRepo();
  h = await startHarness(
    opts.heartbeatSec ? { heartbeatSec: opts.heartbeatSec } : {},
    { adapters: new Map([['mock', adapter]]), platform: 'linux', policyDir, toolchainsRoot: tc },
    repo,
  );
  const reg = (h.runner as unknown as { toolchains: ToolchainRegistry }).toolchains;
  reg.add({ name: 'mine', bin: [join(tc, 'bin')], read: [], env: {} }, 'owner');
  return { tc, adapter, repo, release: () => release(), warmCalls: () => warmCalls };
}

function persist(repoNormalized: string, n: number): string[] {
  const dir = join((h as Harness).dataDir, 'active-shifts');
  mkdirSync(dir, { recursive: true });
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const shiftId = uuidv7();
    const msg = makeShiftStart({ remoteNormalized: repoNormalized, shiftId });
    writeFileSync(join(dir, `${shiftId}.json`), JSON.stringify({ msg, startedSent: true }));
    ids.push(shiftId);
  }
  return ids;
}

const ended = (ids: string[]) =>
  Promise.all(ids.map((id) => (h as Harness).server.waitFor('shift.ended', (m) => m.shiftId === id, 60_000)));

describe.skipIf(process.platform !== 'linux')('the first tool-folder check gates session starts', () => {
  // the harness runner takes four shifts at once; eight waiters on one check are covered in first-tool-check.test.ts
  it('a slow check: resumed shifts wait, then all have the tool folder on PATH; the check ran once', async () => {
    const w = await setup();
    const ids = persist(w.repo.remoteNormalized, 4);
    h?.runner.supervisor.resumePersisted();
    await new Promise((r) => setTimeout(r, 1500));
    expect(w.adapter.inputs).toHaveLength(0); // held, not dropped
    w.release();
    await ended(ids);
    expect(w.adapter.inputs).toHaveLength(4);
    for (const i of w.adapter.inputs) expect(i.env.PATH).toContain(join(w.tc, 'bin'));
    expect(w.warmCalls()).toBe(1);
  }, 90_000);

  it("a changed tool folder: still refused, toolchains off, today's note", async () => {
    const w = await setup({ change: true });
    const ids = persist(w.repo.remoteNormalized, 1);
    h?.runner.supervisor.resumePersisted();
    w.release();
    await ended(ids);
    expect(w.adapter.inputs[0]?.env.PATH ?? '').not.toContain(join(w.tc, 'bin'));
    const md = w.adapter.instructions[0] as string;
    expect(md).toContain("a tool folder changed outside Guildwise's own installs");
    expect(md).not.toContain('first tool-folder check');
  }, 90_000);

  it('a check that never finishes: released at the limit, toolchains off, the note says it timed out', async () => {
    const w = await setup();
    const runner = h?.runner as unknown as { firstToolCheck: FirstToolCheck };
    vi.spyOn(TreePins.prototype, 'status').mockReturnValue({ state: 'pending' }); // the folder is still being read
    runner.firstToolCheck = new FirstToolCheck(() => new Promise<void>(() => {}), {
      log: () => {},
      limitMs: 400,
    });
    const ids = persist(w.repo.remoteNormalized, 1);
    const t0 = Date.now();
    h?.runner.supervisor.resumePersisted();
    await new Promise((r) => setTimeout(r, 150));
    expect(w.adapter.inputs).toHaveLength(0);
    await ended(ids);
    expect(Date.now() - t0).toBeLessThan(15_000);
    expect(w.adapter.inputs[0]?.env.PATH ?? '').not.toContain(join(w.tc, 'bin'));
    expect(w.adapter.instructions[0]).toContain('first tool-folder check timed out after');
  }, 90_000);

  it('a check that fails: released at once, the note names the failure', async () => {
    const w = await setup();
    const runner = h?.runner as unknown as { firstToolCheck: FirstToolCheck };
    vi.spyOn(TreePins.prototype, 'status').mockReturnValue({ state: 'pending' });
    runner.firstToolCheck = new FirstToolCheck(() => Promise.reject(new Error('disk gone')), {
      log: () => {},
    });
    const ids = persist(w.repo.remoteNormalized, 1);
    h?.runner.supervisor.resumePersisted();
    await ended(ids);
    expect(w.adapter.inputs[0]?.env.PATH ?? '').not.toContain(join(w.tc, 'bin'));
    expect(w.adapter.instructions[0]).toContain('first tool-folder check failed: disk gone');
  }, 90_000);

  it('after the first check, a later re-check does not hold a session', async () => {
    const w = await setup({ delay: false });
    await ((h as Harness).runner as unknown as { firstToolCheck: FirstToolCheck }).firstToolCheck.wait();
    // a re-check that never finishes (an install in progress) must not hold anything
    vi.spyOn(TreePins.prototype, 'warm').mockImplementation(() => new Promise<void>(() => {}));
    const ids = persist(w.repo.remoteNormalized, 1);
    h?.runner.supervisor.resumePersisted();
    await ended(ids);
    expect(w.adapter.inputs).toHaveLength(1);
  }, 90_000);
});

/**
 * GWP-928: a card shift (fresh, not resumed) waits while the first check reads. The gate is a `FirstToolCheck` with a
 * short idle limit whose reader moves while `reading` is true; `release` lets the real check of the folder run.
 */
function readingGate(tc: string, limitMs = 400) {
  const runner = (h as Harness).runner as unknown as { firstToolCheck: FirstToolCheck; treePins: TreePins };
  const read = { entries: 0, bytes: 0 };
  let reading = true;
  const mover = setInterval(() => {
    if (reading) read.entries += 10;
  }, 50);
  let release: () => void = () => {};
  const held = new Promise<void>((r) => (release = r));
  runner.firstToolCheck = new FirstToolCheck(
    async () => {
      await held;
      await runner.treePins.checked(tc);
    },
    { log: () => {}, limitMs, progress: () => ({ ...read }) },
  );
  return {
    release: () => {
      release();
    },
    stall: () => {
      reading = false;
    },
    stop: () => clearInterval(mover),
  };
}

/** Resolves once the shift said in its progress that it waits for the tools check. */
const waitingLine = (shiftId: string) =>
  waitUntil(
    () =>
      (h as Harness).server
        .of('shift.progress')
        .some((m) => m.shiftId === shiftId && m.items.some((i) => i.text === TOOLS_CHECK_LINE)),
    30_000,
    'the shift waiting for the tools check',
  );

describe.skipIf(process.platform !== 'linux')(
  'work shifts wait while the first check reads (GWP-928)',
  () => {
    it('waitsWhileToolsRead: card, DevOps and release prep work waits; Ada, consult, question and BA tasks do not', () => {
      for (const k of ['card', 'devops', 'release_prep']) expect(waitsWhileToolsRead(k)).toBe(true);
      for (const k of ['ceo', 'consult', 'question', 'ba_task']) expect(waitsWhileToolsRead(k)).toBe(false);
    });

    it('a card shift keeps waiting past the idle limit while the check reads, says so, then has its tools', async () => {
      const w = await setup({ delay: false });
      const g = readingGate(w.tc);
      try {
        const msg = makeShiftStart({ remoteNormalized: w.repo.remoteNormalized });
        (h as Harness).server.send('shift.start', msg);
        await waitingLine(msg.shiftId as string);
        await new Promise((r) => setTimeout(r, 2_000)); // five idle limits
        expect(w.adapter.inputs).toHaveLength(0);
        g.release();
        await (h as Harness).server.waitFor('shift.ended', (m) => m.shiftId === msg.shiftId, 60_000);
        expect(w.adapter.inputs).toHaveLength(1);
        expect(w.adapter.inputs[0]?.env.PATH).toContain(join(w.tc, 'bin'));
        expect(w.adapter.instructions[0]).not.toContain('first tool-folder check');
      } finally {
        g.stop();
      }
    }, 90_000);

    it('a check that stops reading: the shift starts after the idle limit with toolchains off and the note', async () => {
      const w = await setup({ delay: false });
      const g = readingGate(w.tc);
      g.stall();
      vi.spyOn(TreePins.prototype, 'status').mockReturnValue({ state: 'pending' }); // the folder is still being read
      try {
        const msg = makeShiftStart({ remoteNormalized: w.repo.remoteNormalized });
        const t0 = Date.now();
        (h as Harness).server.send('shift.start', msg);
        await (h as Harness).server.waitFor('shift.ended', (m) => m.shiftId === msg.shiftId, 60_000);
        expect(Date.now() - t0).toBeLessThan(15_000);
        expect(w.adapter.inputs[0]?.env.PATH ?? '').not.toContain(join(w.tc, 'bin'));
        expect(w.adapter.instructions[0]).toContain('first tool-folder check timed out after');
      } finally {
        g.stop();
      }
    }, 90_000);

    it('the lease: heartbeats carry the waiting shift, so the server renews its claim', async () => {
      const w = await setup({ delay: false, heartbeatSec: 1 });
      const g = readingGate(w.tc);
      try {
        const msg = makeShiftStart({ remoteNormalized: w.repo.remoteNormalized });
        const server = (h as Harness).server;
        server.send('shift.start', msg);
        await waitingLine(msg.shiftId as string);
        const from = server.of('heartbeat').length;
        await new Promise((r) => setTimeout(r, 3_500));
        expect(w.adapter.inputs).toHaveLength(0); // still waiting
        const carrying = server
          .of('heartbeat')
          .slice(from)
          .filter((b) => b.activeShifts.includes(msg.shiftId as string));
        expect(carrying.length).toBeGreaterThanOrEqual(2);
        // the hello and the approvals page still list only shifts with a session
        expect((h as Harness).runner.supervisor.activeShifts().map((s) => s.shiftId)).not.toContain(
          msg.shiftId,
        );
        g.release();
        await server.waitFor('shift.ended', (m) => m.shiftId === msg.shiftId, 60_000);
      } finally {
        g.stop();
      }
    }, 90_000);

    it('a stop during the wait ends it at once: the shift ends stopped, its session does no work', async () => {
      let worked = false;
      // a session that reports unless it was stopped first
      const w = await setup({
        delay: false,
        script: async (ctl) => {
          await new Promise((r) => setTimeout(r, 200));
          if (ctl.signal.aborted) return;
          worked = true;
          await ctl.post('/v1/report', outcome);
        },
      });
      const g = readingGate(w.tc);
      try {
        const msg = makeShiftStart({ remoteNormalized: w.repo.remoteNormalized });
        const server = (h as Harness).server;
        server.send('shift.start', msg);
        await waitingLine(msg.shiftId as string);
        const t0 = Date.now();
        server.send('shift.stop', { shiftId: msg.shiftId as string, reason: 'card_cancelled' });
        const ended = await server.waitFor('shift.ended', (m) => m.shiftId === msg.shiftId, 60_000);
        expect(Date.now() - t0).toBeLessThan(10_000);
        expect(ended.outcome).toBe('stopped');
        expect(worked).toBe(false);
        expect(server.of('shift.report').filter((m) => m.shiftId === msg.shiftId)).toHaveLength(0);
      } finally {
        g.stop();
        g.release();
      }
    }, 90_000);
  },
);
