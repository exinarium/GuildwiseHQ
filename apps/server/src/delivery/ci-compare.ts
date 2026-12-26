import {
  type CiEvidence,
  type CiJobResult,
  type CiSourceEvidence,
  FULL_COMMIT_SHA,
  type HostedCiEvidence,
} from '@aom/shared';
import { one, type Queryable, type Row, rows } from '../db/sql.ts';
import { ciResultLink } from './ci-gate.ts';
import { latestCiResult } from './ci-runs.ts';

/**
 * The CI evidence for one repository and one exact commit (GWP-385): Guildwise CI from the recorded runs, and GitHub
 * Actions from what the runner measured and sent on the tester's report. Never a nearby commit, never "latest".
 */

const JOB_STATUS: Record<CiJobResult['status'], CiSourceEvidence['jobs'][number]['status']> = {
  passed: 'passed',
  failed: 'failed',
  timed_out: 'timed_out',
  error: 'error',
  skipped: 'skipped',
};

/** The repository a suite card tests: its own, else the project's only one. Null when that is ambiguous. */
async function repoOf(db: Queryable, card: Row): Promise<{ id: string; name: string } | null> {
  if (card.repo_id) {
    const r = await one<{ id: string; name: string }>(
      db,
      'SELECT id, name FROM project_repos WHERE id=$1 AND project_id=$2',
      [card.repo_id, card.project_id],
    );
    return r ?? null;
  }
  const all = await rows<{ id: string; name: string }>(
    db,
    'SELECT id, name FROM project_repos WHERE project_id=$1 AND removed_at IS NULL LIMIT 2',
    [card.project_id],
  );
  return all.length === 1 ? all[0]! : null;
}

export async function ciEvidenceFor(
  db: Queryable,
  card: Row,
  commit: string | null,
  hosted: HostedCiEvidence | undefined,
): Promise<CiEvidence | null> {
  if (!commit || !FULL_COMMIT_SHA.test(commit.toLowerCase())) return null;
  const full = commit.toLowerCase();
  const repo = await repoOf(db, card);
  if (!repo) return null;
  const sources: CiSourceEvidence[] = [];
  const guildwise = await latestCiResult(db, card.project_id, repo.id, full);
  if (guildwise.state === 'not_checked' || guildwise.state === 'not_approved')
    sources.push({
      source: 'guildwise',
      state: 'not_configured',
      detail: 'no CI checks approved for this repository',
      jobs: [],
    });
  else if (guildwise.state === 'none')
    sources.push({
      source: 'guildwise',
      state: 'none',
      detail: 'Guildwise CI has not run this commit',
      jobs: [],
    });
  else if (guildwise.state === 'running')
    sources.push({ source: 'guildwise', state: 'pending', detail: 'CI was still running', jobs: [] });
  else {
    const project = await one<{ key: string }>(db, 'SELECT key FROM projects WHERE id=$1', [card.project_id]);
    const raw = await one(db, 'SELECT jobs FROM ci_runs WHERE id=$1', [guildwise.run.id]);
    const jobs = (Array.isArray(raw?.jobs) ? raw!.jobs : []) as CiJobResult[];
    const url = ciResultLink(project?.key ?? '', repo.name);
    sources.push({
      source: 'guildwise',
      state: 'result',
      jobs: jobs.map((j) => ({
        name: j.name,
        status: JOB_STATUS[j.status] ?? 'error',
        url,
        filesComplete: j.testFilesComplete ?? false,
        files: j.testFiles ?? [],
      })),
    });
  }
  if (hosted && hosted.commit.toLowerCase() === full) {
    const { commit: _c, ...rest } = hosted;
    sources.push(rest);
  } else
    sources.push({
      source: 'hosted',
      state: 'unavailable',
      detail: hosted
        ? 'the GitHub Actions evidence is for another commit'
        : 'GitHub Actions results were not collected for this commit',
      jobs: [],
    });
  return { repoId: repo.id, commit: full, sources };
}
