import { BUILTIN_ROLES } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { buildDevopsBoxSettings } from '../src/adapters/claude-policy.ts';
import { classifyCommand, deleteRootsFor, type GuardConfig } from '../src/devops/guard.ts';
import { policyCtx } from './policy-fixtures.ts';

/**
 * The 2026-12-18 refusal "aom devops-done refused in don't-ask mode": a DevOps box shift runs with
 * `permissions.defaultMode: 'dontAsk'` and `blockReadsOutsideWorkingDirectories`. The runtime asks about a shell line that
 * names a path outside the working directories or one it cannot resolve (`$VAR`, `~`, backticks); in dontAsk an ask is a
 * denial, so the close never reached the runner. A close line that names only files in the scratch folder has nothing to ask.
 */
const SCRATCH = '/data/agents/a1/devops/req';

/** True when the line has nothing the runtime would ask about: no expansion and no path outside the scratch folder. */
export function closeLineIsDontAskSafe(line: string, scratch: string): boolean {
  if (/[$`~]/.test(line)) return false;
  for (const m of line.matchAll(/(?:^|[\s"'=])(\/[^\s"']*)/g)) {
    const path = m[1] as string;
    if (!path.startsWith(`${scratch}/`)) return false;
  }
  return true;
}

describe('T1: the devops-done close line in a box shift (the 2026-12-18 refusal)', () => {
  const perms = BUILTIN_ROLES.find((r) => r.key === 'devops')?.permissions;
  if (!perms) throw new Error('no devops role');
  const settings = buildDevopsBoxSettings(perms as never, policyCtx({ cwd: SCRATCH, gitDirs: [] }), {
    home: '/data/agents/a1/home',
    configDir: '/data/agents/a1/claude',
    scratch: SCRATCH,
    tmp: '/data/agents/a1/tmp',
  });

  it('the box runs in dontAsk with the read block on, so a line the runtime would ask about is denied', () => {
    expect(settings.permissions.defaultMode).toBe('dontAsk');
    expect(settings.permissions.blockReadsOutsideWorkingDirectories).toBe(true);
  });

  it('an inline close with paths, $HOME, ~ or backticks is one the runtime asks about', () => {
    for (const line of [
      'aom devops-done --summary "Fixed /home/u/.cache" --command "ls /opt/x"',
      'aom devops-done --summary "cleaned $HOME/.cache"',
      'aom devops-done --summary "rm ~/x" --command "rm ~/x"',
      'aom devops-done --summary "ran `make`"',
    ])
      expect(closeLineIsDontAskSafe(line, SCRATCH), line).toBe(false);
  });

  it('the file form names only scratch files and is safe', () => {
    const line = `aom devops-done --summary-file ${SCRATCH}/devops-summary.md --commands-file ${SCRATCH}/devops-commands.txt`;
    expect(closeLineIsDontAskSafe(line, SCRATCH)).toBe(true);
  });
});

describe('T5: the read-only scan guard and the file form of devops-done', () => {
  const ROOT = '/home/u/.aom-runner';
  const scratch = `${ROOT}/agents/devops/scratch`;
  const cfg: GuardConfig = {
    sessionRef: 'shift-1',
    kind: 'shift',
    deleteRoots: deleteRootsFor(ROOT, '/tmp'),
    home: '/home/u',
    protectedBranches: [],
    approvedCommands: [],
    readOnlyScan: true,
  };
  const run = (c: string) => classifyCommand(c, cfg, scratch);
  it('lets a close through that names files in the scratch folder', () => {
    expect(
      run(`aom devops-done --summary-file ${scratch}/s.md --commands-file ${scratch}/c.txt`).decision,
    ).toBe('allowed');
  });
  it('refuses a *-file value outside the scratch folder, even a non-secret one', () => {
    expect(run('aom devops-done --summary-file /etc/hosts').decision).not.toBe('allowed');
    expect(run('aom devops-done --commands-file=/etc/hosts').decision).not.toBe('allowed');
  });
  it('refuses a *-file value that is a secret path', () => {
    expect(run('aom devops-done --summary-file ~/.ssh/id_rsa').decision).not.toBe('allowed');
  });
});
