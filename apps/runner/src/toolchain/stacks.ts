import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { detectAndroid, platformPackage } from './android.ts';
import {
  GRADLE_WRAPPER_TOOL_ID,
  hasWrapperParams,
  refusedOf,
  wrapperParams,
  wrappersOf,
} from './gradle-wrapper.ts';
import { PNPM_VERSION } from './pins.ts';
import {
  chromiumBuildFor,
  detectPlaywright,
  playwrightBrowsersPath,
  playwrightChromiumUserInstall,
  playwrightVersionFor,
} from './playwright.ts';
import { pnpmInstallVersion, pnpmMinVersion, pnpmRefusal, pnpmVulnerable } from './pnpm.ts';
import {
  androidCmdlineUserInstall,
  bunUserInstall,
  dotnetUserInstall,
  goUserInstall,
  gradleUserInstall,
  jdkUserInstall,
  mavenUserInstall,
  nodeUserInstall,
  pnpmUserInstall,
  pythonUserInstall,
  rustUserInstall,
  uvToolUserInstall,
  uvUserInstall,
} from './sources.ts';
import type {
  Check,
  DepStep,
  Detection,
  Manager,
  Params,
  Platform,
  RepoView,
  StackSpec,
  Step,
  ToolSpec,
} from './types.ts';
import { accountHome, toolchainsRoot } from './user-install.ts';
import { versionAtLeast } from './version.ts';

// ------------------------------------------------------------------------------------------------ helpers

const findFiles = (repo: RepoView, re: RegExp): string[] => repo.files.filter((f) => re.test(f));
const rootFile = (repo: RepoView, name: string): boolean => repo.files.includes(name);
const readAll = (repo: RepoView, files: string[]): string =>
  files
    .slice(0, 40)
    .map((f) => repo.read(f) ?? '')
    .join('\n');

/** `8` from `net8.0`, `net8.0-android`, `netcoreapp3.1` (3), `net48` (none: .NET Framework). */
function majorOfTfm(tfm: string): number | undefined {
  const m = /^net(?:coreapp)?(\d+)\.(\d+)/i.exec(tfm.trim());
  return m?.[1] ? Number(m[1]) : undefined;
}

function dotnetTargets(repo: RepoView): { tfms: string[]; projects: string[]; text: string } {
  const projects = findFiles(repo, /\.(cs|fs|vb)proj$/i);
  const props = findFiles(repo, /(^|\/)Directory\.Build\.(props|targets)$/i);
  const text = readAll(repo, [...projects, ...props]);
  const tfms: string[] = [];
  for (const m of text.matchAll(/<TargetFrameworks?>([^<]+)<\/TargetFrameworks?>/gi))
    for (const t of (m[1] ?? '').split(';')) if (t.trim() && !t.includes('$(')) tfms.push(t.trim());
  return { tfms, projects, text };
}

/** The SDK major: `global.json` first, else the highest target framework of the projects. */
function dotnetSdkMajor(repo: RepoView, tfms: string[]): string | undefined {
  for (const g of findFiles(repo, /(^|\/)global\.json$/i)) {
    try {
      const v = (JSON.parse(repo.read(g) ?? '{}') as { sdk?: { version?: string } }).sdk?.version;
      const m = v ? /^(\d+)\./.exec(v) : null;
      if (m?.[1]) return m[1];
    } catch {
      // a broken global.json is the repository's problem; fall through to the target frameworks
    }
  }
  const majors = tfms.map(majorOfTfm).filter((n): n is number => n !== undefined);
  return majors.length ? String(Math.max(...majors)) : undefined;
}

/** Exact `global.json` SDK version and roll-forward policy (the first global.json), and the target framework majors. */
function dotnetNeedParams(repo: RepoView, tfms: string[]): Params {
  const out: Params = {};
  for (const g of findFiles(repo, /(^|\/)global\.json$/i)) {
    try {
      const sdk = (JSON.parse(repo.read(g) ?? '{}') as { sdk?: { version?: string; rollForward?: string } })
        .sdk;
      if (sdk?.version && /^\d+\.\d+\.\d+/.test(sdk.version)) {
        out.globalVersion = sdk.version;
        if (sdk.rollForward) out.rollForward = sdk.rollForward;
        break;
      }
    } catch {
      // a broken global.json is the repository's problem
    }
  }
  const majors = [...new Set(tfms.map(majorOfTfm).filter((n): n is number => n !== undefined))].sort(
    (a, b) => a - b,
  );
  if (majors.length) out.tfmMajors = majors.join(',');
  return out;
}

/** What `dotnet restore` is pointed at: the solution at the root, else the single root project, else the first project. */
function dotnetRestoreTarget(repo: RepoView): string | undefined {
  const root = (re: RegExp) => repo.files.filter((f) => !f.includes('/') && re.test(f));
  return (
    root(/\.slnx?$/i)[0] ??
    root(/\.(cs|fs|vb)proj$/i)[0] ??
    findFiles(repo, /\.slnx?$/i)[0] ??
    findFiles(repo, /\.(cs|fs|vb)proj$/i)[0]
  );
}

const dotnetDeps = (d: Detection): DepStep[] => [
  {
    name: 'dotnet restore',
    cmd: 'dotnet',
    args: ['restore', ...(d.params.restore ? [d.params.restore] : [])],
    after: ['dotnet-sdk'],
  },
];

/** The Android API level a `net8.0-android` / `net8.0-android34.0` target framework asks for. */
function androidApiOfTfm(tfm: string): string | undefined {
  const explicit = /-android(\d+)(?:\.\d+)?$/i.exec(tfm)?.[1];
  if (explicit) return explicit;
  if (!/-android$/i.test(tfm)) return undefined;
  const major = majorOfTfm(tfm);
  // The default Android API level of each .NET release.
  return major === 8 ? '34' : major === 9 ? '35' : major && major >= 10 ? '36' : undefined;
}

// ------------------------------------------------------------------------------------------------ stacks

