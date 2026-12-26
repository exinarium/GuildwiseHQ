import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEVOPS_GUARANTEES, type DevopsAuditEntry } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import {
  AUDIT_UNAVAILABLE_TEXT,
  appendAuditFile,
  GUARD_RULE_GUARANTEE,
  GUARD_UNAVAILABLE_TEXT,
  type GuardConfig,
  type GuardDeps,
  guardRefusalText,
  loadGuardConfigStrict,
  runGuardHook,
  runGuardShellCheck,
  shellRefusalText,
  unwrapCliShellForm,
} from '../src/devops/guard.ts';
import { tmp } from './helpers.ts';

/**
 * GWP-518: the guard shell of an opencode DevOps box decides every command with the same classifier, guard file and audit as
 * Claude Code's hook. The table runs each command through both and asserts the same decision, rule and audit entry; only the
 * shell's refusal text adds the guarantee, and only the shell fails closed.
 */

const NOW = new Date('2026-12-23T10:00:00.000Z');
const WORKTREES = '/home/u/.aom-runner/worktrees';
const GRANTED = '/home/u/work/granted';
const CWD = '/home/u/.aom-runner/agents/a/scratch';

const cfg = (over: Partial<GuardConfig> = {}): GuardConfig => ({
  sessionRef: 'shift-1',
  kind: 'shift',
  shiftKind: 'devops',
  deleteRoots: [],
  home: '/home/u',
  protectedBranches: [],
  approvedCommands: [],
  policyRoot: '/home/u/.config/aom-runner',
  cardWorktreesRoot: WORKTREES,
  access: { allowInstall: false, allowDocker: false, allowedPaths: [] },
  writeRoots: ['/tmp', CWD, GRANTED],
  pathGrant: { roots: ['/home/u/work'], boxHome: '/box/home', granted: [GRANTED] },
  ...over,
});

const deps: GuardDeps = { headBranch: () => null, originUrl: () => null };

interface Row {
  name: string;
  command: string;
  cfg?: Partial<GuardConfig>;
  decision: 'allowed' | 'refused';
  rule?: string;
  /** The guarantee the shell's refusal text must name. */
  guarantee?: keyof typeof DEVOPS_GUARANTEES;
}

