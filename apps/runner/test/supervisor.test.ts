import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BUILTIN_ROLES } from '@aom/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { agentTmpHeld, holdAgentTmp, sandboxFor } from '../src/sandbox/sandbox.ts';
import { extractFallbackReport } from '../src/shifts/supervisor.ts';
import { makeShiftStart } from './fixtures.ts';
import { type Harness, startHarness, worktreeOf } from './harness.ts';
import { cleanupTmp, makeRepo, sh, tmp, waitUntil } from './helpers.ts';
import { ScriptedAdapter } from './scripted-adapter.ts';

cleanupTmp();
let h: Harness | undefined;
afterEach(async () => {
  await h?.stop();
  h = undefined;
});

type Post = { status: number; json: Record<string, unknown> };
const outcome = (outcomeId: string, note = 'n', data: Record<string, unknown> = {}) => ({
  report: { kind: 'outcome', outcomeId, note, data },
});

async function start(
  script: ConstructorParameters<typeof ScriptedAdapter>[0],
  serverOpts: Parameters<typeof startHarness>[0] = {},
  runnerOpts: Parameters<typeof startHarness>[1] = {},
) {
  const adapter = new ScriptedAdapter(script);
  h = await startHarness(serverOpts, { adapters: new Map([['mock', adapter]]), ...runnerOpts });
  return { adapter, h };
}

/** A card repository that holds X as a submodule at `core`, and a newer commit of X than the pin. */
function submoduleRepo() {
  // the card repository holds X as a submodule at `core`
  const x = makeRepo();
  const repo = makeRepo();
  sh(repo.clone, 'git', ['-c', 'protocol.file.allow=always', 'submodule', 'add', x.origin, 'core']);
  sh(repo.clone, 'git', ['commit', '-m', 'add core']);
  sh(repo.clone, 'git', ['push', 'origin', 'main']);
  const pin = sh(join(repo.clone, 'core'), 'git', ['rev-parse', 'HEAD']);
  const other = join(tmp(), 'x-other');
  sh(x.root, 'git', ['clone', x.origin, other]);
  writeFileSync(join(other, 'feature.txt'), 'feature\n');
  sh(other, 'git', ['add', '-A']);
  sh(other, 'git', ['commit', '-m', 'feature']);
  sh(other, 'git', ['push', 'origin', 'main']);
  const newer = sh(other, 'git', ['rev-parse', 'HEAD']);
  return { repo, pin, newer };
}

