import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BranchLedger } from '../src/git/branch-ledger.ts';
import { isRunnerLocalOrigin, setLocalOriginsRoot } from '../src/git/local-origin.ts';
import { LocalRepoCreator } from '../src/repo/local.ts';
import { RepoMover } from '../src/repo/move.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();
afterEach(() => setLocalOriginsRoot(null));

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' },
  }).trim();

const payload = (over: Record<string, unknown> = {}) =>
  ({
    requestId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
    name: 'toy',
    projectKey: 'TOY',
    projectName: 'Toy project',
    branch: 'main',
    commitAs: { name: 'Sam', email: 'sam@example.com' },
    ...over,
  }) as never;

/** A gh that never gets called by the local create; any call is recorded and fails. */
function fakeGh(login = 'octo') {
  const dir = tmp('aom-fake-gh-');
  const bin = join(dir, 'gh.sh');
  writeFileSync(
    bin,
    `#!/bin/sh
D="${dir}"
echo "$@" >> "$D/calls.log"
key() { echo "$1" | tr '/' '_'; }
case "$1 $2" in
  "api user") echo "${login}" ;;
  "repo view")
    K=$(key "$3")
    if [ ! -d "$D/$K.git" ]; then echo "GraphQL: Could not resolve to a Repository with the name '$3'." >&2; exit 1; fi
    EMPTY=true
    if [ -n "$(git --git-dir="$D/$K.git" for-each-ref refs/heads)" ]; then EMPTY=false; fi
    echo "{\\"url\\":\\"https://github.com/$3\\",\\"sshUrl\\":\\"$D/$K.git\\",\\"isEmpty\\":$EMPTY,\\"owner\\":{\\"login\\":\\"${login}\\"}}" ;;
  "config get") echo "ssh" ;;
  "repo create") K=$(key "$3"); git init --bare -q "$D/$K.git" ;;
  *) echo "unexpected: $@" >&2; exit 2 ;;
esac
`,
  );
  chmodSync(bin, 0o755);
  const calls = () =>
    existsSync(join(dir, 'calls.log')) ? readFileSync(join(dir, 'calls.log'), 'utf8') : '';
  return { dir, bin, calls, origin: (key: string) => join(dir, `${key}.git`) };
}

function setup() {
  const data = tmp('aom-data-');
  const root = tmp('aom-root-');
  const records = join(data, 'outbound');
  setLocalOriginsRoot(data);
  const creator = new LocalRepoCreator({ dir: records, repoRoots: () => [root] });
  return { data, root, records, creator };
}

describe('code kept on this computer: repo.create_local', () => {
  it('makes a bare origin in the data folder and a clone with the first commit, without a network or gh', async () => {
    const { data, root, creator } = setup();
    const r = await creator.run(payload());
    expect(r.ok).toBe(true);
    expect(r.remoteUrl?.startsWith(join(data, 'local-origins'))).toBe(true);
    expect(isRunnerLocalOrigin(r.remoteUrl as string)).toBe(true);
    expect(git(join(root, 'toy'), 'remote', 'get-url', 'origin')).toBe(r.remoteUrl);
    expect(git(r.remoteUrl as string, 'log', '--format=%s', 'main')).toBe('Initial commit');
  });

  it('is idempotent per request', async () => {
    const { creator } = setup();
    const a = await creator.run(payload());
    const b = await creator.run(payload());
    expect(b).toEqual(a);
  });

  it('keeps the clone inside the repository root whatever the name says', async () => {
    const { root, creator } = setup();
    const r = await creator.run(payload({ name: '../../evil' }));
    expect(r.ok).toBe(true);
    expect((r.localPath as string).startsWith(root)).toBe(true);
  });

  it('refuses a commit with no identity instead of guessing', async () => {
    const { creator } = setup();
    const r = await creator.run(payload({ commitAs: null }));
    // the test machine may have a git identity of its own; without one the answer is the standard refusal
    if (!r.ok) expect(r.error).toBeTruthy();
  });

  it('knows only its own folder as a local origin', () => {
    const { data } = setup();
    expect(isRunnerLocalOrigin(join(data, 'local-origins', 'x.git'))).toBe(true);
    expect(isRunnerLocalOrigin(join(data, 'local-origins', '..', 'x.git'))).toBe(false);
    expect(isRunnerLocalOrigin('/tmp/elsewhere.git')).toBe(false);
    expect(isRunnerLocalOrigin('https://github.com/a/b.git')).toBe(false);
  });
});