const dotnet: StackSpec = {
  id: 'dotnet',
  name: '.NET',
  detect: (repo) => {
    const { tfms, projects } = dotnetTargets(repo);
    const global = findFiles(repo, /(^|\/)global\.json$/i);
    const slns = findFiles(repo, /\.slnx?$/i);
    if (!projects.length && !global.length && !slns.length) return null;
    const sdk = dotnetSdkMajor(repo, tfms);
    const restore = dotnetRestoreTarget(repo);
    return {
      id: 'dotnet',
      name: '.NET',
      evidence: projects[0] ?? global[0] ?? (slns[0] as string),
      params: {
        ...(sdk ? { sdkMajor: sdk } : {}),
        ...(restore ? { restore } : {}),
        ...dotnetNeedParams(repo, tfms),
      },
    };
  },
  tools: () => ['dotnet-sdk'],
  deps: (d) => dotnetDeps(d),
};

/** MAUI: `<UseMaui>`, a Microsoft.Maui package, or a MAUI platform target framework. */
const dotnetMaui: StackSpec = {
  id: 'dotnet-maui',
  name: '.NET MAUI',
  detect: (repo) => {
    const { tfms, projects, text } = dotnetTargets(repo);
    if (!projects.length) return null;
    const useMaui = /<UseMaui>\s*true\s*<\/UseMaui>/i.test(text) || /Include="Microsoft\.Maui\./i.test(text);
    const platformTfm = tfms.some((t) => /-(android|ios|maccatalyst|tizen|windows10)/i.test(t));
    if (!useMaui && !(platformTfm && /maui/i.test(text))) return null;
    const has = (re: RegExp) => tfms.some((t) => re.test(t));
    const sdk = dotnetSdkMajor(repo, tfms);
    const restore = dotnetRestoreTarget(repo);
    const api = tfms.map(androidApiOfTfm).find((a) => a !== undefined);
    const evidence = projects.find((p) => /UseMaui/i.test(repo.read(p) ?? '')) ?? (projects[0] as string);
    // Which platform workloads the target frameworks ask for; `tfms` lists nothing when they come from a property.
    const wantsAndroid = has(/-android/i) || tfms.length === 0;
    return {
      id: 'dotnet-maui',
      name: '.NET MAUI',
      evidence,
      params: {
        ...(sdk ? { sdkMajor: sdk } : {}),
        ...dotnetNeedParams(repo, tfms),
        ...(restore ? { restore } : {}),
        // The build-tools .NET for Android uses by default (`AndroidSdkBuildToolsVersion`) is `<API>.0.0`.
        ...(api ? { androidApi: api, androidApiFrom: evidence, buildTools: `${api}.0.0` } : {}),
        ...(wantsAndroid && !api
          ? {
              androidApiUnread: `${evidence}: ${
                tfms.length
                  ? `the Android target framework (${tfms.find((t) => /-android/i.test(t))}) names no API level`
                  : 'the Android target framework comes from a property'
              }`,
            }
          : {}),
        ...(wantsAndroid ? { android: '1' } : {}),
        ...(has(/-ios/i) ? { ios: '1' } : {}),
        ...(has(/-maccatalyst/i) ? { maccatalyst: '1' } : {}),
        ...(has(/-windows10/i) ? { windows: '1' } : {}),
      },
    };
  },
  tools: (d, platform) => [
    'dotnet-sdk',
    // The `maui` workload does not exist on Linux (only Android can be built there): `maui-android`.
    platform === 'linux' ? 'dotnet-workload-maui-android' : 'dotnet-workload-maui',
    ...(d.params.android && platform !== 'linux' ? ['dotnet-workload-android'] : []),
    ...(d.params.ios && platform === 'darwin' ? ['dotnet-workload-ios'] : []),
    ...(d.params.maccatalyst && platform === 'darwin' ? ['dotnet-workload-maccatalyst'] : []),
    ...(d.params.android ? ['jdk', ...ANDROID_SDK_TOOLS] : []),
  ],
  deps: (d) => dotnetDeps(d),
};

/** Tool ids of the Android SDK pieces (D6), in install order. */
const ANDROID_SDK_TOOLS = [
  'android-cmdline-tools',
  'android-platform-tools',
  'android-platform',
  'android-build-tools',
];

/**
 * A native Android project: a Gradle module applying the Android plugin (directly or through the version catalog) or
 * with `src/main/AndroidManifest.xml`, at the root or in a subfolder (`android.ts`).
 */
const android: StackSpec = {
  id: 'android',
  name: 'Android',
  detect: (repo) => {
    const d = detectAndroid(repo);
    return d && { ...d, params: { ...d.params, ...wrapperParams(repo) } };
  },
  tools: (d) => [
    'jdk',
    ...(hasWrapperParams(d.params) ? [GRADLE_WRAPPER_TOOL_ID] : []),
    ...ANDROID_SDK_TOOLS,
  ],
};

const NODE_LOCKS: Array<[string, string]> = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lockb', 'bun'],
  ['bun.lock', 'bun'],
  ['package-lock.json', 'npm'],
];

const PIN = /^v?(\d+(?:\.\d+){0,2})/;

/**
 * card 21: the Node.js version the repository pins, as written (`22.23`, `22.23.1`): the highest of `.nvmrc`,
 * `.node-version`, `.tool-versions` (`nodejs` or `node`) and the lower bound of `engines.node`. An alias (`lts/*`) pins
 * nothing, and neither does an upper bound (`<24`).
 */
function nodePin(repo: RepoView, engines: unknown): string | undefined {
  const found: string[] = [];
  for (const f of ['.nvmrc', '.node-version']) {
    const v = PIN.exec((repo.read(f) ?? '').trim())?.[1];
    if (v) found.push(v);
  }
  const tv = /^(?:nodejs|node)[ \t]+v?(\d+(?:\.\d+){0,2})/m.exec(repo.read('.tool-versions') ?? '')?.[1];
  if (tv) found.push(tv);
  if (typeof engines === 'string')
    for (const m of engines.matchAll(/(<|>|=|~|\^)?=?\s*v?(\d+(?:\.\d+){0,2})/g))
      if (m[1] !== '<' && m[2]) {
        found.push(m[2]);
        break;
      }
  return found.reduce<string | undefined>((hi, v) => (hi && versionAtLeast(hi, v) ? hi : v), undefined);
}