const SSH = 'ssh deploy@host uptime';
const TC = '/home/u/.local/share/guildwise/toolchains';
const TOOL_WRITE = { roots: [TC], dirs: [`${TC}/devops`], pinned: [`${TC}/devops/jq/1.6`] };
const DOCKER_ON: Partial<GuardConfig> = {
  dockerSwitchOnly: true,
  access: { allowInstall: false, allowDocker: true, allowedPaths: [] },
};
const ROWS: Row[] = [
  {
    name: 'above the ceiling',
    command: SSH,
    decision: 'refused',
    rule: 'off_workstation',
    guarantee: 'approval',
  },
  {
    name: 'above the ceiling, approved',
    command: SSH,
    cfg: { approvedCommands: [SSH] },
    decision: 'allowed',
  },
  // GWP-636: a subshell, a group or a list around the command is judged like the plain command
  {
    name: 'above the ceiling in a subshell',
    command: `(${SSH})`,
    decision: 'refused',
    rule: 'off_workstation',
    guarantee: 'approval',
  },
  {
    name: 'above the ceiling in a subshell, then a write (the real-Codex proof)',
    command: `(${SSH}); echo x > /tmp/x`,
    decision: 'refused',
    rule: 'off_workstation',
    guarantee: 'approval',
  },
  {
    name: 'above the ceiling in a group',
    command: `{ ${SSH}; }`,
    decision: 'refused',
    rule: 'off_workstation',
    guarantee: 'approval',
  },
  // GWP-641: hidden forms are judged like the plain command
  {
    name: 'above the ceiling piped to a shell as text',
    command: `echo '${SSH}' | bash`,
    decision: 'refused',
    rule: 'off_workstation',
    guarantee: 'approval',
  },
  {
    name: 'above the ceiling through a variable',
    command: 'X=ssh; $X deploy@host uptime',
    decision: 'refused',
    rule: 'off_workstation',
    guarantee: 'approval',
  },
  {
    name: 'above the ceiling behind a wrapper option with a value',
    command: `timeout --signal KILL 5 ${SSH}`,
    decision: 'refused',
    rule: 'off_workstation',
    guarantee: 'approval',
  },
  {
    name: 'above the ceiling in a subshell after &&',
    command: `true && (${SSH})`,
    decision: 'refused',
    rule: 'off_workstation',
    guarantee: 'approval',
  },
  {
    name: 'above the ceiling in a timed subshell',
    command: `time (${SSH})`,
    decision: 'refused',
    rule: 'off_workstation',
    guarantee: 'approval',
  },
  {
    name: 'above the ceiling after time --',
    command: `time -- ${SSH}`,
    decision: 'refused',
    rule: 'off_workstation',
    guarantee: 'approval',
  },
  {
    name: 'above the ceiling in a timed group',
    command: `time -p { ${SSH}; }`,
    decision: 'refused',
    rule: 'off_workstation',
    guarantee: 'approval',
  },
  {
    name: 'above the ceiling in a subshell glued to a keyword',
    command: `if(${SSH}) then :; fi`,
    decision: 'refused',
    rule: 'off_workstation',
    guarantee: 'approval',
  },
  {
    name: 'above the ceiling in a function written without spaces',
    command: `f(){ ${SSH}; }; f`,
    decision: 'refused',
    rule: 'off_workstation',
    guarantee: 'approval',
  },
  {
    name: 'above the ceiling in a named coprocess',
    command: `coproc N { ${SSH}; }`,
    decision: 'refused',
    rule: 'off_workstation',
    guarantee: 'approval',
  },
  {
    name: 'above the ceiling in a subshell, approved',
    command: `(${SSH})`,
    cfg: { approvedCommands: [SSH] },
    decision: 'allowed',
  },
  {
    name: 'an unbalanced subshell',
    command: `(${SSH}`,
    decision: 'refused',
    rule: 'shell_syntax',
  },
  {
    name: 'write into a card worktree',
    command: `touch ${WORKTREES}/c1/x`,
    decision: 'refused',
    rule: 'card_worktree',
    guarantee: 'worktrees',
  },
  {
    name: 'write outside the grants',
    command: 'touch /home/u/work/other/x',
    decision: 'refused',
    guarantee: 'grants',
  },
  { name: 'write inside a grant', command: `touch ${GRANTED}/x`, decision: 'allowed' },
  // GWP-636: the redirect after a subshell or a group, or on its own, is judged like any write
  {
    name: 'write outside the grants after a subshell',
    command: '(echo x) > /home/u/work/other/x',
    decision: 'refused',
    guarantee: 'grants',
  },
  {
    name: 'write outside the grants after a group',
    command: '{ echo x; } > /home/u/work/other/x',
    decision: 'refused',
    guarantee: 'grants',
  },
  {
    name: 'a bare redirect outside the grants',
    command: '> /home/u/work/other/x',
    decision: 'refused',
    guarantee: 'grants',
  },
  { name: 'write inside a grant from a subshell', command: `(echo x > ${GRANTED}/x)`, decision: 'allowed' },
  { name: 'below the ceiling', command: 'ls -la', decision: 'allowed' },
  {
    name: 'the real bash of the box',
    command: "/run/aom-guard/bash -c 'ssh h'",
    decision: 'refused',
    guarantee: 'approval',
  },
  {
    name: 'the marker set by the command',
    command: "AOM_DEVOPS_GUARDED=1 bash -c 'ssh h'",
    decision: 'refused',
  },
  { name: 'sh -c', command: "sh -c 'ssh h'", decision: 'refused', guarantee: 'approval' },
  // GWP-565: the outer box with the tool-folder write and the Docker gatekeeper (the same config as Claude Code's)
  {
    name: 'tool write: a new version in the devops folder',
    command: `mkdir -p ${TC}/devops/jq/1.7`,
    cfg: { toolchainWrite: TOOL_WRITE },
    decision: 'allowed',
  },
  {
    name: 'tool write: a pinned version',
    command: `touch ${TC}/devops/jq/1.6/x`,
    cfg: { toolchainWrite: TOOL_WRITE },
    decision: 'refused',
    rule: 'toolchain_fixed',
    guarantee: 'grants',
  },
  {
    name: 'tool write: elsewhere in the tool folder',
    command: `touch ${TC}/node/x`,
    cfg: { toolchainWrite: TOOL_WRITE },
    decision: 'refused',
    rule: 'toolchain_fixed',
    guarantee: 'grants',
  },
  {
    name: 'docker through the gatekeeper (Docker on)',
    command: 'docker ps',
    cfg: DOCKER_ON,
    decision: 'allowed',
  },
  {
    name: 'docker without the gatekeeper (Docker off, switch only)',
    command: 'docker ps',
    cfg: { dockerSwitchOnly: true },
    decision: 'refused',
    rule: 'docker_off',
    guarantee: 'approval',
  },
  {
    name: 'docker where no gatekeeper can run',
    command: 'docker ps',
    cfg: { dockerUnavailable: 'no Docker daemon on this computer' },
    decision: 'refused',
    rule: 'docker_unavailable',
    guarantee: 'approval',
  },
  {
    name: 'docker around the gatekeeper (-H to another daemon)',
    command: 'docker -H tcp://x:2375 ps',
    cfg: DOCKER_ON,
    decision: 'refused',
  },
  {
    name: 'docker around the gatekeeper (DOCKER_HOST to another daemon)',
    command: 'DOCKER_HOST=tcp://x:2375 docker ps',
    cfg: DOCKER_ON,
    decision: 'refused',
  },
];

