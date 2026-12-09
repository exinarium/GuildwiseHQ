import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { normalizeRemoteUrl } from '../../packages/shared/src/ids.ts';
import { q } from './db.ts';
import { paths } from './env.ts';
import { runnerPolicyDir, writeOwnerPolicy } from './runner.ts';

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Vault Editor',
  GIT_AUTHOR_EMAIL: 'editor@e2e.test',
  GIT_COMMITTER_NAME: 'Vault Editor',
  GIT_COMMITTER_EMAIL: 'editor@e2e.test',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
};

export const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', env: ENV, stdio: ['ignore', 'pipe', 'pipe'] });

export interface VaultFixture {
  /** Bare origin: the vault URL registered on the site (a local path, never a real remote). */
  origin: string;
  /** Another machine's clone: edits made here reach the runner through sync. */
  other: string;
}

/** Bare origin seeded with `files` plus a second clone; everything under `<E2E_DIR>/vaults/<name>`. */
export function makeVault(name: string, files: Record<string, string>): VaultFixture {
  const root = join(paths.vaults, name);
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  const origin = join(root, 'origin.git');
  const other = join(root, 'other');
  git(root, 'init', '--bare', '-b', 'main', origin);
  git(root, 'clone', origin, other);
  git(other, 'checkout', '-b', 'main');
  for (const [path, content] of Object.entries(files)) writeVaultFile(other, path, content);
  git(other, 'add', '-A');
  git(other, 'commit', '-m', 'seed');
  git(other, 'push', '-u', 'origin', 'main');
  return { origin, other };
}

export function writeVaultFile(dir: string, path: string, content: string): void {
  const file = join(dir, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

/** Commits and pushes an edit from the other machine (pulls first: the runner may have pushed meanwhile). */
export function pushFromOther(v: VaultFixture, path: string, content: string, msg = `edit ${path}`): void {
  git(v.other, 'pull', '--rebase', 'origin', 'main');
  writeVaultFile(v.other, path, content);
  git(v.other, 'add', '-A');
  git(v.other, 'commit', '-m', msg);
  git(v.other, 'push', 'origin', 'main');
}

export const originFile = (v: VaultFixture, path: string): string => git(v.origin, 'show', `main:${path}`);
export const originHas = (v: VaultFixture, path: string): boolean => {
  try {
    git(v.origin, 'cat-file', '-e', `main:${path}`);
    return true;
  } catch {
    return false;
  }
};
export const originLog = (v: VaultFixture): string[] =>
  git(v.origin, 'log', '--format=%an|%s', 'main').split('\n').filter(Boolean);

/** id and remote_url of the registered vaults with these remotes (throws when one is missing). */
export async function registeredVaults(remotes: string[]): Promise<Array<{ id: string; remoteUrl: string }>> {
  const rows = await q<{ id: string; remote_url: string }>(
    'SELECT id, remote_url FROM vaults WHERE remote_url = ANY($1)',
    [remotes],
  );
  for (const r of remotes)
    if (!rows.some((x) => x.remote_url === r)) throw new Error(`no vault registered for ${r}`);
  return rows.map((r) => ({ id: r.id, remoteUrl: r.remote_url }));
}

/**
 * The owner's local yes for these git vaults on the runner of `home`, written into its own policy folder before its FIRST
 * start (it adopts and seals the file then). Only the vault pairs: no setupDone, so every other gate keeps its default.
 * Never from an agent session (writeOwnerPolicy refuses); refuses once that runner has started (the settings are sealed).
 */
export function approveVaultsBeforeStart(
  home: string,
  vaults: Array<{ id: string; remoteUrl: string }>,
): void {
  const dir = runnerPolicyDir(home);
  if (existsSync(join(dir, 'policy.key')) || existsSync(join(home, 'keys', 'policy-sealed')))
    throw new Error(`the runner of ${home} has started already: approve its vaults before its first start`);
  writeOwnerPolicy(dir, {
    version: 1,
    vaultRemotes: vaults.map((v) => ({ vaultId: v.id, remote: normalizeRemoteUrl(v.remoteUrl) })),
  });
}