const node: StackSpec = {
  id: 'node',
  name: 'Node.js',
  detect: (repo) => {
    if (!rootFile(repo, 'package.json')) return null;
    const params: Params = {};
    let pkg: { packageManager?: string; engines?: { node?: string }; scripts?: Record<string, unknown> } = {};
    try {
      pkg = JSON.parse(repo.read('package.json') ?? '{}');
    } catch {
      // unreadable package.json: still a Node project
    }
    const pm =
      /^(pnpm|yarn|npm|bun)@/.exec(pkg.packageManager ?? '')?.[1] ??
      NODE_LOCKS.find(([f]) => rootFile(repo, f))?.[1];
    params.pm = pm ?? 'npm';
    const pinned = /^(?:pnpm|yarn)@(\d+(?:\.\d+)*)/.exec(pkg.packageManager ?? '')?.[1];
    if (pinned) params.pmVersion = pinned;
    const pin = nodePin(repo, pkg.engines?.node);
    if (pin) {
      params.nodeVersion = pin;
      params.nodeMajor = pin.split('.')[0];
    }
    const build = pkg.scripts?.build;
    if (typeof build === 'string' && build.trim()) params.buildScript = '1';
    return { id: 'node', name: 'Node.js', evidence: 'package.json', params };
  },
  build: (d) => {
    if (!d.params.buildScript) return [];
    const pm = d.params.pm ?? 'npm';
    return [
      {
        name: `${pm} run build`,
        cmd: pm,
        args: ['run', 'build'],
        after: ['node', ...(pm === 'npm' ? [] : [`node-${pm}`])],
      },
    ];
  },
  tools: (d) => ['node', ...(d.params.pm === 'npm' ? [] : [`node-${d.params.pm}`])],
  deps: (d) => {
    const pm = d.params.pm ?? 'npm';
    return [
      {
        name: `${pm} install`,
        cmd: pm,
        args: ['install'],
        after: ['node', ...(pm === 'npm' ? [] : [`node-${pm}`])],
      },
    ];
  },
};

/** An E2E suite (a Playwright config or `@playwright/test`): its Chromium must be there, at the lockfile's version. */
const playwright: StackSpec = {
  id: 'playwright',
  name: 'Playwright (E2E)',
  role: 'support',
  detect: detectPlaywright,
  tools: () => ['playwright-chromium'],
};

const python: StackSpec = {
  id: 'python',
  name: 'Python',
  detect: (repo) => {
    const marker =
      ['pyproject.toml', 'Pipfile', 'setup.py', 'setup.cfg', 'poetry.lock', 'uv.lock'].find((f) =>
        rootFile(repo, f),
      ) ?? findFiles(repo, /(^|\/)requirements[^/]*\.txt$/i)[0];
    if (!marker) return null;
    const py = repo.read('pyproject.toml') ?? '';
    const params: Params = {};
    if (rootFile(repo, 'uv.lock') || /\[tool\.uv\]/.test(py)) params.manager = 'uv';
    else if (rootFile(repo, 'poetry.lock') || /\[tool\.poetry\]/.test(py)) params.manager = 'poetry';
    else if (rootFile(repo, 'Pipfile')) params.manager = 'pipenv';
    const req = /requires-python\s*=\s*"[^"\d]*(\d+\.\d+)/.exec(py)?.[1];
    const pv = /^(?:python-)?(\d+\.\d+)/m.exec(repo.read('.python-version') ?? '')?.[1];
    const v = pv ?? req;
    if (v) params.pythonVersion = v;
    const reqFile = findFiles(repo, /^requirements[^/]*\.txt$/i).sort((a, b) => a.length - b.length)[0];
    if (reqFile) params.requirements = reqFile;
    if (rootFile(repo, 'pyproject.toml') || rootFile(repo, 'setup.py')) params.installable = '1';
    return { id: 'python', name: 'Python', evidence: marker, params };
  },
  tools: (d) => ['python', 'python-venv', ...(d.params.manager ? [`python-${d.params.manager}`] : [])],
  deps: (d, platform) => {
    const m = d.params.manager;
    if (m === 'uv') return [{ name: 'uv sync', cmd: 'uv', args: ['sync'], after: ['python-uv'] }];
    if (m === 'poetry')
      return [{ name: 'poetry install', cmd: 'poetry', args: ['install'], after: ['python-poetry'] }];
    if (m === 'pipenv')
      return [
        { name: 'pipenv install', cmd: 'pipenv', args: ['install', '--dev'], after: ['python-pipenv'] },
      ];
    // Plain pip: into the project's own virtual environment, never into the system Python.
    const py = platform === 'win32' ? 'python' : 'python3';
    const venvPip = platform === 'win32' ? '.venv\\Scripts\\pip.exe' : '.venv/bin/pip';
    const steps: DepStep[] = [];
    if (!d.params.requirements && !d.params.installable) return steps;
    steps.push({
      name: 'create .venv',
      cmd: py,
      args: ['-m', 'venv', '.venv'],
      after: ['python', 'python-venv'],
    });
    if (d.params.requirements)
      steps.push({
        name: `pip install -r ${d.params.requirements}`,
        cmd: venvPip,
        args: ['install', '-r', d.params.requirements],
        after: ['python'],
      });
    if (d.params.installable)
      steps.push({ name: 'pip install -e .', cmd: venvPip, args: ['install', '-e', '.'], after: ['python'] });
    return steps;
  },
};

const docker: StackSpec = {
  id: 'docker',
  name: 'Docker',
  role: 'support',
  detect: (repo) => {
    const f = findFiles(
      repo,
      /(^|\/)(Dockerfile(\.(?!md$|txt$)[\w-]+)?|docker-compose(\.[\w.-]+)?\.ya?ml|compose(\.[\w.-]+)?\.ya?ml)$/i,
    )[0];
    return f ? { id: 'docker', name: 'Docker', evidence: f, params: {} } : null;
  },
  tools: () => ['docker', 'docker-daemon'],
};

