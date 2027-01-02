import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { delimiter, join, relative, sep } from 'node:path';
import { type BootstrapStepPayload, type BootstrapUpload, starterById } from '@aom/shared';
import { readGameUpload, scanGamePart } from '@aom/shared/uploads/read';
import { describe, expect, it } from 'vitest';
import { commitUpload } from '../src/bootstrap/upload-commit.ts';
import { identifyStarters, viewOf } from '../src/toolchain/detect.ts';
import { type Executor, realExecutor } from '../src/toolchain/exec.ts';
import {
  addStarterToRepo,
  fingerprint,
  linkTargetOk,
  starterProjectName,
} from '../src/toolchain/starter-add.ts';
import { createStarter } from '../src/toolchain/starter-run.ts';
import { tmp } from './helpers.ts';

/**
 * The proof of the web-game starter (docs/STACK-CATALOGUE.md "capacitor-web-game"): the invented example game in
 * test/fixtures/web-game-example goes through the starter and its whole check on this computer. It needs the network
 * (packages, Gradle), Node.js 24, the Android SDK (ANDROID_HOME with platforms;android-37) and JDK 21 (JAVA_HOME), so it
 * runs only when AOM_WEB_GAME_REAL=1:
 *
 *   AOM_WEB_GAME_REAL=1 AOM_WEB_GAME_NODE_BIN=/path/to/node-24/bin pnpm --filter @aom/runner exec vitest run test/web-game-real.test.ts
 *   AOM_WEB_GAME_OUT=/some/dir   (optional: the summary, the APK and the screenshots are copied there)
 *
 * The second case adds the starter later to the first commit of an upload of the same game (`aom starter add`), then
 * runs the same check; with AOM_WEB_GAME_OUT it writes added-later.txt (the commit, its message, the check summary and
 * the APK path and size).
 *
 * GRADLE_USER_HOME (where the Gradle wrapper finds its distribution) and PLAYWRIGHT_BROWSERS_PATH are passed on from the
 * starting environment, because each test runs with a HOME of its own.
 */
const enabled = process.env.AOM_WEB_GAME_REAL === '1';
const nodeBin = process.env.AOM_WEB_GAME_NODE_BIN ?? '';
const fixture = join(import.meta.dirname, 'fixtures', 'web-game-example');
const ID = 'capacitor-web-game';

const path = () => [nodeBin, process.env.PATH ?? ''].filter(Boolean).join(delimiter);
/**
 * The test setup gives every test its own HOME, so the tool folders that would otherwise be found under the real HOME
 * (the Gradle distributions, the browsers) are passed on from the environment the test was started with.
 */
export const TOOL_VARS = [
  'GRADLE_USER_HOME',
  'ANDROID_HOME',
  'ANDROID_SDK_ROOT',
  'JAVA_HOME',
  'PLAYWRIGHT_BROWSERS_PATH',
] as const;
export function toolEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(TOOL_VARS.flatMap((k) => (env[k] ? [[k, env[k] as string]] : [])));
}
const tools = toolEnv(process.env);
/** The starter's commands run with Node.js 24 first on PATH; a step's own env is kept. */
const exec: Executor = {
  run: (cmd, args, opts = {}) =>
    realExecutor.run(cmd, args, { ...opts, env: { ...tools, ...opts.env, PATH: path() } }),
};

function sh(cmd: string, args: string[], cwd: string, timeoutMs = 20 * 60_000) {
  const r = spawnSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    env: { ...process.env, ...tools, PATH: path(), CI: '1', CAP_TELEMETRY_DISABLED: '1' },
    maxBuffer: 64 * 1024 * 1024,
  });
  return { status: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const f = join(dir, n);
    return statSync(f).isDirectory() ? walk(f) : [f];
  });
}

describe('the tool folders of the proof', () => {
  it('passes on the Gradle home, the Android SDK, the JDK and the browsers, and nothing else', () => {
    expect(
      toolEnv({
        GRADLE_USER_HOME: '/g',
        ANDROID_HOME: '/a',
        JAVA_HOME: '/j',
        PLAYWRIGHT_BROWSERS_PATH: '/p',
        HOME: '/h',
        SECRET: 's',
        ANDROID_SDK_ROOT: '',
      }),
    ).toEqual({
      GRADLE_USER_HOME: '/g',
      ANDROID_HOME: '/a',
      JAVA_HOME: '/j',
      PLAYWRIGHT_BROWSERS_PATH: '/p',
    });
  });
});

