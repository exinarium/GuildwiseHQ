// The projects that cannot run inside an agent session (a tester shift) and the one run that covers them. No Playwright import:
// the config, the run script (scripts/outside-shift.ts), the summary and the unit tests all read this one list.

/** Docker projects: a shift has no Docker daemon. */
export const DOCKER_PROJECTS = [
  'deploy-setup',
  'deploy-connect',
  'deploy-move',
  'journey-containers',
  'journey-containers-teardown',
  'deploy-setup-journey',
];

/** Specs that need the owner's local approval on their own test runner: the whole spec skips inside an agent session. */
export const LOCAL_APPROVAL_PROJECTS = ['storage-vault', 'approval-passkey', 'maintenance-vault-file'];

/** Projects with some tests that need the owner's local approval: those tests skip inside an agent session. */
export const LOCAL_APPROVAL_TEST_PROJECTS = [
  'devops',
  'devops-cancel',
  'phases',
  'hygiene',
  'test-loop',
  'research',
  'architect',
  'interests',
  'interests-migration',
  'ranking',
  'convert',
  'journey-waits',
  'run-steps',
  'bootstrap',
];

/** The Docker run projects (their setup and teardown come as dependencies) that DevOps ran before as `docker`. */
const DOCKER_RUN_PROJECTS = ['deploy-setup', 'deploy-connect', 'deploy-move', 'deploy-setup-journey'];

/** What `pnpm -C e2e outside-shift` runs: everything a tester shift has to leave out. */
export const OUTSIDE_SESSION_PROJECTS = [
  ...DOCKER_RUN_PROJECTS,
  ...LOCAL_APPROVAL_PROJECTS,
  ...LOCAL_APPROVAL_TEST_PROJECTS,
];

export const OUTSIDE_SESSION_REFUSAL =
  'outside-shift does not run inside an agent session: storage-vault, approval-passkey and the local-approval tests ' +
  "need the owner's local approval, which the runner never writes from an agent session. " +
  'DevOps or the owner runs it outside any shift (e2e/README.md).';

/** Why the command must not start: set inside an agent session, null outside one. */
export function outsideSessionRefusal(inSession: boolean): string | null {
  return inSession ? OUTSIDE_SESSION_REFUSAL : null;
}

type Suite = { specs?: Spec[]; suites?: Suite[] };
type Spec = { tests: { projectName: string; results: { status: string }[] }[] };
export type ProjectReport = { suites?: Suite[] };

export type ProjectCounts = { passed: number; failed: number; skipped: number; didNotRun: number };

/** The outcome of each test of each project in a Playwright JSON report (its last attempt counts). */
export function projectCounts(report: ProjectReport): Record<string, ProjectCounts> {
  const counts: Record<string, ProjectCounts> = {};
  const walk = (suite: Suite) => {
    for (const spec of suite.specs ?? []) {
      for (const t of spec.tests) {
        const c = counts[t.projectName] ?? { passed: 0, failed: 0, skipped: 0, didNotRun: 0 };
        counts[t.projectName] = c;
        const last = t.results[t.results.length - 1]?.status;
        if (!last) c.didNotRun++;
        else if (last === 'skipped') c.skipped++;
        else if (last === 'passed') c.passed++;
        else c.failed++;
      }
    }
    for (const s of suite.suites ?? []) walk(s);
  };
  for (const s of report.suites ?? []) walk(s);
  return counts;
}

/** A project ran when at least one of its tests started (passed or failed); all skipped or none started is not a run. */
const ran = (c: ProjectCounts | undefined): boolean => !!c && c.passed + c.failed > 0;

/**
 * One line per project: `<name>: ran (passed N, failed N, skipped N)`, `<name>: NOT RUN (all skipped)` or
 * `<name>: NOT RUN (did not run)`. `ok` is false when a LOCAL_APPROVAL_PROJECTS project did not run, so the regression
 * cannot report storage-vault or approval-passkey as run when they were skipped.
 */
export function outsideSessionResult(
  report: ProjectReport,
  projects: string[] = OUTSIDE_SESSION_PROJECTS,
): { lines: string[]; ok: boolean } {
  const counts = projectCounts(report);
  let ok = true;
  const lines = projects.map((name) => {
    const c = counts[name];
    if (c && ran(c)) return `${name}: ran (passed ${c.passed}, failed ${c.failed}, skipped ${c.skipped})`;
    if (LOCAL_APPROVAL_PROJECTS.includes(name)) ok = false;
    return `${name}: NOT RUN (${c && c.skipped > 0 && c.didNotRun === 0 ? 'all skipped' : 'did not run'})`;
  });
  return { lines, ok };
}