const go: StackSpec = {
  id: 'go',
  name: 'Go',
  detect: (repo) => {
    if (!rootFile(repo, 'go.mod')) return null;
    const v = /^go\s+(\d+\.\d+)/m.exec(repo.read('go.mod') ?? '')?.[1];
    return { id: 'go', name: 'Go', evidence: 'go.mod', params: v ? { goVersion: v } : {} };
  },
  tools: () => ['go'],
  deps: () => [{ name: 'go mod download', cmd: 'go', args: ['mod', 'download'], after: ['go'] }],
};

const rust: StackSpec = {
  id: 'rust',
  name: 'Rust',
  detect: (repo) =>
    rootFile(repo, 'Cargo.toml') ? { id: 'rust', name: 'Rust', evidence: 'Cargo.toml', params: {} } : null,
  tools: () => ['rust'],
  deps: () => [{ name: 'cargo fetch', cmd: 'cargo', args: ['fetch'], after: ['rust'] }],
};

function javaMajor(text: string): string | undefined {
  const m =
    /<(?:maven\.compiler\.(?:release|source|target)|java\.version)>\s*(?:1\.)?(\d+)\s*</.exec(text) ??
    /JavaVersion\.VERSION_(?:1_)?(\d+)/.exec(text) ??
    /(?:sourceCompatibility|jvmTarget|languageVersion)[^\d\n]*(?:1\.)?(\d+)/.exec(text);
  return m?.[1];
}

const maven: StackSpec = {
  id: 'maven',
  name: 'Java (Maven)',
  detect: (repo) => {
    if (!rootFile(repo, 'pom.xml')) return null;
    const j = javaMajor(repo.read('pom.xml') ?? '');
    return {
      id: 'maven',
      name: 'Java (Maven)',
      evidence: 'pom.xml',
      params: { ...(j ? { javaMajor: j } : {}), ...(rootFile(repo, 'mvnw') ? { wrapper: '1' } : {}) },
    };
  },
  tools: (d) => ['jdk', ...(d.params.wrapper ? [] : ['maven'])],
  deps: (d, platform) => [
    d.params.wrapper
      ? {
          name: 'mvnw dependency:resolve',
          cmd: platform === 'win32' ? 'mvnw.cmd' : './mvnw',
          args: ['-B', '-q', 'dependency:resolve'],
          after: ['jdk'],
        }
      : {
          name: 'mvn dependency:resolve',
          cmd: 'mvn',
          args: ['-B', '-q', 'dependency:resolve'],
          after: ['maven'],
        },
  ],
};

const gradle: StackSpec = {
  id: 'gradle',
  name: 'Java (Gradle)',
  detect: (repo) => {
    const f = ['build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts'].find((n) =>
      rootFile(repo, n),
    );
    if (!f) return null;
    const j = javaMajor(`${repo.read('build.gradle') ?? ''}\n${repo.read('build.gradle.kts') ?? ''}`);
    return {
      id: 'gradle',
      name: 'Java (Gradle)',
      evidence: f,
      params: {
        ...(j ? { javaMajor: j } : {}),
        ...(rootFile(repo, 'gradlew') ? { wrapper: '1' } : {}),
        ...wrapperParams(repo),
      },
    };
  },
  // A wrapper brings its own Gradle: the runner sets up the distribution it names instead of the pinned Gradle.
  tools: (d) => [
    'jdk',
    ...(d.params.wrapper ? [] : ['gradle']),
    ...(hasWrapperParams(d.params) ? [GRADLE_WRAPPER_TOOL_ID] : []),
  ],
};

const ruby: StackSpec = {
  id: 'ruby',
  name: 'Ruby',
  detect: (repo) =>
    rootFile(repo, 'Gemfile') ? { id: 'ruby', name: 'Ruby', evidence: 'Gemfile', params: {} } : null,
  tools: () => ['ruby', 'bundler'],
  deps: () => [{ name: 'bundle install', cmd: 'bundle', args: ['install'], after: ['bundler'] }],
};

const php: StackSpec = {
  id: 'php',
  name: 'PHP',
  detect: (repo) =>
    rootFile(repo, 'composer.json')
      ? { id: 'php', name: 'PHP', evidence: 'composer.json', params: {} }
      : null,
  tools: () => ['php', 'composer'],
  deps: () => [{ name: 'composer install', cmd: 'composer', args: ['install'], after: ['composer'] }],
};

/** The stacks the DevOps engineer recognizes. Order = order of the report. Add a stack by adding an object. */
export const STACKS: StackSpec[] = [
  dotnetMaui,
  dotnet,
  android,
  node,
  playwright,
  python,
  docker,
  go,
  rust,
  maven,
  gradle,
  ruby,
  php,
];

// ------------------------------------------------------------------------------------------------- tools

/** What a Docker gap says: the runner's Docker comes from the installer (DESIGN §3), never from DevOps. */
export const DOCKER_BY_INSTALLER =
  'Docker for the runner is set up by the installer: re-run it (it sets up a rootless Docker for this user, or uses the installed Docker after your typed acceptance)';

const one = (cmd: string, args: string[], version?: RegExp, contains?: string): Check => ({
  cmd,
  args,
  ...(version ? { version } : {}),
  ...(contains ? { contains } : {}),
});
const VER = /(\d+(?:\.\d+){0,3})/;

/**
 * card 21 (strict, devbox decision): a repository that pins Node on Linux or macOS uses only Guildwise's own Node.js and
 * npm from the toolchains folder (checksum-verified), never a system Node or npm. Windows has no user-space Node install
 * (`nodeUserInstall`), so it keeps the Node.js found on PATH.
 */
export const ownNode = (p: Params, platform: Platform): boolean => !!p.nodeVersion && platform !== 'win32';

/**
 * The params a tool's checks read for a version a starter pins (the project's "Install the tools" step, before the
 * repository has files). Node.js: exactly that version of Guildwise's own Node.js (`nodeExact`), so a system Node.js does
 * not count and the install takes that release, not the newest of the major.
 */
