// The mock DevOps engineer's "Scan with DevOps" task. A read-only scan may not call `aom card` (the runner refuses
// `card.get` in a scan), so the mock reads its task from the scan prompt a real tool gets, the way a real tool does.
// Pure helpers with node builtins only, kept apart from mock-agent.ts (which runs on import) so they can be unit-tested.

/** Names the file with the scan prompt the runner gave the mock runtime (set only for a read-only scan). */
export const MOCK_SCAN_PROMPT_ENV = 'AOM_MOCK_SCAN_PROMPT_FILE';

/** The file name of the scan prompt in the session's config folder. */
export const MOCK_SCAN_PROMPT_FILE = 'scan-prompt.md';

export interface MockScanTask {
  /** The request text (the `## Request` section of the prompt). */
  summary: string;
  scan: {
    area: 'run' | 'deploy';
    repos: Array<{ repoId: string; name: string }>;
    deploy?: { targets: Array<{ name: string; kind: 'local_docker' | 'remote_ssh'; host: string | null }> };
  };
}

/** The body of a markdown section from its heading line up to the next heading of the same or a higher level. */
function section(prompt: string, heading: RegExp, level: 2 | 3): string | null {
  const m = heading.exec(prompt);
  if (!m) return null;
  const start = m.index + m[0].length;
  const rest = prompt.slice(start);
  const next = new RegExp(level === 2 ? '\\n## ' : '\\n##?#? ').exec(rest);
  return next ? rest.slice(0, next.index) : rest;
}

/**
 * The task of a scan, read from the prompt a real tool gets (`renderDevopsPrompt` in @aom/shared). Null: the prompt has
 * no scan request. The summary is the `## Request` section only: the rest of a scan prompt names Docker and deploys,
 * words the mock reads as requests of their own.
 */
export function scanTaskFromPrompt(prompt: string): MockScanTask | null {
  const head = /^## Scan request \((run|deploy)\): .*$/m.exec(prompt);
  if (!head) return null;
  const area = head[1] as 'run' | 'deploy';
  const request = section(prompt, /^## Request\n/m, 2);
  const summary = (request ?? prompt).trim();
  const reposText = section(prompt, /^### Repositories\b.*\n/m, 3) ?? '';
  const repos = [...reposText.matchAll(/^- (.+?) \(repo id ([0-9a-f-]{36})\)/gm)].map((r) => ({
    name: r[1] as string,
    repoId: r[2] as string,
  }));
  const task: MockScanTask = { summary, scan: { area, repos } };
  if (area === 'deploy') {
    const targetsText = section(prompt, /^### Deploy targets of the project\n/m, 3) ?? '';
    const targets = [
      ...targetsText.matchAll(/^- (.+?): (?:Docker on a computer|a server over ssh \(alias ([^)]*)\))/gm),
    ].map((t) =>
      t[2] === undefined
        ? { name: t[1] as string, kind: 'local_docker' as const, host: null }
        : { name: t[1] as string, kind: 'remote_ssh' as const, host: t[2] },
    );
    task.scan.deploy = { targets };
  }
  return task;
}
