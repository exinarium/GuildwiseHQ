import {
  formatCommandLine,
  type RunSourceReason,
  runSourceReasonText,
  type ShiftEnvironment,
} from '@aom/shared';
import { targetHosts } from './remote-target.ts';

/** What the runner knows of the environment right now (`RunManager.testEnvironment`). */
export interface EnvironmentView {
  state: string;
  sources: Array<{ name: string; branch: string; commit: string | null; reason?: RunSourceReason }>;
  services: Array<{
    name: string;
    state: string;
    health: string;
    ports: Array<{ name: string; port: number; url?: string }>;
  }>;
  /** This environment's own web and API URLs (set in the tester's shell as BASE_URL and API_URL). */
  urls?: { baseUrl: string | null; apiUrl: string | null };
}

const sourceLine = (name: string, commit: string | null, reason: RunSourceReason): string =>
  `- ${name}: ${commit?.slice(0, 10) ?? '?'} (${runSourceReasonText(reason)})`;

/**
 * The "Environment" section of a tester's instructions (docs/design/run-and-integration-tests.md 4.4): where the app runs,
 * how to reach it from the sandbox, which suites to run and how to report them. The role text says the same in general
 * terms; this is the shift's own facts.
 */
export function environmentNote(
  env: ShiftEnvironment,
  view?: EnvironmentView | null,
  opts: { rules?: boolean } = {},
): string {
  // APP-12: `rules: false` leaves the rule sentences out (they are in ENVIRONMENT_RULES, in the instruction block)
  const rules = opts.rules !== false;
  const lines: string[] = ['## Environment'];
  if (env.mode === 'local') {
    lines.push(
      "The runner started this card's branch (rebased onto its base branch) on this workstation, and it is running now. It is stopped when you give your verdict.",
    );
    // Each repository with the commit it runs at and why (a submodule of the card's repository runs at its pin).
    if (view) {
      for (const s of view.sources)
        lines.push(
          s.reason
            ? sourceLine(s.name, s.commit, s.reason)
            : `- ${s.name}: branch ${s.branch} @ ${s.commit?.slice(0, 10) ?? '?'}`,
        );
    } else {
      for (const s of env.sources ?? []) if (s.reason) lines.push(sourceLine(s.name, s.commit, s.reason));
    }
    if (view) {
      for (const svc of view.services)
        lines.push(
          `- service ${svc.name} (${svc.state}${svc.health === 'passing' ? ', health ok' : ''}): ${
            svc.ports.map((p) => `${p.name} ${p.url ?? `http://localhost:${p.port}/`}`).join(', ') ||
            'no ports'
          }`,
        );
    }
    if (view?.urls && (view.urls.baseUrl || view.urls.apiUrl))
      lines.push(
        `\`BASE_URL\`=${view.urls.baseUrl ?? '(none)'} (the web app) and \`API_URL\`=${view.urls.apiUrl ?? '(none)'} (the server) are set in your shell and point at this card's own environment. Pass them to your tests (for example Playwright \`baseURL: process.env.BASE_URL\`). If a tool cannot reach \`localhost\`, use \`127.0.0.1\` with the same port.`,
      );
    if (rules) lines.push(LOCAL_REACH_RULE);
  } else if (env.target) {
    const t = env.target;
    const hosts = `host${targetHosts(t).length === 1 ? '' : 's'} (${targetHosts(t).join(', ') || 'none'})`;
    lines.push(
      `You test the deployed target "${t.name}" at ${t.url} (also in AOM_TARGET_URL). The runner starts nothing for you; only your tests change anything there.`,
      rules
        ? `Your shell reaches this target's ${hosts} and the package registries, nothing else. ${TARGET_PROXY_LINE}`
        : `This target's ${hosts}.`,
    );
    if (t.secretNames.length > 0)
      lines.push(
        rules
          ? `Test accounts: ${t.secretNames.join(', ')} are in the dotenv file named by AOM_ENV_SECRETS_FILE (load it in your test config). Never print, save or commit them.`
          : `Test accounts: ${t.secretNames.join(', ')} (in the dotenv file named by AOM_ENV_SECRETS_FILE).`,
      );
    if (!t.destructiveOk)
      lines.push(
        rules
          ? `This target does not allow tests that write or delete data: ${DESTRUCTIVE_RULE}`
          : 'This target does not allow tests that write or delete data.',
      );
  }
  const required = env.suites.filter((s) => s.confirmed);
  const proposed = env.suites.filter((s) => !s.confirmed);
  if (required.length > 0) {
    lines.push('', 'Suites to run (each needs a passing result before `aom test pass`):');
    for (const s of required)
      lines.push(
        `- ${s.name} (${s.kind}${s.destructive ? ', destructive' : ''}, at most ${s.timeoutMin} min): \`${formatCommandLine(s.cmd)}\` in ${s.cwd === '.' ? 'the repository root' : s.cwd}${s.junit ? `, JUnit report ${s.junit}` : ''}`,
      );
    lines.push(
      '',
      `Report each run: \`aom test suite --name <suite> --status passed|failed|timeout|skipped${required.some((s) => s.junit) ? ' --junit <glob>' : ''} [--log <file>]\`. A failing suite is run ${env.flakyRetry === 1 ? 'once more' : `up to ${env.flakyRetry} more times`}; report every run: a pass after a failure counts as flaky. The result stays on the card.`,
    );
  } else {
    lines.push(
      '',
      'No suites are confirmed for this project yet. Read TESTING.md, then BUILD.md and the repository test config, run the integration and E2E tests you find, and report each with `aom test suite`. Suggest them for the project with `aom env suites propose --name <suite> --kind integration|e2e --cmd "<command>"`.',
    );
  }
  if (proposed.length > 0)
    lines.push(
      '',
      `Proposed but not confirmed (run them if they help; they are not required): ${proposed.map((s) => s.name).join(', ')}.`,
    );
  lines.push(
    '',
    `\`aom env info\` shows this again, \`aom env logs <service>\` what the app printed, \`aom env restart\` restarts the app at the same commit.${rules ? ` ${SECRETS_RULE}` : ''}`,
  );
  return lines.join('\n');
}

