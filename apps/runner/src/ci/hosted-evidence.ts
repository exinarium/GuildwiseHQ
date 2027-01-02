import { type CiTestFile, FULL_COMMIT_SHA, type HostedCiEvidence, parseTestFileResults } from '@aom/shared';

/**
 * What GitHub Actions ran on one exact commit (GWP-385), read through the forge by the runner: the workflow runs whose
 * `head_sha` is the commit, their job logs, and per-test-file results parsed from those logs. Only evidence about the
 * same tree counts: a push or a manual run of the commit, or a pull request run whose base is an ancestor of the commit.
 */

export interface HostedApi {
  /** `gh api <path>` parsed as JSON; throws on an API error. */
  json(path: string): Promise<unknown>;
  /** A log, as text; throws on an API error (410 expired, 403 no `actions:read`). */
  text(path: string): Promise<string>;
  /** Is `base` an ancestor of the commit being compared? */
  isAncestor(base: string): Promise<boolean>;
}

interface RunRow {
  id: number;
  head_sha: string;
  event: string;
  name?: string;
  workflow_id?: number;
  run_attempt?: number;
  created_at?: string;
  html_url?: string;
  pull_requests?: { base?: { sha?: string } }[];
}
interface JobRow {
  id: number;
  name: string;
  conclusion: string | null;
  html_url?: string;
}

const LOG_MAX = 30_000_000;

const unavailable = (commit: string, detail: string): HostedCiEvidence => ({
  source: 'hosted',
  state: 'unavailable',
  commit,
  detail: detail.slice(0, 300),
  jobs: [],
});

export async function collectHostedCiEvidence(i: {
  api: HostedApi;
  /** `owner/name`. */
  fullName: string;
  commit: string;
  packages: Record<string, string>;
  /** Only these repository-relative files are kept in the evidence (completeness is computed before the filter). */
  onlyFiles: readonly string[];
}): Promise<HostedCiEvidence> {
  const commit = i.commit.toLowerCase();
  if (!FULL_COMMIT_SHA.test(commit)) return unavailable(commit, 'the commit is not a full sha');
  const only = new Set(i.onlyFiles);
  try {
    const list = (await i.api.json(
      `repos/${i.fullName}/actions/runs?head_sha=${commit}&status=completed&per_page=100`,
    )) as { workflow_runs?: RunRow[] };
    const exact = (list.workflow_runs ?? []).filter((r) => r.head_sha?.toLowerCase() === commit);
    if (!exact.length)
      return {
        source: 'hosted',
        state: 'none',
        commit,
        detail: 'GitHub has no workflow run for this commit',
        jobs: [],
      };
    // the newest run of each workflow
    const newest = new Map<string, RunRow>();
    for (const r of exact) {
      const key = String(r.workflow_id ?? r.name ?? r.id);
      const cur = newest.get(key);
      if (
        !cur ||
        (r.created_at ?? '') > (cur.created_at ?? '') ||
        ((r.created_at ?? '') === (cur.created_at ?? '') && r.id > cur.id)
      )
        newest.set(key, r);
    }
    const rejected: string[] = [];
    const accepted: RunRow[] = [];
    for (const r of [...newest.values()].sort((a, b) => a.id - b.id)) {
      if (r.event === 'push' || r.event === 'workflow_dispatch') {
        accepted.push(r);
        continue;
      }
      if (r.event === 'pull_request') {
        const bases = (r.pull_requests ?? []).map((p) => p.base?.sha ?? '');
        if (!bases.length || bases.some((b) => !b)) {
          rejected.push('a pull request run from a fork was not used');
          continue;
        }
        let ok = true;
        for (const b of bases) if (!(await i.api.isAncestor(b))) ok = false;
        if (ok) accepted.push(r);
        else rejected.push(`the pull request run tested a merge with ${bases[0]!.slice(0, 12)}`);
        continue;
      }
      rejected.push(`a ${r.event} run was not used`);
    }
    if (!accepted.length)
      return {
        source: 'hosted',
        state: 'none',
        commit,
        detail: `no usable workflow run for this commit (${rejected.join('; ') || 'none accepted'})`.slice(
          0,
          300,
        ),
        jobs: [],
      };
    const jobs: HostedCiEvidence['jobs'] = [];
    for (const r of accepted) {
      const attempt = r.run_attempt ?? 1;
      const listed = (await i.api.json(
        `repos/${i.fullName}/actions/runs/${r.id}/attempts/${attempt}/jobs?per_page=100`,
      )) as { jobs?: JobRow[] };
      for (const j of listed.jobs ?? []) {
        if (j.conclusion !== 'success' && j.conclusion !== 'failure') continue;
        let files: CiTestFile[] = [];
        let complete = false;
        try {
          const log = await i.api.text(`repos/${i.fullName}/actions/jobs/${j.id}/logs`);
          if (log.length <= LOG_MAX) {
            const parsed = parseTestFileResults(log, { cwd: '', packages: i.packages });
            files = parsed.files;
            complete = parsed.complete;
          }
        } catch {
          // an expired or unreadable log: no per-file evidence, so it never suppresses a card
        }
        jobs.push({
          name: `${r.name ?? 'workflow'} / ${j.name}`.slice(0, 120),
          status: j.conclusion === 'success' ? 'passed' : 'failed',
          url: (j.html_url ?? r.html_url ?? '').slice(0, 500),
          filesComplete: complete,
          files: files.filter((f) => only.has(f.path)),
        });
      }
    }
    jobs.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return { source: 'hosted', state: 'result', commit, jobs: jobs.slice(0, 60) };
  } catch (err) {
    return unavailable(
      commit,
      `GitHub Actions could not be read: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