export const pinParams = (toolId: string, version: string | undefined): Params => {
  if (!version) return {};
  switch (toolId) {
    case 'node':
      return { nodeVersion: version, nodeMajor: version.split('.')[0], nodeExact: '1' };
    case 'python':
      return { pythonVersion: version.split('.').slice(0, 2).join('.') };
    case 'dotnet-sdk':
      return { sdkMajor: version.split('.')[0] };
    default:
      return {};
  }
};

/** The npm that goes with the accepted Node.js: Guildwise's own by absolute path when Node is pinned, else PATH's. */
export const nodeNpm = (p: Params, platform: Platform): string =>
  ownNode(p, platform) ? join(toolchainsRoot(), 'bin', 'npm') : 'npm';

export const pkg = (m: Manager, ...names: string[]): Partial<Record<Manager, Step[]>> => {
  switch (m) {
    case 'apt':
      return { apt: [{ cmd: 'apt-get', args: ['install', '-y', ...names] }] };
    case 'dnf':
      // yum (older RHEL/CentOS) takes the same package names
      return {
        dnf: [{ cmd: 'dnf', args: ['install', '-y', ...names] }],
        yum: [{ cmd: 'yum', args: ['install', '-y', ...names] }],
      };
    case 'pacman':
      return { pacman: [{ cmd: 'pacman', args: ['-S', '--noconfirm', '--needed', ...names] }] };
    case 'zypper':
      return { zypper: [{ cmd: 'zypper', args: ['--non-interactive', 'install', ...names] }] };
    case 'apk':
      return { apk: [{ cmd: 'apk', args: ['add', ...names] }] };
    case 'brew':
      return { brew: [{ cmd: 'brew', args: ['install', ...names] }] };
    case 'winget':
      return {
        winget: names.map((n) => ({
          cmd: 'winget',
          args: [
            'install',
            '--id',
            n,
            '-e',
            '--silent',
            '--accept-package-agreements',
            '--accept-source-agreements',
          ],
        })),
      };
    case 'choco':
      return { choco: [{ cmd: 'choco', args: ['install', '-y', ...names] }] };
    default:
      return {};
  }
};
/** Merges per-manager step lists. */
const merge = (...parts: Array<Partial<Record<Manager, Step[]>>>): Partial<Record<Manager, Step[]>> =>
  Object.assign({}, ...parts);

const workload = (id: string, extra?: Partial<ToolSpec>): ToolSpec => ({
  id: `dotnet-workload-${id}`,
  name: `.NET workload ${id}`,
  after: ['dotnet-sdk'],
  checks: () => [one('dotnet', ['workload', 'list'], undefined, id)],
  recipes: () => ({ any: [{ cmd: 'dotnet', args: ['workload', 'install', id] }] }),
  manual: () => `dotnet workload install ${id}`,
  ...extra,
});

// ---------------------------------------------------------------------------------------------- Android SDK

/**
 * Where the Android SDK lives: the user's own setting, else an existing default folder every Android tool looks in,
 * else `<toolchains>/android-sdk` (where DevOps installs it, DESIGN §5).
 */
export function androidHome(
  platform: Platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = accountHome(),
): string {
  const set = env.ANDROID_HOME || env.ANDROID_SDK_ROOT;
  if (set) return set;
  const usual =
    platform === 'darwin'
      ? join(home, 'Library', 'Android', 'sdk')
      : platform === 'win32'
        ? join(env.LOCALAPPDATA ?? join(home, 'AppData', 'Local'), 'Android', 'Sdk')
        : join(home, 'Android', 'Sdk');
  return existsSync(usual) ? usual : join(toolchainsRoot(home), 'android-sdk');
}

const sdkmanagerPath = (platform: Platform): string =>
  join(
    androidHome(platform),
    'cmdline-tools',
    'latest',
    'bin',
    platform === 'win32' ? 'sdkmanager.bat' : 'sdkmanager',
  );

/** `sdkmanager --install <package>` for the SDK folder of this machine. */
const sdkInstall = (platform: Platform, pkgName: string): Step[] => [
  { cmd: sdkmanagerPath(platform), args: [`--sdk_root=${androidHome(platform)}`, pkgName] },
];

/** An installed-package check: `sdkmanager --list_installed` names the package at the start of a line. */
const sdkHas = (platform: Platform, pkgName: string): Check[] => [
  one(
    sdkmanagerPath(platform),
    [`--sdk_root=${androidHome(platform)}`, '--list_installed'],
    undefined,
    pkgName,
  ),
];

/**
 * The SDK packages the project asks for (`platforms;android-37.2`, `build-tools;36.0.0`). Never a default: without the
 * value the `undetermined` hooks stop the tool before its checks and recipes run, and the table's own texts (read
 * without a project) say `unknown`, which names no real package.
 */
const androidPlatform = (p: Params): string => platformPackage(p.androidApi ?? 'unknown');
const androidBuildTools = (p: Params): string => `build-tools;${p.buildTools ?? 'unknown'}`;