function recorder(ok = true) {
  const entries: DevopsAuditEntry[] = [];
  return {
    entries,
    report: async (e: DevopsAuditEntry[]) => {
      entries.push(...e);
      return ok;
    },
  };
}

async function viaHook(row: Row) {
  const r = recorder();
  const out = await runGuardHook({
    stdin: JSON.stringify({ tool_name: 'Bash', tool_input: { command: row.command }, cwd: CWD }),
    cfg: cfg(row.cfg),
    now: () => NOW,
    report: r.report,
    deps,
  });
  const reason = out.stdout
    ? (JSON.parse(out.stdout).hookSpecificOutput.permissionDecisionReason as string)
    : '';
  return { decision: out.stdout ? 'refused' : 'allowed', reason, entries: r.entries };
}

/** GWP-509: the Gemini CLI's shell tool wrapper (wrapCommandForBackgroundPIDs), around the model's command. */
const geminiWrap = (command: string, file = '/tmp/gemini-shell-aB3dE9/bgpids.tmp'): string =>
  `_bgpids_file='${file}'\n(\n  trap 'jobs -p > "$_bgpids_file"' EXIT\n${command}\n)\n__code=$?\nexit $__code`;

/** How each runtime's shell hands a command to the guard shell: opencode and Codex as is (`-c`), Gemini wrapped. */
const FORMS: Array<[string, (c: string) => string]> = [
  ['opencode', (c) => c],
  ['codex', (c) => c],
  ['gemini', (c) => geminiWrap(c)],
];

async function viaShell(row: Row, form: (c: string) => string = (c) => c) {
  const r = recorder();
  const out = await runGuardShellCheck({
    command: form(row.command),
    cfg: cfg(row.cfg),
    cwd: CWD,
    now: () => NOW,
    report: r.report,
    deps,
  });
  return { decision: out.code === 0 ? 'allowed' : 'refused', reason: out.stderr, entries: r.entries };
}

