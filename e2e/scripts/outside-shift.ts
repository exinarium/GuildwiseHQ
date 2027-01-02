// `pnpm -C e2e outside-shift`: runs the projects a tester shift has to leave out (Docker, and every spec or test that needs the
// owner's local approval on its own test runner), refuses to start inside an agent session, and prints which of them ran.
// DevOps or the owner runs it outside any shift (e2e/README.md). Extra arguments go to `playwright test`.
import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { IN_AGENT_SESSION, RESULTS_DIR } from '../support/env.ts';
import {
  OUTSIDE_SESSION_PROJECTS,
  outsideSessionRefusal,
  outsideSessionResult,
} from '../support/outside-session.ts';
import { formatSummary, summarize } from '../support/summary.ts';

const refusal = outsideSessionRefusal(IN_AGENT_SESSION);
if (refusal) {
  console.error(refusal);
  process.exit(2);
}

const report = join(RESULTS_DIR, 'results.json');
rmSync(report, { force: true }); // never read the report of an earlier run
const cli = createRequire(import.meta.url).resolve('@playwright/test/cli');
const run = spawnSync(
  process.execPath,
  [cli, 'test', ...OUTSIDE_SESSION_PROJECTS.map((p) => `--project=${p}`), ...process.argv.slice(2)],
  { stdio: 'inherit', env: process.env },
);

let ok = false;
try {
  const json = JSON.parse(readFileSync(report, 'utf8'));
  const result = outsideSessionResult(json);
  console.log(`\n${formatSummary(summarize(json))}\n\n${result.lines.join('\n')}`);
  ok = result.ok;
} catch (e) {
  console.log(`\noutside-shift: no report to read (${(e as Error).message})`);
}
const code = run.status ?? 1;
const pass = code === 0 && ok;
console.log(`\noutside-shift: ${pass ? 'PASS' : 'FAIL'}`);
process.exit(code !== 0 ? code : pass ? 0 : 1);
