import type { ShiftBrief, ShiftReport } from '@aom/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { type AomContext, parseArgs, runAom } from '../src/aom/aom-cli.ts';
import { IpcServer } from '../src/ipc/server.ts';
import { makeShiftStart } from './fixtures.ts';

const servers: IpcServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.stop()));
});

const brief = (makeShiftStart({ remoteNormalized: 'x' }) as { brief: ShiftBrief }).brief;

async function setup(
  verdict: (r: ShiftReport) => unknown = () => ({
    accepted: true,
    message: 'Recorded. Finish now; do not make further changes.',
  }),
) {
  const reports: ShiftReport[] = [];
  const rpcs: Array<{ method: string; params: unknown }> = [];
  const ipc = new IpcServer();
  servers.push(ipc);
  await ipc.start();
  const token = ipc.registerShift({
    report: async (r) => {
      reports.push(r.report);
      return verdict(r.report) as never;
    },
    rpc: async (r) => {
      rpcs.push({ method: r.method, params: r.params });
      return r.method === 'card.get' ? { ok: true, result: brief } : { ok: true, result: 'found it' };
    },
  });
  const out: string[] = [];
  const err: string[] = [];
  const files: Record<string, string> = {
    '/n.txt': 'note from file',
    '/ev.txt': 'evidence from file',
    '/d.json': '{"items":[1]}',
  };
  const ctx: AomContext = {
    env: { AOM_IPC_URL: ipc.url, AOM_SHIFT_TOKEN: token },
    io: { out: (s) => out.push(s), err: (s) => err.push(s) },
    fetch,
    readFile: (p) =>
      files[p] ??
      (() => {
        throw new Error(`ENOENT ${p}`);
      })(),
  };
  const run = (...argv: string[]) => runAom(argv, ctx);
  return { run, reports, rpcs, out, err, ctx, token, ipc };
}

