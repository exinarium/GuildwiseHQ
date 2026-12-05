import { type CiDefinition, type CiJob, validateCiDefinition } from './ci.ts';
import { githubActionsImporter } from './ci-import-github.ts';

/**
 * Importing CI checks from a repository's own CI configuration. A workstation reads the files the importer names (read-only,
 * at the head of the working branch); the importer turns them into a CI checks proposal plus a list of everything it could
 * not map. Nothing is ever dropped silently: imported steps plus listed steps equal the steps in the source files.
 */

export const CI_IMPORT_SOURCES = ['github-actions'] as const;
export type CiImportSource = (typeof CI_IMPORT_SOURCES)[number];

/** One file the workstation read, path relative to the repository root. */
export interface CiSourceFile {
  path: string;
  text: string;
}

/** What the workstation should read for a source: non-recursive folders filtered by extension, or exact files. */
export interface CiSourceSpec {
  dirs: Array<{ path: string; extensions: string[] }>;
  files: string[];
}

export type CiImportDecision = 'skipped' | 'needs_decision';
export type CiImportKind =
  | 'uses'
  | 'reusable_workflow'
  | 'matrix'
  | 'secret_ref'
  | 'vars_ref'
  | 'expression'
  | 'github_file'
  | 'github_env'
  | 'reserved_env'
  | 'service'
  | 'service_setting'
  | 'if'
  | 'needs'
  | 'continue_on_error'
  | 'shell'
  | 'container'
  | 'runs_on'
  | 'trigger'
  | 'sudo'
  | 'secret_value'
  | 'timeout'
  | 'too_long'
  | 'job_limit'
  | 'step_limit'
  | 'invalid_step'
  | 'no_run_steps'
  | 'parse_error'
  | 'internal';

export interface CiImportItem {
  decision: CiImportDecision;
  kind: CiImportKind;
  /** The source file, e.g. `.github/workflows/ci.yml`. */
  file: string;
  /** The workflow job id. */
  job: string | null;
  /** The step name, or `step 3` when it has none. */
  step: string | null;
  /** 0-based within the workflow job. */
  stepIndex: number | null;
  /** Plain words; never a secret value and never raw file text beyond the reference. */
  detail: string;
  /** This item stands for a source step that is NOT in the proposal (counts toward listedSteps). */
  countsStep: boolean;
}

export interface CiImportFileSummary {
  path: string;
  jobs: number;
  steps: number;
  importedSteps: number;
  triggers: string[];
  error?: string;
}

export interface CiImportTotals {
  workflowSteps: number;
  importedSteps: number;
  listedSteps: number;
}

export interface CiImportResult {
  source: CiImportSource;
  /** null when no job could be proposed. */
  definition: CiDefinition | null;
  items: CiImportItem[];
  files: CiImportFileSummary[];
  totals: CiImportTotals;
}

/** What an importer proposes before the common finishing work: one entry per source job, in proposal order. */
export interface CiImportJobDraft {
  file: string;
  /** The source job id, the fallback for its name. */
  id: string;
  job: CiJob;
  /** Source step names and indexes of `job.steps`, for limit items. */
  stepRefs: Array<{ step: string; stepIndex: number }>;
}

export interface CiImportDraft {
  jobs: CiImportJobDraft[];
  items: CiImportItem[];
  files: CiImportFileSummary[];
}

export interface CiImporter {
  source: CiImportSource;
  label: string;
  sourceSpec: CiSourceSpec;
  parse(files: CiSourceFile[]): CiImportDraft;
}

export const CI_IMPORTERS: Record<CiImportSource, CiImporter> = {
  'github-actions': githubActionsImporter,
};

export const CI_IMPORT_MAX_JOBS = 20;
export const CI_IMPORT_MAX_STEPS = 50;
const JOB_NAME_MAX = 60;