const ANDROID_TOOLS: ToolSpec[] = [
  {
    id: 'android-cmdline-tools',
    name: 'Android SDK command-line tools',
    after: ['jdk'],
    checks: (_p, platform) => [one(sdkmanagerPath(platform), ['--version'], VER)],
    recipes: () => ({}),
    userInstall: (ctx) => androidCmdlineUserInstall(androidHome(ctx.platform))(ctx),
    versionPinned: true,
    manual: (_p, platform) =>
      `Install the Android command-line tools into ${join(androidHome(platform), 'cmdline-tools', 'latest')} (https://developer.android.com/studio#command-line-tools-only; curl and unzip are needed)`,
  },
  {
    id: 'android-platform-tools',
    name: 'Android platform-tools',
    after: ['android-cmdline-tools'],
    checks: (_p, platform) => sdkHas(platform, 'platform-tools'),
    recipes: (_p, platform) => ({ any: sdkInstall(platform, 'platform-tools') }),
    manual: () => 'sdkmanager "platform-tools"',
  },
  {
    id: 'android-platform',
    name: 'Android SDK platform',
    after: ['android-cmdline-tools'],
    checks: (p, platform) => sdkHas(platform, androidPlatform(p)),
    recipes: (p, platform) => ({ any: sdkInstall(platform, androidPlatform(p)) }),
    manual: (p) => `sdkmanager "${androidPlatform(p)}"`,
    // No default level: an unreadable compileSdk is a failed check that names the file, never a guess.
    undetermined: (p) =>
      p.androidApi && !p.androidApiUnread
        ? null
        : {
            status: 'failed',
            detail: `Android API level unknown: ${p.androidApiUnread ?? 'no compileSdk found'} could not be read${
              p.androidApi
                ? `; ${platformPackage(p.androidApi)} read${p.androidApiFrom ? ` from ${p.androidApiFrom}` : ''}`
                : ''
            }`,
            fix: 'Set compileSdk to a number or release(N) { minorApiLevel = M } in that build script (or a [versions] entry of gradle/libs.versions.toml), or install the platform yourself: sdkmanager "platforms;android-<level>", then check again.',
          },
  },
  {
    id: 'android-build-tools',
    name: 'Android build-tools',
    after: ['android-cmdline-tools'],
    checks: (p, platform) => sdkHas(platform, androidBuildTools(p)),
    recipes: (p, platform) => ({ any: sdkInstall(platform, androidBuildTools(p)) }),
    manual: (p) => `sdkmanager "${androidBuildTools(p)}"`,
    // No buildToolsVersion: the Android Gradle plugin brings its own default, which no file in the repository names.
    undetermined: (p) =>
      p.buildTools
        ? null
        : {
            status: 'skipped',
            detail: `buildToolsVersion is not set${p.androidApiFrom ? ` in ${p.androidApiFrom}` : ''}: the Android Gradle plugin${
              p.agpVersion ? ` ${p.agpVersion}` : ''
            } uses its default build-tools`,
          },
  },
];