describe('aom CLI', () => {
  it('parses repeated flags, =values and booleans', () => {
    const p = parseArgs(['approve', '--score', '4', '--option=a', '--option', 'b', '--json']);
    expect(p.positionals).toEqual(['approve']);
    expect(p.flags.get('option')).toEqual(['a', 'b']);
    expect(p.flags.get('json')).toEqual(['true']);
    expect(() => parseArgs(['--note'])).toThrow(/needs a value/);
  });

  it('card prints the prompt, card --json the brief', async () => {
    const t = await setup();
    expect(await t.run('card')).toBe(0);
    expect(t.out.join('')).toContain('# TOY-1: Add greeting');
    t.out.length = 0;
    expect(await t.run('card', '--json')).toBe(0);
    expect(JSON.parse(t.out.join('')).card.ref).toBe('TOY-1');
  });

  it('handoff, review, test and outcome map to outcome reports', async () => {
    const t = await setup();
    expect(await t.run('handoff', '--note', 'built')).toBe(0);
    expect(await t.run('review', 'approve', '--score', '4', '--note', 'good')).toBe(0);
    expect(
      await t.run(
        'review',
        'changes',
        '--reason',
        'weak_tests,broke_convention',
        '--score',
        '2',
        '--criteria-missed',
        'c1',
        '--criteria-missed',
        'c2',
        '--note-file',
        '/n.txt',
      ),
    ).toBe(0);
    expect(
      await t.run(
        'test',
        'pass',
        '--evidence',
        'all green',
        '--command',
        'pnpm test',
        '--command',
        'pnpm e2e',
      ),
    ).toBe(0);
    expect(
      await t.run(
        'test',
        'fail',
        '--title',
        'Crash on save',
        '--note',
        'it crashes',
        '--evidence-file',
        '/ev.txt',
      ),
    ).toBe(0);
    expect(await t.run('outcome', 'digest', '--note', 'ok', '--data-file', '/d.json')).toBe(0);
    expect(t.reports).toEqual([
      { kind: 'outcome', outcomeId: 'handoff', note: 'built', data: {} },
      { kind: 'outcome', outcomeId: 'approve', note: 'good', data: { score: 4 } },
      {
        kind: 'outcome',
        outcomeId: 'changes',
        note: 'note from file',
        data: { score: 2, reasons: ['weak_tests', 'broke_convention'], criteriaMissed: ['c1', 'c2'] },
      },
      {
        kind: 'outcome',
        outcomeId: 'pass',
        note: 'all green',
        data: { commands: ['pnpm test', 'pnpm e2e'], summary: 'all green', outputExcerpt: '' },
      },
      {
        kind: 'outcome',
        outcomeId: 'fail',
        note: 'it crashes',
        data: {
          title: 'Crash on save',
          summary: 'it crashes',
          commands: [],
          outputExcerpt: 'evidence from file',
        },
      },
      { kind: 'outcome', outcomeId: 'digest', note: 'ok', data: { items: [1] } },
    ]);
    expect(t.out.join('')).toContain('Recorded. Finish now');
  });

  it('comment and ledger search', async () => {
    const t = await setup();
    expect(await t.run('comment', '--note', 'fyi')).toBe(0);
    expect(t.reports[0]).toEqual({ kind: 'comment', note: 'fyi' });
    expect(await t.run('ledger', 'search', 'cookies', '--scope', 'decision')).toBe(0);
    expect(t.rpcs.at(-1)).toEqual({
      method: 'ledger.search',
      params: { query: 'cookies', scope: 'decision' },
    });
    expect(t.out.join('')).toContain('found it');
  });

  it('review approve and finalize carry a validated requirement checklist', async () => {
    const t = await setup();
    const list = {
      items: [
        { kind: 'requirement', text: 'Pin', class: 'required', verdict: 'not_met', reason: 'no values' },
      ],
    };
    t.ctx.readFile = (p) => (p === '/c.json' ? JSON.stringify(list) : '{bad');
    expect(await t.run('finalize', '--note', 'ok', '--checklist-file', '/c.json')).toBe(0);
    expect((t.reports[0] as any).data).toEqual({ checklist: list });
    expect(await t.run('finalize', '--note', 'ok', '--checklist', JSON.stringify(list))).toBe(0);
    expect((t.reports[1] as any).data).toEqual({ checklist: list });
    // invalid JSON and a wrong shape are refused with a message that names the field
    expect(await t.run('finalize', '--note', 'ok', '--checklist-file', '/bad.json')).not.toBe(0);
    expect(t.err.join('')).toContain('--checklist-file is not valid JSON');
    expect(await t.run('finalize', '--note', 'ok', '--checklist', '{"items":[{"text":"x"}]}')).not.toBe(0);
    expect(t.err.join('')).toContain('not a requirement checklist');
    expect(t.reports).toHaveLength(2);
  });

  it('review approve|changes carry --risk, --risk-file and --qa-focus (backlog #70)', async () => {
    const t = await setup();
    t.ctx.readFile = (p) => (p === '/risk.md' ? '## Blast radius\nthe importer\n' : '');
    expect(
      await t.run(
        'review',
        'approve',
        '--score',
        '4',
        '--risk',
        'high',
        '--risk-file',
        '/risk.md',
        '--qa-focus',
        'Import twice',
        '--note',
        'ok',
      ),
    ).toBe(0);
    expect(
      await t.run(
        'review',
        'changes',
        '--reason',
        'regression_risk',
        '--score',
        '2',
        '--risk',
        'medium',
        '--risk-file',
        '/risk.md',
        '--note',
        'breaks the importer',
      ),
    ).toBe(0);
    expect((t.reports[0] as any).data).toEqual({
      score: 4,
      risk: 'high',
      riskAnalysis: '## Blast radius\nthe importer',
      qaFocus: 'Import twice',
    });
    expect((t.reports[1] as any).data).toMatchObject({
      reasons: ['regression_risk'],
      risk: 'medium',
      riskAnalysis: '## Blast radius\nthe importer',
    });
    expect((t.reports[1] as any).data.qaFocus).toBeUndefined();
  });

  it('review flags are validated; old flags (no --risk) still work', async () => {
    const t = await setup();
    t.ctx.readFile = (p) => (p === '/risk.md' ? 'analysis' : p === '/big.md' ? 'x'.repeat(30000) : '');
    // old runner behaviour: no risk flags at all
    expect(await t.run('review', 'approve', '--score', '4', '--note', 'ok')).toBe(0);
    expect((t.reports[0] as any).data).toEqual({ score: 4 });
    // bad value, missing file, oversized file, flags without --risk
    expect(await t.run('review', 'approve', '--score', '4', '--risk', 'extreme', '--note', 'x')).toBe(1);
    expect(t.err.join('')).toContain('--risk must be');
    expect(await t.run('review', 'approve', '--score', '4', '--risk', 'low', '--note', 'x')).toBe(1);
    expect(t.err.join('')).toContain('--risk-file');
    expect(
      await t.run(
        'review',
        'approve',
        '--score',
        '4',
        '--risk',
        'low',
        '--risk-file',
        '/big.md',
        '--note',
        'x',
      ),
    ).toBe(1);
    expect(t.err.join('')).toContain('too long');
    expect(await t.run('review', 'approve', '--score', '4', '--risk-file', '/risk.md', '--note', 'x')).toBe(
      1,
    );
    expect(t.reports).toHaveLength(1);
  });

  it('an unreadable --risk-file says to use the scratch dir or --risk-analysis; the inline text works (hotfix #72)', async () => {
    const t = await setup();
    t.ctx.readFile = () => {
      throw Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });
    };
    expect(
      await t.run(
        'review',
        'changes',
        '--reason',
        'weak_tests',
        '--score',
        '2',
        '--risk',
        'low',
        '--risk-file',
        'risk.md',
        '--note',
        'x',
      ),
    ).toBe(1);
    const err = t.err.join('');
    expect(err).toContain('cannot read --risk-file risk.md');
    expect(err).toContain('scratch directory');
    expect(err).toContain('--risk-analysis');
    expect(
      await t.run(
        'review',
        'approve',
        '--score',
        '4',
        '--risk',
        'low',
        '--risk-analysis',
        'inline text',
        '--note',
        'x',
      ),
    ).toBe(0);
    expect((t.reports[0] as any).data).toMatchObject({ risk: 'low', riskAnalysis: 'inline text' });
  });

  it('a rejected report prints the reason and guard violations and exits 1', async () => {
    const t = await setup(() => ({
      accepted: false,
      message: 'Report rejected by the post-shift guard.',
      error: 'reviewer_modified_code: changed x',
      guardViolations: [{ rule: 'reviewer_modified_code', detail: 'changed x' }],
    }));
    expect(await t.run('review', 'approve', '--score', '5', '--note', 'ok')).toBe(1);
    const err = t.err.join('');
    expect(err).toContain('guard: reviewer_modified_code: changed x');
    expect(err).toContain('run the command again');
  });

  it('usage errors exit 1; unknown verbs exit 2; missing env explains itself', async () => {
    const t = await setup();
    expect(await t.run('handoff')).toBe(1);
    expect(t.err.join('')).toContain('--note');
    expect(await t.run('review', 'approve', '--note', 'x')).toBe(1); // missing score
    expect(await t.run('frobnicate', '--action', 'merge')).toBe(2); // not an aom verb
    const noEnv = await runAom(['card'], { ...t.ctx, env: {} });
    expect(noEnv).toBe(1);
    expect(t.err.join('')).toContain('AOM_SHIFT_TOKEN');
  });

  it('devops "<request>" is a non-terminal rpc; usage is checked', async () => {
    const t = await setup();
    expect(await t.run('devops', 'start the app')).toBe(0);
    expect(t.rpcs.at(-1)).toEqual({ method: 'devops.request', params: { text: 'start the app' } });
    expect(t.reports).toEqual([]);
    expect(await t.run('devops')).toBe(1);
    expect(t.err.join('')).toContain('usage: aom devops');
  });

  it('toolchain add/list/remove become rpcs with their flags; usage is checked', async () => {
    const t = await setup();
    const code = await t.run(
      'toolchain',
      'add',
      'zig',
      '--bin',
      '/opt/zig',
      '--bin',
      '/opt/zig2',
      '--read',
      '/opt/lib',
      '--env',
      'ZIG_HOME=/opt/zig',
    );
    expect(t.err.join('')).toBe('');
    expect(code).toBe(0);
    expect(t.rpcs.at(-1)).toEqual({
      method: 'toolchain.add',
      params: {
        name: 'zig',
        bin: ['/opt/zig', '/opt/zig2'],
        read: ['/opt/lib'],
        env: { ZIG_HOME: '/opt/zig' },
      },
    });
    expect(await t.run('toolchain', 'list')).toBe(0);
    expect(t.rpcs.at(-1)).toEqual({ method: 'toolchain.list', params: {} });
    expect(await t.run('toolchain', 'remove', 'zig')).toBe(0);
    expect(t.rpcs.at(-1)).toEqual({ method: 'toolchain.remove', params: { name: 'zig' } });
    expect(await t.run('toolchain', 'add')).toBe(1);
    expect(await t.run('toolchain', 'add', 'x', '--env', 'NOEQUALS')).toBe(1);
    expect(t.err.join('')).toContain('usage: aom toolchain');
  });

  it('card show / comment reach the one card of a DevOps request through rpc', async () => {
    const t = await setup();
    expect(await t.run('card', 'show')).toBe(0);
    expect(t.rpcs.at(-1)).toEqual({ method: 'card.get', params: { linked: true } });
    expect(await t.run('card', 'show', 'TOY-1')).toBe(0);
    expect(t.rpcs.at(-1)).toEqual({ method: 'card.get', params: { ref: 'TOY-1' } });
    expect(await t.run('card', 'comment', '--note', 'stack is up')).toBe(0);
    expect(t.rpcs.at(-1)).toEqual({ method: 'card.comment', params: { note: 'stack is up' } });
    expect(await t.run('card', 'comment')).toBe(1);
    expect(t.reports).toEqual([]);
  });

  it('devops-done and devops-approval are terminal outcome reports with their data', async () => {
    const t = await setup();
    expect(
      await t.run(
        'devops-done',
        '--summary',
        'app is up on :3000',
        '--command',
        'npm start',
        '--command',
        'curl :3000',
      ),
    ).toBe(0);
    expect(t.reports.at(-1)).toEqual({
      kind: 'outcome',
      outcomeId: 'devops_done',
      note: 'app is up on :3000',
      data: { summary: 'app is up on :3000', commands: ['npm start', 'curl :3000'] },
    });
    expect(
      await t.run(
        'devops-approval',
        '--action',
        'install docker',
        '--reason',
        'tester needs it',
        '--command',
        'apt install docker.io',
      ),
    ).toBe(0);
    expect(t.reports.at(-1)).toEqual({
      kind: 'outcome',
      outcomeId: 'devops_approval',
      note: 'Needs approval: install docker',
      data: { action: 'install docker', reason: 'tester needs it', commands: ['apt install docker.io'] },
    });
    expect(await t.run('devops-approval', '--action', 'x')).toBe(1);
    expect(await t.run('devops-done')).toBe(1);
  });

  it('devops-done in the file form reads the summary and the commands from files (the close a box shift can run)', async () => {
    const t = await setup();
    t.ctx.readFile = (p) => {
      if (p === '/scratch/devops-summary.md') return 'Fixed /home/u/.cache and $HOME/x with `make`\n';
      if (p === '/scratch/devops-commands.txt') return 'ls ~/x\n\n  docker ps  \n';
      throw new Error(`ENOENT ${p}`);
    };
    expect(
      await t.run(
        'devops-done',
        '--summary-file',
        '/scratch/devops-summary.md',
        '--commands-file',
        '/scratch/devops-commands.txt',
        '--command',
        'first',
      ),
    ).toBe(0);
    expect(t.reports.at(-1)).toMatchObject({
      outcomeId: 'devops_done',
      data: {
        summary: 'Fixed /home/u/.cache and $HOME/x with `make`\n',
        commands: ['first', 'ls ~/x', 'docker ps'],
      },
    });
    // a missing file is an error and nothing is reported
    const n = t.reports.length;
    expect(
      await t.run('devops-done', '--summary-file', '/scratch/devops-summary.md', '--commands-file', '/nope'),
    ).toBe(1);
    expect(t.reports.length).toBe(n);
  });

  it('devops-approval --blocked-by names the switch that is off (UAT 1.10.0 finding 3)', async () => {
    const t = await setup();
    expect(
      await t.run(
        'devops-approval',
        '--action',
        'install pnpm',
        '--reason',
        'Install is off',
        '--blocked-by',
        'install',
      ),
    ).toBe(0);
    expect(t.reports.at(-1)).toMatchObject({
      outcomeId: 'devops_approval',
      data: { action: 'install pnpm', reason: 'Install is off', commands: [], blockedBy: 'allowInstall' },
    });
    expect(await t.run('devops-approval', '--action', 'a', '--reason', 'b', '--blocked-by', 'sudo')).toBe(1);
  });

  it('runner-authority-fixes T10: devops-approval --switch is the spelling the guard asks for', async () => {
    const t = await setup();
    const args = ['--action', 'install yt-dlp', '--reason', 'needed', '--command', 'pipx install yt-dlp'];
    expect(await t.run('devops-approval', ...args, '--switch', 'paths')).toBe(0);
    expect(t.reports.at(-1)).toMatchObject({
      outcomeId: 'devops_approval',
      data: { commands: ['pipx install yt-dlp'], blockedBy: 'allowedPaths' },
    });
    expect(await t.run('devops-approval', ...args, '--switch', 'root')).toBe(1);
  });

  it('devops-question reports a "Question:" approval', async () => {
    const t = await setup();
    expect(await t.run('devops-question', '--text', 'which branch?', '--reason', 'A) dev B) main')).toBe(0);
    expect(t.reports.at(-1)).toEqual({
      kind: 'outcome',
      outcomeId: 'devops_approval',
      note: 'Question: which branch?',
      data: { action: 'Question: which branch?', reason: 'A) dev B) main', commands: [] },
    });
    expect(await t.run('devops-question', '--text', 'x')).toBe(1);
  });

  it('an expired token says the shift is over', async () => {
    const t = await setup();
    t.ipc.revoke(t.token);
    expect(await t.run('handoff', '--note', 'late')).toBe(1);
    expect(t.err.join('')).toContain('shift is over');
  });
});

