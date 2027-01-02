import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { memoryAccessStore } from '../src/forge/github-access.ts';
import { bindRepoLimit } from '../src/forge/repo-limit.ts';
import { RepoCreator } from '../src/repo/create.ts';
import { ghJsonFieldCheckSh } from './gh-json-fields.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

/**
 * A fake `gh` (nothing talks to GitHub) over a directory of bare repositories that stand in for the created origins.
 * State per repository `<owner>__<repo>`: `<dir>/<key>.git` (bare origin), `<dir>/<key>.owner`.
 */
function fakeGh(login = 'octo', protocol?: 'ssh' | 'https') {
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
    if [ -f "$D/fail-view-after-create" ] && [ -f "$D/created-$K" ]; then echo "HTTP 502: view failed" >&2; exit 1; fi
    if [ ! -d "$D/$K.git" ]; then echo "GraphQL: Could not resolve to a Repository with the name '$3'." >&2; exit 1; fi
    if [ "$5" = "viewerPermission" ]; then
      if [ -f "$D/fail-perm" ]; then echo "HTTP 502" >&2; exit 1; fi
      echo "{\\"viewerPermission\\":\\"$(cat "$D/$K.perm" 2>/dev/null)\\"}"
      exit 0
    fi
    OWNER=$(cat "$D/$K.owner")
    EMPTY=true
    if [ -n "$(git --git-dir="$D/$K.git" for-each-ref refs/heads)" ]; then EMPTY=false; fi
    if [ -n "${protocol ?? ''}" ]; then
      echo "{\\"url\\":\\"https://github.com/$3\\",\\"sshUrl\\":\\"$D/$K.git\\",\\"isEmpty\\":$EMPTY,\\"owner\\":{\\"login\\":\\"$OWNER\\"}}"
    else
      echo "{\\"url\\":\\"$D/$K.git\\",\\"isEmpty\\":$EMPTY,\\"owner\\":{\\"login\\":\\"$OWNER\\"}}"
    fi ;;
  "config get") echo "${protocol ?? ''}" ;;
  "repo create")
    K=$(key "$3")
    git init --bare -q "$D/$K.git"
    echo "${login}" > "$D/$K.owner"
    touch "$D/created-$K" ;;
  *) echo "unexpected: $@" >&2; exit 2 ;;