export const TOOLS: Record<string, ToolSpec> = Object.fromEntries(
  (
    [
      {
        id: 'dotnet-sdk',
        name: '.NET SDK',
        checks: () => [one('dotnet', ['--version'], VER)],
        minVersion: (p) => p.sdkMajor,
        recipes: (p) => {
          const v = p.sdkMajor ?? '8';
          return merge(
            pkg('apt', `dotnet-sdk-${v}.0`),
            pkg('dnf', `dotnet-sdk-${v}.0`),
            pkg('pacman', `dotnet-sdk-${v}.0`),
            pkg('zypper', `dotnet-sdk-${v}.0`),
            pkg('apk', `dotnet${v}-sdk`),
            pkg('brew', `dotnet@${v}`),
            pkg('winget', `Microsoft.DotNet.SDK.${v}`),
          );
        },
        // env.ensure picks the root and channels from the .NET selection (`dotnetUserInstall` there)
        userInstall: (ctx) => dotnetUserInstall(undefined, [`${ctx.params.sdkMajor ?? '8'}.0`], [])(ctx),
        manual: (p) =>
          `Install the .NET SDK ${p.sdkMajor ?? ''} from https://dot.net/download`.replace('  ', ' '),
      },
      workload('maui'),
      workload('maui-android'),
      workload('android'),
      workload('ios'),
      workload('maccatalyst'),
      {
        id: 'jdk',
        name: 'JDK',
        checks: () => [one('javac', ['-version'], VER)],
        minVersion: (p) => p.javaMajor ?? '17',
        recipes: (p) => {
          const v = p.javaMajor && Number(p.javaMajor) >= 17 ? p.javaMajor : '17';
          return merge(
            pkg('apt', `openjdk-${v}-jdk`),
            pkg('dnf', `java-${v}-openjdk-devel`),
            pkg('pacman', `jdk${v}-openjdk`),
            pkg('zypper', `java-${v}-openjdk-devel`),
            pkg('apk', `openjdk${v}`),
            pkg('brew', `openjdk@${v}`),
            pkg('winget', `Microsoft.OpenJDK.${v}`),
          );
        },
        userInstall: jdkUserInstall,
        manual: (p) => `Install a JDK ${p.javaMajor ?? '17'} (https://adoptium.net)`,
      },
      {
        id: 'node',
        name: 'Node.js',
        // card 21 (strict): a pinned repository counts only Guildwise's own Node.js and its npm, by absolute path
        checks: (p, platform) => [
          one(ownNode(p, platform) ? join(toolchainsRoot(), 'bin', 'node') : 'node', ['--version'], VER),
        ],
        requires: (p, platform) => [one(nodeNpm(p, platform), ['--version'])],
        minVersion: (p) => p.nodeVersion ?? p.nodeMajor,
        recipes: (p) =>
          merge(
            pkg('apt', 'nodejs', 'npm'),
            pkg('dnf', 'nodejs', 'npm'),
            pkg('pacman', 'nodejs', 'npm'),
            pkg('zypper', 'nodejs-default', 'npm-default'),
            pkg('apk', 'nodejs', 'npm'),
            pkg('brew', p.nodeMajor ? `node@${p.nodeMajor}` : 'node'),
            pkg('winget', p.nodeMajor ? `OpenJS.NodeJS.${p.nodeMajor}` : 'OpenJS.NodeJS.LTS'),
          ),
        userInstall: nodeUserInstall,
        manual: (p, platform) =>
          ownNode(p, platform)
            ? `Guildwise installs Node.js ${p.nodeVersion} into ${toolchainsRoot()} itself (a system Node.js is not used for a repository that pins Node)`
            : `Install Node.js ${p.nodeMajor ?? 'LTS'} (https://nodejs.org or nvm)`,
      },
      {
        id: 'node-pnpm',
        name: 'pnpm',
        after: ['node'],
        checks: () => [one('pnpm', ['--version'], VER)],
        // GHSA-jg5c-8mvg-5wph: a vulnerable pin is raised, and a vulnerable pnpm found counts as missing
        minVersion: (p) => pnpmMinVersion(p.pmVersion),
        refuseVersion: (v) => (pnpmVulnerable(v) ? pnpmRefusal(v) : null),
        // where the checked download has no build (Windows, pnpm before 11): npm, at a version that is not vulnerable
        recipes: (p, platform) => ({
          any: [
            {
              cmd: nodeNpm(p, platform),
              args: [
                'install',
                '-g',
                '--prefix',
                toolchainsRoot(),
                `pnpm@${pnpmInstallVersion(p.pmVersion).version}`,
              ],
            },
          ],
        }),
        userInstall: pnpmUserInstall,
        versionPinned: true,
        manual: () => `Install pnpm ${PNPM_VERSION} or newer (npm install -g pnpm@${PNPM_VERSION})`,
      },
      {
        id: 'node-yarn',
        name: 'Yarn',
        after: ['node'],
        checks: () => [one('yarn', ['--version'], VER)],
        recipes: (p, platform) => ({
          any: [{ cmd: nodeNpm(p, platform), args: ['install', '-g', '--prefix', toolchainsRoot(), 'yarn'] }],
        }),
        manual: () => 'npm install -g yarn (or corepack enable)',
      },
      {
        id: 'node-bun',
        name: 'Bun',
        checks: () => [one('bun', ['--version'], VER)],
        recipes: () => pkg('brew', 'oven-sh/bun/bun'),
        userInstall: bunUserInstall,
        versionPinned: true,
        manual: () => 'Install Bun from https://bun.sh',
      },
      {
        id: 'playwright-chromium',
        name: 'Playwright Chromium',
        // a file check in the recipe box: Playwright writes INSTALLATION_COMPLETE when its browser is whole
        checks: (p, platform, root) => {
          const v = playwrightVersionFor(p);
          const b = v ? chromiumBuildFor(v, platform, process.arch) : null;
          // no build for this request (unknown version, no pin, platform): the check simply finds nothing
          const folder = b?.ok ? b.folder : 'chromium_headless_shell-none';
          return [
            one('/usr/bin/test', ['-f', join(playwrightBrowsersPath(root), folder, 'INSTALLATION_COMPLETE')]),
          ];
        },
        recipes: () => ({}),
        userInstall: playwrightChromiumUserInstall,
        versionPinned: true,
        manual: () =>
          `Guildwise installs Playwright's Chromium into ${playwrightBrowsersPath()} itself (checksum verified); nothing to install by hand`,
      },
      {
        id: 'python',
        name: 'Python',
        checks: (_p, platform) =>
          platform === 'win32'
            ? [one('python', ['--version'], VER), one('py', ['-3', '--version'], VER)]
            : [one('python3', ['--version'], VER)],
        minVersion: (p) => p.pythonVersion,
        recipes: (p) =>
          merge(
            pkg('apt', 'python3', 'python3-pip'),
            pkg('dnf', 'python3', 'python3-pip'),
            pkg('pacman', 'python', 'python-pip'),
            pkg('zypper', 'python3', 'python3-pip'),
            pkg('apk', 'python3', 'py3-pip'),
            pkg('brew', p.pythonVersion ? `python@${p.pythonVersion}` : 'python'),
            pkg(
              'winget',
              p.pythonVersion ? `Python.Python.${p.pythonVersion.replace('.', '.')}` : 'Python.Python.3.12',
            ),
          ),
        userInstall: pythonUserInstall,
        manual: (p) => `Install Python ${p.pythonVersion ?? '3'} (https://python.org)`,
      },
      {
        id: 'python-venv',
        name: 'Python venv',
        after: ['python'],
        checks: (_p, platform) => [
          one(platform === 'win32' ? 'python' : 'python3', ['-m', 'venv', '--help']),
        ],
        recipes: () => merge(pkg('apt', 'python3-venv'), pkg('dnf', 'python3'), pkg('pacman', 'python')),
        manual: () => 'Install the venv module of your Python (Debian: apt install python3-venv)',
      },
      {
        id: 'python-uv',
        name: 'uv',
        checks: () => [one('uv', ['--version'], VER)],
        recipes: () => pkg('brew', 'uv'),
        userInstall: uvUserInstall,
        versionPinned: true,
        manual: () => 'Install uv (https://docs.astral.sh/uv/)',
      },
      {
        id: 'python-poetry',
        name: 'Poetry',
        after: ['python'],
        checks: () => [one('poetry', ['--version'], VER)],
        recipes: () => ({}),
        userInstall: uvToolUserInstall('poetry'),
        manual: () => 'uv tool install poetry',
      },
      {
        id: 'python-pipenv',
        name: 'Pipenv',
        after: ['python'],
        checks: () => [one('pipenv', ['--version'], VER)],
        recipes: () => ({}),
        userInstall: uvToolUserInstall('pipenv'),
        manual: () => 'uv tool install pipenv',
      },
      {
        id: 'docker',
        name: 'Docker',
        docker: true,
        checks: () => [one('docker', ['--version'], VER)],
        // Docker for the runner (rootless, or the accepted host daemon) is the installer's job, never a DevOps install
        recipes: () => ({}),
        manual: () => DOCKER_BY_INSTALLER,
      },
      {
        id: 'docker-daemon',
        name: 'Docker daemon',
        docker: true,
        after: ['docker'],
        checks: () => [one('docker', ['info', '--format', '{{.ServerVersion}}'], VER)],
        recipes: () => ({}),
        manual: (_p, platform) =>
          platform === 'darwin'
            ? `Start Docker Desktop. ${DOCKER_BY_INSTALLER}`
            : `${DOCKER_BY_INSTALLER}; for a rootless Docker that is set up but stopped: systemctl --user start docker (as the runner user)`,
      },
      {
        id: 'go',
        name: 'Go',
        checks: () => [one('go', ['version'], /go(\d+\.\d+(?:\.\d+)?)/)],
        minVersion: (p) => p.goVersion,
        recipes: () =>
          merge(
            pkg('apt', 'golang-go'),
            pkg('dnf', 'golang'),
            pkg('pacman', 'go'),
            pkg('zypper', 'go'),
            pkg('apk', 'go'),
            pkg('brew', 'go'),
            pkg('winget', 'GoLang.Go'),
          ),
        userInstall: goUserInstall,
        manual: () => 'Install Go (https://go.dev/dl/)',
      },
      {
        id: 'rust',
        name: 'Rust (cargo)',
        checks: () => [one('cargo', ['--version'], VER)],
        recipes: () => merge(pkg('brew', 'rustup'), pkg('winget', 'Rustlang.Rustup')),
        userInstall: rustUserInstall,
        manual: () => 'Install Rust with rustup (https://rustup.rs)',
      },
      {
        id: 'maven',
        name: 'Maven',
        after: ['jdk'],
        checks: () => [one('mvn', ['--version'], VER)],
        recipes: () =>
          merge(
            pkg('apt', 'maven'),
            pkg('dnf', 'maven'),
            pkg('pacman', 'maven'),
            pkg('zypper', 'maven'),
            pkg('apk', 'maven'),
            pkg('brew', 'maven'),
            pkg('winget', 'Apache.Maven'),
          ),
        userInstall: mavenUserInstall,
        versionPinned: true,
        manual: () => 'Install Maven (https://maven.apache.org)',
      },
      {
        id: 'gradle',
        name: 'Gradle',
        after: ['jdk'],
        checks: () => [one('gradle', ['--version'], VER)],
        recipes: () =>
          merge(
            pkg('apt', 'gradle'),
            pkg('dnf', 'gradle'),
            pkg('pacman', 'gradle'),
            pkg('zypper', 'gradle'),
            pkg('apk', 'gradle'),
            pkg('brew', 'gradle'),
            pkg('winget', 'Gradle.Gradle'),
          ),
        userInstall: gradleUserInstall,
        versionPinned: true,
        manual: () => 'Install Gradle (https://gradle.org) or add a wrapper to the repository',
      },
      {
        // GRADLE_WRAPPER_TOOL_ID, written out: gradle-wrapper.ts reaches this table through android.ts -> detect.ts, so
        // its constant is not yet set while the table is built
        id: 'gradle-wrapper',
        name: 'Gradle wrapper distribution',
        // Never run: the probe verifies the runner's copy against its record instead (ensure.ts), and nothing of the
        // repository is run. Listed so every tool names what proves it, as the table requires.
        checks: () => [one('gradle', ['--version'], VER)],
        recipes: () => ({}),
        // the resolver is built per machine in pickResolver (it needs the runner's Gradle cache)
        manual: (p) =>
          `Nothing to install by hand: run the Development environment check on this computer; the runner puts ${
            wrappersOf(p)
              .map((d) => d.distName)
              .join(', ') || 'the Gradle distribution the wrapper names'
          } into its Gradle cache`,
        undetermined: (p) => {
          const refused = refusedOf(p);
          return refused.length
            ? {
                status: 'failed',
                detail: refused
                  .map((r) => r.reason)
                  .join('; ')
                  .slice(0, 600),
                fix: 'Set distributionUrl in gradle/wrapper/gradle-wrapper.properties to https\\://services.gradle.org/distributions/gradle-<version>-bin.zip (or -all.zip) and keep the default distributionBase and zipStoreBase, then check again.',
              }
            : null;
        },
      },
      {
        id: 'ruby',
        name: 'Ruby',
        checks: () => [one('ruby', ['--version'], VER)],
        recipes: () =>
          merge(
            pkg('apt', 'ruby-full'),
            pkg('dnf', 'ruby'),
            pkg('pacman', 'ruby'),
            pkg('zypper', 'ruby'),
            pkg('apk', 'ruby'),
            pkg('brew', 'ruby'),
            pkg('winget', 'RubyInstallerTeam.Ruby.3.3'),
          ),
        manual: () => 'Install Ruby (https://www.ruby-lang.org)',
      },
      {
        id: 'bundler',
        name: 'Bundler',
        after: ['ruby'],
        checks: () => [one('bundle', ['--version'], VER)],
        recipes: () => ({ any: [{ cmd: 'gem', args: ['install', 'bundler'] }] }),
        manual: () => 'gem install bundler',
      },
      {
        id: 'php',
        name: 'PHP',
        checks: () => [one('php', ['--version'], VER)],
        recipes: () =>
          merge(
            pkg('apt', 'php-cli'),
            pkg('dnf', 'php-cli'),
            pkg('pacman', 'php'),
            pkg('zypper', 'php8-cli'),
            pkg('brew', 'php'),
            pkg('winget', 'PHP.PHP'),
          ),
        manual: () => 'Install PHP (https://php.net)',
      },
      {
        id: 'composer',
        name: 'Composer',
        after: ['php'],
        checks: () => [one('composer', ['--version'], VER)],
        recipes: () =>
          merge(
            pkg('apt', 'composer'),
            pkg('dnf', 'composer'),
            pkg('pacman', 'composer'),
            pkg('zypper', 'php-composer2'),
            pkg('apk', 'composer'),
            pkg('brew', 'composer'),
            pkg('winget', 'Composer.Composer'),
          ),
        manual: () => 'Install Composer (https://getcomposer.org)',
      },
    ] satisfies ToolSpec[]
  )
    .concat(ANDROID_TOOLS)
    .map((t) => [t.id, t]),
);

export type { Detection, Platform, RepoView };

/**
 * gate-fixes-3: the catalogue id `aom toolchain ensure <tool>` means: an exact id, else the one tool whose name matches
 * case-insensitively (`bun` -> `node-bun`, `uv` -> `python-uv`); null when none or more than one match.
 */
export function catalogueToolId(tool: string, tools: Record<string, ToolSpec> = TOOLS): string | null {
  const t = tool.trim();
  if (Object.hasOwn(tools, t)) return t;
  const lower = t.toLowerCase();
  const hits = Object.values(tools).filter((s) => s.name.toLowerCase() === lower);
  return hits.length === 1 ? (hits[0]?.id ?? null) : null;
}

/** gate-fixes-3 (S2): the names of the catalogued tools `aom toolchain ensure` installs even when a project does not use them. */
export const versionPinnedToolNames = (tools: Record<string, ToolSpec> = TOOLS): string[] =>
  Object.values(tools)
    .filter((s) => s.versionPinned && s.userInstall)
    .map((s) => s.name);