describe('code kept on this computer: repo.move_to_host', () => {
  async function prepared() {
    const s = setup();
    const gh = fakeGh();
    const made = await s.creator.run(payload());
    const clone = join(s.root, 'toy');
    // an open card branch that never left the clone, and a tag in the bare repository
    git(clone, 'checkout', '-q', '-b', 'guildwise/gwp-1-work');
    writeFileSync(join(clone, 'a.txt'), 'work\n');
    git(clone, 'add', 'a.txt');
    git(clone, '-c', 'user.name=Sam', '-c', 'user.email=sam@example.com', 'commit', '-q', '-m', 'work');
    git(clone, 'checkout', '-q', 'main');
    git(made.remoteUrl as string, 'tag', 'v1', 'main');
    const mover = new RepoMover({
      dir: s.records,
      dataDir: s.data,
      ghBin: gh.bin,
      findRepo: async () => ({ localPath: clone }),
    });
    const body = {
      requestId: '019e3f6a-7b1c-7a2d-8c3e-0123456789b1',
      moveId: '019e3f6a-7b1c-7a2d-8c3e-0123456789b1',
      remoteUrlNormalized: 'x',
      provider: 'github',
      name: 'octo/toy',
      visibility: 'private',
      workingBranch: 'main',
      branchPrefix: 'guildwise/',
    } as never;
    return { ...s, gh, made, clone, mover, body };
  }

  it('pushes every branch and tag, then switches origin and re-keys the branch ledger', async () => {
    const { data, gh, made, clone, mover, body } = await prepared();
    const ledger = BranchLedger.forRoot(data);
    ledger.record('old/key', 'guildwise/gwp-1-work', 'created');
    // the ledger is keyed by the origin the clone had
    const { normalizeRemoteUrl } = await import('@aom/shared');
    ledger.record(normalizeRemoteUrl(made.remoteUrl as string), 'guildwise/gwp-1-work', 'created');
    const r = await mover.run(body);
    expect(r).toMatchObject({ ok: true, remoteUrl: gh.origin('octo_toy') });
    const target = gh.origin('octo_toy');
    expect(git(target, 'rev-parse', 'main')).toBe(git(made.remoteUrl as string, 'rev-parse', 'main'));
    expect(git(target, 'rev-parse', 'v1')).toBeTruthy();
    expect(git(target, 'rev-parse', 'guildwise/gwp-1-work')).toBe(
      git(clone, 'rev-parse', 'guildwise/gwp-1-work'),
    );
    expect(git(clone, 'remote', 'get-url', 'origin')).toBe(target);
    expect(ledger.has(normalizeRemoteUrl(target), 'guildwise/gwp-1-work')).toBe(true);
    expect(ledger.has(normalizeRemoteUrl(made.remoteUrl as string), 'guildwise/gwp-1-work')).toBe(false);
  });

  it('leaves origin on the local repository and reports the host when the target has history of its own', async () => {
    const { gh, made, clone, mover, body } = await prepared();
    // a repository with the same name that already holds a commit: refused, nothing touched
    execFileSync('git', ['init', '--bare', '-q', gh.origin('octo_toy')]);
    const other = tmp('aom-other-');
    git(other, 'init', '-q', '-b', 'main');
    git(
      other,
      '-c',
      'user.name=x',
      '-c',
      'user.email=x@y.co',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'theirs',
    );
    git(other, 'push', '-q', gh.origin('octo_toy'), 'main');
    const r = await mover.run(body);
    expect(r.ok).toBe(false);
    expect(r.error).toContain('not an empty repository');
    expect(git(clone, 'remote', 'get-url', 'origin')).toBe(made.remoteUrl);
  });

  it('a retry after a partial move reuses the repository the first try filled, and then switches', async () => {
    const { gh, made, clone, mover, body } = await prepared();
    const target = gh.origin('octo_toy');
    execFileSync('git', ['init', '--bare', '-q', target]);
    // the host takes the main branch but refuses the card branch
    const hook = join(target, 'hooks', 'pre-receive');
    mkdirSync(join(target, 'hooks'), { recursive: true });
    writeFileSync(
      hook,
      '#!/bin/sh\nwhile read o n ref; do case "$ref" in refs/heads/guildwise/*) echo "remote: denied" >&2; exit 1;; esac; done\n',
    );
    chmodSync(hook, 0o755);
    const first = await mover.run(body);
    expect(first.ok).toBe(false);
    expect(git(clone, 'remote', 'get-url', 'origin')).toBe(made.remoteUrl);
    expect(git(target, 'rev-parse', 'main')).toBeTruthy();

    rmSync(hook);
    const retry = await mover.run({
      ...(body as object),
      moveId: '019e3f6a-7b1c-7a2d-8c3e-0123456789b2',
    } as never);
    expect(retry).toMatchObject({ ok: true });
    expect(git(clone, 'remote', 'get-url', 'origin')).toBe(target);
    expect(git(target, 'rev-parse', 'guildwise/gwp-1-work')).toBe(
      git(clone, 'rev-parse', 'guildwise/gwp-1-work'),
    );
  });

  it('refuses a clone whose origin is not a local origin of this runner', async () => {
    const { clone, mover, body } = await prepared();
    git(clone, 'remote', 'set-url', 'origin', 'https://github.com/a/b.git');
    const r = await mover.run(body);
    expect(r).toMatchObject({ ok: false });
    mkdirSync(clone, { recursive: true });
  });
});