describe.skipIf(!enabled).sequential('the example game goes through the web-game starter', () => {
  it(
    'builds, passes its browser tests at three sizes and makes a debug Android build; iPhone/iPad waits for a Mac',
    async () => {
      const base = realpathSync(tmp('aom-web-game-'));
      const project = await createStarter(starterById('capacitor-web-game'), base, 'star-pond', exec);

      // the person's game replaces the placeholder; its CDN library becomes an exact, local dependency
      rmSync(join(project, 'game'), { recursive: true, force: true });
      cpSync(join(fixture, 'game'), join(project, 'game'), { recursive: true });
      cpSync(join(fixture, 'vendor.json'), join(project, 'vendor.json'));
      cpSync(join(fixture, 'url-allow.json'), join(project, 'url-allow.json'));
      cpSync(join(fixture, 'game.spec.ts.txt'), join(project, 'tests', 'e2e', 'game.spec.ts'));
      const install = sh('pnpm', ['add', '--save-exact', 'canvas-confetti@1.9.4'], project);
      expect(install.status, install.out).toBe(0);
      const pkg = JSON.parse(readFileSync(join(project, 'package.json'), 'utf8'));
      expect(pkg.dependencies['canvas-confetti']).toBe('1.9.4');
      for (const args of [
        ['init', '-q'],
        ['add', '-A'],
        ['-c', 'user.name=proof', '-c', 'user.email=proof@localhost', 'commit', '-qm', 'example game'],
      ]) {
        const g = sh('git', args, project);
        expect(g.status, g.out).toBe(0);
      }

      const check = sh('pnpm', ['run', 'check'], project, 60 * 60_000);
      const summary = check.out.slice(check.out.lastIndexOf('\nSummary'));
      const out = process.env.AOM_WEB_GAME_OUT;
      if (out) {
        mkdirSync(out, { recursive: true });
        writeFileSync(join(out, 'check-output.txt'), check.out);
        if (existsSync(join(project, 'test-results', 'screens')))
          cpSync(join(project, 'test-results', 'screens'), join(out, 'screens'), { recursive: true });
        if (existsSync(join(project, 'build', 'store-check')))
          cpSync(join(project, 'build', 'store-check'), join(out, 'store-check'), { recursive: true });
      }
      for (const line of [
        'Lint: passed',
        'Unit tests: passed',
        'Web build: passed',
        'Defaults: passed',
        'Native defaults: passed',
        'Browser tests: passed',
        'Android: passed',
        'Store check: passed',
        'iOS in step: passed',
        'iPhone/iPad build: waiting for a Mac',
      ])
        expect(summary, check.out.slice(-20_000)).toContain(line);
      expect(check.status).toBe(0);

      const apk = join(project, 'android', 'app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk');
      expect(existsSync(apk)).toBe(true);
      if (out) cpSync(apk, join(out, 'app-debug.apk'));
      for (const p of ['phone-portrait', 'phone-landscape', 'tablet'])
        expect(existsSync(join(project, 'test-results', 'screens', `${p}.png`)), p).toBe(true);
      expect(JSON.parse(readFileSync(join(project, 'build', 'ios-status.json'), 'utf8')).status).toBe(
        'waiting-for-mac',
      );
      const store = join(project, 'build', 'store-check');
      expect(JSON.parse(readFileSync(join(store, 'findings.json'), 'utf8')).passed).toBe(true);
      expect(readFileSync(join(store, 'privacy-drafts.md'), 'utf8')).toContain('Data Not Collected');

      // the person's files are unchanged in the project and copied as they are into the app, apart from the page
      for (const f of walk(join(fixture, 'game'))) {
        const rel = relative(join(fixture, 'game'), f).split(sep).join('/');
        const made = readFileSync(f);
        expect(readFileSync(join(project, 'game', rel)).equals(made), `game/${rel}`).toBe(true);
        if (!rel.endsWith('.html'))
          expect(readFileSync(join(project, 'www', rel)).equals(made), `www/${rel}`).toBe(true);
      }
      const page = readFileSync(join(project, 'www', 'index.html'), 'utf8');
      expect(page).not.toContain('cdn.jsdelivr.net');
      expect(page).toContain('__vendor/canvas-confetti@1.9.4/dist/confetti.browser.js');
      expect(existsSync(join(project, 'www', '__vendor', 'canvas-confetti@1.9.4', 'LICENSE'))).toBe(true);
    },
    90 * 60_000,
  );
});

/** The example game as an upload's loose parts (one part per file, the paths under game/ as they are). */
export function uploadPartsOf(gameDir: string): { path: string; bytes: Uint8Array }[] {
  return walk(gameDir)
    .map((f) => ({
      path: relative(gameDir, f).split(sep).join('/'),
      bytes: new Uint8Array(readFileSync(f)),
    }))
    .sort((a, b) => a.path.localeCompare(b.path));
}

