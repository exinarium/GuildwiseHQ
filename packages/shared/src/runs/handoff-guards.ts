/**
 * Guard tests: test files that check the whole codebase rather than the modules they import, so a related unit run
 * (`vitest related <changed files>`) never selects them for a new page, a new file that pushes or a new CI trigger. The
 * runner runs each one at a builder's or tester's handoff when the card diff touches one of its trigger paths; the shift
 * prompt lists them. One entry per guard: adding a guard is adding an entry here (and its unit test).
 */
export interface HandoffGuard {
  /** Short name, shown in the report and the refusal ("guard <name>"). */
  name: string;
  /** The unit suite folder it runs in (a confirmed unit suite's cwd), repository-relative. */
  workspace: string;
  /** The guard test files, relative to `workspace`. The guard applies only when they all exist at the card's head. */
  tests: readonly string[];
  /** Changed-path globs (repository-relative, picomatch with dot:true) that make it run. */
  triggers: readonly string[];
  /** One line: what it checks, used in the refusal, the prompt line and the docs. */
  about: string;
  /**
   * Where a failure is normally fixed. When the handing-off role may not edit this path and its scope defers (a builder),
   * a failure is `deferred`, owed by that path's owner, instead of refusing.
   */
  fixIn?: string;
  /** Own time limit in minutes (default `GUARD_TIMEOUT_MIN`). */
  timeoutMin?: number;
}

/** A guard's time limit when its entry names none (minutes). */
export const GUARD_TIMEOUT_MIN = 3;

export const HANDOFF_GUARDS: readonly HandoffGuard[] = [
  {
    name: 'video-screens',
    workspace: 'apps/web',
    tests: ['src/test/video-screens.test.ts'],
    triggers: ['apps/web/src/**', 'e2e/video/**'],
    about:
      'every web page is mapped in e2e/video/screens.json (a video, planned or excluded), and every glob there still matches a file',
    fixIn: 'e2e/video/screens.json',
  },
  {
    name: 'private-pushes',
    workspace: 'apps/runner',
    tests: ['test/private-pushes.test.ts'],
    triggers: ['apps/runner/src/**'],
    about:
      'no runner file passes a quoted git push outside the allow list: pushes go through the private merge repository',
  },
  {
    name: 'mail-paths-from',
    workspace: 'apps/server',
    tests: ['test/mail-paths-from.test.ts'],
    triggers: ['apps/server/src/**', 'apps/server/scripts/**'],
    about: 'only the mailer imports nodemailer, and every server send names a kind that has its From test',
  },
  {
    name: 'ci-audit',
    workspace: 'apps/server',
    tests: ['test/ci-audit.test.ts'],
    triggers: ['.github/**'],
    about:
      'CI runs on pull requests and pushes to main only (no new trigger), with the pinned audit job and no Dependabot',
  },
];

/** The repository-relative path of a guard's test file. */
export const guardTestPath = (g: Pick<HandoffGuard, 'workspace'>, test: string): string =>
  g.workspace === '.' || g.workspace === '' ? test : `${g.workspace.replace(/\/+$/, '')}/${test}`;
