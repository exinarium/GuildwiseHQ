import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { planRebuildSwap, pruneVersions, stageRelease, swapRebuild } from '../src/update/apply.ts';
import type { BuildId } from '../src/update/build.ts';
import {
  type InstallLayout,
  layoutFor,
  readFailed,
  readPending,
  writePending,
} from '../src/update/layout.ts';
import { Updater, type UpdaterOptions } from '../src/update/updater.ts';
import { TEST_PUB } from './minisign-helper.ts';
import { addBuild, makeInstall, releaseFetch, until } from './update-helpers.ts';

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const C = 'c'.repeat(64);
const V = '2.1.0';
const FAST = {
  firstCheckMinMs: 0,
  firstCheckMaxMs: 0,
  idlePollMs: 5,
  intervalMs: 3_600_000,
  maxIdleWaitMs: 60_000,
};
const quiet = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
type Offer = { version: string; sha256?: string; stamp?: number; badSignature?: boolean };

let running: Updater[] = [];
afterEach(() => {
  for (const u of running) u.stop();
  running = [];
});

/** What a rebuild download leaves: the completed build as `.update-next-<version>-<sha8>`. */
const fakeStage = vi.fn(
  async (
    layout: InstallLayout,
    release: { version: string; sha256: string },
    _f?: unknown,
    _d?: unknown,
    opts?: { rebuild?: boolean },
  ) => {
    const folder = opts?.rebuild
      ? `.update-next-${release.version}-${release.sha256.slice(0, 8)}`
      : release.version;
    return addBuild(layout.root, folder, release.version, release.sha256);
  },
);

function updaterFor(
  layout: InstallLayout,
  installed: BuildId | null,
  offer: () => Offer,
  extra: Partial<UpdaterOptions> = {},
) {
  const restart = vi.fn();
  const updater = new Updater({
    layout,
    version: V,
    installedBuild: installed,
    serverUrl: () => 'http://server.test',
    isIdle: () => true,
    restart,
    report: vi.fn(),
    log: quiet,
    mode: 'systemd',
    fetch: releaseFetch(offer),
    timing: FAST,
    stage: fakeStage as unknown as UpdaterOptions['stage'],
    scheduleRestartFn: vi.fn(),
    trustedKey: TEST_PUB,
    ...extra,
  });
  running.push(updater);
  return { updater, restart };
}

const build = (sha256: string, stamp: number | null): BuildId => ({ version: V, sha256, stamp });
const nowSec = () => Math.floor(Date.now() / 1000);
const read = (...p: string[]) => readFileSync(join(...p), 'utf8');

/** An install running build A (stamp 1000) from `<root>/2.1.0/`. */
function installA() {
  const root = makeInstall(V).root;
  const pkg = addBuild(root, V, V, A, 1000);
  return { root, pkg, layout: layoutFor(root, pkg) };
}

