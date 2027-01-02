/**
 * Copy-paste commands for local approvals (easy-runner-setup, 1.10.0). The runner renders every command itself
 * (`apps/runner/src/policy/local-command.ts`) and sends it with each held item and each local step; the server and the
 * web only show it, after checking it against this grammar. The web never builds command text and never approves
 * (R18): the command is pasted on the machine, where the CLI shows the item and asks again.
 *
 * The grammar is strict on purpose [S3]: an anchored CLI part (an absolute `guildwise-runner` path, optionally behind
 * `sudo -u guildwise-runner[-<instance>] -H ` or `wsl -d <distro> [-u guildwise-runner[-<instance>]] -- `, or the per-runner short command `guildwise-runner[-<instance>]`
 * from /usr/local/bin on its own), then a verb from a fixed table whose arguments
 * are typed per verb. No argument may start with `-` (the literal `--agent` of `devops grant` is the only option token).
 * Nothing a shell would interpret (quotes, `;`, `|`, `$`, backticks, redirections) can pass.
 */

/** Path characters of the CLI part: no spaces, quotes or shell metacharacters. */
const PATH_RE = /^\/[A-Za-z0-9._/-]*\/guildwise-runner$/;
const RUNNER_USER_RE = /^guildwise-runner(?:-[a-z0-9](?:[a-z0-9-]{0,13}[a-z0-9])?)?$/;
const WSL_DISTRO_RE = /^[A-Za-z0-9._-]{1,64}$/;

/** The per-runner short command in /usr/local/bin: the same name as the runner user (`guildwise-runner[-<instance>]`). */
export const SHORT_CLI_RE = RUNNER_USER_RE;

/**
 * The CLI part of a local command: `[sudo -u <runner user> -H |wsl -d <distro> -- ]<absolute path>/guildwise-runner`,
 * or the short command `guildwise-runner[-<instance>]` on its own. After sudo or wsl only an absolute path is accepted:
 * sudo's `secure_path` never finds the program by its bare name.
 */
export const LOCAL_CLI_RE =
  /^(?:(?:(?:sudo -u guildwise-runner(?:-[a-z0-9](?:[a-z0-9-]{0,13}[a-z0-9])?)? -H )|(?:wsl -d [A-Za-z0-9._-]{1,64} (?:-u guildwise-runner(?:-[a-z0-9](?:[a-z0-9-]{0,13}[a-z0-9])?)? )?-- ))?\/[A-Za-z0-9._/-]*\/guildwise-runner|guildwise-runner(?:-[a-z0-9](?:[a-z0-9-]{0,13}[a-z0-9])?)?)$/;

const HELD_ID_RE = /^[a-z0-9]{6,32}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_RE = /^[0-9a-f]{64}$/;
const B64URL_RE = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,1023}$/;
/** `K7M2-Q9`: no 0/O, 1/I. */
export const PAIR_CODE_RE = /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{2}$/;
/**
 * The pairing code in what a person typed or pasted: the bare code, or the whole command the page shows. Quotes are
 * dropped, the words uppercased, and the last word that is a whole code wins (the code is the command's last word; an
 * instance name never is a whole code). Null when there is none.
 */