describe('aom design --tests-only (BLOCKERS.md section 2)', () => {
  it('parses as a switch and sets testsOnly on the design report; investigate refuses it', async () => {
    const t = await setup();
    expect(
      await t.run(
        'design',
        '--report',
        'docs/investigations/TOY-1.md',
        '--summary',
        'only the spec',
        '--tests-only',
      ),
    ).toBe(0);
    expect(t.reports.at(-1)).toMatchObject({
      kind: 'outcome',
      outcomeId: 'handoff',
      data: { reportPath: 'docs/investigations/TOY-1.md', testsOnly: true },
    });
    expect(
      await t.run('design', '--report', 'docs/investigations/TOY-1.md', '--summary', 'product code'),
    ).toBe(0);
    expect((t.reports.at(-1) as { data: Record<string, unknown> }).data.testsOnly).toBeUndefined();
    const before = t.reports.length;
    expect(await t.run('investigate', '--report', 'r.md', '--summary', 's', '--tests-only')).not.toBe(0);
    expect(t.reports).toHaveLength(before);
    expect(t.err.join('')).toContain('--tests-only is for `aom design`');
  });
});

describe('aom design --size / --path', () => {
  it('sends the size and every path in order; none when not given', async () => {
    const t = await setup();
    expect(
      await t.run(
        'design',
        '--report',
        'docs/investigations/TOY-1.md',
        '--summary',
        's',
        '--size',
        '12',
        '--path',
        'apps/b',
        '--path',
        'apps/a',
      ),
    ).toBe(0);
    expect(t.reports.at(-1)).toMatchObject({ data: { size: { estimate: 12, paths: ['apps/b', 'apps/a'] } } });
    expect(await t.run('design', '--report', 'docs/investigations/TOY-1.md', '--summary', 's')).toBe(0);
    expect((t.reports.at(-1) as { data: Record<string, unknown> }).data.size).toBeUndefined();
  });

  it('an invalid --size fails and sends nothing', async () => {
    const t = await setup();
    const before = t.reports.length;
    expect(
      await t.run('design', '--report', 'r.md', '--summary', 's', '--size', 'abc', '--path', 'apps/a'),
    ).not.toBe(0);
    expect(t.reports).toHaveLength(before);
  });

  it('investigate sends no size', async () => {
    const t = await setup();
    expect(await t.run('investigate', '--report', 'r.md', '--summary', 's')).toBe(0);
    expect((t.reports.at(-1) as { data: Record<string, unknown> }).data.size).toBeUndefined();
  });
});