describe('same-version rebuild: the update decision', () => {
  it('same version, same sha: nothing is staged', async () => {
    fakeStage.mockClear();
    const t = installA();
    const { updater, restart } = updaterFor(t.layout, build(A, 1000), () => ({
      version: V,
      sha256: A,
      stamp: 2000,
    }));
    updater.start();
    const s = await updater.check();
    expect(s.state).toBe('up_to_date');
    expect(fakeStage).not.toHaveBeenCalled();
    expect(restart).not.toHaveBeenCalled();
  });

  it('new sha with a later signed stamp: staged beside the live folder, swapped in, restart', async () => {
    fakeStage.mockClear();
    const t = installA();
    const { updater, restart } = updaterFor(t.layout, build(A, 1000), () => ({
      version: V,
      sha256: B,
      stamp: 2000,
    }));
    updater.start();
    await updater.check();
    await until(() => restart.mock.calls.length > 0);
    expect(fakeStage).toHaveBeenCalledOnce();
    expect(fakeStage.mock.calls[0]?.[4]).toEqual({ rebuild: true });
    // <version>/ holds the new build, <version>~<sha8 of the old> the old one, previous points at it
    expect(read(t.root, V, '.sha256')).toBe(B);
    expect(read(t.root, `${V}~aaaaaaaa`, '.sha256')).toBe(A);
    expect(readlinkSync(t.layout.previous)).toBe(join(t.root, `${V}~aaaaaaaa`, 'aom-runner'));
    expect(readlinkSync(t.layout.current)).toBe(join(t.root, V, 'aom-runner'));
    expect(realpathSync(t.layout.current)).toBe(realpathSync(join(t.root, V, 'aom-runner')));
    expect(readdirSync(t.root).filter((n) => n.startsWith('.update-next'))).toEqual([]);
    expect(readPending(t.layout)).toMatchObject({
      from: `${V}~aaaaaaaa`,
      to: V,
      fromSha: A,
      toSha: B,
      toStamp: 2000,
    });
    // the kept build survives a prune that keeps the running and the pending `from` folders
    expect(pruneVersions(t.layout, [V, `${V}~aaaaaaaa`])).toEqual([]);
    expect(existsSync(join(t.root, `${V}~aaaaaaaa`, 'aom-runner', 'dist'))).toBe(true);
  });

  it('new sha with an older stamp, or no stamp: nothing is staged', async () => {
    fakeStage.mockClear();
    const t = installA();
    const state: { o: Offer } = { o: { version: V, sha256: B, stamp: 500 } };
    const { updater } = updaterFor(t.layout, build(A, 1000), () => state.o);
    updater.start();
    expect((await updater.check()).state).toBe('up_to_date');
    state.o = { version: V, sha256: B };
    expect((await updater.check()).state).toBe('up_to_date');
    expect(fakeStage).not.toHaveBeenCalled();
  });

  it('a lower version with a newer stamp is never installed', async () => {
    fakeStage.mockClear();
    const t = installA();
    const { updater } = updaterFor(t.layout, build(A, 1000), () => ({
      version: '2.0.9',
      sha256: B,
      stamp: 9000,
    }));
    updater.start();
    expect((await updater.check()).state).toBe('up_to_date');
    expect(fakeStage).not.toHaveBeenCalled();
  });

  it('a bad signature is refused and nothing is staged', async () => {
    fakeStage.mockClear();
    const t = installA();
    const { updater, restart } = updaterFor(t.layout, build(A, 1000), () => ({
      version: V,
      sha256: B,
      stamp: 2000,
      badSignature: true,
    }));
    updater.start();
    const s = await updater.check();
    expect(s.state).toBe('failed');
    expect(s.detail).toMatch(/refused/);
    expect(fakeStage).not.toHaveBeenCalled();
    expect(restart).not.toHaveBeenCalled();
    expect(readdirSync(t.root).some((n) => n.startsWith('.update-next'))).toBe(false);
  });

  it('a pinned runner does not take a rebuild', async () => {
    fakeStage.mockClear();
    const t = installA();
    const { updater } = updaterFor(t.layout, build(A, 1000), () => ({ version: V, sha256: B, stamp: 2000 }));
    updater.start();
    updater.setPin(V);
    expect((await updater.check()).state).toBe('up_to_date');
    expect(fakeStage).not.toHaveBeenCalled();
  });
});

describe('same-version rebuild: failed build rule keyed by sha', () => {
  it('B fails probation and is rolled back to A; B is not retried, a newer C is installed', async () => {
    fakeStage.mockClear();
    const t = installA();
    // 1. A -> B
    const u1 = updaterFor(t.layout, build(A, 1000), () => ({ version: V, sha256: B, stamp: 2000 }));
    u1.updater.start();
    await u1.updater.check();
    await until(() => u1.restart.mock.calls.length > 0);
    u1.updater.stop();

    // 2. the restarted process runs B from <version>/ and never connects: the probation rolls it back to A
    const bLayout = layoutFor(t.root, join(t.root, V, 'aom-runner'));
    const pending = readPending(bLayout);
    expect(pending).not.toBeNull();
    writePending(bLayout, { ...(pending as NonNullable<typeof pending>), deadline: nowSec() - 1 });
    const u2 = updaterFor(bLayout, build(B, 2000), () => ({ version: V, sha256: B, stamp: 2000 }));
    u2.updater.start();
    await until(() => u2.restart.mock.calls.length > 0);
    u2.updater.stop();
    expect(readlinkSync(bLayout.current)).toBe(join(t.root, `${V}~aaaaaaaa`, 'aom-runner'));
    expect(readFailed(bLayout)).toMatchObject({ version: V, sha: B, stamp: 2000 });
    expect(existsSync(bLayout.pendingFile)).toBe(false);

    // 3. the runner restarts from the kept build A (a `<version>~<sha8>` folder) and is still managed
    const aLayout = layoutFor(t.root, join(t.root, `${V}~aaaaaaaa`, 'aom-runner'));
    const offer: { o: Offer } = { o: { version: V, sha256: B, stamp: 2000 } };
    fakeStage.mockClear();
    const u3 = updaterFor(aLayout, build(A, 1000), () => offer.o);
    u3.updater.start();
    expect(u3.updater.current.state).toBe('rolled_back');
    const again = await u3.updater.check();
    expect(again.state).toBe('rolled_back');
    expect(fakeStage).not.toHaveBeenCalled();

    // 4. a newer build C of the same version installs
    offer.o = { version: V, sha256: C, stamp: 3000 };
    await u3.updater.check();
    await until(() => u3.restart.mock.calls.length > 0);
    expect(fakeStage).toHaveBeenCalledOnce();
    expect(read(t.root, V, '.sha256')).toBe(C);
    expect(read(t.root, `${V}~bbbbbbbb`, '.sha256')).toBe(B); // the failed build, moved aside
    expect(readlinkSync(aLayout.previous)).toBe(join(t.root, `${V}~aaaaaaaa`, 'aom-runner'));
    expect(readlinkSync(aLayout.current)).toBe(join(t.root, V, 'aom-runner'));
    expect(readPending(aLayout)).toMatchObject({ from: `${V}~aaaaaaaa`, to: V, toSha: C });
    u3.updater.stop();

    // 5. C connects: the old failed build goes, the rollback target A stays
    const cLayout = layoutFor(t.root, join(t.root, V, 'aom-runner'));
    const u4 = updaterFor(cLayout, build(C, 3000), () => ({ version: V, sha256: C, stamp: 3000 }));
    u4.updater.start();
    u4.updater.noteConnected();
    expect(existsSync(cLayout.pendingFile)).toBe(false);
    expect(existsSync(join(t.root, `${V}~bbbbbbbb`))).toBe(false);
    expect(existsSync(join(t.root, `${V}~aaaaaaaa`, 'aom-runner', 'dist'))).toBe(true);
    expect(existsSync(join(t.root, V, 'aom-runner', 'dist'))).toBe(true);
    expect(u4.updater.current.state).toBe('up_to_date');
  });

  it('a failed record without a sha (written by an older launcher) blocks the whole version', async () => {
    fakeStage.mockClear();
    const t = installA();
    writeFileSync(t.layout.failedFile, `version=${V}\nat=1\nreason=x\n`);
    const { updater } = updaterFor(t.layout, build(A, 1000), () => ({ version: V, sha256: B, stamp: 2000 }));
    updater.start();
    await updater.check();
    expect(fakeStage).not.toHaveBeenCalled();
  });
});

