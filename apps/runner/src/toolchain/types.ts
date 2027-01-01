/**
 * The toolchain table (docs/RUNNER.md "Toolchain and environment"): which stacks a repository uses, which tools each
 * needs, how to prove a tool works and how to install it with each package manager. Everything is data in
 * `stacks.ts`; adding a stack means adding one object there (and a fixture test in `test/toolchain-detect.test.ts`).
 */

import type { UserInstallResolver } from './user-install.ts';

export type Platform = 'linux' | 'darwin' | 'win32';

/**
 * A package manager names system packages for the owner's command (advice only: Guildwise never runs a package manager,
 * 1.10.0). `any`: steps run as the runner user whatever the platform (`dotnet workload install`, `sdkmanager`, `npm -g
 * --prefix <toolchains>`).
 */
export type Manager =
  | 'apt'
  | 'dnf'
  | 'yum'
  | 'pacman'
  | 'zypper'
  | 'apk'
  | 'brew'
  | 'winget'
  | 'choco'
  | 'any';

/** What a detector can see of a repository: its files (relative paths, depth-limited) and a reader. */
export interface RepoView {
  /** Relative paths with `/` separators. */
  files: string[];
  /** Text of a file (relative path), or null when missing or unreadable. First 256 KiB, or `maxBytes` (at most 16 MiB). */
  read(rel: string, maxBytes?: number): string | null;
  platform: Platform;
}

/** Parameters a detector extracts (versions, package manager, targets); recipes and checks read them. */
export type Params = Record<string, string | undefined>;

export interface Detection {
  /** Stack id (`dotnet-maui`). */
  id: string;
  /** What the manager sees. */
  name: string;
  /** Why it matched, e.g. the file: shown in the report. */
  evidence: string;
  params: Params;
}

export interface Step {
  cmd: string;
  args: string[];
}

export interface Check {
  cmd: string;
  args: string[];
  /** Captures the version from stdout+stderr (group 1). */
  version?: RegExp;
  /** Output must contain this (a dotnet workload id). */
  contains?: string;
}

export interface ToolSpec {
  /** Unique across the table: tools of two stacks with the same id are checked and installed once. */
  id: string;
  name: string;
  /** Tried in order; the first that exits 0 (and matches) proves the tool. */
  checks: (p: Params, platform: Platform, root?: string) => Check[];
  /**
   * card 21: checks that must also exit 0 once a check proved the tool (npm beside Node.js); otherwise the tool counts as
   * missing.
   */
  requires?: (p: Params, platform: Platform) => Check[];
  /** Minimal version (dotted numbers, compared segment by segment) the repository asks for. */
  minVersion?: (p: Params) => string | undefined;
  /**
   * A found version that must not be used whatever the minimum (a known vulnerability): the reason, else null. Such a
   * tool counts as missing, so the checked install replaces it.
   */
  refuseVersion?: (version: string) => string | null;
  /**
   * Per package manager: the system packages, shown to the owner as the command to run (never run here). `any`: steps
   * the runner user runs itself.
   */
  recipes: (p: Params, platform: Platform) => Partial<Record<Manager, Step[]>>;
  /** The user-space install into the toolchains root (`user-install.ts`, checksum verified). */
  userInstall?: UserInstallResolver;
  /**
   * gate-fixes-3 (S2): the `userInstall` version is fixed in code (`pins.ts`), never the vendor's latest. Only such a tool
   * may be installed by `aom toolchain ensure` although the project does not use it.
   */
  versionPinned?: boolean;
  /** Tools (by id) that must be fine first; otherwise this one is skipped. */
  after?: string[];
  /** Needs the manager to have allowed Docker (`allowDocker`) in addition to installing. */
  docker?: boolean;
  /** What to tell the manager when nothing can install it. */
  manual?: (p: Params, platform: Platform) => string;
  /**
   * The repository's requirement for this tool cannot be read (`failed`: the file and what to set) or there is nothing
   * to check because the build supplies it (`skipped`). Evaluated before any check or install; null: go on as usual.
   */
  undetermined?: (p: Params) => { status: 'failed' | 'skipped'; detail: string; fix?: string } | null;
}

/**
 * D6: a project dependency install that runs in the repository folder once the tools are ready (`pnpm install`,
 * `dotnet restore`, `pip install` into the venv, `go mod download`, ...). Data, like the tool recipes.
 */
export interface DepStep {
  /** Shown in the report (`pnpm install`). */
  name: string;
  cmd: string;
  args: string[];
  /** Tool ids (of this stack) that must be fine first. */
  after?: string[];
}

export interface StackSpec {
  id: string;
  name: string;
  /**
   * `support`: the stack only adds tools (Docker, an E2E suite); it is never what a repository is "built with", so a
   * repository whose only detections are support stacks is not a recognised stack. Absent: a runtime stack.
   */
  role?: 'support';
  /** Returns the detection or null. */
  detect: (repo: RepoView) => Detection | null;
  /** Tool ids, in install order (resolved against `TOOLS`). */
  tools: (d: Detection, platform: Platform) => string[];
  /** The project's own dependency installs, in order, run in the repository folder (D6). */
  deps?: (d: Detection, platform: Platform) => DepStep[];
  /** The project's own build (root build script), run after the installs; none: nothing to build. */
  build?: (d: Detection, platform: Platform) => DepStep[];
}