export function pairCodeFrom(input: string): string | null {
  let last: string | null = null;
  for (const w of input.replace(/["'`]/g, '').split(/\s+/)) {
    const u = w.toUpperCase();
    if (PAIR_CODE_RE.test(u)) last = u;
  }
  return last;
}
/**
 * An `https://` or `ssh://` repository URL with no characters a shell would interpret. A user part may be a bare name
 * (`ssh://git@host/...`); a `user:password@` part is refused ([`urlHasPassword`]).
 */
const REPO_URL_RE =
  /^(?:https|ssh):\/\/(?:[A-Za-z0-9._~%+-]+@)?[A-Za-z0-9.-]+(?::[0-9]{1,5})?(?:\/[A-Za-z0-9._~%+:/-]{0,480})?$/;

/**
 * Does this repository or remote address carry a password (`scheme://user:secret@host`, or scp-style
 * `user:secret@host:path`)? Such an address is refused everywhere: never shown, stored, logged or put in a command.
 */
export function urlHasPassword(url: string): boolean {
  if (typeof url !== 'string') return false;
  const s = url.trim();
  return /^[a-z][a-z0-9+.-]*:\/\/[^/@\s?#]*:[^/@\s?#]*@/i.test(s) || /^[^@/\s:]+:[^@/\s]*@[^\s]+$/.test(s);
}

/** The same address with any password replaced by `***` (for text that must still name it). */
export function redactUrlPassword(text: string): string {
  return text
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^/@\s?#:]*):[^/@\s?#]*@/gi, '$1:***@')
    .replace(/(^|[\s"'])([^@/\s:"']+):[^@/\s"']*@(?=[A-Za-z0-9.-]+:)/g, '$1$2:***@');
}
/** The one placeholder a command may keep: the signing key file cannot be known (Overnight decision 12). */
export const KEY_FILE_PLACEHOLDER = '<key-file>';

type ArgCheck = (a: string) => boolean;
const re =
  (r: RegExp): ArgCheck =>
  (a) =>
    r.test(a);
const lit =
  (v: string): ArgCheck =>
  (a) =>
    a === v;

/** The verbs a copy-paste command may carry, each with its typed arguments (DESIGN "Local commands" table). */
const VERBS: ReadonlyArray<{ verb: readonly string[]; args: readonly ArgCheck[] }> = [
  { verb: ['approve'], args: [re(HELD_ID_RE)] },
  { verb: ['deny'], args: [re(HELD_ID_RE)] },
  { verb: ['devops', 'grant'], args: [re(UUID_RE), lit('--agent'), re(UUID_RE)] },
  { verb: ['repo', 'allow-scripts'], args: [re(REPO_URL_RE)] },
  { verb: ['formatter', 'pin'], args: [re(SHA256_RE)] },
  { verb: ['toolchain', 'approve'], args: [re(SHA256_RE)] },
  // tool-pin-lib: a tool folder changed outside Guildwise's own installs; the yes is bound to the content shown
  { verb: ['toolchain', 'trust'], args: [re(SHA256_RE)] },
  { verb: ['passkey', 'trust'], args: [re(B64URL_RE)] },
  { verb: ['approvals', 'pair'], args: [re(PAIR_CODE_RE)] },
  { verb: ['extras', 'install'], args: [lit('yt-dlp')] },
  { verb: ['devops', 'install'], args: [re(/^(?:on|off)$/)] },
  {
    verb: ['signing', 'add-key'],
    args: [lit('--key-id'), re(/^[0-9A-F]{16}$/), lit('--key-file'), lit(KEY_FILE_PLACEHOLDER)],
  },
  { verb: ['setup'], args: [] },
  { verb: ['pending'], args: [] },
  { verb: ['approvals', 'devices'], args: [] },
];

/** Option tokens a verb may carry literally; every other argument starting with `-` is refused. */
const OPTION_TOKENS = new Set(['--agent', '--key-id', '--key-file']);

/** Splits a command into its CLI part and the rest; null when the CLI part does not match LOCAL_CLI_RE. */
function splitCli(tokens: readonly string[]): { cli: string; rest: string[] } | null {
  let n: number;
  if (tokens[0] === 'sudo') {
    if (tokens[1] !== '-u' || !RUNNER_USER_RE.test(tokens[2] ?? '') || tokens[3] !== '-H') return null;
    n = 5;
  } else if (tokens[0] === 'wsl') {
    if (tokens[1] !== '-d' || !WSL_DISTRO_RE.test(tokens[2] ?? '')) return null;
    // `wsl -d <distro> -- <path>`, or with the runner user: `wsl -d <distro> -u <runner user> -- <path>`
    if (tokens[3] === '--') n = 5;
    else if (tokens[3] === '-u' && RUNNER_USER_RE.test(tokens[4] ?? '') && tokens[5] === '--') n = 7;
    else return null;
  } else n = 1;
  const path = tokens[n - 1] ?? '';
  // the short command stands alone; behind sudo or wsl only an absolute path works
  if (!PATH_RE.test(path) && !(n === 1 && SHORT_CLI_RE.test(path))) return null;
  if (path.split('/').some((s) => s === '..' || s === '.')) return null;
  const cli = tokens.slice(0, n).join(' ');
  if (!LOCAL_CLI_RE.test(cli)) return null;
  return { cli, rest: tokens.slice(n) };
}

/** Is this the CLI part of a local command (`localCli()` output)? */
export function localCliOk(cli: string): boolean {
  if (typeof cli !== 'string' || cli.length > 400 || /\s{2,}|^\s|\s$/.test(cli)) return false;
  const s = splitCli(cli.split(' '));
  return !!s && s.rest.length === 0;
}

/**
 * Does `cmd` match the strict local-command grammar [S3]? Single spaces only, no leading or trailing space, no newline.
 */
export function localCommandOk(cmd: string): boolean {
  if (typeof cmd !== 'string' || cmd.length === 0 || cmd.length > 900) return false;
  if (!/^[\x21-\x7e]+(?: [\x21-\x7e]+)*$/.test(cmd)) return false;
  const s = splitCli(cmd.split(' '));
  if (!s) return false;
  for (const v of VERBS) {
    if (s.rest.length !== v.verb.length + v.args.length) continue;
    if (!v.verb.every((w, i) => s.rest[i] === w)) continue;
    const args = s.rest.slice(v.verb.length);
    if (args.some((a) => a.startsWith('-') && !OPTION_TOKENS.has(a))) return false;
    if (args.every((a, i) => v.args[i]?.(a) ?? false)) return true;
  }
  return false;
}

/** The kinds of local steps that are not held items (DESIGN "approvals.ts" steps list). */
export const LOCAL_STEP_KINDS = [
  'devops.grant',
  'repo.scripts',
  'formatter.pin',
  'passkey.trust',
  'setup',
  'signing.key',
  'extras.ytdlp',
  'devops.install',
  'toolchain.approve',
  // tool-pin-lib: a tool folder changed outside Guildwise's own installs (the helpers stopped using it)
  'toolchain.trust',
  // quiet-approvals phase B: a Desk click asked for more than the limit set on this computer
  'devops.ceiling',
  // quiet-approvals Rework 1 (REVIEW S4): the safety box cannot start here (old bubblewrap, no model credential)
  'devops.box',
  // a scratch folder holds a .git with real content (not a scrub stub): the runner left it alone
  'scratch.git',
] as const;
export type LocalStepKind = (typeof LOCAL_STEP_KINDS)[number];

/**
 * One plain sentence per step kind (and for held items), shown above the command. Written for non-developers: what it
 * allows, and that it is typed on the workstation.
 */
export const LOCAL_STEP_TEXT: Readonly<Record<LocalStepKind | 'held', string>> = {
  held: 'This waits for your yes on the computer. Paste the command there; it shows exactly what will run and asks you once more. Not needed any more? Press Cancel on this item, or run the deny command shown here on that computer.',
  'devops.grant':
    'This lets the DevOps helper of this organisation install tools and run commands on the computer, outside the safety box.',
  'repo.scripts':
    'This lets this code project run its own install scripts on the computer. They run outside the safety box.',
  'formatter.pin': 'This approves the release formatting settings of this project on the computer.',
  'passkey.trust':
    'This lets your passkey approve routine items from the website, after you trust it once on the computer.',
  setup: 'The computer has not finished its first-time questions. Run this once on the computer.',
  'signing.key':
    'This registers your release signing key on the computer. Replace <key-file> with the path of the key file.',
  'extras.ytdlp': 'This installs the video transcript tool (yt-dlp) in the Guildwise app’s own folder.',
  'toolchain.approve':
    'The DevOps helper installed a tool for the other helpers. Run this on the computer to see exactly what it adds and allow it.',
  'toolchain.trust':
    "A tool folder changed outside Guildwise's own installs, so the helpers stopped using it. Run this on the computer to see what changed and allow it again.",
  'devops.ceiling':
    'DevOps asked for more than the limit you set on this computer (Docker, a folder, or internet for test containers). It runs without it. This needs a change on your computer: open Approvals on this computer, section “The most DevOps may get”, and raise the limit there. Only that page changes it.',
  'devops.box':
    'DevOps cannot work on this computer yet, because its safety box cannot start here. Nothing was run. The line above says why (often: bubblewrap is too old; Ubuntu 24.04 and newer have a recent enough one). Fix that on the computer, then run this there.',
  'scratch.git':
    'An agent’s scratch folder holds a .git with real content, so the Guildwise app did not remove it. It can stop that agent’s shifts. Check the folder named above on the computer, then move or delete it.',
  'devops.install':
    'This lets the DevOps helpers install the tools your projects need, in the Guildwise app’s own folder. It turns on “Install packages and tools” for this computer.',
};

/** The reason a runner gives when a held command was refused on the computer (the server recognises it). */
export const HELD_DENIED_REASON = 'denied on the computer';
/** The reason a runner gives when a held command was not approved in time (the server recognises it). */
export const HELD_EXPIRED_REASON = 'not approved on the computer within 24 hours';

/** The section of the local approvals page that sets the most DevOps may get (the only place that changes it). */
export const CEILING_SECTION = 'Approvals on this computer > The most DevOps may get';

/** That section's address on the workstation (`/#ceiling`); null for a port that is not a TCP port. */
export function ceilingPageUrl(port: number | null | undefined): string | null {
  return typeof port === 'number' && Number.isInteger(port) && port > 0 && port < 65536
    ? `http://127.0.0.1:${port}/#ceiling`
    : null;
}

/** Local step kinds with no copy-paste command: they are done on a page, not in a terminal. */
export const PAGE_ONLY_STEP_KINDS: ReadonlySet<string> = new Set<LocalStepKind>([
  'devops.ceiling',
  'scratch.git',
]);

/** The sentences that differ on a Mac (`LOCAL_STEP_TEXT` names Linux fixes a Mac does not have). */
export const LOCAL_STEP_TEXT_MAC: Readonly<Partial<Record<LocalStepKind, string>>> = {
  'devops.box':
    'DevOps cannot work on this computer yet, because its safety box cannot start here. Nothing was run. The line above says why. On a Mac the DevOps engineer runs on Claude Code in the macOS safety box; pick Claude Code for the DevOps engineer if it uses another runtime. Fix that on the computer, then run this there.',
};

/**
 * The sentence for a held item or a step kind (unknown kinds get the held sentence). `platform`: the computer's operating
 * system when known (`process.platform`, e.g. 'darwin'); a Mac gets its own sentence where one exists.
 */
export function localStepText(kind: string, platform?: string | null): string {
  if (platform === 'darwin') {
    const mac = (LOCAL_STEP_TEXT_MAC as Record<string, string>)[kind];
    if (mac) return mac;
  }
  return (LOCAL_STEP_TEXT as Record<string, string>)[kind] ?? LOCAL_STEP_TEXT.held;
}
