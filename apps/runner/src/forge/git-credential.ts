import { hostname } from 'node:os';
import { execa } from 'execa';
import { fileAccessStore } from './github-access.ts';
import { parseCredentialRequest, privateGhEnv, privateGhPaths } from './private-gh.ts';
import { checkGitHubRepo } from './repo-limit.ts';

/**
 * git's credential helper for a GitHub host signed in with the runner's own gh: the repository is checked against the
 * limit kept on this computer first (no network), then the private gh answers. Refused or unreadable: exit 1 and git
 * gets no credential. `store` and `erase` do nothing.
 */
export async function gitCredential(
  op: string,
  opts: { dataDir: string },
  io: {
    input: () => Promise<string>;
    write: (s: string) => void;
    error: (s: string) => void;
    run?: (
      bin: string,
      args: string[],
      env: Record<string, string>,
      input: string,
    ) => Promise<{ exitCode: number; stdout: string }>;
  },
): Promise<number> {
  if (op !== 'get') return 0;
  const req = parseCredentialRequest(await io.input());
  const host = (req.host ?? '').toLowerCase();
  const path = (req.path ?? '').replace(/^\/+/, '');
  if (!host) return 1;
  const v = checkGitHubRepo(
    fileAccessStore(opts.dataDir).read(),
    'fetch',
    path ? { host, fullName: path.replace(/\.git$/i, '') } : `https://${host}/`,
    { computer: hostname() },
  );
  if (!v.ok) {
    io.error(`${v.message}\n`);
    return 1;
  }
  const p = privateGhPaths(opts.dataDir);
  const run =
    io.run ??
    (async (bin: string, args: string[], env: Record<string, string>, input: string) => {
      const r = await execa(bin, args, { reject: false, input, env, extendEnv: false, timeout: 30_000 });
      return { exitCode: r.exitCode ?? 1, stdout: String(r.stdout ?? '') };
    });
  const body = `${Object.entries(req)
    .map(([k, val]) => `${k}=${val}`)
    .join('\n')}\n\n`;
  const r = await run(p.bin, ['auth', 'git-credential', 'get'], privateGhEnv(p.configDir), body);
  if (r.exitCode !== 0) return r.exitCode || 1;
  io.write(r.stdout.endsWith('\n') ? r.stdout : `${r.stdout}\n`);
  return 0;
}