esac
`,
  );
  chmodSync(bin, 0o755);
  const calls = () =>
    existsSync(join(dir, 'calls.log')) ? readFileSync(join(dir, 'calls.log'), 'utf8') : '';
  return { dir, bin, calls, origin: (key: string) => join(dir, `${key}.git`) };
}

const payload = (over: Record<string, unknown> = {}) =>
  ({
    requestId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
    name: 'acme/newrepo',
    visibility: 'private',
    projectKey: 'TOY',
    projectName: 'Toy project',
    branch: 'main',
    ...over,
  }) as never;

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' },
  });

function setup(login?: string, protocol?: 'ssh' | 'https') {
  const gh = fakeGh(login, protocol);
  const records = tmp('aom-records-');
  const root = tmp('aom-root-');
  const make = (roots: string[] = [root]) =>
    new RepoCreator({ dir: records, repoRoots: () => roots, ghBin: gh.bin });
  return { gh, records, root, make };
}

describe('repo.create on the runner', () => {
  // Real use: gh's protocol for github.com was ssh, the runner cloned the https URL and git stopped at
  // "could not read Username for 'https://github.com': terminal prompts disabled".
  it("clones with the protocol the owner's gh uses for the host (ssh), not the https URL", async () => {
    const { gh, root, make } = setup('octo', 'ssh');
    const r = await make().run(payload());
    expect(r).toMatchObject({ ok: true, remoteUrl: gh.origin('acme_newrepo') });
    expect(gh.calls()).toContain('config get git_protocol -h github.com');
    expect(git(join(root, 'newrepo'), 'remote', 'get-url', 'origin').trim()).toBe(gh.origin('acme_newrepo'));
    expect(git(gh.origin('acme_newrepo'), 'log', '--format=%s', 'main').trim()).toBe('Initial commit');
  });

  it("over https, git uses gh's login and the clone keeps it for later pushes", async () => {
    const { gh, make } = setup('octo', 'https');
    await make().run(payload());
    // https://github.com/acme/newrepo is not reachable from the test, so the clone itself fails; what matters is that
    // git asked gh for the credentials (`gh auth git-credential get`) instead of prompting for a username.
    expect(gh.calls()).toContain('auth git-credential get');
  });

  it('creates the repository with gh, makes the first commit on main, pushes and clones it under the repo root', async () => {
    const { gh, root, make } = setup();
    const r = await make().run(payload({ description: 'Hello world' }));
    expect(r).toMatchObject({ ok: true, remoteUrl: gh.origin('acme_newrepo') });
    expect(r.localPath).toBe(join(root, 'newrepo'));
    expect(gh.calls()).toContain('repo create acme/newrepo --private --description Hello world');
    expect(readFileSync(join(root, 'newrepo', 'README.md'), 'utf8')).toBe('# Toy project\n');
  });

  it('pushes main to the origin and tracks it', async () => {
    const { gh, root, make } = setup();
    await make().run(payload({ visibility: 'public' }));
    expect(gh.calls()).toContain('repo create acme/newrepo --public');
    expect(git(gh.origin('acme_newrepo'), 'log', '--format=%s', 'main').trim()).toBe('Initial commit');
    expect(git(join(root, 'newrepo'), 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('main');
    expect(git(join(root, 'newrepo'), 'rev-parse', '--abbrev-ref', '@{u}').trim()).toBe('origin/main');
  });

  it('is idempotent: a repeated request answers from its record and creates nothing twice', async () => {
    const { gh, make } = setup();
    const first = await make().run(payload());
    const creates = () =>
      gh
        .calls()
        .split('\n')
        .filter((l) => l.startsWith('repo create')).length;
    expect(creates()).toBe(1);
    expect(await make().run(payload())).toEqual(first); // a new executor (a runner restart) reads the record
    expect(creates()).toBe(1);
  });

  it('a retry after a partial run (repository created, no clone) reuses the empty repository', async () => {
    const { gh, root, make } = setup();
    execFileSync('git', ['init', '--bare', '-q', gh.origin('acme_newrepo')]);
    writeFileSync(join(gh.dir, 'acme_newrepo.owner'), 'octo');
    const r = await make().run(payload());
    expect(r).toMatchObject({ ok: true, existing: true });
    expect(gh.calls()).not.toContain('repo create');
    expect(existsSync(join(root, 'newrepo', 'README.md'))).toBe(true);
  });

  it('refuses a repository that exists and is not empty, or belongs to somebody else', async () => {
    const { gh, root, make } = setup();
    // not empty
    const origin = gh.origin('acme_full');
    execFileSync('git', ['init', '--bare', '-q', origin]);
    writeFileSync(join(gh.dir, 'acme_full.owner'), 'octo');
    const seed = tmp('aom-seed-');
    git(seed, 'init', '-q', '-b', 'main');
    writeFileSync(join(seed, 'a.txt'), 'x');
    git(seed, 'add', '.');
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'x'], { cwd: seed });
    git(seed, 'push', origin, 'main');
    const full = await make().run(
      payload({ name: 'acme/full', requestId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a2' }),
    );
    expect(full).toMatchObject({ ok: false });
    expect(full.error).toMatch(/already exists on GitHub and is not an empty repository of octo/);
    // empty but owned by another user
    execFileSync('git', ['init', '--bare', '-q', gh.origin('other_theirs')]);
    writeFileSync(join(gh.dir, 'other_theirs.owner'), 'someone-else');
    const theirs = await make().run(
      payload({ name: 'other/theirs', requestId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a3' }),
    );
    expect(theirs.ok).toBe(false);
    expect(existsSync(join(root, 'full'))).toBe(false);
    expect(existsSync(join(root, 'theirs'))).toBe(false);
  });

  it('refuses invalid names again and anything that would leave the repo root', async () => {
    const { gh, root, make } = setup();
    for (const name of ['acme/..', 'acme/x/y', 'acme', 'acme/a b', 'acme/x.git'])
      expect((await make().run(payload({ name, requestId: crypto.randomUUID() }))).ok, name).toBe(false);
    expect(gh.calls()).toBe('');
    // the clone target is a symlink that leaves the root
    const outside = tmp('aom-outside-');
    symlinkSync(outside, join(root, 'newrepo'));
    const r = await make().run(payload());
    expect(r).toMatchObject({ ok: false });
    expect(r.error).toMatch(/outside the repository root/);
    expect(gh.calls()).toBe('');
  });

  it('fails clearly without a repo root, with a missing root, without gh or when gh is not logged in', async () => {
    const { make, gh } = setup();
    expect((await make([]).run(payload())).error).toMatch(/no repository root/);
    expect((await make(['/nonexistent/aom-root']).run(payload())).error).toMatch(/does not exist/);
    const root = tmp('aom-root2-');
    const noGh = new RepoCreator({ dir: tmp(), repoRoots: () => [root], ghBin: '/nonexistent/gh' });
    expect((await noGh.run(payload())).error).toMatch(/gh is not installed/);
    writeFileSync(gh.bin, '#!/bin/sh\necho "not logged in" >&2\nexit 1\n');
    const out = await new RepoCreator({ dir: tmp(), repoRoots: () => [root], ghBin: gh.bin }).run(payload());
    expect(out.error).toMatch(/gh is not logged in/);
  });
});

describe('repo.create retry on a repository of the named organization', () => {
  // login octo, request acme/newrepo: the owner acme is the owner this request named, not the login
  function orgRepo(
    gh: ReturnType<typeof fakeGh>,
    opts: { owner?: string; perm?: string; content?: boolean } = {},
  ) {
    const origin = gh.origin('acme_newrepo');
    execFileSync('git', ['init', '--bare', '-q', origin]);
    writeFileSync(join(gh.dir, 'acme_newrepo.owner'), opts.owner ?? 'acme');
    if (opts.perm !== undefined) writeFileSync(join(gh.dir, 'acme_newrepo.perm'), opts.perm);
    if (opts.content) {
      const seed = tmp('aom-seed-');
      git(seed, 'init', '-q', '-b', 'main');
      writeFileSync(join(seed, 'a.txt'), 'x');
      git(seed, 'add', '.');
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'x'], { cwd: seed });
      git(seed, 'push', origin, 'main');
    }
    return origin;
  }
  const permCalls = (gh: ReturnType<typeof fakeGh>) =>
    gh
      .calls()
      .split('\n')
      .filter((l) => l === 'repo view acme/newrepo --json viewerPermission').length;

  it.each(['WRITE', 'ADMIN', 'MAINTAIN'])(
    'an empty one GitHub lets the account push to (%s) is reused',
    async (perm) => {
      const { gh, root, make } = setup('octo');
      orgRepo(gh, { perm });
      const r = await make().run(payload());
      expect(r).toMatchObject({ ok: true, existing: true, remoteUrl: gh.origin('acme_newrepo') });
      expect(permCalls(gh)).toBe(1);
      expect(gh.calls()).not.toContain('repo create');
      expect(existsSync(join(root, 'newrepo', 'README.md'))).toBe(true);
    },
  );

  it('our own clone with content is reused when the account may push', async () => {
    const { gh, root, make } = setup('octo');
    const origin = orgRepo(gh, { perm: 'WRITE', content: true });
    git(root, 'clone', '-q', origin, 'newrepo');
    const r = await make().run(payload());
    expect(r).toMatchObject({ ok: true, existing: true });
    expect(permCalls(gh)).toBe(1);
    expect(gh.calls()).not.toContain('repo create');
  });

  it.each(['READ', 'TRIAGE', ''])(
    'is refused when GitHub says the account may not push (%s)',
    async (perm) => {
      const { gh, root, make } = setup('octo');
      orgRepo(gh, { perm });
      const r = await make().run(payload());
      expect(r).toMatchObject({ ok: false, code: 'repo_exists_other' });
      expect(permCalls(gh)).toBe(1);
      expect(existsSync(join(root, 'newrepo'))).toBe(false);
    },
  );

  it('is refused when GitHub does not answer the permission question, or answers without the field', async () => {
    const { gh, root, make } = setup('octo');
    orgRepo(gh, { perm: 'WRITE' });
    writeFileSync(join(gh.dir, 'fail-perm'), '');
    expect(await make().run(payload())).toMatchObject({ ok: false, code: 'repo_exists_other' });
    expect(permCalls(gh)).toBe(1);
    rmSync(join(gh.dir, 'fail-perm'));
    rmSync(join(gh.dir, 'acme_newrepo.perm'));
    expect(await make().run(payload({ requestId: '019e3f6a-7b1c-7a2d-8c3e-0123456789b1' }))).toMatchObject({
      ok: false,
      code: 'repo_exists_other',
    });
    expect(existsSync(join(root, 'newrepo'))).toBe(false);
  });

  it('a repository of another owner is refused without asking for the permission', async () => {
    const { gh, root, make } = setup('octo');
    orgRepo(gh, { owner: 'someone-else', perm: 'ADMIN' });
    expect(await make().run(payload())).toMatchObject({ ok: false, code: 'repo_exists_other' });
    expect(gh.calls()).not.toContain('viewerPermission');
    expect(existsSync(join(root, 'newrepo'))).toBe(false);
  });

  it('a repository with content that is not our clone is refused even with push permission', async () => {
    const { gh, root, make } = setup('octo');
    orgRepo(gh, { perm: 'ADMIN', content: true });
    expect(await make().run(payload())).toMatchObject({ ok: false, code: 'repo_exists_other' });
    expect(existsSync(join(root, 'newrepo'))).toBe(false);
  });

  it('a repository of the signed-in login is reused as before, without asking for the permission', async () => {
    const { gh, make } = setup('octo');
    orgRepo(gh, { owner: 'octo' });
    expect(await make().run(payload())).toMatchObject({ ok: true, existing: true });
    expect(gh.calls()).not.toContain('viewerPermission');
  });

  it('a retry with its record gone reuses the empty repository and never creates a second one', async () => {
    const { gh, records, make } = setup('octo');
    const first = await make().run(payload());
    expect(first.ok).toBe(true);
    // the repository was made by the earlier try (under the organization, empty again for this case), the record lost
    rmSync(gh.origin('acme_newrepo'), { recursive: true });
    orgRepo(gh, { perm: 'WRITE' });
    rmSync(records, { recursive: true });
    mkdirSync(records);
    rmSync(join(first.localPath as string), { recursive: true });
    const again = await make().run(payload());
    expect(again).toMatchObject({ ok: true, existing: true, remoteUrl: first.remoteUrl });
    expect(gh.calls().match(/repo create/g)).toHaveLength(1);
  });
});

describe('repo.create under the limit "Only repositories Guildwise creates"', () => {
  afterEach(() => bindRepoLimit(null));

  /** The runner's GitHub record: connected, mode created, default owner acme; `writes` sees each write as it happens. */
  function bindCreated(onWrite?: () => void) {
    const store = memoryAccessStore({
      kind: 'ok',
      access: {
        version: 1,
        hosts: {
          'github.com': {
            connected: true,
            account: { login: 'acme', id: 7 },
            limit: { mode: 'created', repos: [] },
            created: [],
            owners: ['acme', 'other'],
            defaultOwner: 'acme',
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

  it('records the new repository with its numeric id from gh api, clones it and asks gh for no unknown field', async () => {
    const { gh, root, make } = setup('acme');
    const store = bindCreated();
    const r = await make().run(payload());
    expect(r).toMatchObject({ ok: true, remoteUrl: gh.origin('acme_newrepo') });
    expect(created(store)).toEqual([{ fullName: 'acme/newrepo', id: 4242 }]);
    expect(gh.calls()).toContain('api repos/acme/newrepo --jq .id');
    expect(gh.calls()).not.toContain('databaseId');
    expect(gh.calls()).toContain('repo view acme/newrepo --json url,sshUrl,nameWithOwner');
    expect(git(gh.origin('acme_newrepo'), 'log', '--format=%s', 'main').trim()).toBe('Initial commit');
    expect(existsSync(join(root, 'newrepo', 'README.md'))).toBe(true);
  });

  it('records the repository right after gh repo create, before anything else can fail', async () => {
    const { gh, make } = setup('acme');
    const store = bindCreated(() => {
      // the first write happens before the view after create
      if (created(store).length === 0) expect(gh.calls()).toMatch(/repo create acme\/newrepo[^\n]*\n$/);
    });
    await make().run(payload());
    expect(created(store)).toHaveLength(1);
  });

  it('goes on without the numeric id when gh api fails', async () => {
    const { gh, make } = setup('acme');
    const store = bindCreated();
    writeFileSync(join(gh.dir, 'fail-id'), '');
    const r = await make().run(payload());
    expect(r.ok).toBe(true);
    expect(created(store)).toEqual([{ fullName: 'acme/newrepo' }]);
  });

  it('a view that fails after the create says the repository was created, keeps it on the list, and a retry finishes', async () => {
    const { gh, root, make } = setup('acme');
    const store = bindCreated();
    writeFileSync(join(gh.dir, 'fail-view-after-create'), '');
    const first = await make().run(payload());
    expect(first).toMatchObject({ ok: false, code: 'created_not_copied' });
    expect(first.error).toMatch(
      /^acme\/newrepo was created on GitHub but could not be copied to this computer: .*view failed/,
    );
    expect(created(store)).toEqual([{ fullName: 'acme/newrepo' }]);
    rmSync(join(gh.dir, 'fail-view-after-create'));
    const again = await make().run(payload());
    expect(again).toMatchObject({ ok: true, existing: true });
    expect(gh.calls().match(/repo create/g)).toHaveLength(1);
    expect(created(store)).toEqual([{ fullName: 'acme/newrepo', id: 4242 }]);
    expect(existsSync(join(root, 'newrepo', 'README.md'))).toBe(true);
  });

  it('a clone that fails after the create is created_not_copied with the real reason, the entry already kept', async () => {
    const { root, make } = setup('acme');
    const store = bindCreated();
    mkdirSync(join(root, 'newrepo'));
    const r = await make().run(payload());
    expect(r).toMatchObject({ ok: false, code: 'created_not_copied' });
    expect(r.error).toMatch(
      /was created on GitHub but could not be copied to this computer: .*already exists and is not a clone/,
    );
    expect(created(store)).toEqual([{ fullName: 'acme/newrepo', id: 4242 }]);
  });

  it('a retry on an empty repository left by an earlier try is recorded as created before the clone', async () => {
    const { gh, root, make } = setup('acme');
    execFileSync('git', ['init', '--bare', '-q', gh.origin('acme_newrepo')]);
    writeFileSync(join(gh.dir, 'acme_newrepo.owner'), 'acme');
    const store = bindCreated(() => expect(existsSync(join(root, 'newrepo'))).toBe(false));
    const r = await make().run(payload());
    expect(r).toMatchObject({ ok: true, existing: true });
    expect(gh.calls()).not.toContain('repo create');
    expect(created(store)).toEqual([{ fullName: 'acme/newrepo', id: 4242 }]);
    expect(git(gh.origin('acme_newrepo'), 'log', '--format=%s', 'main').trim()).toBe('Initial commit');
  });

  it('an empty repository of the default owner organization the account may push to is recorded before the clone', async () => {
    const { gh, root, make } = setup('octo');
    execFileSync('git', ['init', '--bare', '-q', gh.origin('acme_newrepo')]);
    writeFileSync(join(gh.dir, 'acme_newrepo.owner'), 'acme');
    writeFileSync(join(gh.dir, 'acme_newrepo.perm'), 'WRITE');
    const store = bindCreated(() => expect(existsSync(join(root, 'newrepo'))).toBe(false));
    const r = await make().run(payload());
    expect(r).toMatchObject({ ok: true, existing: true });
    expect(gh.calls()).not.toContain('repo create');
    expect(created(store)).toEqual([{ fullName: 'acme/newrepo', id: 4242 }]);
  });

  it('an empty repository outside the default owner is reused but never recorded as created', async () => {
    const { gh, make } = setup('acme');
    const store = bindCreated();
    const hosts = store.current.kind === 'ok' ? store.current.access.hosts : {};
    (hosts['github.com'] as { limit: { mode: string } }).limit.mode = 'all';
    execFileSync('git', ['init', '--bare', '-q', gh.origin('other_newrepo')]);
    writeFileSync(join(gh.dir, 'other_newrepo.owner'), 'acme');
    await make().run(payload({ name: 'other/newrepo' }));
    expect(created(store)).toEqual([]);
  });

  it('a repository with content is still refused, not recorded and not cloned', async () => {
    const { gh, root, make } = setup('acme');
    const store = bindCreated();
    const origin = gh.origin('acme_newrepo');
    execFileSync('git', ['init', '--bare', '-q', origin]);
    writeFileSync(join(gh.dir, 'acme_newrepo.owner'), 'acme');
    const seed = tmp('aom-seed-');
    git(seed, 'init', '-q', '-b', 'main');
    writeFileSync(join(seed, 'a.txt'), 'x');
    git(seed, 'add', '.');
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'x'], { cwd: seed });
    git(seed, 'push', origin, 'main');
    const r = await make().run(payload());
    expect(r).toMatchObject({ ok: false, code: 'repo_exists_other' });
    expect(created(store)).toEqual([]);
    expect(existsSync(join(root, 'newrepo'))).toBe(false);
  });

  it('a failure before anything exists on GitHub without its own code is internal, never create_refused', async () => {
    const { gh, make } = setup('acme');
    bindCreated();
    expect(await make([]).run(payload())).toMatchObject({ ok: false, code: 'internal' });
    writeFileSync(
      gh.bin,
      `#!/bin/sh\ncase "$1 $2" in\n  "api user") echo acme ;;\n  *) echo "HTTP 502: Bad gateway" >&2; exit 1 ;;\nesac\n`,
    );
    const r = await make().run(payload());
    expect(r).toMatchObject({ ok: false, code: 'internal' });
    expect(r.error).toMatch(/could not check acme\/newrepo: HTTP 502/);
  });

  it('a refused gh repo create stays create_refused', async () => {
    const { gh, make } = setup('acme');
    bindCreated();
    writeFileSync(
      gh.bin,
      `#!/bin/sh\ncase "$1 $2" in\n  "api user") echo acme ;;\n  "repo view") echo "Could not resolve to a Repository" >&2; exit 1 ;;\n  *) echo "name already exists" >&2; exit 1 ;;\nesac\n`,
    );
    expect(await make().run(payload())).toMatchObject({ ok: false, code: 'create_refused' });
  });
});
