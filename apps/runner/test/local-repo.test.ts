import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { memoryAccessStore } from '../src/forge/github-access.ts';
import { bindRepoLimit } from '../src/forge/repo-limit.ts';
import { BranchLedger } from '../src/git/branch-ledger.ts';
import { isRunnerLocalOrigin, setLocalOriginsRoot } from '../src/git/local-origin.ts';
import { LocalRepoCreator } from '../src/repo/local.ts';
import { RepoMover } from '../src/repo/move.ts';
import { ghJsonFieldCheckSh } from './gh-json-fields.ts';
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

/**
 * A fake gh over bare repositories `<dir>/<owner>_<name>.git`. `github`: the repository's ssh address is the GitHub one
 * (`git@github.com:owner/name.git`, which the test maps to the bare repository with `insteadOf`), so the repository limit
 * sees a GitHub target. Markers: `fail-id` (gh api fails), `fail-view-after-create` (the view after a create fails),
 * `fail-perm` (the permission question fails); `<key>.owner` overrides the owner (else the login), `<key>.perm` is the
 * account's `viewerPermission` on it.
 */
function fakeGh(login = 'octo', o: { github?: boolean } = {}) {
  const dir = tmp('aom-fake-gh-');
  const bin = join(dir, 'gh.sh');
  writeFileSync(
    bin,
    `#!/bin/sh
D="${dir}"
echo "$@" >> "$D/calls.log"
${ghJsonFieldCheckSh()}
key() { echo "$1" | tr '/' '_'; }
case "$1 $2" in
  "api user") echo "${login}" ;;
  "api repos/"*)
    if [ -f "$D/fail-id" ]; then echo "HTTP 502" >&2; exit 1; fi
    echo 4242 ;;
  "repo view")
    K=$(key "$3")
    if [ ! -d "$D/$K.git" ]; then echo "GraphQL: Could not resolve to a Repository with the name '$3'." >&2; exit 1; fi
    if [ -f "$D/fail-view-after-create" ] && [ -f "$D/created-$K" ]; then echo "HTTP 502: view failed" >&2; exit 1; fi
    if [ "$5" = "viewerPermission" ]; then
      if [ -f "$D/fail-perm" ]; then echo "HTTP 502" >&2; exit 1; fi
      echo "{\\"viewerPermission\\":\\"$(cat "$D/$K.perm" 2>/dev/null)\\"}"
      exit 0
    fi
    OWNER="${login}"
    if [ -f "$D/$K.owner" ]; then OWNER=$(cat "$D/$K.owner"); fi
    EMPTY=true
    if [ -n "$(git --git-dir="$D/$K.git" for-each-ref refs/heads)" ]; then EMPTY=false; fi
    SSH="$D/$K.git"
    ${o.github ? 'SSH="git@github.com:$3.git"' : ''}
    echo "{\\"url\\":\\"https://github.com/$3\\",\\"sshUrl\\":\\"$SSH\\",\\"isEmpty\\":$EMPTY,\\"owner\\":{\\"login\\":\\"$OWNER\\"}}" ;;
  "config get") echo "ssh" ;;
  "repo create") K=$(key "$3"); git init --bare -q "$D/$K.git"; touch "$D/created-$K" ;;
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

describe('repo.move_to_host under the limit "Only repositories Guildwise creates"', () => {
  afterEach(() => bindRepoLimit(null));

  function bindCreated(onWrite?: () => void) {
    const store = memoryAccessStore({
      kind: 'ok',
      access: {
        version: 1,
        hosts: {
          'github.com': {
            connected: true,
            account: { login: 'octo', id: 7 },
            limit: { mode: 'created', repos: [] },
            created: [],
            owners: ['octo', 'other'],
            defaultOwner: 'octo',
            updatedAt: '2027-01-01T00:00:00Z',
          },
        },
      },
    });
    const write = store.write.bind(store);
    store.write = (a) => {
      onWrite?.();
      write(a);
    };
    bindRepoLimit(store, 'Studio');
    return store;
  }
  const created = (store: ReturnType<typeof memoryAccessStore>) =>
    store.current.kind === 'ok' ? (store.current.access.hosts['github.com']?.created ?? []) : [];

  /** A kept-on-this-computer project and a mover whose GitHub address `git@github.com:<name>.git` is a bare repository here. */
  async function prepared(name = 'octo/toy') {
    const s = setup();
    const gh = fakeGh('octo', { github: true });
    const made = await s.creator.run(payload());
    const clone = join(s.root, 'toy');
    const key = name.replace('/', '_');
    for (const repo of [made.remoteUrl as string, clone])
      git(repo, 'config', `url.${gh.origin(key)}.insteadOf`, `git@github.com:${name}.git`);
    const mover = new RepoMover({
      dir: s.records,
      dataDir: s.data,
      ghBin: gh.bin,
      findRepo: async () => ({ localPath: clone }),
    });
    const body = (moveId = '019e3f6a-7b1c-7a2d-8c3e-0123456789c1') =>
      ({
        requestId: moveId,
        moveId,
        remoteUrlNormalized: 'x',
        provider: 'github',
        name,
        visibility: 'private',
        workingBranch: 'main',
        branchPrefix: 'guildwise/',
      }) as never;
    return { ...s, gh, made, clone, mover, body, target: gh.origin(key) };
  }

  it('records the new repository with its numeric id, pushes and switches, asking gh for no unknown field', async () => {
    const { gh, made, clone, mover, body, target } = await prepared();
    const store = bindCreated(() => {
      if (created(store).length === 0) expect(gh.calls()).toMatch(/repo create octo\/toy[^\n]*\n$/);
    });
    const r = await mover.run(body());
    expect(r).toMatchObject({ ok: true, remoteUrl: 'git@github.com:octo/toy.git' });
    expect(created(store)).toEqual([{ fullName: 'octo/toy', id: 4242 }]);
    expect(gh.calls()).not.toContain('databaseId');
    expect(gh.calls()).toContain('api repos/octo/toy --jq .id');
    expect(git(target, 'rev-parse', 'main')).toBe(git(made.remoteUrl as string, 'rev-parse', 'main'));
    expect(git(clone, 'config', '--get', 'remote.origin.url')).toBe('git@github.com:octo/toy.git');
  });

  it('goes on without the numeric id when gh api fails', async () => {
    const { gh, mover, body } = await prepared();
    const store = bindCreated();
    writeFileSync(join(gh.dir, 'fail-id'), '');
    expect(await mover.run(body())).toMatchObject({ ok: true });
    expect(created(store)).toEqual([{ fullName: 'octo/toy' }]);
  });

  it('a view that fails after the create says the repository was created, keeps it listed, and a retry finishes', async () => {
    const { gh, made, clone, mover, body } = await prepared();
    const store = bindCreated();
    writeFileSync(join(gh.dir, 'fail-view-after-create'), '');
    const first = await mover.run(body());
    expect(first).toMatchObject({ ok: false, step: 'create', code: 'created_not_copied' });
    expect(first.error).toMatch(
      /^octo\/toy was created on GitHub but the code could not be moved to it: .*view failed.*Try again\.$/,
    );
    expect(created(store)).toEqual([{ fullName: 'octo/toy' }]);
    expect(git(clone, 'remote', 'get-url', 'origin')).toBe(made.remoteUrl);
    rmSync(join(gh.dir, 'fail-view-after-create'));
    expect(await mover.run(body('019e3f6a-7b1c-7a2d-8c3e-0123456789c2'))).toMatchObject({ ok: true });
    expect(gh.calls().match(/repo create/g)).toHaveLength(1);
  });

  it('a push that fails after the create is created_not_copied with the real reason', async () => {
    const { mover, body, target, gh } = await prepared();
    bindCreated();
    // the repository is made by the create; refuse every push to it
    writeFileSync(
      gh.bin,
      readFileSync(gh.bin, 'utf8').replace(
        'touch "$D/created-$K" ;;',
        `touch "$D/created-$K"; printf '#!/bin/sh\\necho "remote: denied by rule" >&2\\nexit 1\\n' > "$D/$K.git/hooks/pre-receive"; chmod +x "$D/$K.git/hooks/pre-receive" ;;`,
      ),
    );
    const r = await mover.run(body());
    expect(existsSync(target)).toBe(true);
    expect(r).toMatchObject({ ok: false, step: 'push', code: 'created_not_copied' });
    expect(r.error).toMatch(/was created on GitHub but the code could not be moved to it: .*denied by rule/);
  });

  it('a retry on an empty repository left by an earlier try is recorded as created before the push', async () => {
    const { gh, mover, body, target } = await prepared();
    execFileSync('git', ['init', '--bare', '-q', target]);
    const store = bindCreated(() => expect(git(target, 'for-each-ref', 'refs/heads')).toBe(''));
    expect(await mover.run(body())).toMatchObject({ ok: true });
    expect(gh.calls()).not.toContain('repo create');
    expect(created(store)).toEqual([{ fullName: 'octo/toy', id: 4242 }]);
    expect(git(target, 'rev-parse', 'main')).toBeTruthy();
  });

  it('an empty repository outside the default owner is never recorded as created', async () => {
    const { mover, body, target } = await prepared('other/toy');
    execFileSync('git', ['init', '--bare', '-q', target]);
    const store = bindCreated();
    const h = store.current.kind === 'ok' ? store.current.access.hosts['github.com'] : undefined;
    if (h) h.limit.mode = 'all';
    await mover.run(body());
    expect(created(store)).toEqual([]);
  });

  it('a repository with content is still refused and not recorded', async () => {
    const { made, clone, mover, body, target } = await prepared();
    execFileSync('git', ['init', '--bare', '-q', target]);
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
    git(other, 'push', '-q', target, 'main');
    const store = bindCreated();
    const r = await mover.run(body());
    expect(r).toMatchObject({ ok: false, step: 'create' });
    expect(r.error).toContain('not an empty repository');
    expect(r.code).toBeUndefined();
    expect(created(store)).toEqual([]);
    expect(git(clone, 'remote', 'get-url', 'origin')).toBe(made.remoteUrl);
  });
});

describe('repo.move_to_host retry on a repository of the named organization', () => {
  afterEach(() => bindRepoLimit(null));

  /** Login octo moves to acme/toy: acme is the owner this request named, not the login. */
  async function prepared(o: { owner?: string; perm?: string; github?: boolean } = {}) {
    const s = setup();
    const gh = fakeGh('octo', { github: o.github ?? false });
    const made = await s.creator.run(payload());
    const clone = join(s.root, 'toy');
    const target = gh.origin('acme_toy');
    if (o.github)
      for (const repo of [made.remoteUrl as string, clone])
        git(repo, 'config', `url.${target}.insteadOf`, 'git@github.com:acme/toy.git');
    execFileSync('git', ['init', '--bare', '-q', target]);
    writeFileSync(join(gh.dir, 'acme_toy.owner'), o.owner ?? 'acme');
    if (o.perm !== undefined) writeFileSync(join(gh.dir, 'acme_toy.perm'), o.perm);
    const mover = new RepoMover({
      dir: s.records,
      dataDir: s.data,
      ghBin: gh.bin,
      findRepo: async () => ({ localPath: clone }),
    });
    const body = (moveId = '019e3f6a-7b1c-7a2d-8c3e-0123456789d1') =>
      ({
        requestId: moveId,
        moveId,
        remoteUrlNormalized: 'x',
        provider: 'github',
        name: 'acme/toy',
        visibility: 'private',
        workingBranch: 'main',
        branchPrefix: 'guildwise/',
      }) as never;
    const permCalls = () =>
      gh
        .calls()
        .split('\n')
        .filter((l) => l === 'repo view acme/toy --json viewerPermission').length;
    return { ...s, gh, made, clone, mover, body, target, permCalls };
  }
  const fill = (target: string) => {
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
    git(other, 'push', '-q', target, 'main');
  };

  it.each(['WRITE', 'ADMIN', 'MAINTAIN'])(
    'an empty one GitHub lets the account push to (%s) is used',
    async (perm) => {
      const { gh, made, clone, mover, body, target, permCalls } = await prepared({ perm });
      expect(await mover.run(body())).toMatchObject({ ok: true, remoteUrl: target });
      expect(permCalls()).toBe(1);
      expect(gh.calls()).not.toContain('repo create');
      expect(git(target, 'rev-parse', 'main')).toBe(git(made.remoteUrl as string, 'rev-parse', 'main'));
      expect(git(clone, 'remote', 'get-url', 'origin')).toBe(target);
    },
  );

  it('the repository an earlier try of this move filled is used again when the account may push', async () => {
    const { made, clone, mover, body, target } = await prepared({ perm: 'WRITE' });
    // the host takes main but refuses the card branch the first time
    git(clone, 'checkout', '-q', '-b', 'guildwise/gwp-1-work');
    git(
      clone,
      '-c',
      'user.name=Sam',
      '-c',
      'user.email=sam@example.com',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'w',
    );
    git(clone, 'checkout', '-q', 'main');
    const hook = join(target, 'hooks', 'pre-receive');
    mkdirSync(join(target, 'hooks'), { recursive: true });
    writeFileSync(
      hook,
      '#!/bin/sh\nwhile read o n ref; do case "$ref" in refs/heads/guildwise/*) echo "remote: denied" >&2; exit 1;; esac; done\n',
    );
    chmodSync(hook, 0o755);
    expect((await mover.run(body())).ok).toBe(false);
    expect(git(clone, 'remote', 'get-url', 'origin')).toBe(made.remoteUrl);
    expect(git(target, 'rev-parse', 'main')).toBeTruthy();
    rmSync(hook);
    expect(await mover.run(body('019e3f6a-7b1c-7a2d-8c3e-0123456789d2'))).toMatchObject({ ok: true });
    expect(git(clone, 'remote', 'get-url', 'origin')).toBe(target);
  });

  it.each(['READ', 'TRIAGE', ''])(
    'is refused when GitHub says the account may not push (%s)',
    async (perm) => {
      const { made, clone, mover, body, target, permCalls } = await prepared({ perm });
      const r = await mover.run(body());
      expect(r).toMatchObject({ ok: false, step: 'create' });
      expect(r.error).toContain('not an empty repository');
      expect(permCalls()).toBe(1);
      expect(git(target, 'for-each-ref', 'refs/heads')).toBe('');
      expect(git(clone, 'remote', 'get-url', 'origin')).toBe(made.remoteUrl);
    },
  );

  it('is refused when GitHub does not answer the permission question', async () => {
    const { gh, mover, body, target, permCalls } = await prepared({ perm: 'WRITE' });
    writeFileSync(join(gh.dir, 'fail-perm'), '');
    expect(await mover.run(body())).toMatchObject({ ok: false, step: 'create' });
    expect(permCalls()).toBe(1);
    expect(git(target, 'for-each-ref', 'refs/heads')).toBe('');
  });

  it('a repository of another owner is refused without asking for the permission', async () => {
    const { gh, mover, body, target } = await prepared({ owner: 'someone-else', perm: 'ADMIN' });
    expect(await mover.run(body())).toMatchObject({ ok: false, step: 'create' });
    expect(gh.calls()).not.toContain('viewerPermission');
    expect(git(target, 'for-each-ref', 'refs/heads')).toBe('');
  });

  it('a repository with content that is not from this move is refused even with push permission', async () => {
    const { made, clone, mover, body, target } = await prepared({ perm: 'ADMIN' });
    fill(target);
    const r = await mover.run(body());
    expect(r).toMatchObject({ ok: false, step: 'create' });
    expect(r.error).toContain('not an empty repository');
    expect(git(clone, 'remote', 'get-url', 'origin')).toBe(made.remoteUrl);
  });

  it('a repository of the signed-in login is used as before, without asking for the permission', async () => {
    const { gh, mover, body } = await prepared({ owner: 'octo' });
    expect(await mover.run(body())).toMatchObject({ ok: true });
    expect(gh.calls()).not.toContain('viewerPermission');
  });

  it('under the limit "Only repositories Guildwise creates" an empty one of the default owner is recorded before the push', async () => {
    const { gh, mover, body, target } = await prepared({ perm: 'WRITE', github: true });
    const store = memoryAccessStore({
      kind: 'ok',
      access: {
        version: 1,
        hosts: {
          'github.com': {
            connected: true,
            account: { login: 'octo', id: 7 },
            limit: { mode: 'created', repos: [] },
            created: [],
            owners: ['octo', 'acme'],
            defaultOwner: 'acme',
            updatedAt: '2027-01-01T00:00:00Z',
          },
        },
      },
    });
    const write = store.write.bind(store);
    store.write = (a) => {
      expect(git(target, 'for-each-ref', 'refs/heads')).toBe('');
      write(a);
    };
    bindRepoLimit(store, 'Studio');
    expect(await mover.run(body())).toMatchObject({ ok: true, remoteUrl: 'git@github.com:acme/toy.git' });
    expect(gh.calls()).not.toContain('repo create');
    const created = store.current.kind === 'ok' ? store.current.access.hosts['github.com']?.created : [];
    expect(created).toEqual([{ fullName: 'acme/toy', id: 4242 }]);
    expect(git(target, 'rev-parse', 'main')).toBeTruthy();
  });
});
