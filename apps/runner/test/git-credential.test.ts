import { describe, expect, it } from 'vitest';
import { gitCredential } from '../src/forge/git-credential.ts';
import { fileAccessStore, recordSignIn, updateHost } from '../src/forge/github-access.ts';
import { parseCredentialRequest, privateCredentialHelper, privateGhPaths } from '../src/forge/private-gh.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

function dataDir(mode: 'created' | 'chosen' | 'all' | 'none', connected = true): string {
  const d = tmp('git-cred-');
  if (mode === 'none') return d;
  const store = fileAccessStore(d);
  recordSignIn(store, 'github.com', { login: 'sam', id: 7 }, ['sam']);
  updateHost(store, 'github.com', (h) => ({
    ...h,
    connected,
    limit: { mode, repos: mode === 'chosen' ? [{ fullName: 'acme/picked' }] : [] },
    created: [{ fullName: 'sam/made-here' }],
  }));
  return d;
}

async function ask(d: string, path: string) {
  const out: string[] = [];
  const err: string[] = [];
  const ran: { bin: string; args: string[]; env: Record<string, string>; input: string }[] = [];
  const code = await gitCredential(
    'get',
    { dataDir: d },
    {
      input: async () => `protocol=https\nhost=github.com\npath=${path}\n\n`,
      write: (s) => out.push(s),
      error: (s) => err.push(s),
      run: async (bin, args, env, input) => {
        ran.push({ bin, args, env, input });
        return { exitCode: 0, stdout: 'protocol=https\nhost=github.com\nusername=x\npassword=gho_secret\n' };
      },
    },
  );
  return { code, out: out.join(''), err: err.join(''), ran };
}

describe('guildwise-runner git-credential (the clone backstop)', () => {
  it('limit created: answers for a repository Guildwise created, through the private gh only', async () => {
    const d = dataDir('created');
    const r = await ask(d, 'sam/made-here.git');
    expect(r.code).toBe(0);
    expect(r.out).toContain('password=');
    expect(r.ran[0]?.bin).toBe(privateGhPaths(d).bin);
    expect(r.ran[0]?.args).toEqual(['auth', 'git-credential', 'get']);
    expect(r.ran[0]?.env.GH_CONFIG_DIR).toBe(privateGhPaths(d).configDir);
  });

  it.each(['created', 'chosen'] as const)(
    'limit %s: refuses a repository outside it and asks gh nothing',
    async (m) => {
      const r = await ask(dataDir(m), 'acme/secret.git');
      expect(r.code).toBe(1);
      expect(r.err).toContain('acme/secret is outside where the team may work on GitHub');
      expect(r.ran).toEqual([]);
      expect(r.out).toBe('');
    },
  );

  it('limit all: answers for any repository; after disconnect refuses with the not-connected message', async () => {
    expect((await ask(dataDir('all'), 'anyone/anything')).code).toBe(0);
    const r = await ask(dataDir('all', false), 'sam/made-here');
    expect(r.code).toBe(1);
    expect(r.err).toContain('GitHub is not connected');
  });

  it('fails closed without a path (useHttpPath off) and does nothing for store and erase', async () => {
    const r = await ask(dataDir('all'), '');
    expect(r.code).toBe(1);
    expect(r.ran).toEqual([]);
    expect(
      await gitCredential(
        'store',
        { dataDir: dataDir('all') },
        { input: async () => '', write: () => {}, error: () => {} },
      ),
    ).toBe(0);
  });

  it('the helper value runs the runner with the data dir; the request parser reads key=value lines', () => {
    const p = privateGhPaths('/d/data');
    expect(privateCredentialHelper(p, ['/usr/bin/node', '/opt/aom-runner.mjs'])).toBe(
      "!'/usr/bin/node' '/opt/aom-runner.mjs' 'git-credential' '--data-dir' '/d/data'",
    );
    expect(parseCredentialRequest('protocol=https\nhost=github.com\npath=a/b.git\n\n')).toEqual({
      protocol: 'https',
      host: 'github.com',
      path: 'a/b.git',
    });
  });
});