/** The frozen upload spec the server makes at Start, built from the reader's own scans. */
async function uploadSpecOf(parts: { path: string; bytes: Uint8Array }[]): Promise<BootstrapUpload> {
  const { summary } = await readGameUpload(parts);
  if (!summary) throw new Error('the example game was refused by the upload reader');
  const scans = await Promise.all(parts.map((p) => scanGamePart(p)));
  const files = summary.files.map((f) => {
    const i = scans.findIndex(
      (s) => s.ok && s.scan.files.some((x) => x.path === f.path && x.sha256 === f.sha256),
    );
    return { part: i + 1, path: f.path, size: f.size, sha256: f.sha256 };
  });
  return {
    uploadId: '7c4f3d3e-2f55-4d0b-9e7e-2f4a8c1b9d13',
    game: null,
    ageBand: '6_8',
    parts: parts.map((p, i) => ({
      n: i + 1,
      path: p.path,
      size: p.bytes.byteLength,
      sha256: sha256(p.bytes),
    })),
    files,
  };
}

const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

describe('the example game as an upload', () => {
  it('is accepted by the upload reader, one loose part per file', async () => {
    const parts = uploadPartsOf(join(fixture, 'game'));
    expect(parts.map((p) => p.path)).toContain('index.html');
    const spec = await uploadSpecOf(parts);
    expect(spec.files.map((f) => f.path).sort()).toEqual(parts.map((p) => p.path).sort());
  });
});