/** Make a name fit the job name rule: letters, digits, spaces and . _ ( ) -, starting with a letter or digit. */
export function fitJobName(raw: string): string {
  return raw
    .replace(/[^A-Za-z0-9 ._()-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[^A-Za-z0-9]+/, '')
    .slice(0, JOB_NAME_MAX)
    .trim();
}

const fileStem = (path: string): string => {
  const base = path.split('/').pop() ?? path;
  return base.replace(/\.[^.]+$/, '');
};

export interface ImportCiOptions {
  repo: string;
  /** Throw on an internal inconsistency instead of reporting it (tests). */
  strict?: boolean;
}

/**
 * Parse the files with the source's importer and do the common finishing work: fit and de-duplicate job names, apply the
 * limits, check `importedSteps + listedSteps === workflowSteps` and validate the proposal.
 */
export function importCi(
  source: CiImportSource,
  files: CiSourceFile[],
  opts: ImportCiOptions,
): CiImportResult {
  const importer = CI_IMPORTERS[source];
  const draft = importer.parse([...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)));
  const items = [...draft.items];
  const jobs: CiJob[] = [];
  const used = new Set<string>();
  const importedPerFile = new Map<string, number>();

  for (const [n, d] of draft.jobs.entries()) {
    if (jobs.length >= CI_IMPORT_MAX_JOBS) {
      for (const ref of d.stepRefs)
        items.push({
          decision: 'needs_decision',
          kind: 'job_limit',
          file: d.file,
          job: d.id,
          step: ref.step,
          stepIndex: ref.stepIndex,
          detail: `CI checks hold at most ${CI_IMPORT_MAX_JOBS} jobs: this job is not proposed`,
          countsStep: true,
        });
      continue;
    }
    let base = fitJobName(d.job.name) || fitJobName(d.id) || `job ${n + 1}`;
    let name = base;
    if (used.has(name.toLowerCase())) {
      base = fitJobName(`${base.slice(0, JOB_NAME_MAX - fileStem(d.file).length - 3)} (${fileStem(d.file)})`);
      name = base;
      for (let i = 2; used.has(name.toLowerCase()); i++) name = `${base.slice(0, JOB_NAME_MAX - 4)} ${i}`;
    }
    used.add(name.toLowerCase());
    const steps = d.job.steps.slice(0, CI_IMPORT_MAX_STEPS);
    for (const ref of d.stepRefs.slice(CI_IMPORT_MAX_STEPS))
      items.push({
        decision: 'needs_decision',
        kind: 'step_limit',
        file: d.file,
        job: d.id,
        step: ref.step,
        stepIndex: ref.stepIndex,
        detail: `a job holds at most ${CI_IMPORT_MAX_STEPS} steps: this step is not proposed`,
        countsStep: true,
      });
    jobs.push({ ...d.job, name, steps });
    importedPerFile.set(d.file, (importedPerFile.get(d.file) ?? 0) + steps.length);
  }

  const fileSummaries = draft.files.map((f) => ({ ...f, importedSteps: importedPerFile.get(f.path) ?? 0 }));
  const workflowSteps = fileSummaries.reduce((a, f) => a + f.steps, 0);
  const importedSteps = jobs.reduce((a, j) => a + j.steps.length, 0);
  const listedSteps = items.filter((i) => i.countsStep).length;

  const fail = (detail: string) => {
    if (opts.strict) throw new Error(detail);
    items.push({
      decision: 'needs_decision',
      kind: 'internal',
      file: '',
      job: null,
      step: null,
      stepIndex: null,
      detail,
      countsStep: false,
    });
  };
  if (importedSteps + listedSteps !== workflowSteps)
    fail(
      `the import counted ${workflowSteps} steps but proposed ${importedSteps} and listed ${listedSteps}: check the workflows by hand`,
    );

  let definition: CiDefinition | null = null;
  if (jobs.length) {
    const v = validateCiDefinition({ version: 1, repo: opts.repo, jobs });
    if (v.ok) definition = v.definition;
    else fail(`the proposal is not valid CI checks (${v.error}): start from an empty job`);
  }
  return {
    source,
    definition,
    items,
    files: fileSummaries,
    totals: { workflowSteps, importedSteps, listedSteps },
  };
}