describe('supervisor', () => {
  it('rejects unknown outcomes in-shift, then accepts the right one; a second terminal report is 409', async () => {
    const seen: Record<string, unknown> = {};
    await start(async (_i, ctl) => {
      seen.bad = await ctl.post('/v1/report', outcome('nope'));
      seen.good = await ctl.post('/v1/report', outcome('handoff', 'built it'));
      seen.again = await ctl.post('/v1/report', outcome('handoff', 'again'));
    });
    const { shiftId, ended } = await h!.runShift({ stage: 'build' });
    expect((seen.bad as any).status).toBe(422);
    expect((seen.bad as any).json.error).toMatch(/Unknown outcome "nope".*handoff/);
    expect((seen.good as any).status).toBe(200);
    expect((seen.good as any).json.message).toBe('Recorded. Finish now; do not make further changes.');
    expect((seen.again as any).status).toBe(409);
    expect(ended.outcome).toBe('reported');
    expect(h!.server.of('shift.report').filter((r) => r.shiftId === shiftId)).toHaveLength(1);
  });

  it('validates outcome data (review needs a score)', async () => {
    const seen: any = {};
    await start(async (_i, ctl) => {
      seen.r = await ctl.post('/v1/report', outcome('approve', 'ok', {}));
      await ctl.post(
        '/v1/report',
        outcome('approve', 'ok', {
          score: 5,
          risk: 'low',
          riskAnalysis: 'contained',
          checklist: {
            items: [{ kind: 'acceptance', text: 'c', class: 'required', verdict: 'met', reason: 'ok' }],
          },
        }),
      );
    });
    await h!.runShift({ stage: 'build' }); // create the worktree first
    // run a review shift (reuse)
    const r = await h!.runShift({ stage: 'review' });
    expect(seen.r.status).toBe(422);
    expect(r.ended.outcome).toBe('reported');
  });

  it('the token stops working after the shift ends', async () => {
    let token = '';
    let url = '';
    await start(async (i) => {
      token = i.env.AOM_SHIFT_TOKEN as string;
      url = i.env.AOM_IPC_URL as string;
    });
    const { ended } = await h!.runShift({ stage: 'build' });
    expect(ended.outcome).toBe('no_report');
    const res = await fetch(`${url}/v1/rpc`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ method: 'card.get' }),
    });
    expect(res.status).toBe(401);
  });

  it('card.get is served from the brief; other rpcs go to the server', async () => {
    const seen: any = {};
    await start(
      async (_i, ctl) => {
        seen.card = await ctl.post('/v1/rpc', { method: 'card.get' });
        seen.ledger = await ctl.post('/v1/rpc', { method: 'ledger.search', params: { query: 'cookies' } });
      },
      { rpc: (m) => ({ ok: true, result: { echoed: m.params } }) },
    );
    await h!.runShift({ stage: 'build' });
    expect(seen.card.json.result.card.ref).toBe('TOY-1');
    expect(seen.ledger.json.result).toEqual({ echoed: { query: 'cookies' } });
  });

  it('build handoff carries diffStats and risk tier; leftovers are auto-committed, before and after the report', async () => {
    let wt = '';
    await start(async (i, ctl) => {
      wt = i.cwd;
      writeFileSync(join(wt, 'uncommitted.ts'), 'a\nb\n');
      await ctl.post('/v1/report', outcome('handoff', 'done'));
      writeFileSync(join(wt, 'after-report.ts'), 'late\n'); // written after the report, before exit
    });
    const { shiftId } = await h!.runShift({ stage: 'build', architecturalGlobs: ['uncommitted.ts'] });
    const rep = h!.server.of('shift.report').find((r) => r.shiftId === shiftId);
    expect(rep?.diffStats).toEqual({
      files: 1,
      added: 2,
      removed: 0,
      architecturalPaths: ['uncommitted.ts'],
      testFiles: 0,
    });
    expect(rep?.riskTier).toBe('large');
    expect(sh(wt, 'git', ['status', '--porcelain'])).toBe('');
    const log = sh(wt, 'git', ['log', '--format=%s']).split('\n');
    expect(log[0]).toBe('Work in progress');
    expect(log[1]).toBe('Work in progress');
  });

  // card P4-7: builders kept ending shifts without a report (denied Bash) with their work only in the worktree
  it('a shift that ends without a report and left files behind posts a card note listing them', async () => {
    let wt = '';
    await start(async (i) => {
      wt = i.cwd;
      writeFileSync(join(wt, 'half-done.ts'), 'x\n');
      mkdirSync(join(wt, 'src'), { recursive: true });
      writeFileSync(join(wt, 'src', 'second.ts'), 'y\n');
    });
    const { shiftId, ended } = await h!.runShift({ stage: 'build' });
    expect(ended.outcome).toBe('no_report');
    const notes = h!.server
      .of('shift.report')
      .filter((r) => r.shiftId === shiftId && r.report.kind === 'comment');
    expect(notes).toHaveLength(1);
    const note = (notes[0]!.report as { note: string }).note;
    expect(note).toContain('without a report (no_report)');
    expect(note).toContain('2 uncommitted files');
    expect(note).toContain('`?? half-done.ts`');
    expect(note).toContain('`?? src/second.ts`');
    expect(note).toMatch(/leftovers commit \([0-9a-f]{7,}\)/);
    // the work itself is kept, as before
    expect(sh(wt, 'git', ['status', '--porcelain'])).toBe('');
  });

  it('a shift that ends without a report after deleting many tracked files is not auto-committed and posts one refusal note', async () => {
    let wt = '';
    await start(async (i) => {
      wt = i.cwd;
      mkdirSync(join(wt, 'gen'), { recursive: true });
      for (let n = 0; n < 30; n++) writeFileSync(join(wt, 'gen', `g${n}.ts`), `${n}\n`);
      sh(wt, 'git', ['add', '-A']);
      sh(wt, 'git', ['-c', 'user.name=a', '-c', 'user.email=a@x.test', 'commit', '-qm', 'agent adds gen']);
      for (let n = 0; n < 30; n++) rmSync(join(wt, 'gen', `g${n}.ts`));
    });
    const { shiftId } = await h!.runShift({ stage: 'build' });
    const notes = h!.server
      .of('shift.report')
      .filter((r) => r.shiftId === shiftId && r.report.kind === 'comment')
      .map((r) => (r.report as { note: string }).note);
    const refusal = notes.filter((n) => n.includes('did not commit the leftovers'));
    expect(refusal).toHaveLength(1);
    expect(refusal[0]).toContain(shiftId);
    expect(refusal[0]).toContain('deletes 30');
    expect(notes.some((n) => n.includes('refused to commit them'))).toBe(true);
    expect(sh(wt, 'git', ['log', '-1', '--format=%s'])).toBe('agent adds gen');
    expect(existsSync(join(wt, 'gen', 'g0.ts'))).toBe(false);
  });

  it('no note when a shift without a report left nothing behind', async () => {
    await start(async () => {});
    const idle = await h!.runShift({ stage: 'build' });
    expect(idle.ended.outcome).toBe('no_report');
    expect(h!.server.of('shift.report').filter((r) => r.shiftId === idle.shiftId)).toHaveLength(0);
  });

  it('no note when the shift reported', async () => {
    await start(async (i, ctl) => {
      writeFileSync(join(i.cwd, 'done.ts'), 'x\n');
      await ctl.post('/v1/report', outcome('handoff', 'done'));
    });
    const reported = await h!.runShift({ stage: 'build' });
    expect(reported.ended.outcome).toBe('reported');
    expect(
      h!.server
        .of('shift.report')
        .filter((r) => r.shiftId === reported.shiftId && r.report.kind === 'comment'),
    ).toHaveLength(0);
  });

  it('refuses a reviewer approval without the requirement checklist', async () => {
    const seen: any = {};
    await start(async (_i, ctl) => {
      seen.none = await ctl.post(
        '/v1/report',
        outcome('approve', 'ok', { score: 4, risk: 'low', riskAnalysis: 'contained' }),
      );
      seen.ok = await ctl.post(
        '/v1/report',
        outcome('approve', 'ok', {
          score: 4,
          risk: 'low',
          riskAnalysis: 'contained',
          checklist: {
            items: [{ kind: 'acceptance', text: 'c', class: 'required', verdict: 'met', reason: 'ok' }],
          },
        }),
      );
    });
    await h!.runShift({ stage: 'build' });
    await h!.runShift({ stage: 'review' });
    expect(seen.none.status).toBe(422);
    expect(seen.none.json.error).toContain('--checklist-file');
    expect(seen.ok.status).toBe(200);
  });

  it('refuses a reviewer report without the risk call, accepts it with one (backlog #70)', async () => {
    const seen: any = {};
    await start(async (_i, ctl) => {
      seen.noRisk = await ctl.post('/v1/report', outcome('approve', 'ok', { score: 4 }));
      seen.noAnalysis = await ctl.post('/v1/report', outcome('approve', 'ok', { score: 4, risk: 'high' }));
      seen.ok = await ctl.post(
        '/v1/report',
        outcome('approve', 'ok', {
          score: 4,
          risk: 'high',
          riskAnalysis: 'Blast radius: the importer',
          qaFocus: 'Import twice',
          checklist: {
            items: [{ kind: 'acceptance', text: 'c', class: 'required', verdict: 'met', reason: 'ok' }],
          },
        }),
      );
    });
    await h!.runShift({ stage: 'build' });
    const { shiftId, ended } = await h!.runShift({ stage: 'review' });
    expect(seen.noRisk.status).toBe(422);
    expect(seen.noRisk.json.error).toContain('--risk');
    expect(seen.noAnalysis.status).toBe(422);
    expect(seen.ok.status).toBe(200);
    expect(ended.outcome).toBe('reported');
    const sent = h!.server.of('shift.report').filter((r) => r.shiftId === shiftId);
    expect(sent).toHaveLength(1);
    expect((sent[0]!.report as any).data).toMatchObject({
      risk: 'high',
      riskAnalysis: 'Blast radius: the importer',
      qaFocus: 'Import twice',
    });
  });

  it('a builder shift is not asked for a risk call', async () => {
    const seen: any = {};
    await start(async (_i, ctl) => {
      seen.r = await ctl.post('/v1/report', outcome('handoff', 'built'));
    });
    await h!.runShift({ stage: 'build' });
    expect(seen.r.status).toBe(200);
  });

  it('guard rejects a reviewer who changed code and records the violation on shift.ended', async () => {
    const seen: any = {};
    await start(async (i, ctl) => {
      if (i.agent.roleKey === 'builder') return;
      writeFileSync(join(i.cwd, 'sneaky.txt'), 'x');
      seen.r = await ctl.post('/v1/report', outcome('approve', 'ok', { score: 4 }));
    });
    await h!.runShift({ stage: 'build' });
    const { shiftId, ended } = await h!.runShift({ stage: 'review' });
    expect(seen.r.status).toBe(422);
    expect(seen.r.json.guardViolations[0].rule).toBe('reviewer_modified_code');
    expect(ended.outcome).toBe('no_report');
    expect(ended.guardViolations.map((v) => v.rule)).toEqual(['reviewer_modified_code']);
    expect(h!.server.of('shift.report').filter((r) => r.shiftId === shiftId)).toHaveLength(0);
  });

  it('a reviewer whose worktree was already dirty when the shift started has its verdict accepted (BLOCKERS.md section 3)', async () => {
    const seen: { r?: Post; cwd?: string } = {};
    await start(async (i, ctl) => {
      if (i.agent.roleKey === 'builder') return;
      seen.r = await ctl.post(
        '/v1/report',
        outcome('approve', 'ok', {
          score: 4,
          risk: 'low',
          riskAnalysis: 'contained',
          checklist: {
            items: [{ kind: 'acceptance', text: 'c', class: 'required', verdict: 'met', reason: 'ok' }],
          },
        }),
      );
    });
    await h!.runShift({ stage: 'build' });
    // left behind between the shifts (a submodule off its pin looks the same to the guard: a dirty path)
    const wt = worktreeOf(h!);
    writeFileSync(join(wt, 'README.md'), '# toy, edited outside any shift\n');
    writeFileSync(join(wt, 'left-behind.txt'), 'x\n');
    const { shiftId, ended } = await h!.runShift({ stage: 'review' });
    expect(seen.r?.status).toBe(200);
    expect(ended.outcome).toBe('reported');
    expect(ended.guardViolations ?? []).toEqual([]);
    expect(h!.server.of('shift.report').filter((r) => r.shiftId === shiftId)).toHaveLength(1);
  });

  it('a submodule set up during the shift and left off its pin: the builder is told to check the pin out, the runner runs no git inside it, the drift is never committed (BLOCKERS.md section 3)', async () => {
    const { repo, pin, newer } = submoduleRepo();
    const seen: { first?: Post; r?: Post; cwd?: string } = {};
    const adapter = new ScriptedAdapter(async (i, ctl) => {
      // the submodule appears during the shift (DevOps set it up) and ends up on another commit than the pin
      sh(i.cwd, 'git', ['-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '--', 'core']);
      sh(join(i.cwd, 'core'), 'git', ['fetch', 'origin']);
      sh(join(i.cwd, 'core'), 'git', ['checkout', '-q', newer]);
      writeFileSync(join(i.cwd, 'feature.ts'), 'export const x = 1;\n');
      seen.first = await ctl.post('/v1/report', outcome('handoff', 'built'));
      // what the refusal tells the agent to do, from its own sandbox
      sh(join(i.cwd, 'core'), 'git', ['checkout', '-q', pin]);
      seen.r = await ctl.post('/v1/report', outcome('handoff', 'built'));
      seen.cwd = i.cwd;
    });
    h = await startHarness({}, { adapters: new Map([['mock', adapter]]) }, repo);
    const { ended } = await h.runShift({ stage: 'build' });
    expect(seen.first?.status).not.toBe(200);
    expect(JSON.stringify(seen.first?.json)).toContain(`git -C core checkout ${pin}`);
    expect(seen.r?.status).toBe(200);
    expect(ended.outcome).toBe('reported');
    // the card branch pins the same commit as before; the builder's own file was committed
    expect(sh(seen.cwd as string, 'git', ['rev-parse', 'HEAD:core'])).toBe(pin);
    expect(sh(seen.cwd as string, 'git', ['diff', '--name-only', 'origin/main', 'HEAD'])).toBe('feature.ts');
  }, 60_000);

  it('a tester whose late-set-up submodule went off its pin gets the same instruction, not a guard violation for core', async () => {
    const { repo, pin, newer } = submoduleRepo();
    const seen: { first?: Post; r?: Post; cwd?: string } = {};
    const adapter = new ScriptedAdapter(async (i, ctl) => {
      sh(i.cwd, 'git', ['-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '--', 'core']);
      sh(join(i.cwd, 'core'), 'git', ['fetch', 'origin']);
      sh(join(i.cwd, 'core'), 'git', ['checkout', '-q', newer]);
      mkdirSync(join(i.cwd, 'e2e'), { recursive: true });
      writeFileSync(join(i.cwd, 'e2e', 'login.spec.ts'), 'test\n');
      seen.first = await ctl.post('/v1/report', outcome('handoff', 'spec fixed'));
      sh(join(i.cwd, 'core'), 'git', ['checkout', '-q', pin]);
      seen.r = await ctl.post(
        '/v1/report',
        outcome('handoff', 'spec fixed', {
          buildEvidence: {
            commands: [{ kind: 'test', command: 'playwright', status: 'passed', result: '1 passed' }],
          },
        }),
      );
      seen.cwd = i.cwd;
    });
    h = await startHarness({}, { adapters: new Map([['mock', adapter]]) }, repo);
    const tester = BUILTIN_ROLES.find((r) => r.key === 'tester')!;
    const base = makeShiftStart({ stage: 'build', remoteNormalized: repo.remoteNormalized }) as {
      agent: Record<string, unknown>;
    };
    // the tester works the build stage of a tests-only card
    const msg = makeShiftStart({
      stage: 'build',
      remoteNormalized: repo.remoteNormalized,
      outcomes: [{ id: 'handoff', label: 'Hand off for review', kind: 'success', data: 'buildHandoff' }],
      startExtra: { agent: { ...base.agent, roleKey: 'tester', permissions: tester.permissions } },
    });
    h.server.send('shift.start', msg);
    const ended = await h.server.waitFor('shift.ended', (m) => m.shiftId === msg.shiftId, 60_000);
    expect(JSON.stringify(seen.first?.json)).toContain(`git -C core checkout ${pin}`);
    expect(JSON.stringify(seen.first?.json)).not.toContain('tester_edited_non_e2e');
    expect(seen.r?.json.error).toBeUndefined();
    expect(seen.r?.status).toBe(200);
    expect(ended.guardViolations ?? []).toEqual([]);
    expect(sh(join(seen.cwd as string, 'core'), 'git', ['rev-parse', 'HEAD'])).toBe(pin);
    expect(sh(seen.cwd as string, 'git', ['diff', '--name-only', 'origin/main', 'HEAD'])).toBe(
      'e2e/login.spec.ts',
    );
  }, 60_000);

  it("after a guard rejection a tester's out-of-scope leftovers are discarded, not auto-committed", async () => {
    const seen: any = {};
    let wt = '';
    await start(async (i, ctl) => {
      if (i.agent.roleKey === 'builder') {
        writeFileSync(join(i.cwd, 'README.md'), 'base\n');
        return;
      }
      wt = i.cwd;
      mkdirSync(join(wt, 'e2e'), { recursive: true });
      writeFileSync(join(wt, 'e2e', 'ok.spec.ts'), 'test\n'); // in scope: kept and committed
      writeFileSync(join(wt, 'src-new.ts'), 'app code\n'); // untracked, out of scope
      writeFileSync(join(wt, 'README.md'), 'edited by the tester\n'); // tracked, out of scope
      seen.r = await ctl.post(
        '/v1/report',
        outcome('pass', 'ok', { summary: 's', commands: ['pnpm e2e'], outputExcerpt: 'ok' }),
      );
    });
    await h!.runShift({ stage: 'build' });
    const { ended } = await h!.runShift({ stage: 'test' });
    expect(seen.r.status).toBe(422);
    expect(seen.r.json.guardViolations[0].rule).toBe('tester_edited_non_e2e');
    expect(ended.outcome).toBe('no_report');
    expect(existsSync(join(wt, 'src-new.ts'))).toBe(false);
    expect(sh(wt, 'git', ['show', 'HEAD:README.md'])).toBe('base');
    expect(sh(wt, 'git', ['status', '--porcelain'])).toBe('');
    const files = sh(wt, 'git', ['log', '--name-only', '--format=', '-n', '3']);
    expect(files).toContain('e2e/ok.spec.ts');
    expect(files).not.toContain('src-new.ts');
    expect(sh(wt, 'cat', ['README.md'])).toBe('base');
  });

  it('a server-side rejection reaches the agent, who can report again', async () => {
    let calls = 0;
    const seen: any[] = [];
    await start(
      async (_i, ctl) => {
        seen.push(await ctl.post('/v1/report', outcome('handoff', 'first')));
        seen.push(await ctl.post('/v1/report', outcome('handoff', 'second')));
      },
      {
        reportResult: () =>
          ++calls === 1 ? { accepted: false, error: 'missing required fields' } : { accepted: true },
      },
    );
    const { ended } = await h!.runShift({ stage: 'build' });
    expect(seen[0].status).toBe(422);
    expect(seen[0].json.error).toBe('missing required fields');
    expect(seen[1].status).toBe(200);
    expect(ended.outcome).toBe('reported');
  });

  it('falls back to a fenced aom-report block in the final message', async () => {
    await start(async () => ({
      finalText:
        'All done.\n```aom-report\n{"kind":"outcome","outcomeId":"handoff","note":"via fallback","data":{}}\n```',
    }));
    const { shiftId, ended } = await h!.runShift({ stage: 'build' });
    expect(ended.outcome).toBe('reported');
    expect(h!.server.of('shift.report').find((r) => r.shiftId === shiftId)?.report).toMatchObject({
      note: 'via fallback',
    });
    expect(extractFallbackReport('```aom-report\n{"kind":"comment","note":"x"}\n```')).toBeNull(); // not terminal
    expect(extractFallbackReport('no block')).toBeNull();
  });

  it('rejects: busy, repo_missing, worktree_failed, runtime_unavailable', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    await start(
      async () => {
        await gate;
      },
      {},
      {},
    );
    // busy: first shift holds the only slot (config maxConcurrentShifts via welcome limit)
    const first = makeShiftStart({ remoteNormalized: h!.repo.remoteNormalized, ref: 'TOY-1', title: 'one' });
    (h!.runner as any).limit = { max: 1, source: 'workstation_setting' };
    h!.server.send('shift.start', first);
    await h!.server.waitFor('shift.started');
    const second = makeShiftStart({ remoteNormalized: h!.repo.remoteNormalized, ref: 'TOY-2', title: 'two' });
    h!.server.send('shift.start', second);
    const busy = await h!.server.waitFor('shift.rejected', (m) => m.shiftId === second.shiftId);
    expect(busy.reason).toBe('busy');
    release();
    await h!.server.waitFor('shift.ended', (m) => m.shiftId === first.shiftId);

    const missing = makeShiftStart({
      remoteNormalized: 'example.test/other/repo',
      ref: 'TOY-3',
      title: 'three',
    });
    h!.server.send('shift.start', missing);
    expect((await h!.server.waitFor('shift.rejected', (m) => m.shiftId === missing.shiftId)).reason).toBe(
      'repo_missing',
    );

    const noTree = makeShiftStart({
      remoteNormalized: h!.repo.remoteNormalized,
      ref: 'TOY-4',
      title: 'four',
      mode: 'reuse',
      stage: 'review',
    });
    (noTree as any).worktree.branchName = '--not-a-ref';
    h!.server.send('shift.start', noTree);
    const wf = await h!.server.waitFor('shift.rejected', (m) => m.shiftId === noTree.shiftId);
    expect(wf.reason).toBe('worktree_failed');

    const badRuntime = makeShiftStart({
      remoteNormalized: h!.repo.remoteNormalized,
      ref: 'TOY-5',
      title: 'five',
    }) as any;
    badRuntime.agent.runtime = 'does-not-exist';
    h!.server.send('shift.start', badRuntime);
    expect((await h!.server.waitFor('shift.rejected', (m) => m.shiftId === badRuntime.shiftId)).reason).toBe(
      'runtime_unavailable',
    );
    expect(h!.server.invalid).toEqual([]);
  });

  it('prepares a card worktree it just added; a failed preparation still starts the shift and the agent is told', async () => {
    let instructions = '';
    let prompt = '';
    const calls: string[] = [];
    await start(
      async (i) => {
        instructions = i.instructionsMarkdown;
        prompt = i.prompt;
      },
      {},
      {
        prepareWorktree: async (p) => {
          calls.push(p.worktree);
          return {
            ok: false,
            steps: [
              { name: 'pnpm install', status: 'failed', detail: 'exit 1: registry unreachable', ms: 1200 },
            ],
          };
        },
      },
    );
    const { shiftId, ended } = await h!.runShift({ stage: 'build' });
    expect(calls).toEqual([worktreeOf(h!)]);
    expect(ended.outcome).toBe('no_report');
    const started = h!.server.of('shift.started').find((m) => m.shiftId === shiftId);
    expect(started?.worktreePrep).toEqual({
      ok: false,
      steps: [{ name: 'pnpm install', status: 'failed', detail: 'exit 1: registry unreachable', ms: 1200 }],
    });
    // the preparation result is a per-shift note: it opens the first message
    expect(prompt).toMatch(/Not prepared:\n- pnpm install: exit 1: registry unreachable/);
    expect(instructions).not.toContain('registry unreachable');
    const progress = h!.server.of('shift.progress').flatMap((m) => m.items.map((x: any) => x.text));
    expect(progress.some((t: string) => /not fully prepared/.test(t))).toBe(true);
    // the next shift reuses the worktree: nothing is prepared again
    const second = await h!.runShift({ stage: 'review', mode: 'reuse' });
    expect(calls).toHaveLength(1);
    expect(
      h!.server.of('shift.started').find((m) => m.shiftId === second.shiftId)?.worktreePrep,
    ).toBeUndefined();
    expect(h!.server.invalid).toEqual([]);
  });

  describe('the E2E build before a tester shift', () => {
    const testerStart = () => {
      const tester = BUILTIN_ROLES.find((r) => r.key === 'tester')!;
      const base = makeShiftStart({ stage: 'build', remoteNormalized: h!.repo.remoteNormalized }) as {
        agent: Record<string, unknown>;
      };
      // a tests-only card's tester works the build stage (a new worktree)
      return makeShiftStart({
        stage: 'build',
        remoteNormalized: h!.repo.remoteNormalized,
        startExtra: { agent: { ...base.agent, roleKey: 'tester', permissions: tester.permissions } },
      });
    };

    it('a failed build rejects the shift as a worktree problem and starts no session', async () => {
      let sessions = 0;
      await start(
        async () => {
          sessions++;
        },
        {},
        {
          prepareWorktree: async () => ({ ok: true, steps: [] }),
          ensureWorktreeBuild: async () => ({
            state: 'failed',
            step: 'pnpm run build',
            detail: '`pnpm run build` exit 2: TS2322 in apps/web',
            command: 'pnpm run build',
            prep: { ok: false, steps: [] },
          }),
        },
      );
      const msg = testerStart();
      h!.server.send('shift.start', msg);
      const rej = await h!.server.waitFor('shift.rejected', (m) => m.shiftId === msg.shiftId, 60_000);
      expect(rej.reason).toBe('worktree_failed');
      expect(rej.detail).toContain('exit 2: TS2322 in apps/web');
      expect(rej.detail).toContain('not a test result');
      expect(sessions).toBe(0);
    });

    it('an up-to-date build says so with the commit and the shift starts; a builder shift does not build', async () => {
      const builds: boolean[] = [];
      await start(
        async () => {},
        {},
        {
          ensureWorktreeBuild: async (i) => {
            builds.push(i.fresh);
            return { state: 'up_to_date', commit: 'abcdef0123456789' };
          },
        },
      );
      const msg = testerStart();
      h!.server.send('shift.start', msg);
      await h!.server.waitFor('shift.ended', (m) => m.shiftId === msg.shiftId, 60_000);
      const progress = h!.server.of('shift.progress').flatMap((m) => m.items.map((x: any) => x.text));
      expect(progress).toContain('Build up to date at abcdef0');
      expect(builds).toHaveLength(1);
      await h!.runShift({ stage: 'build', mode: 'reuse' });
      expect(builds).toHaveLength(1);
    });
  });

  it("fills a card worktree's submodules after the accept, fresh or reopened; a failure is told and the shift still starts", async () => {
    let instructions = '';
    let prompt = '';
    const fills: string[] = [];
    const prepGot: unknown[] = [];
    await start(
      async (i) => {
        instructions = i.instructionsMarkdown;
        prompt = i.prompt;
      },
      {},
      {
        initWorktreeSubmodules: async (p) => {
          fills.push(p);
          return [
            {
              name: 'core',
              path: 'core',
              status: 'failed',
              detail: 'could not connect to https://***@h/x.git',
            },
          ];
        },
        prepareWorktree: async (p) => {
          prepGot.push(p.submodules);
          return { ok: false, steps: p.submodules ? [p.submodules] : [] };
        },
      },
    );
    writeFileSync(
      join(h!.repo.clone, '.gitmodules'),
      '[submodule "core"]\n\tpath = core\n\turl = ../x.git\n',
    );
    sh(h!.repo.clone, 'git', ['add', '-A']);
    sh(h!.repo.clone, 'git', ['commit', '-m', 'gitmodules']);
    sh(h!.repo.clone, 'git', ['push', 'origin', 'main']);
    const step = {
      name: 'submodules',
      status: 'failed',
      detail: 'core: could not connect to https://***@h/x.git',
    };
    const { shiftId, ended } = await h!.runShift({ stage: 'build' });
    expect(ended.outcome).toBe('no_report');
    expect(fills).toEqual([worktreeOf(h!)]);
    expect(prepGot).toEqual([expect.objectContaining(step)]);
    const started = h!.server.of('shift.started').find((m) => m.shiftId === shiftId);
    expect(started?.worktreePrep?.steps).toEqual([expect.objectContaining(step)]);
    expect(prompt).toMatch(/submodules: core: could not connect/);
    expect(instructions).not.toMatch(/submodules: core: could not connect/);
    const progress = h!.server.of('shift.progress').flatMap((m) => m.items.map((x: any) => x.text));
    expect(progress).toContain('filling the submodules');
    expect(progress).toContain(
      'the submodule core could not be filled: could not connect to https://***@h/x.git',
    );
    // a reopened worktree: filled again (only what is uninitialised), no preparation, the step still reported
    const second = await h!.runShift({ stage: 'review', mode: 'reuse' });
    expect(fills).toHaveLength(2);
    expect(prepGot).toHaveLength(1);
    expect(h!.server.of('shift.started').find((m) => m.shiftId === second.shiftId)?.worktreePrep).toEqual({
      ok: false,
      steps: [expect.objectContaining(step)],
    });
    expect(h!.server.invalid).toEqual([]);
  });

  it('a card repository without .gitmodules: no submodule fill runs', async () => {
    let called = false;
    await start(
      async () => {},
      {},
      {
        initWorktreeSubmodules: async () => {
          called = true;
          return [];
        },
      },
    );
    const { shiftId } = await h!.runShift({ stage: 'build' });
    expect(called).toBe(false);
    const started = h!.server.of('shift.started').find((m) => m.shiftId === shiftId);
    expect(JSON.stringify(started?.worktreePrep ?? {})).not.toContain('submodules');
  });

  it('the prepareWorktrees switch off: a new worktree is not prepared', async () => {
    let called = false;
    await start(
      async () => {},
      {},
      {
        prepareWorktree: async () => {
          called = true;
          return { ok: true, steps: [] };
        },
      },
    );
    (h!.runner as any).opts.config.prepareWorktrees = false;
    await h!.runShift({ stage: 'build' });
    expect(called).toBe(false);
  });

  it('creates a base branch the clone lacks from the default branch and says so on shift.started', async () => {
    await start(async () => {});
    const msg = makeShiftStart({ remoteNormalized: h!.repo.remoteNormalized, ref: 'TOY-9' }) as any;
    msg.worktree.baseBranch = 'trunk';
    h!.server.send('shift.start', msg);
    const started = await h!.server.waitFor('shift.started', (m) => m.shiftId === msg.shiftId);
    expect(started.branchCreated).toEqual({
      base: 'trunk',
      from: 'main',
      pushed: true,
      mainBranchSet: false,
    });
    // origin's branch list rides on shift.started so the server's list is not stale
    expect(started.originBranches).toEqual(expect.arrayContaining(['main', 'trunk']));
    expect(started.worktree).toMatchObject({ baseBranch: 'trunk', created: true });
    expect(h!.server.invalid).toEqual([]);
  });

  it('rejects with the branches it has when the base branch cannot be created', async () => {
    await start(async () => {});
    sh(h!.repo.clone, 'git', ['remote', 'set-head', 'origin', '--delete']);
    sh(h!.repo.clone, 'git', ['branch', '-m', 'main', 'stable']);
    sh(h!.repo.clone, 'git', ['branch', 'staging']);
    sh(h!.repo.clone, 'git', ['branch', '-dr', 'origin/main']);
    sh(h!.repo.clone, 'git', ['remote', 'set-url', 'origin', '/nonexistent/gone.git']); // the host cannot be asked
    const msg = makeShiftStart({ remoteNormalized: h!.repo.remoteNormalized, ref: 'TOY-9' }) as any;
    msg.worktree.baseBranch = 'release';
    h!.server.send('shift.start', msg);
    const rej = await h!.server.waitFor('shift.rejected', (m) => m.shiftId === msg.shiftId);
    expect(rej.reason).toBe('worktree_failed');
    expect(rej.detail).toContain('the working branch release exists neither locally nor on origin');
    expect(rej.branchProblem).toMatchObject({ base: 'release' });
    expect(rej.branchProblem?.defaultBranch).toBeUndefined();
    expect(h!.server.invalid).toEqual([]);
  });

  it('shift.stop ends the shift as stopped and acks the stop', async () => {
    await start(async (_i, ctl) => {
      await new Promise<void>((resolve) => ctl.signal.addEventListener('abort', () => resolve()));
    });
    const msg = makeShiftStart({ remoteNormalized: h!.repo.remoteNormalized });
    h!.server.send('shift.start', msg);
    await h!.server.waitFor('shift.started');
    expect(h!.runner.supervisor.activeShifts()).toHaveLength(1);
    h!.server.send('shift.stop', { shiftId: msg.shiftId, reason: 'manager' });
    const ended = await h!.server.waitFor('shift.ended');
    expect(ended.outcome).toBe('stopped');
    await waitUntil(() => h!.server.of('ack').length > 0, 5000, 'ack of shift.stop');
    expect(h!.runner.supervisor.activeShifts()).toHaveLength(0);
  });

  it('shift.kill_tools kills the running commands and the shift goes on', async () => {
    const { adapter } = await start(async (_i, ctl) => {
      await new Promise<void>((resolve) => ctl.signal.addEventListener('abort', () => resolve()));
    });
    const msg = makeShiftStart({ remoteNormalized: h!.repo.remoteNormalized });
    h!.server.send('shift.start', msg);
    await h!.server.waitFor('shift.started');
    h!.server.send('shift.kill_tools', { shiftId: msg.shiftId });
    await waitUntil(() => adapter.killed === 1, 5000, 'kill_tools');
    expect(h!.runner.supervisor.activeShifts()).toHaveLength(1);
    h!.server.send('shift.stop', { shiftId: msg.shiftId, reason: 'manager' });
    await h!.server.waitFor('shift.ended');
  });

  describe('idle watchdog', () => {
    const idle = (now: () => number) => ({
      idle: { now, turnMs: 20_000, doneMs: 8_000, graceMs: 5_000, checkMs: 20 },
    });

    it('kills the commands after the turn limit, then stops the shift as a timeout when still silent', async () => {
      let t = 1_000_000;
      const { adapter } = await start(
        async (_i, ctl) => {
          await new Promise<void>((resolve) => ctl.signal.addEventListener('abort', () => resolve()));
        },
        {},
        idle(() => t),
      );
      const msg = makeShiftStart({ remoteNormalized: h!.repo.remoteNormalized });
      h!.server.send('shift.start', msg);
      await h!.server.waitFor('shift.started');
      t += 21_000;
      await waitUntil(() => adapter.killed === 1, 5000, 'commands killed');
      expect(h!.runner.supervisor.activeShifts()).toHaveLength(1);
      t += 6_000;
      const ended = await h!.server.waitFor('shift.ended');
      expect(ended.outcome).toBe('timeout');
      const notes = h!.server.of('shift.progress').flatMap((m) => m.items.map((i) => i.text));
      expect(notes.some((n) => /no activity for \d+ min; stopped the running command/.test(n))).toBe(true);
    });

    it('uses the shorter limit once a turn finished', async () => {
      let t = 1_000_000;
      const { adapter } = await start(
        async (_i, ctl) => {
          ctl.emit({ kind: 'final', text: 'done with the turn' });
          await new Promise<void>((resolve) => ctl.signal.addEventListener('abort', () => resolve()));
        },
        {},
        idle(() => t),
      );
      const msg = makeShiftStart({ remoteNormalized: h!.repo.remoteNormalized });
      h!.server.send('shift.start', msg);
      await h!.server.waitFor('shift.started');
      await new Promise((r) => setTimeout(r, 100));
      t += 9_000; // past doneMs (8 s), well under turnMs (20 s)
      await waitUntil(() => adapter.killed === 1, 5000, 'commands killed after the turn finished');
      h!.server.send('shift.stop', { shiftId: msg.shiftId, reason: 'manager' });
      await h!.server.waitFor('shift.ended');
    });
  });

  it('claim_lost discards the unsent terminal report but keeps the worktree', async () => {
    await start(
      async (_i, ctl) => {
        await ctl.post('/v1/report', outcome('handoff', 'queued'));
      },
      { autoAck: false, reportResult: () => 'ignore' },
      { reportWaitMs: 60_000 },
    );
    const msg = makeShiftStart({ remoteNormalized: h!.repo.remoteNormalized });
    h!.server.send('shift.start', msg);
    await h!.server.waitFor('shift.report');
    expect(h!.runner.outbox.list().some((e) => e.type === 'shift.report')).toBe(true);
    h!.server.send('shift.stop', { shiftId: msg.shiftId, reason: 'claim_lost' });
    const ended = await h!.server.waitFor('shift.ended');
    expect(ended.outcome).toBe('stopped');
    expect(h!.runner.outbox.list().some((e) => e.type === 'shift.report')).toBe(false);
    expect(existsSync(worktreeOf(h!))).toBe(true);
  });

  it('resumes a persisted shift after a runner restart without re-sending shift.accepted/started', async () => {
    await start(async (_i, ctl) => {
      await ctl.post('/v1/report', outcome('handoff', 'resumed and done'));
    });
    const msg = makeShiftStart({ remoteNormalized: h!.repo.remoteNormalized });
    const dir = join(h!.dataDir, 'active-shifts');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${msg.shiftId}.json`), JSON.stringify({ msg, startedSent: true }));
    h!.runner.supervisor.resumePersisted();
    expect(h!.runner.supervisor.activeShifts().map((s) => s.shiftId)).toContain(msg.shiftId as string);
    const ended = await h!.server.waitFor('shift.ended', (m) => m.shiftId === msg.shiftId, 30_000);
    expect(ended.outcome).toBe('reported');
    expect(h!.server.of('shift.accepted').filter((m) => m.shiftId === msg.shiftId)).toHaveLength(0);
    expect(h!.server.of('shift.started').filter((m) => m.shiftId === msg.shiftId)).toHaveLength(0);
    // forgotten once the shift is over (right after `shift.ended` is sent, so wait for it)
    await waitUntil(
      () => !existsSync(join(dir, `${msg.shiftId}.json`)),
      5000,
      'the persisted shift forgotten',
    );
  });

  describe('a leftover .git in the agent scratch folder at shift start', () => {
    const A = '019e3f6a-7b1c-7a2d-8c3e-0123456789b1';
    const B = '019e3f6a-7b1c-7a2d-8c3e-0123456789b2';
    const scratchOf = (agentId: string) => sandboxFor(h!.runner.paths, agentId).scratch;
    const stub = (scratch: string) => {
      const g = join(scratch, '.git');
      for (const d of [
        'branches',
        'info',
        'modules',
        'remotes',
        'worktrees',
        'glab-cli',
        'NOTES_MERGE_WORKTREE',
      ])
        mkdirSync(join(g, d), { recursive: true });
      writeFileSync(join(g, 'config.worktree'), '');
      writeFileSync(join(g, 'commondir'), '.\n');
      writeFileSync(join(g, 'info', 'exclude'), '# claude-code scrub-mode stubs\n');
    };
    const steps = () => h!.runner.approvals.listSteps().filter((s) => s.kind === 'scratch.git');
    const logs: string[] = [];
    const startWith = async (atLaunch: (agentId: string) => void = () => undefined) => {
      logs.length = 0;
      const adapter = new ScriptedAdapter(async (input) => {
        atLaunch(input.agent.agentId);
      });
      const push = (m: string) => void logs.push(String(m));
      h = await startHarness(
        {},
        { adapters: new Map([['mock', adapter]]), log: { info: push, warn: push, error: push } },
      );
    };

    it('removes a stub-only .git before the agent runs, logs it, leaves other scratch content', async () => {
      await startWith();
      const sc = scratchOf(A);
      mkdirSync(sc, { recursive: true });
      stub(sc);
      writeFileSync(join(sc, '.env'), '');
      writeFileSync(join(sc, 'notes.txt'), 'keep');
      const { shiftId } = await h!.runShift({ stage: 'build', agentId: A });
      expect(existsSync(join(sc, '.git'))).toBe(false);
      expect(existsSync(join(sc, '.env'))).toBe(true);
      expect(existsSync(join(sc, 'notes.txt'))).toBe(true);
      const line = logs.find((l) => l.includes('removed the leftover scrub stub'));
      expect(line).toContain(A);
      expect(line).toContain(shiftId);
      expect(line).toContain(join(sc, '.git'));
      expect(steps()).toHaveLength(0);
    });

    it('the .git is already gone when the agent session starts', async () => {
      let seen: boolean | undefined;
      await startWith((id) => {
        seen = existsSync(join(scratchOf(id), '.git'));
      });
      const sc = scratchOf(A);
      mkdirSync(sc, { recursive: true });
      stub(sc);
      await h!.runShift({ stage: 'build', agentId: A });
      expect(seen).toBe(false);
    });

    it('leaves it alone, and logs the skip, while a persisted shift of the same agent exists', async () => {
      await startWith();
      mkdirSync(h!.runner.paths.activeShifts, { recursive: true });
      writeFileSync(
        join(h!.runner.paths.activeShifts, 'other.json'),
        JSON.stringify({ msg: { shiftId: 'other-shift', agent: { agentId: A } }, startedSent: true }),
      );
      const sc = scratchOf(A);
      mkdirSync(sc, { recursive: true });
      stub(sc);
      await h!.runShift({ stage: 'build', agentId: A });
      expect(existsSync(join(sc, '.git', 'commondir'))).toBe(true);
      expect(logs.some((l) => l.includes('left alone') && l.includes(A))).toBe(true);
    });

    it("a shift of another agent never touches this agent's .git", async () => {
      await startWith();
      const scA = scratchOf(A);
      mkdirSync(scA, { recursive: true });
      stub(scA);
      await h!.runShift({ stage: 'build', agentId: B });
      expect(existsSync(join(scA, '.git', 'commondir'))).toBe(true);
    });

    it('keeps a .git with real content, raises one alert without contents, none again for the same content', async () => {
      await startWith();
      const sc = scratchOf(A);
      mkdirSync(sc, { recursive: true });
      stub(sc);
      writeFileSync(join(sc, '.git', 'config'), 'TOPSECRET');
      await h!.runShift({ stage: 'build', agentId: A });
      await h!.runShift({ stage: 'build', agentId: A });
      expect(readFileSync(join(sc, '.git', 'config'), 'utf8')).toBe('TOPSECRET');
      const s = steps();
      expect(s).toHaveLength(1);
      expect(s[0]?.summary).toContain(A);
      expect(s[0]?.summary).toContain(join(sc, '.git'));
      expect(s[0]?.summary).toContain('config (9 bytes)');
      expect(s[0]?.summary).not.toContain('TOPSECRET');
      expect(logs.filter((l) => l.includes('holds real content and was left alone'))).toHaveLength(1);
    });

    // a chat (chat.ts) and a delegate (delegate.ts, caller.agentTmp) both hold the agent TMPDIR this way
    it.each(['chat', 'delegate'])(
      'leaves the .git and the folder alone while a live %s of the agent holds its folder',
      async () => {
        await startWith();
        const sc = scratchOf(A);
        mkdirSync(sc, { recursive: true });
        stub(sc);
        writeFileSync(join(sc, 'notes.txt'), 'in use');
        const release = holdAgentTmp(sandboxFor(h!.runner.paths, A));
        try {
          await h!.runShift({ stage: 'build', agentId: A });
          expect(existsSync(join(sc, '.git', 'commondir'))).toBe(true);
          expect(readFileSync(join(sc, 'notes.txt'), 'utf8')).toBe('in use');
          expect(
            logs.some((l) => l.includes('left alone') && l.includes('a chat or delegate') && l.includes(A)),
          ).toBe(true);
          // the shift released only its own hold: the holder still has the folder
          expect(agentTmpHeld(sandboxFor(h!.runner.paths, A).tmp)).toBe(true);
        } finally {
          release();
        }
        // once nothing holds it, the next shift start removes the stub as before
        await h!.runShift({ stage: 'build', agentId: A });
        expect(existsSync(join(sc, '.git'))).toBe(false);
      },
    );

    it('a hold on another agent does not keep this agent from cleaning its stub', async () => {
      await startWith();
      const sc = scratchOf(A);
      mkdirSync(sc, { recursive: true });
      stub(sc);
      const release = holdAgentTmp(sandboxFor(h!.runner.paths, B));
      try {
        await h!.runShift({ stage: 'build', agentId: A });
      } finally {
        release();
      }
      expect(existsSync(join(sc, '.git'))).toBe(false);
    });

    it('clears the step once the .git is gone, and raises it again when the same content comes back', async () => {
      await startWith();
      const sc = scratchOf(A);
      mkdirSync(sc, { recursive: true });
      const real = () => {
        stub(sc);
        writeFileSync(join(sc, '.git', 'config'), 'TOPSECRET');
      };
      real();
      await h!.runShift({ stage: 'build', agentId: A });
      expect(steps()).toHaveLength(1);
      rmSync(join(sc, '.git'), { recursive: true, force: true }); // the owner deletes it
      await h!.runShift({ stage: 'build', agentId: A });
      expect(steps()).toHaveLength(0);
      real();
      await h!.runShift({ stage: 'build', agentId: A });
      expect(steps()).toHaveLength(1);
      // the dedup was reset: the same content is warned about again
      expect(logs.filter((l) => l.includes('holds real content and was left alone'))).toHaveLength(2);
    });

    it.skipIf(process.getuid?.() === 0)(
      'a removal that fails is logged and the shift still starts',
      async () => {
        await startWith();
        const sc = scratchOf(A);
        mkdirSync(sc, { recursive: true });
        stub(sc);
        chmodSync(sc, 0o500);
        try {
          const { ended } = await h!.runShift({ stage: 'build', agentId: A });
          expect(ended.outcome).toBeDefined();
          expect(logs.some((l) => l.includes('scratch .git check') && l.includes('failed'))).toBe(true);
        } finally {
          chmodSync(sc, 0o700);
        }
      },
    );
  });

  it('commands: agent.wipe and worktree.remove are idempotent', async () => {
    await start(async () => undefined);
    await h!.runShift({ stage: 'build' });
    const spec = makeShiftStart({ remoteNormalized: h!.repo.remoteNormalized }) as any;
    const wtPath = worktreeOf(h!);
    h!.server.send('command', {
      commandId: 'c1',
      command: 'worktree.remove',
      payload: { path: wtPath, branchName: spec.worktree.branchName, deleteBranch: true },
    });
    const r1 = await h!.server.waitFor('command.result', (m) => m.commandId === 'c1');
    expect(r1.ok).toBe(true);
    expect(existsSync(wtPath)).toBe(false);
    h!.server.send('command', { commandId: 'c2', command: 'worktree.remove', payload: { path: wtPath } });
    expect((await h!.server.waitFor('command.result', (m) => m.commandId === 'c2')).ok).toBe(true);

    const agentDir = h!.runner.paths.agentDir('019e3f6a-7b1c-7a2d-8c3e-0123456789a1');
    h!.server.send('command', {
      commandId: 'c3',
      command: 'agent.wipe',
      payload: { agentId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1' },
    });
    expect((await h!.server.waitFor('command.result', (m) => m.commandId === 'c3')).ok).toBe(true);
    expect(existsSync(agentDir)).toBe(false);

    h!.server.send('command', { commandId: 'c4', command: 'vault.write', payload: {} });
    const unsupported = await h!.server.waitFor('command.result', (m) => m.commandId === 'c4');
    expect(unsupported.ok).toBe(false);
  });
});
