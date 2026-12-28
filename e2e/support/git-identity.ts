import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { E2E_DIR } from './env.ts';

export const E2E_GIT_IDENTITY = { name: 'E2E Owner', email: 'owner@e2e.test' } as const;

/**
 * A global git config of the run's own (`<dir>/gitconfig`): the caller's own global file(s) included first, then the e2e
 * identity, so every runner, clone and spec of the run can commit on a computer without a global identity. Set as
 * GIT_CONFIG_GLOBAL for this process and everything it starts; the user's ~/.gitconfig is never written (a
 * `git config --global` during the run lands in this file).
 */
export function useRunGitConfig(dir: string = E2E_DIR): string {
  const file = join(dir, 'gitconfig');
  const caller = process.env.GIT_CONFIG_GLOBAL;
  const includes =
    caller !== undefined
      ? caller && caller !== file
        ? [caller]
        : []
      : [
          join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'git', 'config'),
          join(homedir(), '.gitconfig'),
        ];
  rmSync(file, { force: true });
  const git = (...args: string[]) =>
    execFileSync('git', ['config', '--file', file, ...args], {
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' },
    });
  for (const p of includes) git('--add', 'include.path', p);
  git('user.name', E2E_GIT_IDENTITY.name);
  git('user.email', E2E_GIT_IDENTITY.email);
  process.env.GIT_CONFIG_GLOBAL = file;
  return file;
}