const LOCAL_REACH_RULE =
  'Run every command that talks to the app as `aom-env --timeout <minutes> -- <command>` (for example `aom-env --timeout 20 -- npx playwright test`). Inside it `http://localhost:<port>` is the app, with the same port numbers as above; nothing else on this machine is reachable. A command that outlives the timeout is killed.';
const TARGET_PROXY_LINE =
  "Requests go through the sandbox proxy: curl and browser pages (Playwright's chromium) use it by themselves, Node's fetch does when run as `aom-env -- node ...` (it sets NODE_USE_ENV_PROXY=1), and Playwright's `request` fixture needs `proxy: { server: process.env.HTTPS_PROXY }` in its config.";
const DESTRUCTIVE_RULE = 'suites marked destructive are not run here; report them with `--status skipped`.';
const SECRETS_RULE =
  'Never print, save or commit passwords, tokens or keys you find in the environment; the runner removes known secret values from logs it attaches.';

/**
 * APP-12: the rules of a tester's environment, the same for every tester card shift, with or without an environment (the
 * instruction block). The facts (where the app runs, its ports, the target's hosts, the test accounts, the suites) are in
 * `environmentNote(..., { rules: false })` under `# This shift`.
 */
export const ENVIRONMENT_RULES = [
  '## Environment rules',
  'When this shift has an environment, its facts (where the app runs, its ports, the suites) are in the "Environment" note under "# This shift" in the first message, and these rules apply to it.',
  `- App on this workstation: run every command that talks to the app as \`aom-env --timeout <minutes> -- <command>\` (for example \`aom-env --timeout 20 -- npx playwright test\`). Inside it \`http://localhost:<port>\` is the app, with the port numbers of the environment note; nothing else on this machine is reachable. A command that outlives the timeout is killed.`,
  `- Deployed target: your shell reaches this target's hosts (named in the environment note) and the package registries, nothing else. ${TARGET_PROXY_LINE}`,
  '- Test accounts of a target (in the dotenv file named by AOM_ENV_SECRETS_FILE; load it in your test config): never print, save or commit them.',
  `- A target that does not allow tests that write or delete data: ${DESTRUCTIVE_RULE}`,
  `- ${SECRETS_RULE}`,
].join('\n');