describe.each(FORMS)(
  'GWP-518/509 T-table on %s: the guard shell and the Claude Code hook decide alike',
  (_runtime, form) => {
    for (const row of ROWS) {
      it(row.name, async () => {
        const hook = await viaHook(row);
        const shell = await viaShell(row, form);
        expect(hook.decision).toBe(row.decision);
        expect(shell.decision).toBe(row.decision);
        // the same audit record, field for field
        expect(shell.entries).toEqual(hook.entries);
        expect(hook.entries).toHaveLength(1);
        expect(hook.entries[0]?.decision).toBe(row.decision);
        if (row.rule) expect(hook.entries[0]?.rule).toBe(row.rule);
        if (row.decision === 'refused') {
          const rule = hook.entries[0]?.rule as string;
          // the hook's text is unchanged; the shell's names the guarantee after the rule
          expect(hook.reason).toMatch(new RegExp(`^Refused by the DevOps guard \\(${rule}\\): `));
          if (row.guarantee) {
            expect(GUARD_RULE_GUARANTEE[rule]).toBe(row.guarantee);
            expect(shell.reason).toContain(`(${rule}, ${DEVOPS_GUARANTEES[row.guarantee]}): `);
          }
          expect(shell.reason.replace(/, [a-z ]+\): /, '): ')).toBe(hook.reason);
        } else {
          expect(shell.reason).toBe('');
        }
      });
    }

    it('an empty command runs with no audit, as with the hook', async () => {
      const r = recorder();
      expect(await runGuardShellCheck({ command: '  ', cfg: cfg(), cwd: CWD, report: r.report })).toEqual({
        code: 0,
        stderr: '',
      });
      expect(r.entries).toEqual([]);
    });
  },
);

describe("GWP-509: the Gemini CLI's shell wrapper", () => {
  it('only the exact form is unwrapped, giving the inner command and the file the wrapper writes', () => {
    expect(unwrapCliShellForm(geminiWrap('ls -la'))).toEqual({
      command: 'ls -la',
      extraWrite: '/tmp/gemini-shell-aB3dE9/bgpids.tmp',
    });
    expect(unwrapCliShellForm(geminiWrap('echo a\necho b'))?.command).toBe('echo a\necho b');
    expect(unwrapCliShellForm('ls -la')).toBeNull();
    // near misses: another trap, another file name, text after the exit, an empty body
    expect(unwrapCliShellForm(geminiWrap('ls').replace('jobs -p', 'jobs -l'))).toBeNull();
    expect(unwrapCliShellForm(geminiWrap('ls', '/tmp/gemini-shell-aB3dE9/other.tmp'))).toBeNull();
    expect(unwrapCliShellForm(`${geminiWrap('ls')}\nssh h`)).toBeNull();
    expect(unwrapCliShellForm(geminiWrap('  '))).toBeNull();
  });

  it('a wrapped command audits the inner command, and an approved command matches when wrapped', async () => {
    const shell = await viaShell(
      { name: 'x', command: SSH, cfg: { approvedCommands: [SSH] }, decision: 'allowed' },
      (c) => geminiWrap(c),
    );
    expect(shell.decision).toBe('allowed');
    expect(shell.entries).toHaveLength(1);
    expect(shell.entries[0]?.command).toBe(SSH);
  });

  it('a wrapper whose file points into a card worktree is refused, naming the worktree protection', async () => {
    const r = recorder();
    const out = await runGuardShellCheck({
      command: geminiWrap('ls', `${WORKTREES}/c1/gemini-shell-aB3dE9/bgpids.tmp`),
      cfg: cfg(),
      cwd: CWD,
      now: () => NOW,
      report: r.report,
      deps,
    });
    expect(out.code).toBe(2);
    expect(out.stderr).toContain(`(card_worktree, ${DEVOPS_GUARANTEES.worktrees}): `);
    expect(r.entries).toHaveLength(1);
    expect(r.entries[0]?.decision).toBe('refused');
  });

  it('a near-miss wrapper is judged as a whole: every part is judged and the whole string is audited', async () => {
    const near = geminiWrap(SSH).replace('jobs -p', 'jobs -l');
    const r = recorder();
    const out = await runGuardShellCheck({
      command: near,
      cfg: cfg(),
      cwd: CWD,
      now: () => NOW,
      report: r.report,
      deps,
    });
    expect(out.code).toBe(2);
    expect(r.entries[0]?.command).toBe(near);
  });
});

