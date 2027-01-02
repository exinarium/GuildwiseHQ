/** Name prefixes the merge-check box must never pass in: sign-ins, API keys and the runner's own variables. */
const FORBIDDEN_PREFIXES: readonly string[] = [
  'AOM_',
  'ANTHROPIC_',
  'CLAUDE_',
  'OPENAI_',
  'GEMINI_',
  'GOOGLE_',
  'GH_',
  'GITHUB_',
];
/** Exact names the box must never pass in. */
const FORBIDDEN_NAMES: readonly string[] = ['SSH_AUTH_SOCK'];
/** The box's own variables (`boxEnv`): the throw-away test root and the run id. Exact names only, never a prefix. */
const ALLOWED_NAMES: readonly string[] = ['AOM_TEST_TMP', 'AOM_TEST_RUN_ID'];

/** Whether the box must not hold a variable of this name. Case-sensitive; the allow-list matches whole names only. */
export function isForbiddenBoxEnvName(name: string): boolean {
  if (ALLOWED_NAMES.includes(name)) return false;
  return FORBIDDEN_NAMES.includes(name) || FORBIDDEN_PREFIXES.some((p) => name.startsWith(p));
}

/** The names the box must not hold, in the order given. */
export function forbiddenBoxEnvNames(names: readonly string[]): string[] {
  return names.filter(isForbiddenBoxEnvName);
}

/**
 * The names in `env` output: per line, the text before the first `=` (the whole line when it has none). A value
 * that spans lines yields extra "names"; they are checked too, so the check is never laxer than a match at line starts.
 */
export function envOutputNames(output: string): string[] {
  return output
    .split('\n')
    .map((l) => l.split('=', 1)[0] ?? '')
    .filter((n) => n !== '');
}
