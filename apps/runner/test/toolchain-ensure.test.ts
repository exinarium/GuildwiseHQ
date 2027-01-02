import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DevOpsAccess, EnvEnsurePayload } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { InstalledStore } from '../src/toolbox/installed.ts';
import { type ComputerLevel, ToolManager, type ToolPolicy } from '../src/toolbox/manager.ts';
import { detectStacks, viewOf } from '../src/toolchain/detect.ts';
import {
  checkTools,
  type DockerDaemonResult,
  type EnsureDeps,
  ensureEnvironment,
  planEnvironment,
  SYSTEM_DEPENDENCY,
} from '../src/toolchain/ensure.ts';
import type { ExecOptions, ExecResult, Executor } from '../src/toolchain/exec.ts';
import { androidHome, pinParams } from '../src/toolchain/stacks.ts';
import type { Platform } from '../src/toolchain/types.ts';
import {
  toolchainsRoot,
  type UserInstaller,
  type UserInstallResolver,
  type UserInstallResult,
} from '../src/toolchain/user-install.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

const PROJECT = '0190aaaa-0000-7000-8000-000000000001';
const REPO_A = '0190aaaa-0000-7000-8000-0000000000a1';
const REPO_B = '0190aaaa-0000-7000-8000-0000000000b1';

function fixture(files: Record<string, string>): string {
  const root = tmp('aom-env-');
  for (const [rel, text] of Object.entries(files)) {
    const p = join(root, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, text);
  }
  return root;
}

const MAUI = `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup>
  <TargetFrameworks>net8.0-android;net8.0-ios</TargetFrameworks><UseMaui>true</UseMaui></PropertyGroup></Project>`;

const ok = (stdout = ''): ExecResult => ({ exitCode: 0, stdout, stderr: '' });
const fail = (stderr = 'not found', exitCode = 127): ExecResult => ({ exitCode, stdout: '', stderr });

/** card 21 (strict): Guildwise's own Node.js and npm, called by absolute path when a repository pins Node. */
const TC_NODE = join(toolchainsRoot(), 'bin', 'node');
const TC_NPM = join(toolchainsRoot(), 'bin', 'npm');
const ownNode = (version: string): Record<string, ExecResult> => ({
  [`${TC_NODE} --version`]: ok(version),
  [`${TC_NPM} --version`]: ok('10.9.4'),
});
const answerAll = (m: { answers: Map<string, ExecResult> }, a: Record<string, ExecResult>): void => {
  for (const [k, v] of Object.entries(a)) m.answers.set(k, v);
};

/**
 * A pretend machine: which commands exist and what they answer. `installs` maps the install command line to the
 * tools it makes appear. Records every call, in order.
 */
class Machine implements Executor {
  calls: string[] = [];
  /** The working folder of each call, by command line. */
  cwds = new Map<string, string | undefined>();
  /** The options of each call, by command line. */
  opts = new Map<string, ExecOptions | undefined>();
  /** `cmd args` -> reply, consulted before anything else (mutated by installs). */
  answers = new Map<string, ExecResult>();
  installs = new Map<string, { effect: Record<string, ExecResult>; result?: ExecResult }>();
  managers: string[] = [];

  async run(cmd: string, args: string[], opts?: ExecOptions): Promise<ExecResult> {
    const line = [cmd, ...args].join(' ');
    this.calls.push(line);
    this.opts.set(line, opts);
    this.cwds.set(line, opts?.cwd);
    const install = this.installs.get(line);
    if (install) {
      if (install.result && install.result.exitCode !== 0) return install.result;
      for (const [k, v] of Object.entries(install.effect)) this.answers.set(k, v);
      return install.result ?? ok('done');
    }
    if (args.length === 1 && args[0] === '--version' && this.managers.includes(cmd)) return ok(`${cmd} 1.0`);
    return this.answers.get(line) ?? fail();
  }
}

/**
 * A pretend user-space installer (the real one is tested in user-install.test.ts): records which tool it was asked
 * for and makes the tool appear on the pretend machine.
 */
class FakeInstaller implements UserInstaller {
  calls: string[] = [];
  resolvers = new Map<string, UserInstallResolver>();
  effects = new Map<string, { answers: Record<string, ExecResult>; result?: UserInstallResult }>();
  constructor(private readonly m: Machine) {}
  async install(toolId: string, resolver: UserInstallResolver): Promise<UserInstallResult | null> {
    this.calls.push(toolId);
    this.resolvers.set(toolId, resolver);
    const e = this.effects.get(toolId);
    if (!e) return { ok: false, detail: `no fixture for ${toolId}` };
    if (e.result && !e.result.ok) return e.result;
    for (const [k, v] of Object.entries(e.answers)) this.m.answers.set(k, v);
    return e.result ?? { ok: true, detail: 'installed' };
  }
}

const access = (over: Partial<DevOpsAccess> = {}): DevOpsAccess => ({
  allowInstall: true,
  allowDocker: false,
  allowedPaths: [],
  sudo: true,
  ...over,
});

function setup(
  files: Record<string, string>,
  opts: {
    platform?: Platform;
    /** D6: run the dependency installs too (off in most tests: the pretend machine knows nothing of them). */
    dependencies?: boolean;
  } = {},
) {
  const m = new Machine();
  // card 21: the npm beside a system Node.js (no pin)
  m.answers.set('npm --version', ok('10.9.4'));
  const installer = new FakeInstaller(m);
  const repoDir = fixture(files);
  const deps: EnsureDeps = {
    exec: m,
    platform: opts.platform ?? 'linux',
    userInstaller: installer,
    findRepo: async () => ({ localPath: repoDir }),
    installDependencies: opts.dependencies ?? false,
    // the repository's owner allowed its install scripts locally (R18-S): the installs run as written
    installScriptsAllowed: () => true,
  };
  const payload = (a: DevOpsAccess): EnvEnsurePayload => ({
    requestId: '0190aaaa-0000-7000-8000-00000000ffff',
    projectId: PROJECT,
    repos: [{ repoId: REPO_A, name: 'app', remoteUrlNormalized: 'github.com/acme/app' }],
    access: a,
  });
  return { m, installer, deps, payload, repoDir };
}

/** The pretend Android SDK: the command-line tools appear after the user install, then each package after its install. */
function androidSdkInstalls(m: Machine, installer: FakeInstaller, api = '34', buildTools = '34.0.0') {
  const home = androidHome('linux');
  const sdkmanager = `${home}/cmdline-tools/latest/bin/sdkmanager`;
  const listed = (...names: string[]) =>
    ok(
      `Installed packages:\n  Path | Version\n  ---- | ----\n${names.map((n) => `  ${n} | 1 | x`).join('\n')}\n`,
    );
  installer.effects.set('android-cmdline-tools', { answers: { [`${sdkmanager} --version`]: ok('12.0') } });
  const list = `${sdkmanager} --sdk_root=${home} --list_installed`;
  m.installs.set(`${sdkmanager} --sdk_root=${home} platform-tools`, {
    effect: { [list]: listed('platform-tools') },
  });
  m.installs.set(`${sdkmanager} --sdk_root=${home} platforms;android-${api}`, {
    effect: { [list]: listed('platform-tools', `platforms;android-${api}`) },
  });
  m.installs.set(`${sdkmanager} --sdk_root=${home} build-tools;${buildTools}`, {
    effect: { [list]: listed('platform-tools', `platforms;android-${api}`, `build-tools;${buildTools}`) },
  });
}