describe.skipIf(!enabled).sequential('the web-game app shell added later to an uploaded game', () => {
  it(
    'upload -> first commit -> aom starter add -> checks green and a debug Android build',
    async () => {
      const base = realpathSync(tmp('aom-web-game-later-'));
      const origin = join(base, 'star-pond.git');
      const clone = join(base, 'star-pond');
      expect(sh('git', ['init', '-q', '--bare', '-b', 'main', origin], base).status).toBe(0);
      expect(sh('git', ['clone', '-q', origin, clone], base).status).toBe(0);

      // 1. the upload's first commit, exactly as the bootstrap makes it: README.md + game/**
      const parts = uploadPartsOf(join(fixture, 'game'));
      const upload = await uploadSpecOf(parts);
      const first = await commitUpload(
        clone,
        {
          jobId: '7c4f3d3e-2f55-4d0b-9e7e-2f4a8c1b9d11',
          step: 'starter',
          attempt: 1,
          projectId: '7c4f3d3e-2f55-4d0b-9e7e-2f4a8c1b9d12',
          projectKey: 'STAR',
          projectName: 'Star pond',
          repository: { kind: 'local', name: 'star-pond' },
          workingBranch: 'main',
          commitAs: { name: 'Pat', email: 'pat@example.com' },
          repoName: 'star-pond',
          upload,
        } as BootstrapStepPayload,
        {
          downloadGameUploadPart: async (_u, n) => Buffer.from(parts[n - 1]?.bytes ?? new Uint8Array()),
        },
      );
      expect(first, JSON.stringify(first)).toMatchObject({ ok: true });

      // 2. the card's worktree on a card branch
      const wt = join(base, 'card');
      const add = sh('git', ['worktree', 'add', '-q', '-b', 'card/turn-into-app', wt, 'main'], clone);
      expect(add.status, add.out).toBe(0);
      const oldHead = sh('git', ['rev-parse', 'HEAD'], wt).out.trim();
      const gameBefore = fingerprint(wt, ['game']);
      expect(gameBefore.size).toBe(parts.length);

      // 3. the runner adds the starter: the create commands run in a staging folder, as for a new project
      const res = await addStarterToRepo(ID, wt, starterProjectName(origin), {
        create: (st, parent, name) => createStarter(st, parent, name, exec),
        stageRoot: join(base, 'starter-stage'),
        identity: { name: 'Pat', email: 'pat@example.com' },
        identify: (folder) => identifyStarters(viewOf(folder)),
        log: (l) => process.stderr.write(`[starter] ${l}\n`),
      });
      expect(res.status, JSON.stringify(res)).toBe('added');
      const sha = sh('git', ['rev-parse', 'HEAD'], wt).out.trim();
      expect(sh('git', ['rev-list', '--count', `${oldHead}..HEAD`], wt).out.trim()).toBe('1');
      const message = sh('git', ['log', '-1', '--format=%B', 'HEAD'], wt).out;
      expect(message).toContain(`Starter: ${ID}`);
      expect(message).toContain('Kept as it was: README.md');
      expect(fingerprint(wt, ['game'])).toEqual(gameBefore);
      for (const p of parts)
        expect(readFileSync(join(wt, 'game', p.path)).equals(Buffer.from(p.bytes)), p.path).toBe(true);
      expect(sh('git', ['status', '--porcelain', '--untracked-files=all'], wt).out).toBe('');
      // every committed entry is a file, an executable or a link that stays inside the project: no submodule
      const entries = sh('git', ['ls-tree', '-r', '--full-tree', 'HEAD'], wt)
        .out.trim()
        .split('\n')
        .map((l) => ({ mode: l.split(' ')[0], path: l.split('\t')[1] as string }));
      for (const e of entries) {
        expect(['100644', '100755', '120000'], e.path).toContain(e.mode);
        if (e.mode === '120000')
          expect(linkTargetOk(e.path, readlinkSync(join(wt, e.path))), e.path).toBe(true);
      }

      // same-day parity with a project born from the starter
      const fresh = await createStarter(starterById(ID), join(base, 'fresh'), 'star-pond', exec);
      for (const f of ['package.json', 'pnpm-lock.yaml', 'scripts/check.mjs', 'docs/PLAYBOOK.md'])
        expect(readFileSync(join(wt, f)).equals(readFileSync(join(fresh, f))), f).toBe(true);

      // 4. a second run changes nothing
      const again = await addStarterToRepo(ID, wt, 'star-pond', {
        create: () => Promise.reject(new Error('must not run again')),
        stageRoot: join(base, 'starter-stage'),
        identity: { name: 'Pat', email: 'pat@example.com' },
        identify: (folder) => identifyStarters(viewOf(folder)),
      });
      expect(again).toMatchObject({ status: 'present', sha });

      // 5. what the first builder does next, per the first-card note: README.md was kept as uploaded, so the store
      // notice goes into it (its own commit, after the add commit)
      const notice = JSON.parse(readFileSync(join(wt, 'store-check', 'rules.json'), 'utf8')).report
        .notice as string;
      expect(notice.length).toBeGreaterThan(0);
      writeFileSync(join(wt, 'README.md'), `${readFileSync(join(wt, 'README.md'), 'utf8')}\n${notice}\n`);
      for (const args of [
        ['add', 'README.md'],
        ['-c', 'user.name=Pat', '-c', 'user.email=pat@example.com', 'commit', '-qm', 'Add the store notice'],
      ]) {
        const g = sh('git', args, wt);
        expect(g.status, g.out).toBe(0);
      }
      // then, per the playbook: the CDN library becomes an exact local dependency
      cpSync(join(fixture, 'vendor.json'), join(wt, 'vendor.json'));
      cpSync(join(fixture, 'url-allow.json'), join(wt, 'url-allow.json'));
      cpSync(join(fixture, 'game.spec.ts.txt'), join(wt, 'tests', 'e2e', 'game.spec.ts'));
      const inst = sh('pnpm', ['install', '--frozen-lockfile'], wt);
      expect(inst.status, inst.out).toBe(0);
      const dep = sh('pnpm', ['add', '--save-exact', 'canvas-confetti@1.9.4'], wt);
      expect(dep.status, dep.out).toBe(0);
      for (const args of [
        ['add', '-A'],
        ['-c', 'user.name=Pat', '-c', 'user.email=pat@example.com', 'commit', '-qm', 'Use the game'],
      ]) {
        const g = sh('git', args, wt);
        expect(g.status, g.out).toBe(0);
      }
      expect(fingerprint(wt, ['game'])).toEqual(gameBefore);

      const check = sh('pnpm', ['run', 'check'], wt, 60 * 60_000);
      const summary = check.out.slice(check.out.lastIndexOf('\nSummary'));
      const apk = join(wt, 'android', 'app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk');
      const out = process.env.AOM_WEB_GAME_OUT;
      if (out) {
        mkdirSync(out, { recursive: true });
        writeFileSync(
          join(out, 'added-later.txt'),
          [
            `commit ${sha}`,
            message,
            summary,
            `apk ${apk} ${existsSync(apk) ? statSync(apk).size : 0} bytes`,
          ].join('\n'),
        );
        writeFileSync(join(out, 'added-later-check-output.txt'), check.out);
      }
      for (const line of [
        'Lint: passed',
        'Unit tests: passed',
        'Web build: passed',
        'Defaults: passed',
        'Browser tests: passed',
        'Android: passed',
        'iOS in step: passed',
        'iPhone/iPad build: waiting for a Mac',
      ])
        expect(summary, check.out.slice(-20_000)).toContain(line);
      expect(check.status).toBe(0);
      expect(existsSync(apk)).toBe(true);
      expect(fingerprint(wt, ['game'])).toEqual(gameBefore);
    },
    90 * 60_000,
  );
});