describe('GWP-636: a refused command in a subshell', () => {
  it('is not run and is audited with the redacted original line and the rule', async () => {
    const line = '(psql --password=hunter2 -c "DROP DATABASE app")';
    const r = recorder();
    const out = await runGuardShellCheck({
      command: line,
      cfg: cfg(),
      cwd: CWD,
      now: () => NOW,
      report: r.report,
      deps,
    });
    expect(out.code).toBe(2);
    expect(out.stderr).toMatch(/^Refused by the DevOps guard \(drop_database\): /);
    expect(r.entries).toHaveLength(1);
    expect(r.entries[0]).toMatchObject({ decision: 'refused', rule: 'drop_database' });
    expect(r.entries[0]?.command).toContain('(psql');
    expect(r.entries[0]?.command).not.toContain('hunter2');
  });

  it('an unreadable line is refused with a readable text and audited', async () => {
    const r = recorder();
    const out = await runGuardShellCheck({
      command: 'echo $(ssh h',
      cfg: cfg(),
      cwd: CWD,
      now: () => NOW,
      report: r.report,
      deps,
    });
    expect(out.code).toBe(2);
    expect(out.stderr).toMatch(
      /^Refused by the DevOps guard \(shell_syntax\): .*cannot read this command line/,
    );
    expect(r.entries).toMatchObject([{ decision: 'refused', rule: 'shell_syntax', command: 'echo $(ssh h' }]);
  });
});

describe('GWP-518: refusal texts', () => {
  it('the hook text is unchanged and the shell names the three guarantees', () => {
    const v = { decision: 'refused' as const, rule: 'card_worktree', reason: 'no.' };
    expect(guardRefusalText(v)).toBe('Refused by the DevOps guard (card_worktree): no.');
    expect(shellRefusalText(v)).toBe('Refused by the DevOps guard (card_worktree, worktree protection): no.');
    expect(shellRefusalText({ ...v, rule: 'paths' })).toContain('grant folders');
    expect(shellRefusalText({ ...v, rule: 'off_workstation' })).toContain('approval ceiling');
    // GWP-565: a write in the tool folder outside the granted devops folder names the grants
    expect(shellRefusalText({ ...v, rule: 'toolchain_fixed' })).toContain('grant folders');
    // a rule that protects something else keeps the hook's text
    expect(shellRefusalText({ ...v, rule: 'delete_outside' })).toBe(
      guardRefusalText({ ...v, rule: 'delete_outside' }),
    );
  });

  it('every rule in the guarantee table is a rule of the guard (a renamed rule fails here)', () => {
    const src = readFileSync(join(import.meta.dirname, '../src/devops/guard.ts'), 'utf8');
    for (const rule of Object.keys(GUARD_RULE_GUARANTEE)) {
      const uses = src.split(`'${rule}'`).length - 1;
      // the table's keys are bare words: a quoted use is where the guard gives the rule
      expect(uses, rule).toBeGreaterThanOrEqual(1);
    }
  });
});