describe('env.ensure', () => {
  it('a machine that already has everything is ready and nothing is installed', async () => {
    const { m, deps, payload } = setup({ 'package.json': '{}', 'pnpm-lock.yaml': '', '.nvmrc': '20' });
    answerAll(m, ownNode('v22.1.0'));
    m.answers.set('pnpm --version', ok('9.12.0'));
    const r = await ensureEnvironment(payload(access()), deps);
    expect(r.state).toBe('ready');
    expect(r.tools.map((t) => [t.tool, t.status, t.version])).toEqual([
      ['Node.js', 'ok', '22.1.0'],
      ['pnpm', 'ok', '9.12.0'],
    ]);
    expect(r.summary).toContain('Ready: Node.js');
    expect(m.calls.some((c) => c.includes('install'))).toBe(false);
  });

  it('MAUI on a clean Linux box: SDK and JDK in user space, the maui-android workload, then ready; nothing as root', async () => {
    const { m, installer, deps, payload } = setup({ 'App.csproj': MAUI });
    m.managers = ['apt-get'];
    installer.effects.set('dotnet-sdk', { answers: { 'dotnet --version': ok('8.0.404') } });
    m.installs.set('dotnet workload install maui-android', {
      effect: { 'dotnet workload list': ok('Installed Workload Id\n------\nmaui-android   8.0.100\n') },
    });
    installer.effects.set('jdk', { answers: { 'javac -version': ok('javac 17.0.12') } });
    androidSdkInstalls(m, installer);
    const r = await ensureEnvironment(payload(access()), deps);
    expect(r.state).toBe('ready');
    expect(r.stacks).toEqual([{ id: 'dotnet-maui', name: '.NET MAUI', repo: 'app' }]);
    expect(r.tools.map((t) => [t.tool, t.status])).toEqual([
      ['.NET SDK', 'installed'],
      ['.NET workload maui-android', 'installed'],
      ['JDK', 'installed'],
      ['Android SDK command-line tools', 'installed'],
      ['Android platform-tools', 'installed'],
      ['Android SDK platform', 'installed'],
      ['Android build-tools', 'installed'],
    ]);
    expect(installer.calls).toEqual(['dotnet-sdk', 'jdk', 'android-cmdline-tools']);
    expect(r.tools[0]?.detail).toContain('checksum-verified');
    // the package manager was only asked for its version: no install, no sudo, ever
    expect(m.calls.filter((c) => c.startsWith('apt-get') && c !== 'apt-get --version')).toEqual([]);
    expect(m.calls.some((c) => c.startsWith('sudo'))).toBe(false);
    expect(r.logTail.join('\n')).not.toContain('sudo');
    expect(m.calls).toContain('dotnet workload install maui-android');
  });

  it('a workload is recognized by its whole id: maui-android does not satisfy maui', async () => {
    const { m, deps, payload } = setup({ 'App.csproj': MAUI }, { platform: 'darwin' });
    m.managers = ['brew'];
    m.answers.set('dotnet --version', ok('8.0.404'));
    m.answers.set('dotnet workload list', ok('Installed Workload Id\n-----\nmaui-android   8.0.100\n'));
    m.installs.set('dotnet workload install maui', { effect: {}, result: fail('boom', 1) });
    const r = await ensureEnvironment(payload(access()), deps);
    expect(m.calls).toContain('dotnet workload install maui');
    expect(r.tools.find((t) => t.tool === '.NET workload maui')?.status).toBe('failed');
  });

  it('without "install" access nothing is installed and the report says what to tick', async () => {
    const { m, deps, payload } = setup({ 'go.mod': 'go 1.22\n' });
    m.managers = ['apt-get'];
    const r = await ensureEnvironment(payload(access({ allowInstall: false })), deps);
    expect(r.state).toBe('needs_access');
    expect(r.tools[0]).toMatchObject({ tool: 'Go', status: 'needs_access' });
    expect(r.tools[0]?.fix).toContain('Install packages and tools');
    expect(r.tools[0]?.fix).toContain('Install Go');
    expect(m.calls.filter((c) => c.startsWith('apt-get install'))).toEqual([]);
    expect(r.summary).toMatch(/^Needs access: Go/);
  });

  it("Ruby is a system dependency: failed with the owner's command, which is never run; Bundler waits", async () => {
    const { m, installer, deps, payload } = setup({ Gemfile: '' });
    m.managers = ['apt-get'];
    const r = await ensureEnvironment(payload(access()), deps);
    expect(r.state).toBe('failed');
    expect(r.tools[0]).toMatchObject({ tool: 'Ruby', status: 'failed', detail: SYSTEM_DEPENDENCY });
    expect(r.tools[0]?.fix).toContain('Ask the machine owner to run: sudo apt-get install -y ruby-full');
    expect(m.calls.some((c) => c.includes('install'))).toBe(false);
    expect(installer.calls).toEqual([]);
    expect(r.tools[1]).toMatchObject({ tool: 'Bundler', status: 'skipped', detail: 'waiting for Ruby' });
  });

  it('a system dependency on a machine without a known package manager says what to install', async () => {
    const { deps, payload } = setup({ 'composer.json': '{}' });
    const r = await ensureEnvironment(payload(access()), deps);
    expect(r.tools[0]).toMatchObject({ tool: 'PHP', status: 'failed', detail: SYSTEM_DEPENDENCY });
    expect(r.tools[0]?.fix).toContain('php.net');
    expect(r.tools[0]?.fix).toContain('Guildwise does not install system packages');
  });

  it('no step runs as root: user-space installs only (pnpm as a checked download into the toolchains folder)', async () => {
    const { m, installer, deps, payload } = setup({ 'package.json': '{}', 'pnpm-lock.yaml': '' });
    m.managers = ['apt-get'];
    m.answers.set('node --version', ok('v22.1.0'));
    installer.effects.set('node-pnpm', { answers: { 'pnpm --version': ok('12.30.1') } });
    const r = await ensureEnvironment(payload(access()), deps);
    expect(r.state).toBe('ready');
    expect(installer.calls).toEqual(['node-pnpm']);
    expect(r.tools.find((t) => t.tool === 'pnpm')).toMatchObject({ status: 'installed', version: '12.30.1' });
    // no npm recipe for pnpm any more
    expect(m.calls.some((c) => c.includes('install -g --prefix'))).toBe(false);
    // package managers are only probed (`--version`) to name an owner's command; none runs
    const managerRuns = m.calls.filter(
      (c) => /^(sudo|apt-get|dnf|yum|pacman|zypper|apk|choco)\b/.test(c) && !c.endsWith(' --version'),
    );
    expect(managerRuns).toEqual([]);
  });

  it('an old version is upgraded: node 18 where .nvmrc says 22', async () => {
    const { m, installer, deps, payload } = setup({ 'package.json': '{}', '.nvmrc': '22\n' });
    m.managers = ['apt-get'];
    answerAll(m, ownNode('v18.19.0'));
    installer.effects.set('node', { answers: ownNode('v22.4.0') });
    const r = await ensureEnvironment(payload(access()), deps);
    expect(r.state).toBe('ready');
    expect(r.tools[0]).toMatchObject({ status: 'installed', version: '22.4.0' });
    expect(installer.calls).toEqual(['node']);
    expect(m.calls.some((c) => c.startsWith('apt-get install'))).toBe(false);
  });

  it('a failed install is reported with the last error and the manual fix; dependants are skipped', async () => {
    const { installer, deps, payload } = setup({ 'package.json': '{}', 'yarn.lock': '' });
    installer.effects.set('node', {
      answers: {},
      result: { ok: false, detail: 'checksum mismatch: refused (https://nodejs.org/dist/v22.4.0/x.tar.xz)' },
    });
    const r = await ensureEnvironment(payload(access()), deps);
    expect(r.state).toBe('failed');
    expect(r.tools[0]).toMatchObject({ tool: 'Node.js', status: 'failed' });
    expect(r.tools[0]?.detail).toContain('checksum mismatch: refused');
    expect(r.tools[0]?.fix).toContain('nodejs.org');
    expect(r.tools[1]).toMatchObject({ tool: 'Yarn', status: 'skipped' });
  });

  it("Docker is the installer's job: a missing Docker or a daemon that refuses the user says re-run the installer", async () => {
    const { m, deps, payload } = setup({ Dockerfile: '' });
    m.managers = ['apt-get'];
    const a = await ensureEnvironment(payload(access({ allowDocker: true })), deps);
    expect(a.state).toBe('failed');
    expect(a.tools[0]).toMatchObject({ tool: 'Docker', status: 'failed', detail: SYSTEM_DEPENDENCY });
    expect(a.tools[0]?.fix).toContain('set up by the installer: re-run it');
    expect(a.tools[0]?.fix).not.toContain('usermod');
    expect(m.calls.some((c) => c.includes('install'))).toBe(false);

    const b = setup({ Dockerfile: '' });
    b.m.answers.set('docker --version', ok('Docker version 27.1.1'));
    b.m.answers.set(
      'docker info --format {{.ServerVersion}}',
      fail('permission denied while trying to connect to the Docker daemon socket', 1),
    );
    const r = await ensureEnvironment(b.payload(access({ allowDocker: true })), b.deps);
    expect(r.state).toBe('failed');
    expect(r.tools[1]).toMatchObject({ tool: 'Docker daemon', status: 'failed' });
    expect(r.tools[1]?.fix).toContain('set up by the installer: re-run it');
    expect(r.tools[1]?.fix).not.toContain('usermod');
  });

  it('two repositories asking for different node majors: the higher one wins', async () => {
    const a = setup({ 'package.json': '{}', '.nvmrc': '18' });
    const other = fixture({ 'package.json': '{}', '.nvmrc': '22' });
    const dirs = [a.repoDir, other];
    let i = 0;
    a.deps.findRepo = async () => ({ localPath: dirs[i++ % 2] as string });
    answerAll(a.m, ownNode('v20.0.0'));
    const payload = a.payload(access({ allowInstall: false }));
    payload.repos.push({ repoId: REPO_B, name: 'web', remoteUrlNormalized: 'github.com/acme/web' });
    const r = await ensureEnvironment(payload, a.deps);
    expect(r.tools).toHaveLength(1);
    expect(r.tools[0]).toMatchObject({ status: 'needs_access' });
    expect(r.tools[0]?.detail).toContain('need 22');
  });

  it('a repository with no clone on the workstation is a failure with a fix', async () => {
    const { deps, payload } = setup({});
    deps.findRepo = async () => undefined;
    const r = await ensureEnvironment(payload(access()), deps);
    expect(r.state).toBe('failed');
    expect(r.tools[0]).toMatchObject({ stack: 'repository', status: 'failed' });
  });

  it('an unknown stack is ready with nothing to do', async () => {
    const { deps, payload } = setup({ 'README.md': 'hi' });
    const r = await ensureEnvironment(payload(access()), deps);
    expect(r).toMatchObject({ state: 'ready', stacks: [], tools: [] });
    expect(r.summary).toContain('no toolchain to prepare');
  });

  it('writes the full log to the log file', async () => {
    const { m, deps, payload } = setup({ 'go.mod': 'go 1.22\n' });
    m.answers.set('go version', ok('go version go1.23.1 linux/amd64'));
    const logFile = join(tmp('aom-envlog-'), 'logs', 'env', `${PROJECT}.log`);
    await ensureEnvironment(payload(access()), { ...deps, logFile });
    expect(existsSync(logFile)).toBe(true);
    expect(readFileSync(logFile, 'utf8')).toContain('Go: ok 1.23.1');
  });

  it('Windows (not yet tested on hardware): no user-space install, the winget command is advice only', async () => {
    const { m, deps, payload } = setup({ 'go.mod': 'go 1.22\n' }, { platform: 'win32' });
    m.managers = ['winget'];
    // the fake installer answers like the real one does on win32: no plan
    deps.userInstaller = { install: async () => null };
    const r = await ensureEnvironment(payload(access()), deps);
    expect(r.tools[0]).toMatchObject({ tool: 'Go', status: 'failed', detail: SYSTEM_DEPENDENCY });
    expect(r.tools[0]?.fix).toContain('winget install --id GoLang.Go');
    expect(r.tools[0]?.fix).not.toContain('sudo');
    expect(m.calls.some((c) => c.startsWith('winget install'))).toBe(false);
  });

  it('D6: a native Android project gets the SDK pieces it targets (compileSdk 35), within the install access', async () => {
    const files = {
      'build.gradle': "plugins { id 'com.android.application' }\nandroid { compileSdk 35 }\n",
      gradlew: '',
    };
    const denied = setup(files);
    denied.m.managers = ['apt-get'];
    denied.m.answers.set('javac -version', ok('javac 17.0.12'));
    const r0 = await ensureEnvironment(denied.payload(access({ allowInstall: false })), denied.deps);
    expect(r0.state).toBe('needs_access');
    expect(r0.tools.find((t) => t.tool === 'Android SDK command-line tools')?.status).toBe('needs_access');

    const { m, installer, deps, payload } = setup(files);
    m.managers = ['apt-get'];
    m.answers.set('javac -version', ok('javac 17.0.12'));
    androidSdkInstalls(m, installer, '35', '35.0.0');
    const r = await ensureEnvironment(payload(access()), deps);
    expect(r.state).toBe('ready');
    expect(r.stacks.map((s) => s.id)).toContain('android');
    expect(m.calls.some((c) => c.endsWith('platforms;android-35'))).toBe(true);
    // no buildToolsVersion: the Android Gradle plugin's default applies, nothing is invented or installed
    const bt = r.tools.find((t) => t.tool === 'Android build-tools');
    expect(bt?.status).toBe('skipped');
    expect(bt?.detail).toMatch(/buildToolsVersion is not set in build\.gradle: .*default build-tools/);
    expect(m.calls.some((c) => c.includes('build-tools;'))).toBe(false);
  });

  /** The Android project of the devbox find: app in `android/`, plugin through the catalog, block-form compileSdk. */
  const SUBFOLDER_APP = (compileSdk: string, extra = ''): Record<string, string> => ({
    'README.md': '# caller\n',
    'android/settings.gradle.kts': 'rootProject.name = "caller"\ninclude(":app")\n',
    'android/build.gradle.kts': 'plugins {\n  alias(libs.plugins.app) apply false\n}\n',
    'android/gradle/libs.versions.toml':
      '[versions]\nagp = "9.5.3"\n\n[plugins]\napp = { id = "com.android.application", version.ref = "agp" }\n',
    'android/app/build.gradle.kts': `plugins {\n  alias(libs.plugins.app)\n}\nandroid {\n  ${compileSdk}\n${extra}}\n`,
    'android/app/src/main/AndroidManifest.xml': '<manifest/>',
  });

  it('an unreadable API level: the check fails naming the file, says unknown, and never installs android-34', async () => {
    const files = SUBFOLDER_APP('compileSdk = Versions.sdk');
    const { m, installer, deps, payload } = setup(files);
    m.answers.set('javac -version', ok('javac 17.0.12'));
    androidSdkInstalls(m, installer, '34', '34.0.0');
    const r = await ensureEnvironment(payload(access()), deps);
    expect(r.state).toBe('failed');
    const platform = r.tools.find((t) => t.tool === 'Android SDK platform');
    expect(platform?.status).toBe('failed');
    expect(platform?.detail).toContain('android/app/build.gradle.kts');
    expect(platform?.detail).toContain('unknown');
    expect(platform?.fix).toContain('compileSdk');
    expect(r.summary).toMatch(
      /^Not ready: .*Android SDK platform \(Android API level unknown: android\/app\/build\.gradle\.kts/,
    );
    expect(m.calls.some((c) => c.includes('android-34'))).toBe(false);
    expect(m.calls.some((c) => c.includes('platforms;'))).toBe(false);
    // no buildToolsVersion either: the plugin default, named with the catalog's AGP version
    const bt = r.tools.find((t) => t.tool === 'Android build-tools');
    expect(bt?.status).toBe('skipped');
    expect(bt?.detail).toContain('Android Gradle plugin 9.5.3 uses its default build-tools');
  });

  it('the unknown level is reported even while the SDK command-line tools are missing (no access to install)', async () => {
    const { m, deps, payload } = setup(SUBFOLDER_APP('compileSdk = Versions.sdk'));
    m.answers.set('javac -version', ok('javac 17.0.12'));
    const r = await ensureEnvironment(payload(access({ allowInstall: false })), deps);
    expect(r.state).not.toBe('ready');
    expect(r.tools.find((t) => t.tool === 'Android SDK platform')?.detail).toContain(
      'android/app/build.gradle.kts',
    );
  });

  it('the block form release(37) { minorApiLevel = 2 } in a subfolder app installs platforms;android-37.2 and build-tools when set', async () => {
    const files = SUBFOLDER_APP(
      'compileSdk {\n    version = release(37) {\n      minorApiLevel = 2\n    }\n  }',
      '  buildToolsVersion = "37.0.0"\n',
    );
    const { m, installer, deps, payload } = setup(files);
    m.answers.set('javac -version', ok('javac 17.0.12'));
    androidSdkInstalls(m, installer, '37.2', '37.0.0');
    const r = await ensureEnvironment(payload(access()), deps);
    expect(r.state).toBe('ready');
    expect(r.stacks.map((s) => s.id)).toContain('android');
    expect(m.calls.some((c) => c.endsWith('platforms;android-37.2'))).toBe(true);
    expect(m.calls.some((c) => c.endsWith('build-tools;37.0.0'))).toBe(true);
  });

  it('checkTools and planEnvironment: an unknown level is missing / a problem; absent build-tools is left out', async () => {
    const files = SUBFOLDER_APP('compileSdk = Versions.sdk');
    const { m, deps, payload, repoDir } = setup(files);
    m.answers.set('javac -version', ok('javac 17.0.12'));
    const checked = await checkTools(detectStacks(viewOf(repoDir, 'linux')), deps);
    const platform = checked.find((t) => t.id === 'android-platform');
    expect(platform?.state).toBe('missing');
    expect(platform?.note).toContain('android/app/build.gradle.kts');
    expect(checked.find((t) => t.id === 'android-build-tools')).toBeUndefined();
    const plan = await planEnvironment(payload(access()), deps);
    expect(plan.problems.some((p) => p.startsWith('Android SDK platform: Android API level unknown'))).toBe(
      true,
    );
    expect(plan.problems.some((p) => p.startsWith('Android build-tools'))).toBe(false);
    expect(JSON.stringify(plan.actions)).not.toContain('android-34');
  });

  it('D6: after the tools, the project dependencies are installed (pnpm install)', async () => {
    const { m, deps, payload } = setup(
      { 'package.json': '{}', 'pnpm-lock.yaml': '', '.nvmrc': '20' },
      { dependencies: true },
    );
    answerAll(m, ownNode('v22.1.0'));
    m.answers.set('pnpm --version', ok('9.12.0'));
    m.answers.set('pnpm install', ok('Done in 3s'));
    const r = await ensureEnvironment(payload(access()), deps);
    expect(r.state).toBe('ready');
    expect(r.tools.map((t) => [t.tool, t.status])).toContainEqual(['pnpm install', 'installed']);
    expect(r.logTail.join('\n')).toContain('pnpm install');
  });

  it('a dependency install that hits its timeout fails with a plain message naming the repository', async () => {
    const { m, deps, payload } = setup(
      { 'package.json': '{}', 'pnpm-lock.yaml': '', '.nvmrc': '20' },
      { dependencies: true },
    );
    answerAll(m, ownNode('v22.1.0'));
    m.answers.set('pnpm --version', ok('9.12.0'));
    m.answers.set('pnpm install', {
      exitCode: 1,
      stdout: 'Progress: resolved 10',
      stderr: '',
      timedOut: true,
    });
    const r = await ensureEnvironment(payload(access()), { ...deps, dependencyTimeoutMs: 1000 });
    const t = r.tools.find((x) => x.tool === 'pnpm install');
    expect(t?.status).toBe('failed');
    expect(t?.detail).toMatch(/^dependency install for .+ stopped after 1 second: Progress: resolved 10$/);
    expect(r.state).toBe('failed');
    expect(r.summary).toContain('stopped after 1 second');
    expect(m.opts.get('pnpm install')).toMatchObject({ timeoutMs: 1000, needsDns: true });
  });

  it('D6: a failing dependency install makes the environment failed, with the log tail and the command to run', async () => {
    const { m, deps, payload } = setup({ 'go.mod': 'module x\ngo 1.22\n' }, { dependencies: true });
    m.answers.set('go version', ok('go version go1.22.3 linux/amd64'));
    m.answers.set('go mod download', fail('dial tcp: lookup proxy.golang.org: no such host', 1));
    const r = await ensureEnvironment(payload(access()), deps);
    expect(r.state).toBe('failed');
    const t = r.tools.find((x) => x.tool === 'go mod download');
    expect(t?.status).toBe('failed');
    expect(t?.detail).toContain('no such host');
    expect(t?.fix).toContain('go mod download');
  });

  it('D6: dependencies are not installed without install access, and wait for a tool that is not fine', async () => {
    const off = setup({ 'go.mod': 'go 1.22\n' }, { dependencies: true });
    off.m.answers.set('go version', ok('go version go1.22.3 linux/amd64'));
    const r = await ensureEnvironment(off.payload(access({ allowInstall: false })), off.deps);
    expect(r.state).toBe('ready');
    expect(off.m.calls).not.toContain('go mod download');
    expect(r.tools.find((t) => t.tool === 'go mod download')?.status).toBe('skipped');

    const noTool = setup({ 'go.mod': 'go 1.22\n' }, { dependencies: true });
    noTool.m.managers = [];
    const r2 = await ensureEnvironment(noTool.payload(access()), noTool.deps);
    expect(noTool.m.calls).not.toContain('go mod download');
    expect(r2.tools.find((t) => t.tool === 'go mod download')).toBeUndefined();
  });

  it('D6: python installs into the project venv, never the system python', async () => {
    const { m, deps, payload } = setup(
      { 'requirements.txt': 'flask\n', 'pyproject.toml': '[project]\nname="x"\n' },
      { dependencies: true },
    );
    m.answers.set('python3 --version', ok('Python 3.12.1'));
    m.answers.set('python3 -m venv --help', ok('usage'));
    m.answers.set('python3 -m venv .venv', ok());
    m.answers.set('.venv/bin/pip install -r requirements.txt', ok());
    m.answers.set('.venv/bin/pip install -e .', ok());
    const r = await ensureEnvironment(payload(access()), deps);
    expect(r.state).toBe('ready');
    const ran = m.calls.filter((c) => c.includes('pip install') || c.endsWith('-m venv .venv'));
    expect(ran).toEqual([
      'python3 -m venv .venv',
      '.venv/bin/pip install -r requirements.txt',
      '.venv/bin/pip install -e .',
    ]);
  });

  it('D6: .NET restores the solution at the root', async () => {
    const { m, deps, payload } = setup(
      {
        'App.sln': '',
        'src/Api/Api.csproj':
          '<Project><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>',
      },
      { dependencies: true },
    );
    m.answers.set('dotnet --version', ok('8.0.404'));
    m.answers.set('dotnet restore App.sln', ok());
    const r = await ensureEnvironment(payload(access()), deps);
    expect(r.state).toBe('ready');
    expect(m.calls).toContain('dotnet restore App.sln');
  });
});

describe('env.ensure: project path (the project lives in a sub directory)', () => {
  const withPath = (p: EnvEnsurePayload, projectPath: string | undefined): EnvEnsurePayload => ({
    ...p,
    repos: p.repos.map((r) => ({ ...r, ...(projectPath !== undefined ? { projectPath } : {}) })),
  });

  it('a Node app in web/ is detected from the sub directory and installed there', async () => {
    const { m, deps, payload, repoDir } = setup(
      { 'README.md': 'monorepo', 'web/package.json': '{}', 'web/pnpm-lock.yaml': '', 'web/.nvmrc': '20' },
      { dependencies: true },
    );
    answerAll(m, ownNode('v22.1.0'));
    m.answers.set('pnpm --version', ok('9.12.0'));
    m.answers.set('pnpm install', ok('Done'));
    // from the root nothing is detected
    const root = await ensureEnvironment(payload(access()), deps);
    expect(root.stacks).toEqual([]);
    m.calls.length = 0;
    const r = await ensureEnvironment(withPath(payload(access()), 'web'), deps);
    expect(r.state).toBe('ready');
    expect(r.stacks.map((s) => s.id)).toEqual(['node']);
    expect(m.cwds.get('pnpm install')).toBe(join(repoDir, 'web'));
  });

  it('a .NET project in src/app is restored by its own file, from that folder', async () => {
    const { m, deps, payload, repoDir } = setup(
      {
        'README.md': '',
        'src/app/App.csproj':
          '<Project><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>',
      },
      { dependencies: true },
    );
    m.answers.set('dotnet --version', ok('8.0.404'));
    m.answers.set('dotnet restore App.csproj', ok());
    const r = await ensureEnvironment(withPath(payload(access()), './src/app/'), deps);
    expect(r.state).toBe('ready');
    expect(m.calls).toContain('dotnet restore App.csproj');
    expect(m.cwds.get('dotnet restore App.csproj')).toBe(join(repoDir, 'src', 'app'));
  });

  it('a project path that is not in the clone is a clear failure, not a silent "no stack"', async () => {
    const { deps, payload } = setup({ 'package.json': '{}' });
    const r = await ensureEnvironment(withPath(payload(access()), 'nope/here'), deps);
    expect(r.state).toBe('failed');
    expect(r.tools[0]?.detail).toContain('does not exist');
  });

  it('a path that climbs out of the repository is refused', async () => {
    const { m, deps, payload } = setup({ 'package.json': '{}' });
    const r = await ensureEnvironment(withPath(payload(access()), '../outside'), deps);
    expect(r.state).toBe('failed');
    expect(r.tools[0]?.detail).toContain('not a relative sub directory');
    expect(m.calls.filter((c) => !c.endsWith('--version'))).toEqual([]);
  });
});

describe('quiet-approvals [D3]: a tools-only run (the local toolInstall tick)', () => {
  it('a checksum-verified download runs; a tool without one is not run and is deferred for a local yes', async () => {
    const { m, installer, deps, payload } = setup({
      'package.json': '{}',
      'yarn.lock': '',
      '.nvmrc': '22',
    });
    answerAll(m, ownNode('v18.19.0'));
    installer.effects.set('node', { answers: ownNode('v22.4.0') });
    m.installs.set(`${TC_NPM} install -g --prefix ${toolchainsRoot()} yarn`, {
      effect: { 'yarn --version': ok('1.22.22') },
    });
    const r = await ensureEnvironment(payload(access()), { ...deps, toolsOnly: true });
    expect(installer.calls).toEqual(['node']);
    expect(r.tools.find((t) => t.tool.toLowerCase().includes('node'))?.status).toBe('installed');
    // Yarn comes from an npm step (no published checksum): never run in a tools-only run
    expect(m.calls.some((c) => c.includes('install -g'))).toBe(false);
    expect(r.deferred?.some((d) => /yarn/i.test(d))).toBe(true);
  });

  it('pnpm is a checksum-verified download: a tools-only run installs it without a local yes', async () => {
    const { m, installer, deps, payload } = setup({
      'package.json': '{}',
      'pnpm-lock.yaml': '',
      '.nvmrc': '22',
    });
    answerAll(m, ownNode('v22.4.0'));
    installer.effects.set('node-pnpm', { answers: { 'pnpm --version': ok('12.30.1') } });
    const r = await ensureEnvironment(payload(access()), { ...deps, toolsOnly: true });
    expect(installer.calls).toEqual(['node-pnpm']);
    expect(r.tools.find((t) => t.tool === 'pnpm')).toMatchObject({ status: 'installed', version: '12.30.1' });
    expect(r.deferred?.some((d) => /pnpm/i.test(d) && d !== 'pnpm install')).toBeFalsy();
  });

  it('dependency steps never run in a tools-only run; each is listed for the local yes', async () => {
    const { m, deps, payload } = setup(
      { 'package.json': '{}', 'pnpm-lock.yaml': '', '.nvmrc': '20' },
      { dependencies: true },
    );
    answerAll(m, ownNode('v22.1.0'));
    m.answers.set('pnpm --version', ok('9.12.0'));
    m.answers.set('pnpm install', ok('Done in 3s'));
    const r = await ensureEnvironment(payload(access()), { ...deps, toolsOnly: true });
    expect(m.calls).not.toContain('pnpm install');
    expect(r.deferred).toContain('pnpm install');
  });

  it('a project with nothing to download needs no local yes (nothing deferred)', async () => {
    const { m, deps, payload } = setup({ 'package.json': '{}', '.nvmrc': '22' });
    answerAll(m, ownNode('v22.1.0'));
    const r = await ensureEnvironment(payload(access()), { ...deps, toolsOnly: true });
    expect(r.state).toBe('ready');
    expect(r.deferred).toBeUndefined();
  });

  describe('A12.4: dependency installs of the repositories accepted at setup', () => {
    const twoRepos = () => {
      const a = setup({ 'package.json': '{}', 'pnpm-lock.yaml': '', '.nvmrc': '20' }, { dependencies: true });
      const webDir = fixture({ 'package.json': '{}', 'pnpm-lock.yaml': '', '.nvmrc': '20' });
      a.deps.findRepo = async (remote: string) => ({
        localPath: remote === 'github.com/acme/web' ? webDir : a.repoDir,
      });
      answerAll(a.m, ownNode('v22.1.0'));
      a.m.answers.set('pnpm --version', ok('9.12.0'));
      a.m.answers.set('pnpm install', ok('Done in 3s'));
      const payload = a.payload(access());
      payload.repos.push({ repoId: REPO_B, name: 'web', remoteUrlNormalized: 'github.com/acme/web' });
      return { ...a, payload, webDir };
    };

    it('runs the allowed repository, defers the other and names its repository', async () => {
      const { m, deps, payload, repoDir } = twoRepos();
      const r = await ensureEnvironment(payload, {
        ...deps,
        toolsOnly: true,
        depsAllowed: (remote) => remote === 'github.com/acme/app',
      });
      expect(m.calls.filter((c) => c === 'pnpm install')).toHaveLength(1);
      expect(m.cwds.get('pnpm install')).toBe(repoDir);
      expect(r.deferred).toEqual(['pnpm install (web)']);
      expect(r.deferredDeps).toEqual({ 'pnpm install (web)': 'web' });
    });

    it('every repository allowed: nothing deferred', async () => {
      const { m, deps, payload } = twoRepos();
      const r = await ensureEnvironment(payload, { ...deps, toolsOnly: true, depsAllowed: () => true });
      expect(m.calls.filter((c) => c === 'pnpm install')).toHaveLength(2);
      expect(r.deferred).toBeUndefined();
      expect(r.deferredDeps).toBeUndefined();
    });

    it('a deferred tool defers every dependency step, even an allowed one', async () => {
      // Yarn still comes from an npm step, so a tools-only run defers it (pnpm is a checked download now)
      const { m, installer, deps, payload } = setup(
        { 'package.json': '{}', 'yarn.lock': '', '.nvmrc': '22' },
        { dependencies: true },
      );
      answerAll(m, ownNode('v18.19.0'));
      installer.effects.set('node', { answers: ownNode('v22.4.0') });
      const r = await ensureEnvironment(payload(access()), {
        ...deps,
        toolsOnly: true,
        depsAllowed: () => true,
      });
      expect(m.calls.some((c) => c.startsWith('yarn install'))).toBe(false);
      const step = r.deferred?.find((d) => d.startsWith('yarn install'));
      expect(step).toBeDefined();
      expect(r.deferred?.some((d) => /yarn/i.test(d) && d !== step)).toBe(true);
      // an accepted repository is held only by the deferred tool: it is not "added after Standard"
      expect(r.deferredDeps).toBeUndefined();
      expect(r.waitingOnTools?.[step as string]?.some((t) => /yarn/i.test(t))).toBe(true);
    });

    it('without depsAllowed the report is the same as before', async () => {
      const a = twoRepos();
      const before = await ensureEnvironment(a.payload, { ...a.deps, toolsOnly: true });
      expect(a.m.calls).not.toContain('pnpm install');
      expect(before.deferred).toEqual(['pnpm install (app)', 'pnpm install (web)']);
    });
  });

  it('`onlyTools` prepares only the named tool (aom toolchain ensure in the box)', async () => {
    const { m, installer, deps, payload } = setup({
      'package.json': '{}',
      'pnpm-lock.yaml': '',
      '.nvmrc': '22',
    });
    answerAll(m, ownNode('v18.19.0'));
    installer.effects.set('node', { answers: ownNode('v22.4.0') });
    const r = await ensureEnvironment(payload(access()), {
      ...deps,
      toolsOnly: true,
      onlyTools: ['node'],
      installDependencies: false,
    });
    expect(installer.calls).toEqual(['node']);
    expect(r.tools.map((t) => t.status)).toEqual(['installed']);
  });
});

describe('gate-fixes-3 (S2): `extraTools` adds a catalogued tool no repository uses', () => {
  it('Bun with no lockfile is installed when named in extraTools; without it nothing is needed', async () => {
    const { m, installer, deps, payload } = setup({ 'README.md': '# app' });
    m.answers.set('bun --version', { exitCode: 127, stdout: '', stderr: 'not found' });
    installer.effects.set('node-bun', { answers: { 'bun --version': ok('1.4.5') } });
    const none = await ensureEnvironment(payload(access()), {
      ...deps,
      toolsOnly: true,
      onlyTools: ['node-bun'],
    });
    expect(none.tools).toEqual([]);
    const r = await ensureEnvironment(payload(access()), {
      ...deps,
      toolsOnly: true,
      onlyTools: ['node-bun'],
      extraTools: ['node-bun'],
    });
    expect(installer.calls).toEqual(['node-bun']);
    expect(r.tools.map((t) => [t.tool, t.status])).toEqual([['Bun', 'installed']]);
  });

  it("a starter's Node.js pin (extraToolVersions): the system Node.js does not count, the pinned version is installed", async () => {
    const { m, installer, deps, payload } = setup({ 'README.md': '# app' });
    m.answers.set('node --version', ok('v22.24.0'));
    m.answers.set('npm --version', ok('10.9.4'));
    // without the pin the system Node.js passes (the "done 1 of 1" with no Node.js installed)
    const loose = await ensureEnvironment(payload(access()), {
      ...deps,
      toolsOnly: true,
      onlyTools: ['node'],
      extraTools: ['node'],
    });
    expect(loose.tools.map((t) => t.status)).toEqual(['ok']);
    expect(installer.calls).toEqual([]);
    installer.effects.set('node', { answers: ownNode('v22.23.5') });
    const r = await ensureEnvironment(payload(access()), {
      ...deps,
      toolsOnly: true,
      onlyTools: ['node'],
      extraTools: ['node'],
      extraToolVersions: { node: '22.23.5' },
    });
    expect(installer.calls).toEqual(['node']);
    expect(r.tools.map((t) => [t.tool, t.status, t.version])).toEqual([['Node.js', 'installed', '22.23.5']]);
  });

  it('pinParams: Node.js exact, Python major.minor, .NET major; nothing without a version', () => {
    expect(pinParams('node', '22.23.5')).toEqual({ nodeVersion: '22.23.5', nodeMajor: '22', nodeExact: '1' });
    expect(pinParams('python', '3.13.9')).toEqual({ pythonVersion: '3.13' });
    expect(pinParams('dotnet-sdk', '10.0.100')).toEqual({ sdkMajor: '10' });
    expect(pinParams('go', '1.25.5')).toEqual({});
    expect(pinParams('node', undefined)).toEqual({});
  });
});

describe('card 21: the Node.js pin (strict) and the Docker daemon check', () => {
  const PINNED = {
    'package.json': JSON.stringify({ packageManager: 'pnpm@12.8.1', engines: { node: '>=22.23' } }),
    'pnpm-lock.yaml': '',
    '.nvmrc': '22.23\n',
  };

  it("T1: an older system Node.js without npm is not accepted: Guildwise's own Node.js is installed, then pnpm as a checked download", async () => {
    const { m, installer, deps, payload } = setup(PINNED);
    m.answers.delete('npm --version');
    m.answers.set('node --version', ok('v22.22.1'));
    installer.effects.set('node', { answers: ownNode('v22.23.4') });
    installer.effects.set('node-pnpm', { answers: { 'pnpm --version': ok('12.30.1') } });
    const r = await ensureEnvironment(payload(access()), deps);
    expect(r.state).toBe('ready');
    expect(installer.calls).toEqual(['node', 'node-pnpm']);
    expect(r.tools[0]).toMatchObject({ tool: 'Node.js', status: 'installed', version: '22.23.4' });
    // the repository pins the vulnerable pnpm 12.8.1: the safe pinned version is installed instead
    expect(r.tools[1]).toMatchObject({ tool: 'pnpm', status: 'installed', version: '12.30.1' });
    // never a bare (system) npm, and no npm recipe for pnpm
    expect(m.calls.filter((c) => c.startsWith('npm ') || c.includes('install -g'))).toEqual([]);
    expect(r.logTail.join('\n')).toContain(
      "Node.js 22.23 is pinned: Guildwise's own Node.js is not installed yet (the system Node.js 22.22.1 is not used)",
    );
  });

  it('T2: a newer system Node.js with npm does not count either; our own Node.js at the pin is ok without asking the system one', async () => {
    const a = setup(PINNED);
    a.m.answers.set('node --version', ok('v24.1.0'));
    a.installer.effects.set('node', { answers: ownNode('v22.23.4') });
    const r1 = await ensureEnvironment(a.payload(access()), { ...a.deps, onlyTools: ['node'] });
    expect(a.installer.calls).toEqual(['node']);
    expect(r1.tools[0]).toMatchObject({ status: 'installed', version: '22.23.4' });

    const b = setup(PINNED);
    answerAll(b.m, ownNode('v22.23.4'));
    b.m.answers.set('pnpm --version', ok('12.30.1'));
    const r2 = await ensureEnvironment(b.payload(access()), b.deps);
    expect(r2.state).toBe('ready');
    expect(r2.tools[0]).toMatchObject({ tool: 'Node.js', status: 'ok', version: '22.23.4' });
    expect(b.installer.calls).toEqual([]);
    expect(b.m.calls).toContain(`${TC_NPM} --version`);
    expect(b.m.calls.some((c) => c.startsWith('node ') || c.startsWith('npm '))).toBe(false);
  });

  it.each([
    ['the repository pins 12.8.1', PINNED],
    ['no pin', { 'package.json': '{}', 'pnpm-lock.yaml': '', '.nvmrc': '22.23\n' }],
  ])(
    'GHSA-jg5c-8mvg-5wph: pnpm 12.8.1 is upgraded in a tools-only run through the checked download (%s)',
    async (_, files) => {
      const { m, installer, deps, payload } = setup(files);
      answerAll(m, ownNode('v22.23.4'));
      m.answers.set('pnpm --version', ok('12.8.1'));
      installer.effects.set('node-pnpm', { answers: { 'pnpm --version': ok('12.30.1') } });
      const r = await ensureEnvironment(payload(access()), { ...deps, toolsOnly: true });
      expect(installer.calls).toEqual(['node-pnpm']);
      expect(r.tools.find((t) => t.tool === 'pnpm')).toMatchObject({
        status: 'installed',
        version: '12.30.1',
      });
      expect(r.tools.find((t) => t.tool === 'pnpm')?.detail).toContain('checksum-verified');
    },
  );

  it('a vulnerable pnpm is reported with the version Guildwise needs; a failed download keeps it and says so', async () => {
    const a = setup(PINNED);
    answerAll(a.m, ownNode('v22.23.4'));
    a.m.answers.set('pnpm --version', ok('12.8.1'));
    const held = await ensureEnvironment(a.payload(access({ allowInstall: false })), a.deps);
    const line = held.tools.find((t) => t.tool === 'pnpm');
    expect(line?.status).toBe('needs_access');
    expect(`${line?.detail}`).toContain('GHSA-jg5c-8mvg-5wph');
    expect(`${line?.detail}`).toContain('Guildwise needs 12.10.0 or newer');

    const b = setup(PINNED);
    answerAll(b.m, ownNode('v22.23.4'));
    b.m.answers.set('pnpm --version', ok('12.8.1'));
    b.installer.effects.set('node-pnpm', {
      answers: {},
      result: { ok: false, detail: 'checksum mismatch: refused (pnpm-12.30.1.tgz)' },
    });
    const r = await ensureEnvironment(b.payload(access()), { ...b.deps, toolsOnly: true });
    expect(r.tools.find((t) => t.tool === 'pnpm')).toMatchObject({
      status: 'failed',
      detail: 'checksum mismatch: refused (pnpm-12.30.1.tgz)',
    });
    // the old pnpm still answers: nothing replaced it
    expect(await b.m.run('pnpm', ['--version'])).toMatchObject({ stdout: '12.8.1' });
  });

  it('T2: our own Node.js without its npm is not ok (npm is missing beside Node.js)', async () => {
    const { m, deps, payload } = setup(PINNED);
    m.answers.set(`${TC_NODE} --version`, ok('v22.23.4'));
    const r = await ensureEnvironment(payload(access({ allowInstall: false })), deps);
    expect(r.tools[0]).toMatchObject({ tool: 'Node.js', status: 'needs_access' });
    expect(r.tools[0]?.detail).toBe('npm is missing beside Node.js 22.23.4');
  });

  it('T2b: with no pin the Node.js on PATH counts, with its npm; on Windows a pin keeps the PATH check', async () => {
    const a = setup({ 'package.json': '{}' });
    a.m.answers.set('node --version', ok('v22.1.0'));
    const r = await ensureEnvironment(a.payload(access()), a.deps);
    expect(r.tools[0]).toMatchObject({ tool: 'Node.js', status: 'ok', version: '22.1.0' });
    expect(a.m.calls).toEqual(expect.arrayContaining(['node --version', 'npm --version']));
    expect(a.m.calls.some((c) => c.startsWith(TC_NODE))).toBe(false);

    const noNpm = setup({ 'package.json': '{}' });
    noNpm.m.answers.delete('npm --version');
    noNpm.m.answers.set('node --version', ok('v22.1.0'));
    const r0 = await ensureEnvironment(noNpm.payload(access({ allowInstall: false })), noNpm.deps);
    expect(r0.tools[0]?.detail).toBe('npm is missing beside Node.js 22.1.0');

    const w = setup({ 'package.json': '{}', '.nvmrc': '22.23' }, { platform: 'win32' });
    w.m.answers.set('node --version', ok('v22.23.0'));
    const rw = await ensureEnvironment(w.payload(access()), w.deps);
    expect(rw.tools[0]).toMatchObject({ tool: 'Node.js', status: 'ok', version: '22.23.0' });
    expect(w.m.calls.some((c) => c.startsWith(TC_NODE) || c.startsWith(TC_NPM))).toBe(false);
  });

  it('T8: a pin without "Install packages and tools" needs access and names the switch and where it is', async () => {
    const { m, installer, deps, payload } = setup(PINNED);
    m.answers.set('node --version', ok('v22.22.1'));
    const r = await ensureEnvironment(payload(access({ allowInstall: false })), deps);
    expect(r.state).toBe('needs_access');
    expect(r.tools[0]).toMatchObject({ tool: 'Node.js', status: 'needs_access' });
    expect(r.tools[0]?.detail).toContain('Node.js 22.23 is pinned');
    expect(r.tools[0]?.fix).toContain('Turn on "Install packages and tools"');
    expect(r.tools[0]?.fix).toContain("this computer's DevOps engineer (website, Computers page)");
    expect(r.tools[0]?.fix).not.toContain('Or do it yourself');
    expect(installer.calls).toEqual([]);
  });

  const DAEMON = { ok: true as const, version: '27.3.1', socket: '/run/docker-svc/docker.sock' };

  it('T5: the Docker daemon check is the runner\'s own (dockerDaemon): ok via the socket, no "docker info" anywhere', async () => {
    const { m, deps, payload } = setup({ Dockerfile: '' });
    m.answers.set('docker --version', ok('Docker version 27.3.1'));
    let asked = 0;
    const r = await ensureEnvironment(payload(access({ allowDocker: true })), {
      ...deps,
      dockerDaemon: async () => {
        asked++;
        return DAEMON;
      },
    });
    expect(r.state).toBe('ready');
    expect(asked).toBe(1);
    expect(r.tools[1]).toMatchObject({
      tool: 'Docker daemon',
      status: 'ok',
      version: '27.3.1',
      detail: 'via /run/docker-svc/docker.sock',
    });
    expect(m.calls.some((c) => c.startsWith('docker info'))).toBe(false);
  });

  it('T6: a failed daemon check reports its cause (not "system dependency"); permission denied stays the installer\'s', async () => {
    const run = async (daemon: () => Promise<DockerDaemonResult>) => {
      const { m, deps, payload } = setup({ Dockerfile: '' });
      m.answers.set('docker --version', ok('Docker version 27.3.1'));
      const r = await ensureEnvironment(payload(access({ allowDocker: true })), {
        ...deps,
        dockerDaemon: daemon,
      });
      expect(m.calls.some((c) => c.startsWith('docker info'))).toBe(false);
      return r.tools[1];
    };
    const gone = await run(async () => ({ ok: false, cause: 'no Docker socket at /x' }));
    expect(gone).toMatchObject({ tool: 'Docker daemon', status: 'failed', detail: 'no Docker socket at /x' });
    expect(gone?.detail).not.toBe(SYSTEM_DEPENDENCY);
    expect(gone?.fix).toContain('set up by the installer: re-run it');

    const denied = await run(async () => ({ ok: false, cause: 'permission denied on /x' }));
    expect(denied).toMatchObject({
      status: 'failed',
      detail: "the Guildwise app's user may not use Docker (permission denied)",
    });
    expect(denied?.fix).toContain('set up by the installer: re-run it');

    const thrown = await run(async () => {
      throw new Error('boom');
    });
    expect(thrown).toMatchObject({ status: 'failed', detail: 'boom' });
  });
});

describe('the tool manager decides tool installs (organization policy)', () => {
  const withManager = (level: ComputerLevel, policy: ToolPolicy) => {
    const t = setup({ 'package.json': '{}', '.nvmrc': '22\n' });
    answerAll(t.m, ownNode('v18.19.0'));
    t.installer.effects.set('node', { answers: ownNode('v22.4.0') });
    const raised: string[] = [];
    const manager = new ToolManager({
      store: new InstalledStore(join(tmp('tools-state-'), 'tools.json')),
      installer: t.installer,
      root: toolchainsRoot(),
      platform: 'linux',
      arch: 'x64',
      level: () => level,
      raise: async (r) => {
        raised.push(r.need.id);
      },
    });
    const deps = { ...t.deps, toolManager: { manager, ctx: { projectId: PROJECT, orgId: PROJECT, policy } } };
    return { ...t, deps, raised };
  };

  it('Balanced and the trusted list: Node.js installs with no question and no Desk request', async () => {
    const { installer, deps, payload, raised } = withManager('balanced', 'trusted');
    const r = await ensureEnvironment(payload(access()), deps);
    expect(r.state).toBe('ready');
    expect(installer.calls).toEqual(['node']);
    expect(raised).toEqual([]);
  });

  it('Strict: one Desk request for Node.js, nothing installed, and the project says it is waiting', async () => {
    const { installer, deps, payload, raised } = withManager('strict', 'trusted');
    const r = await ensureEnvironment(payload(access()), deps);
    expect(installer.calls).toEqual([]);
    expect(raised).toEqual(['node']);
    expect(r.state).toBe('needs_access');
    expect(r.tools[0]?.detail).toContain('Waiting for your answer on the Desk');
    // a second check does not raise a second item
    await ensureEnvironment(payload(access()), deps);
    expect(raised).toEqual(['node']);
  });

  it('the ask policy on Balanced: the trusted tool still waits for one Desk answer', async () => {
    const { installer, deps, payload, raised } = withManager('balanced', 'ask');
    const r = await ensureEnvironment(payload(access()), deps);
    expect(installer.calls).toEqual([]);
    expect(raised).toEqual(['node']);
    expect(r.state).toBe('needs_access');
  });

  it('never: nothing installed, no request, and the reason is plain', async () => {
    const { installer, deps, payload, raised } = withManager('balanced', 'never');
    const r = await ensureEnvironment(payload(access()), deps);
    expect(installer.calls).toEqual([]);
    expect(raised).toEqual([]);
    expect(r.tools[0]?.status).toBe('failed');
    expect(r.tools[0]?.detail).toContain('Never install');
  });

  const twoProjects = () => {
    const t = setup({ 'package.json': '{}', '.nvmrc': '22\n' });
    answerAll(t.m, ownNode('v18.19.0'));
    const store = new InstalledStore(join(tmp('tools-state-'), 'tools.json'));
    const manager = new ToolManager({
      store,
      installer: t.installer,
      root: toolchainsRoot(),
      platform: 'linux',
      arch: 'x64',
      level: () => 'balanced',
      raise: async () => {},
    });
    const run = (projectId: string) =>
      ensureEnvironment(
        { ...t.payload(access()), projectId },
        { ...t.deps, toolManager: { manager, ctx: { projectId, orgId: PROJECT, policy: 'trusted' } } },
      );
    return { ...t, store, run };
  };
  const PROJECT_2 = '0190aaaa-0000-7000-8000-000000000002';

  it('a second project using the installed tool is recorded on the same entry, with no second install', async () => {
    const t = twoProjects();
    t.installer.effects.set('node', { answers: ownNode('v22.4.0') });
    expect((await t.run(PROJECT)).state).toBe('ready');
    expect((await t.run(PROJECT_2)).state).toBe('ready');
    expect(t.installer.calls).toEqual(['node']);
    expect(t.store.list()).toMatchObject([{ id: 'node', projects: [PROJECT_2, PROJECT] }]);
    expect(t.store.report()).toMatchObject([
      { toolId: 'node', state: 'installed', projectIds: [PROJECT_2, PROJECT] },
    ]);
  });

  it('a failed trusted install is recorded, so Settings > Tools shows the failed state', async () => {
    const t = twoProjects();
    t.installer.effects.set('node', {
      answers: {},
      result: { ok: false, detail: 'checksum mismatch for node-v22.tar.xz' },
    });
    const r = await t.run(PROJECT);
    expect(r.tools[0]?.status).toBe('failed');
    expect(t.store.report()).toMatchObject([
      { toolId: 'node', state: 'failed', projectIds: [PROJECT], failure: { code: 'checksum_failed' } },
    ]);
    // the next good install clears it
    t.installer.effects.set('node', { answers: ownNode('v22.4.0') });
    expect((await t.run(PROJECT)).state).toBe('ready');
    expect(t.store.report()).toMatchObject([{ toolId: 'node', state: 'installed' }]);
    expect(t.store.report()).toHaveLength(1);
  });

  /** Node.js 22.23.5 (the trusted version) installed through the manager for the first project. */
  const nodeRecorded = async () => {
    const t = twoProjects();
    const raised: string[] = [];
    const manager = new ToolManager({
      store: t.store,
      installer: t.installer,
      root: toolchainsRoot(),
      platform: 'linux',
      arch: 'x64',
      level: () => 'balanced',
      raise: async (r) => {
        raised.push(`${r.need.id}@${r.version}`);
      },
    });
    const run = () =>
      ensureEnvironment(t.payload(access()), {
        ...t.deps,
        toolManager: { manager, ctx: { projectId: PROJECT, orgId: PROJECT, policy: 'trusted' } },
      });
    t.installer.effects.set('node', { answers: ownNode('v22.23.5') });
    expect((await run()).state).toBe('ready');
    expect(t.store.list()).toMatchObject([{ id: 'node', version: '22.23.5' }]);
    return { ...t, manager, raised, run };
  };

  it('a project that needs a newer Node.js than the recorded one asks first, then the resolver installs it', async () => {
    const t = await nodeRecorded();
    writeFileSync(join(t.repoDir, '.nvmrc'), '24\n');
    const held = await t.run();
    // Node.js 24 is not the trusted entry (22.23.5): one Desk item, nothing installed, not a failure
    expect(held.state).toBe('needs_access');
    expect(held.tools[0]).toMatchObject({ status: 'needs_access' });
    expect(held.tools[0]?.detail).toContain('Waiting for your answer on the Desk');
    expect(t.raised).toEqual(['node@24']);
    expect(t.installer.calls).toEqual(['node']);
    await t.run();
    expect(t.raised).toEqual(['node@24']);
    // the owner says yes: the next check installs it with the tool's own resolver
    const req = t.store.requests().find((r) => r.state === 'waiting');
    expect(req).toBeDefined();
    expect(t.manager.accept(req?.requestId ?? '', 'local')).toMatchObject({ status: 'approved' });
    t.installer.effects.set('node', { answers: ownNode('v24.11.0') });
    const done = await t.run();
    expect(done.state).toBe('ready');
    expect(done.tools[0]).toMatchObject({ status: 'installed', version: '24.11.0' });
    expect(t.installer.calls).toEqual(['node', 'node']);
    expect(t.store.list().map((x) => [x.id, x.version, x.source])).toEqual(
      expect.arrayContaining([
        ['node', '22.23.5', 'trusted'],
        ['node', '24.11.0', 'approved'],
      ]),
    );
  });

  it('a recorded tool that is broken (npm gone beside Node.js) is installed again, not reported failed', async () => {
    const t = await nodeRecorded();
    t.m.answers.set(TC_NPM + ' --version', fail());
    t.installer.effects.set('node', { answers: ownNode('v22.23.5') });
    const r = await t.run();
    expect(r.state).toBe('ready');
    expect(r.tools[0]).toMatchObject({ status: 'installed' });
    expect(t.installer.calls).toEqual(['node', 'node']);
    expect(t.raised).toEqual([]);
  });

  it('without a policy the install runs as before', async () => {
    const t = setup({ 'package.json': '{}', '.nvmrc': '22\n' });
    answerAll(t.m, ownNode('v18.19.0'));
    t.installer.effects.set('node', { answers: ownNode('v22.4.0') });
    const r = await ensureEnvironment(t.payload(access()), t.deps);
    expect(r.state).toBe('ready');
    expect(t.installer.calls).toEqual(['node']);
  });
});