describe('rebuild staging and swap', () => {
  it('stageRelease in rebuild mode never touches <version>/', async () => {
    const t = installA();
    const tgz = Buffer.from('x');
    const sha = '1'.repeat(64);
    const pkg = await stageRelease(
      t.layout,
      { version: V, sha256: sha, url: 'http://x' },
      undefined,
      {
        download: async (_u, dest) => {
          writeFileSync(dest, tgz);
          return { sha256: sha, size: 1 };
        },
        unpack: async (_f, into) => {
          mkdirSync(join(into, 'aom-runner', 'dist'), { recursive: true });
          writeFileSync(join(into, 'aom-runner', 'dist', 'aom-runner.mjs'), '');
        },
      },
      { rebuild: true },
    );
    expect(pkg).toBe(join(t.root, `.update-next-${V}-11111111`, 'aom-runner'));
    expect(read(t.root, `.update-next-${V}-11111111`, '.sha256')).toBe(sha);
    expect(read(t.root, V, '.sha256')).toBe(A);
    expect(existsSync(join(t.root, V, 'aom-runner', 'dist'))).toBe(true);
  });

  it('a failed swap undoes what it moved', () => {
    const t = installA();
    const staged = join(t.root, `.update-next-${V}-bbbbbbbb`);
    addBuild(t.root, `.update-next-${V}-bbbbbbbb`, V, B);
    const plan = planRebuildSwap(t.layout, V, staged);
    // current is left as a plain folder, so relinking it fails after both renames
    writeFileSync(t.layout.previous, 'x');
    mkdirSync(`${t.layout.previous}.new-${process.pid}`, { recursive: true });
    expect(() => swapRebuild(t.layout, plan)).toThrow();
    expect(read(t.root, V, '.sha256')).toBe(A);
    expect(existsSync(staged)).toBe(true);
    expect(existsSync(join(t.root, `${V}~aaaaaaaa`))).toBe(false);
  });

  it('refuses a plan for a version the running folder is not', () => {
    const t = installA();
    expect(() => planRebuildSwap(t.layout, '2.2.0', join(t.root, 'x'))).toThrow();
  });

  it('prune never removes the folder current or previous resolves to', () => {
    const t = installA();
    const old = addBuild(t.root, `${V}~aaaaaaa1`, V, 'd'.repeat(64));
    addBuild(t.root, '2.0.1', '2.0.1', 'e'.repeat(64));
    // previous -> a kept build that is not in `keep`
    symlinkSync(old, t.layout.previous);
    expect(pruneVersions(t.layout, []).sort()).toEqual(['2.0.1']);
    expect(existsSync(join(t.root, `${V}~aaaaaaa1`))).toBe(true);
    expect(existsSync(join(t.root, V))).toBe(true);
  });
});