describe('GWP-518 T-fail-closed: the guard shell refuses what it cannot judge or record', () => {
  it('a missing or bad guard file refuses (guard_unavailable), and the try is reported', async () => {
    const dir = tmp('gs-cfg-');
    const bad = join(dir, 'bad.json');
    writeFileSync(bad, '{not json');
    const partial = join(dir, 'partial.json');
    writeFileSync(partial, JSON.stringify({ kind: 'shift' }));
    expect(loadGuardConfigStrict(undefined)).toBeNull();
    expect(loadGuardConfigStrict(join(dir, 'missing.json'))).toBeNull();
    expect(loadGuardConfigStrict(bad)).toBeNull();
    expect(loadGuardConfigStrict(partial)).toBeNull();
    const good = join(dir, 'good.json');
    writeFileSync(good, JSON.stringify(cfg()));
    expect(loadGuardConfigStrict(good)?.cardWorktreesRoot).toBe(WORKTREES);

    const r = recorder();
    const out = await runGuardShellCheck({
      command: 'ls',
      cfg: null,
      cwd: CWD,
      now: () => NOW,
      report: r.report,
    });
    expect(out).toEqual({ code: 2, stderr: GUARD_UNAVAILABLE_TEXT });
    for (const g of Object.values(DEVOPS_GUARANTEES)) expect(out.stderr).toContain(g);
    expect(r.entries).toMatchObject([
      { sessionRef: 'unknown', decision: 'refused', rule: 'guard_unavailable' },
    ]);
  });

  it('an allowed command the runner did not take and no audit file recorded is refused; the hook still runs it', async () => {
    const dir = tmp('gs-audit-');
    const ro = join(dir, 'ro');
    mkdirSync(ro);
    chmodSync(ro, 0o500);
    for (const auditFile of [undefined, join(ro, 'sub', 'audit.jsonl')]) {
      const c = cfg(auditFile ? { auditFile } : {});
      const shell = await runGuardShellCheck({
        command: 'ls',
        cfg: c,
        cwd: CWD,
        report: recorder(false).report,
      });
      expect(shell).toEqual({ code: 2, stderr: AUDIT_UNAVAILABLE_TEXT });
      const hook = await runGuardHook({
        stdin: JSON.stringify({ tool_input: { command: 'ls' }, cwd: CWD }),
        cfg: c,
        report: recorder(false).report,
      });
      expect(hook).toEqual({ stdout: '', code: 0 });
    }
    // a throwing report is the same as a refused one
    const thrown = await runGuardShellCheck({
      command: 'ls',
      cfg: cfg(),
      cwd: CWD,
      report: async () => {
        throw new Error('down');
      },
    });
    expect(thrown.code).toBe(2);
  });

  it('the audit file takes the entry when the runner cannot: the command runs', async () => {
    const auditFile = join(tmp('gs-file-'), 'logs', 'audit.jsonl');
    const out = await runGuardShellCheck({
      command: 'ls',
      cfg: cfg({ auditFile }),
      cwd: CWD,
      now: () => NOW,
      report: recorder(false).report,
    });
    expect(out.code).toBe(0);
    expect(JSON.parse(readFileSync(auditFile, 'utf8'))).toMatchObject({
      rule: 'ok',
      decision: 'allowed',
      command: 'ls',
    });
  });

  it('a classifier error refuses in the shell (guard_error) and still escapes the hook, as before', async () => {
    const boom: GuardDeps = {
      headBranch: () => {
        throw new Error('boom');
      },
    };
    const command = `git -C ${WORKTREES}/c1 status`;
    const r = recorder();
    const shell = await runGuardShellCheck({
      command,
      cfg: cfg(),
      cwd: CWD,
      now: () => NOW,
      report: r.report,
      deps: boom,
    });
    expect(shell.code).toBe(2);
    expect(shell.stderr).toContain('(guard_error)');
    expect(r.entries).toMatchObject([{ decision: 'refused', rule: 'guard_error' }]);
    await expect(
      runGuardHook({
        stdin: JSON.stringify({ tool_input: { command }, cwd: CWD }),
        cfg: cfg(),
        report: recorder().report,
        deps: boom,
      }),
    ).rejects.toThrow('boom');
  });

  it('appendAuditFile says whether it wrote', () => {
    const dir = tmp('gs-append-');
    const entry = {
      at: NOW.toISOString(),
      sessionRef: 's',
      kind: 'shift',
      decision: 'allowed',
      rule: 'ok',
      command: 'ls',
    };
    expect(appendAuditFile(join(dir, 'a.jsonl'), entry as DevopsAuditEntry)).toBe(true);
    const ro = join(dir, 'ro');
    mkdirSync(ro);
    chmodSync(ro, 0o500);
    expect(appendAuditFile(join(ro, 'x', 'a.jsonl'), entry as DevopsAuditEntry)).toBe(false);
  });
});
