/**
 * Guardrails of the DevOps engineer (the one agent that runs outside the OS sandbox, as the user). Enforced by a Claude
 * Code PreToolUse hook on every Bash command (`aom devops-guard`, wired in claude-policy.ts):
 *
 * - always refused: deleting outside the worktrees and the runner's data folders, disk and partition tools, user, sudo
 *   and password changes (nothing on the runner runs as root since 1.10.0), force-pushing a protected branch, dropping a database;
 * - refused unless the manager approved that exact command: anything that leaves this workstation (ssh, scp, rsync to a
 *   remote, docker against another host, kubectl, cloud CLIs): the message says to ask with `aom devops-approval`;
 * - every command, allowed or refused, is appended to an audit log on the workstation and reported to the server.
 *
 * The guard reads the command line only. What an interpreter or a script file does (`python3 -c`,
 * `awk 'BEGIN{system()}'`, `bash file.sh`, `source file`) is out of its scope: the OS sandbox is the boundary there. The
 * classifier looks through pipes, `&&`, `;`, subshells, groups, substitutions, `bash -c`, `eval`, `trap`, text fed to a
 * shell, variables set on the line and the wrappers in `WRAPPER_SPECS`. Where it cannot tell what runs, it refuses.
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  CARD_BRANCH_PREFIXES,
  DEVOPS_GUARANTEES,
  DEVOPS_SCAN_COMMANDS,
  type DevopsAuditEntry,
  type DevopsGuarantee,
  type DevopsScanCommandName,
  isSafeGitRef,
  normalizeRemoteUrl,
  REPAIR_ACTION_NAMES,
  type ScanCliCommand,
  type ScanCliSwitch,
  type ScanCliValue,
  SWITCH_PLACES,
  scanCliFlagNames,
} from '@aom/shared';
import { type AccessRead, type GuardGitHubLimit, readGuardLimit } from '../forge/github-access.ts';
import { boundAccess, checkGitHubRepo, type RepoOp, type RepoTarget } from '../forge/repo-limit.ts';
import { redactSecrets } from '../redact.ts';
import { homeSecretPaths, isHomeSecretPath } from './home-secrets.ts';

export interface GuardConfig {
  sessionRef: string;
  kind: 'shift' | 'chat';
  /** Folders deleting is allowed in (strictly inside): the worktrees and the runner's data folders, the OS temp dir. */
  deleteRoots: string[];
  home: string;
  /** Besides main and master: branches that may never be force-pushed (the projects' working branches). */
  protectedBranches: string[];
  /** Commands the manager approved (`devops.approval.commands`): allowed although they leave the workstation. */
  approvedCommands: string[];
  /** Local copy of the audit log, appended by the hook itself when the runner cannot be reached. */
  auditFile?: string;
  /** A "Scan with DevOps" shift: read-only. Commands that start, build, install, connect or write are refused (`scanVerdict`). */
  readOnlyScan?: boolean;
  /** The shift's scratch folder: the only place `aom devops-done --summary-file/--commands-file` may name in a scan. */
  scratch?: string;
  /** Folders a scan may not read at all (the runner's secrets and keys), besides the user's own credential folders. */
  secretRoots?: string[];
  /** Sign-in folders outside the fixed list: moved by the runner's variables, and the owner-chosen account folders. */
  signInDirs?: string[];
  /** For a shift: its kind, copied into every audit entry. */
  shiftKind?: 'devops' | 'release_prep';
  /** Branches this session may not change at all (release prep: the release branch). Empty for devops shifts and chats. */
  frozenBranches?: string[];
  /** GWP-566: release prep never pushes: every `git push` and `git send-pack` is refused (`push_through_runner`). */
  noPush?: boolean;
  /**
   * Repositories of the shift's plan that post as an app (normalized remote, app label, bot e-mail; no secret). Raw
   * network git, `gh` writes and commits not made as the bot are refused there (`app_repo`). Absent or empty (projects
   * without an app): no refusal of this kind at all.
   */
  appRepos?: Array<{ remote: string; label: string; botEmail: string }>;
  /** The commit e-mail of the session's environment (the bot's on a card request for an app repository). */
  identityEmail?: string;
  /**
   * GWP-247: where the team may work on GitHub, kept on this computer (the record's file and a snapshot). The hook runs
   * in its own process, so the limit comes from here. Present: git and gh commands that reach a GitHub repository
   * outside it are refused (`repo_limit`), and a section that cannot be read refuses them all. Absent: legacy, no rule.
   */
  githubLimit?: GuardGitHubLimit;
  /**
   * uat-runner-fixes-3 finding 2: the card worktrees folder (`<runner root>/worktrees`). The DevOps engineer never writes
   * or commits there and never moves a card branch, whatever a request, a prompt or an approval says: a command that runs
   * in a card worktree or names a path in it is refused unless it only reads (`card_worktree`). The runner also checks
   * the card worktrees after the shift and reverts what changed (devops/card-fence.ts); this is the early refusal.
   */
  cardWorktreesRoot?: string;
  /**
   * T4: installs in this session run with scripts off (devops/install-env.ts). Yarn 1, Bun and Composer have no safe
   * environment switch, so their install commands need the script-free flag (`install_scripts`).
   */
  installScriptsOff?: boolean;
  /**
   * T2: the local authority's folder (`~/.config/aom-runner`). Nothing may be read from, written to or run in it, and the
   * runner's own CLI runs only its read-only verbs (`policyFence`). An approval never lifts this.
   */
  policyRoot?: string;
  /**
   * runner-authority-fixes T10: the workstation's DevOps access switches, already narrowed by the local policy. Set for
   * DevOps shifts and chats (a chat without `devopsAccess` from the server gets every switch off). Absent (release prep,
   * old configuration): the switches are not enforced here.
   */
  access?: { allowInstall: boolean; allowDocker: boolean; allowedPaths: string[] };
  /**
   * gate-fixes-1 F3 (outer box): Docker is opened only by the switch, never by the approval of a command. The socket is the
   * authority (with it, any script reaches the whole proxied API), so `docker_off` is not lifted by `approvedCommands`.
   */
  dockerSwitchOnly?: boolean;
  /**
   * gate-fixes-1 F3: Docker cannot be reached in this session at all (no daemon, or off on this computer), with the reason.
   * Docker commands are refused as `docker_unavailable`, which no switch and no approval opens (no website ask follows).
   */
  dockerUnavailable?: string;
  /**
   * T10 `paths`: where this session may write without the paths switch (scratch, the agent's tmp and home, the OS temp
   * folders; with installs on also the toolchain detection roots). `access.allowedPaths` are added to these.
   */
  writeRoots?: string[];
  /**
   * gate-fixes-3 (c, S3): an approved outside run with the local "download tools" tick. `roots`: the Guildwise tool folder
   * (every spelling); `dirs`: its `devops` folder, where new `<tool>/<version>` folders may be written; `pinned`: the DevOps
   * subroots already pinned (read-only). Any other write in `roots` is `toolchain_fixed`, which no switch and no approval
   * opens. Absent: the tool folder is like any other path (the paths switch).
   */
  toolchainWrite?: { roots: string[]; dirs: string[]; pinned: string[] };
  /**
   * gate-fixes-5 (F1), the outer box only: writes outside the box's own folders reach the real disk only through a grant
   * folder the runner binds (Allow once: re-derived from the approved command; Always: an opened `allowedPaths` entry,
   * already in `writeRoots`). `roots`: the ceiling roots of this computer (every spelling); `unavailable`: why no folder
   * can be opened here at all (macOS); `boxHome`: where `~` points inside the box; `deny`: extra absolute folders that are
   * never granted (the node prefix, the runner's install). With it, `~`/`$HOME` write targets are refused as `path_spelling`,
   * and a grant folder that cannot be opened is refused by a rule no click lifts (`path_denied`, `path_unavailable`,
   * `path_beyond_limit`), never asked for.
   */
  pathGrant?: {
    roots: string[];
    unavailable?: string;
    boxHome?: string;
    deny?: string[];
    /**
     * gate-fixes-6: the folders the box opened read-write for this shift (once and Always, every spelling). They are
     * also in `writeRoots`; here they name the writable folder in refusals and fence `.git` inside them.
     */
    granted?: string[];
  };
}

/** Lookups the classifier needs from the machine, injected so `classifyCommand` stays pure. */
export interface GuardDeps {
  /** The branch checked out in a directory: null when detached or not a repository, 'unknown' when it cannot be told. */
  headBranch?: (dir: string) => string | null | 'unknown';
  /** The normalized origin URL of the repository a directory is in; null when none or not a repository. */
  originUrl?: (dir: string) => string | null;
  /** Reads the record's file for `githubLimit` (tests); the file system by default. */
  readLimitFile?: (file: string) => string;
}

export interface GuardVerdict {
  decision: 'allowed' | 'refused';
  /** The rule that refused it, or the class an allowed command fell in (`ok`, `aom`, `off_workstation_approved`). */
  rule: string;
  /** For the agent, on a refusal. */
  reason?: string;
  /** T10 `paths`: the path the refused command writes (the runner offers its folder for "Always allow"). */
  target?: string;
  /** gate-fixes-5: the target is a folder the command creates (`mkdir`): its grant folder is the target itself. */
  targetIsDir?: boolean;
}

/** The runner's data folders a DevOps command may delete in (relative to the runner root). */
export const DELETE_ROOT_DIRS = [
  'worktrees',
  'integration',
  'cache',
  'agents',
  'vaults',
  'logs',
  'mock-state',
  'outbound',
];

export function deleteRootsFor(runnerRoot: string, osTmp: string = tmpdir()): string[] {
  return [...DELETE_ROOT_DIRS.map((d) => join(runnerRoot, d)), osTmp, '/tmp', '/var/tmp'];
}

export const PROTECTED_BRANCHES = ['main', 'master', 'develop', 'trunk'];

// ------------------------------------------------------------------------------------------ shell parsing

interface Segment {
  /** The words of the simple command, quotes removed. */
  words: string[];
  /** The text of the segment as written (for matching approvals and the audit). */
  raw: string;
  /** Targets of `>`, `>>`, `2>`, `&>` redirects. */
  redirects: string[];
}

/** A simple command of a parsed line, with the subshells it runs in and what else it runs. */
export interface ShellSegment extends Segment {
  /** Ids of the enclosing `( )` subshells, outermost first; empty at the top level. */
  scopes: number[];
  /** Command lines this segment runs as substitutions: `$( )`, `$(( ))`, backticks, `<( )` and `>( )`. */
  subs: string[];
  /**
   * GWP-723: texts the shell may evaluate as arithmetic: `$(( ))`, `$[ ]`, `(( ))`, a `for (( ))` header, and the
   * subscripts and substring offsets of `${ }`. A superset: only writes to protected names are looked for in them.
   */
  arith: string[];
  /** GWP-735: per `arith` entry, the construct it comes from (`$(( ))`, a substring offset in `${ }`, …). */
  arithWhat?: string[];
  /**
   * GWP-726: the segment is a bash/zsh/ksh arithmetic command `(( E ))` read as arithmetic; this is E. Its only word is
   * `(( E ))`.
   */
  arithCmd?: string;
  /** Heredoc bodies fed to this segment. */
  heredocs: Array<{ body: string; quoted: boolean }>;
  /** Per word: the word as written (quotes kept), for the variable expander. */
  rawWords: string[];
  /** Per word: it holds an expansion (`$NAME`, `${..}`, `$( )`, backticks) outside single quotes. */
  dyn: boolean[];
  /** Per word: it holds an unquoted glob (`*`, `?`, `[..]`) or a brace expansion (`{a,b}`, `{1..3}`). */
  glob: boolean[];
  /** Targets of `<`, `N<` and `<>` (`<>` is also kept in `redirects`: it can create the file). */
  inputs: string[];
  /** Here-string words (`<<< word`). */
  herestrings: Array<{ text: string; dyn: boolean }>;
  /** The raw text is not what the shell runs (`$'..'`, `$"..."`, `\`+newline): it never matches an approval. */
  rewritten: boolean;
  /**
   * Stdin from a pipe: the index of the single simple segment feeding it, 'compound' when a group, a compound or several
   * commands feed it, null when it is not piped.
   */
  pipeFrom: number | 'compound' | null;
  /** The operator in front of this segment (`&&`, `||`, `|`, `&`, `;`), null at the start of the line or a group. */
  opBefore: string | null;
  /**
   * GWP-749: the names of `{NAME}>file`-style redirects (`NAME` or `NAME[sub]`): bash stores the new descriptor number
   * in NAME.
   */
  fdVars?: string[];
  /** GWP-750: `coproc NAME { …; }`: bash stores the coprocess descriptors in NAME and its pid in NAME_PID. */
  coprocName?: string;
}

export interface ParsedShellLine {
  segments: ShellSegment[];
  /** Set when the line cannot be read with confidence: what is wrong with it (for the refusal). */
  error: string | null;
  /** The line has a subshell, a group, a shell keyword, a function definition or a case. */
  compound: boolean;
  /** GWP-641: the line has a pipe or a background `&` (their parts were wrapped in scopes of their own). */
  wrapped?: boolean;
  /**
   * GWP-737: the first bash 5.3 command substitution in the current shell (`${ cmd; }`, `${| cmd; }`) read live on the
   * line, in every mode (also lenient). The guard does not read the command inside it.
   */
  shellSub?: CurrentShellSub | null;
}

/** GWP-737: the two forms of bash 5.3's command substitution in the current shell. */
type CurrentShellSub = '${ cmd; }' | '${| cmd; }';

/**
 * Shell reserved words that only introduce what follows at command position: dropped, the next word is the command.
 * `time` and `coproc` are dropped too, with what belongs to them (`time -p`, `coproc NAME {`).
 */
const LEADING_WORDS = new Set(['!', '{', 'then', 'do', 'else', 'elif', 'if', 'while', 'until']);
/** Shell reserved words that end a construct at command position: dropped, what follows is a new segment. */
const CLOSING_WORDS = new Set(['}', 'fi', 'done', 'esac']);
const FUNC_HEADER = /^[A-Za-z_][\w.:-]*\(\)$/;
const FUNC_NAME = /^[A-Za-z_][\w.:-]*$/;
/** Words that are never a function name. */
const RESERVED = new Set([
  ...LEADING_WORDS,
  ...CLOSING_WORDS,
  'time',
  'coproc',
  'function',
  'case',
  'for',
  'select',
  'in',
]);
/** `NAME=(` / `NAME+=(` / `NAME[i]=(`: the `(` opens an array, not a subshell. */
const ARRAY_ASSIGN = /^[A-Za-z_]\w*(\[[^\]]*\])?\+?=$/;
const MAX_SHELL_NESTING = 32;

const SIMPLE_ESCAPES: Record<string, string> = {
  a: '\x07',
  b: '\b',
  e: '\x1b',
  E: '\x1b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
  v: '\v',
  '\\': '\\',
  "'": "'",
  '"': '"',
  '?': '?',
};

/**
 * GWP-641: decodes backslash escapes the way bash does for `$'..'` (`ansi-c`), `echo -e` (`echo`) and `printf` formats and
 * `%b` (`printf`). Unknown escapes are kept as written.
 */
export function decodeEscapes(s: string, mode: 'ansi-c' | 'echo' | 'printf'): string {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i] as string;
    if (ch !== '\\' || i + 1 >= s.length) {
      out += ch;
      continue;
    }
    const n = s[i + 1] as string;
    if (mode !== 'ansi-c' && (n === "'" || n === '?' || (mode === 'echo' && n === '"'))) {
      out += ch + n;
      i++;
      continue;
    }
    if (n in SIMPLE_ESCAPES) {
      out += SIMPLE_ESCAPES[n];
      i++;
      continue;
    }
    if (mode === 'echo' && n === 'c') break;
    const oct =
      mode === 'echo' ? /^0([0-7]{0,3})/.exec(s.slice(i + 1)) : /^([0-7]{1,3})/.exec(s.slice(i + 1));
    if (oct) {
      out += String.fromCharCode(Number.parseInt(oct[1] || '0', 8) & 0xff);
      i += oct[0].length;
      continue;
    }
    const hex =
      /^x([0-9a-fA-F]{1,2})/.exec(s.slice(i + 1)) ??
      /^u([0-9a-fA-F]{1,4})/.exec(s.slice(i + 1)) ??
      /^U([0-9a-fA-F]{1,8})/.exec(s.slice(i + 1));
    if (hex) {
      const code = Number.parseInt(hex[1] as string, 16);
      out += code <= 0x10ffff ? String.fromCodePoint(code) : '';
      i += hex[0].length;
      continue;
    }
    if (n === 'c' && mode === 'ansi-c' && i + 2 < s.length) {
      out += String.fromCharCode((s.charCodeAt(i + 2) & 0x1f) as number);
      i += 2;
      continue;
    }
    out += ch + n;
    i++;
  }
  return out;
}

/** GWP-749: the lexer error of a `${` that never closes. */
const UNTERMINATED_BRACE = 'an unterminated ${';
/** GWP-749: a word that names the descriptor variable of a redirect after it: `{NAME}` or `{NAME[sub]}`. */
const NAMED_FD = /^\{[A-Za-z_]\w*(\[[\s\S]*\])?\}$/;

interface PendingHeredoc {
  delim: string;
  strip: boolean;
  quoted: boolean;
  into: ShellSegment['heredocs'];
}

/**
 * GWP-723: the index of the `close` that matches the `open` at `from` (nested pairs counted, backslash pairs and quoted
 * runs skipped); `text.length` when there is none, so a caller takes the rest of the text (fail closed). No side effects.
 */
function matchClose(text: string, from: number, open: string, close: string): number {
  let d = 0;
  let q: string | null = null;
  for (let j = from; j < text.length; j++) {
    const ch = text[j] as string;
    if (q !== null) {
      if (ch === q) q = null;
      else if (q === '"' && ch === '\\') j++;
      continue;
    }
    if (ch === '\\') j++;
    else if (ch === "'" || ch === '"') q = ch;
    else if (ch === open) d++;
    else if (ch === close && --d === 0) return j;
  }
  return text.length;
}

/** GWP-735: the construct each part of `braceArith` comes from, to name it in a refusal. */
const BRACE_SUBSCRIPT = 'An array subscript in `${ }`';
const BRACE_OFFSET = 'A substring offset or length in `${ }`';
const BRACE_WHOLE = 'A `${ }` expansion';

/**
 * GWP-723: the parts of a `${...}` (the text inside the braces) that the shell evaluates as arithmetic: each `[ ]`
 * subscript, and the offset and length after `NAME:` (not `:-`, `:=`, `:?`, `:+`). Text it cannot split is returned whole.
 * GWP-735: each part with the construct it comes from.
 */
function braceArith(inner: string): Array<{ text: string; what: string }> {
  const m = /^[#!]?(?:[A-Za-z_]\w*|\d+|[@*#?$!-])/.exec(inner);
  if (!m) return [{ text: inner, what: BRACE_WHOLE }];
  const out: Array<{ text: string; what: string }> = [];
  let rest = inner.slice(m[0].length);
  if (rest.startsWith('[')) {
    const e = matchClose(rest, 0, '[', ']');
    out.push({ text: rest.slice(1, e), what: BRACE_SUBSCRIPT });
    rest = rest.slice(e + 1);
  }
  if (rest.startsWith(':') && !/^:[-=?+]/.test(rest)) out.push({ text: rest.slice(1), what: BRACE_OFFSET });
  return out;
}

/** GWP-726: arithmetic operators, longest first. */
const ARITH_OPERATORS = [
  '**=',
  '<<=',
  '>>=',
  '**',
  '<<',
  '>>',
  '<=',
  '>=',
  '==',
  '!=',
  '&&',
  '||',
  '++',
  '--',
  '+=',
  '-=',
  '*=',
  '/=',
  '%=',
  '&=',
  '^=',
  '|=',
  '+',
  '-',
  '*',
  '/',
  '%',
  '<',
  '>',
  '=',
  '!',
  '~',
  '^',
  '&',
  '|',
  '?',
  ':',
  ',',
];
const ARITH_PREFIX = new Set(['!', '~', '+', '-', '++', '--']);

/**
 * GWP-726: the end (exclusive) of the operand that starts at `i` in the arithmetic text `e`: a number, a name, `$name`,
 * `$#` and the other one-character parameters, or a piece that runs or may run a command (`$( )`, `$(( ))`, a backtick
 * run, `${ }`, pushed to `pieces`), and what is glued to it (`1$x`, `$a$b`). -1: no operand starts here; -2: an operand
 * the guard does not read (the caller keeps the command reading).
 */
function arithOperand(e: string, i: number, pieces: string[]): number {
  let j = i;
  let any = false;
  for (;;) {
    const ch = e[j] ?? '';
    if (/[0-9]/.test(ch)) j += (/^[0-9][\w#]*/.exec(e.slice(j)) as RegExpExecArray)[0].length;
    else if (/[A-Za-z_]/.test(ch)) j += (/^[A-Za-z_]\w*/.exec(e.slice(j)) as RegExpExecArray)[0].length;
    else if (ch === '`') {
      const end = e.indexOf('`', j + 1);
      if (end < 0) return -2;
      pieces.push(e.slice(j, end + 1));
      j = end + 1;
    } else if (ch === '$') {
      const nx = e[j + 1] ?? '';
      if (nx === '(' || nx === '{') {
        const end = matchClose(e, j + 1, nx, nx === '(' ? ')' : '}');
        if (end >= e.length) return -2;
        const inner = e.slice(j + 2, end);
        // where bash ends these must be where the guard ends them: no backtick or brace inside a `$( )`, and a `${ }`
        // holds no command and no nested braces
        if (nx === '(' ? /[`{}]/.test(inner) : /[`{}()]/.test(inner)) return -2;
        pieces.push(e.slice(j, end + 1));
        j = end + 1;
      } else if (/[A-Za-z_]/.test(nx))
        j += 1 + (/^[A-Za-z_]\w*/.exec(e.slice(j + 1)) as RegExpExecArray)[0].length;
      else if (/[#?$!\-0-9*@]/.test(nx)) j += 2;
      else return -2;
    } else return any ? j : -1;
    any = true;
  }
}

/**
 * GWP-726: the number of operators of the arithmetic text `e` when it is clearly an arithmetic expression (operands,
 * operators, parentheses, subscripts, `?:`), -1 when it is not. The pieces of it that run commands go to `pieces`.
 */
function arithGrammar(e: string, pieces: string[], depth: number): number {
  if (depth > MAX_SHELL_NESTING) return -1;
  let wantOperand = true;
  let parens = 0;
  let ternary = 0;
  let ops = 0;
  for (let i = 0; i < e.length; ) {
    const ch = e[i] as string;
    if (ch === ' ' || ch === '\t') {
      i++;
      continue;
    }
    const end = arithOperand(e, i, pieces);
    if (end === -2) return -1;
    if (end >= 0) {
      if (!wantOperand) return -1;
      wantOperand = false;
      i = end;
      continue;
    }
    if (ch === '(' || ch === ')') {
      if (ch === '(' ? !wantOperand : wantOperand || parens === 0) return -1;
      parens += ch === '(' ? 1 : -1;
      i++;
      continue;
    }
    if (ch === '[') {
      // a subscript, right after a name: its text is an arithmetic expression of its own
      if (wantOperand || !/\w/.test(e[i - 1] ?? '')) return -1;
      const close = matchClose(e, i, '[', ']');
      if (close >= e.length || arithGrammar(e.slice(i + 1, close), pieces, depth + 1) < 0) return -1;
      i = close + 1;
      continue;
    }
    const op = ARITH_OPERATORS.find((o) => e.startsWith(o, i));
    if (op === undefined) return -1;
    ops++;
    i += op.length;
    if (wantOperand) {
      if (!ARITH_PREFIX.has(op)) return -1;
    } else if (op === '!' || op === '~') return -1;
    else if (op !== '++' && op !== '--') {
      if (op === '?') ternary++;
      if (op === ':' && --ternary < 0) return -1;
      wantOperand = true;
    }
  }
  return !wantOperand && parens === 0 && ternary === 0 ? ops : -1;
}

/**
 * GWP-726: the command texts that the arithmetic expression `expr` runs (its `$( )`, `$(( ))`, backtick runs and `${ }`,
 * as written), or null when `expr` is not clearly arithmetic; then the caller keeps the command reading. Clearly
 * arithmetic: one line, no quote, backslash, `;` or comment anywhere (also inside pieces: there the guard and bash might
 * disagree about where a piece ends), only names, numbers, operators, parentheses and subscripts, and at least one
 * operator (a lone word such as `((passwd))` keeps the command reading).
 */
function arithPieces(expr: string): string[] | null {
  if (/[\n;'"\\]/.test(expr)) return null;
  for (let j = 0; j < expr.length; j++) if (expr[j] === '#' && !/[\w${]/.test(expr[j - 1] ?? '')) return null;
  const pieces: string[] = [];
  return arithGrammar(expr, pieces, 0) > 0 ? pieces : null;
}

/**
 * GWP-726: the pieces of `C`, the text of a `$( … )`, when it is read as arithmetic expansion: R1, bash's rule, `(E)`
 * whose first `(` closes at the end of `C`; R2, a command substitution that cannot run anything (`$((a)+(b))`): every
 * top-level group of `C` is followed by an arithmetic operator that cannot go on a command (not `| & ; < >`) or ends `C`,
 * a syntax error in bash. Null: the command reading stays.
 */
function arithOf(C: string): string[] | null {
  if (!C.startsWith('(')) return null;
  if (matchClose(C, 0, '(', ')') === C.length - 1) return arithPieces(C.slice(1, -1));
  if (!C.endsWith(')')) return null;
  let depth = 0;
  for (let j = 0; j < C.length; j++) {
    if (C[j] === '(') depth++;
    else if (C[j] === ')' && --depth === 0) {
      let k = j + 1;
      while (C[k] === ' ' || C[k] === '\t') k++;
      if (k < C.length && !/[-+*/%^,?:=!~]/.test(C[k] as string)) return null;
    }
  }
  return arithPieces(C);
}

/** GWP-726: the dialect of a shell program named by its base name, or undefined (sh, dash and every other shell). */
const dialectOf = (prog: string): Ctx['dialect'] =>
  prog === 'bash' || prog === 'zsh' || prog === 'ksh' ? prog : undefined;

/**
 * The guard's shell lexer. Reads `text` from `start`; `nested` reads the inside of a `$( )` / `<( )` and stops at its
 * closing `)` (`end` is its index). Strict mode reports the first thing it cannot read in `error`; lenient mode never does.
 * GWP-726: `arithCommand` (the shell is known to be bash, zsh or ksh) reads a bare `(( E ))` as an arithmetic command.
 * GWP-749: `arithTo`: the text up to this index is arithmetic (the inside of a `$(( ))`), where `#` starts no comment.
 */
function lexShell(
  text: string,
  start: number,
  nested: boolean,
  lenient: boolean,
  depth: number,
  flat = false,
  arithCommand = false,
  arithTo = -1,
): ParsedShellLine & { end: number } {
  if (depth > MAX_SHELL_NESTING)
    return {
      segments: [],
      error: lenient ? null : 'too many nested substitutions',
      compound: true,
      wrapped: false,
      shellSub: null,
      end: text.length,
    };
  const segs: ShellSegment[] = [];
  let error: string | null = null;
  let compound = false;
  let wrapped = false;
  const fail = (what: string) => {
    if (!lenient && error === null) error = what;
  };
  let shellSub: CurrentShellSub | null = null;
  /** GWP-737: records `${ cmd; }` / `${| cmd; }` opening at `i`, whether or not the reading is lenient. */
  const sawShellSub = (i: number) => {
    shellSub ??= currentShellSubAt(text, i);
  };
  let words: string[] = [];
  let redirects: string[] = [];
  let subs: string[] = [];
  let arith: string[] = [];
  let arithWhat: string[] = [];
  /** GWP-735: records an arithmetic text with the construct it comes from. */
  const pushArith = (text: string, what: string) => {
    arith.push(text);
    arithWhat.push(what);
  };
  let arithCmd: string | undefined;
  let heredocs: ShellSegment['heredocs'] = [];
  let cur = '';
  let curQuoted = false;
  let inWord = false;
  let wordRawStart = 0;
  let raw = '';
  let redirectNext = false;
  let inputNext = false;
  let herestringNext = false;
  let rawWords: string[] = [];
  let dyn: boolean[] = [];
  let glob: boolean[] = [];
  let inputs: string[] = [];
  let herestrings: ShellSegment['herestrings'] = [];
  let fdVars: string[] = [];
  /** GWP-750: the NAME of `coproc NAME {`, kept for the next segment pushed (the first command of the coprocess). */
  let coprocName: string | undefined;
  let rewritten = false;
  let curDyn = false;
  let curGlob = false;
  let opBefore: string | null = null;
  // GWP-641: pipeline parts and `&` lists run in a subshell: they are wrapped in synthetic scopes. `listStart` is the
  // first segment of the current and-or list, `elemStart` of the current pipeline element, `elemPiped` what feeds it.
  let listStart = 0;
  let elemStart = 0;
  let elemPiped: number | 'compound' | null = null;
  let elemFrame = false;
  const frames: Array<{
    paren: boolean;
    listStart: number;
    elemStart: number;
    elemPiped: number | 'compound' | null;
  }> = [];
  let expectFuncName = false;
  /** After the `time` keyword (`time`) or `time -p` (`p`): bash also takes `-p` and then `--`, both dropped. */
  let afterTime: 'time' | 'p' | false = false;
  /** After the `coproc` keyword: a NAME in front of `{` or `(` is the coprocess name, not the command. */
  let afterCoproc = false;
  /** GWP-723: `endArith` is pushing a segment that holds only arithmetic texts. */
  let flushArith = false;
  /**
   * GWP-749: the end of the arithmetic text being read (`(( ))`, `$[ ]`, `$(( ))`): a `#` before it is not a comment.
   * When the text has no end, the rest of the line counts (fail closed: more is read, nothing is skipped).
   */
  let arithEnd = arithTo;
  const inArith = (to: number) => {
    arithEnd = Math.max(arithEnd, to);
  };
  /** Index of the character being read (where the word that ends now ends). */
  let pos = start;
  let closeAfter = false;
  const scopes: number[] = [];
  let nextScope = 1;
  const cases: Array<'header' | 'pattern' | 'body'> = [];
  const pending: PendingHeredoc[] = [];

  const begin = () => {
    if (!inWord) {
      inWord = true;
      wordRawStart = raw.length;
    }
  };
  const atCommand = () => words.length === 0 && !inWord && !redirectNext && !inputNext && !herestringNext;
  /** GWP-641: segments from `from` on run in a subshell of their own (a pipeline part, a background list). */
  const wrap = (from: number) => {
    if (from >= segs.length) return;
    wrapped = true;
    if (flat) return;
    const id = nextScope++;
    for (let k = from; k < segs.length; k++) (segs[k] as ShellSegment).scopes.splice(scopes.length, 0, id);
  };
  const endElem = () => {
    if (elemPiped !== null) wrap(elemStart);
    elemStart = segs.length;
    elemPiped = null;
    elemFrame = false;
  };
  const pipeOp = () => {
    const single = segs.length - elemStart === 1 && !elemFrame;
    wrap(elemStart);
    elemPiped = single ? elemStart : 'compound';
    elemStart = segs.length;
    elemFrame = false;
  };
  const openFrame = (paren: boolean) => {
    elemFrame = true;
    frames.push({ paren, listStart, elemStart, elemPiped });
    listStart = segs.length;
    elemStart = segs.length;
    elemPiped = null;
  };
  const closeFrame = (paren: boolean) => {
    const top = frames[frames.length - 1];
    if (!top || top.paren !== paren) return;
    endElem();
    frames.pop();
    listStart = top.listStart;
    elemStart = top.elemStart;
    elemPiped = top.elemPiped;
    elemFrame = true;
  };
  /** A `{ ` group or a `(` subshell starts at `p` (after blanks). */
  const groupFollows = (p: number): boolean => {
    let j = p;
    while (text[j] === ' ' || text[j] === '\t') j++;
    return (
      text[j] === '(' || (text[j] === '{' && (j + 1 >= text.length || /[\s(]/.test(text[j + 1] as string)))
    );
  };
  /** A word at command position: true when it is a reserved word that is dropped. */
  const reserved = (w: string): boolean => {
    if (expectFuncName) {
      expectFuncName = false;
      return true;
    }
    if (afterTime) {
      const was = afterTime;
      afterTime = false;
      if (w === '-p' && was === 'time') {
        afterTime = 'p';
        return true;
      }
      // `time -- cmd`, `time -p -- cmd`: `--` only ends the options of time
      if (w === '--') return true;
    }
    if (afterCoproc) {
      afterCoproc = false;
      // `coproc NAME { ...; }` / `coproc NAME ( ... )`: NAME only names the coprocess
      if (FUNC_NAME.test(w) && groupFollows(pos)) {
        coprocName = w;
        return true;
      }
    }
    if (w === 'time') {
      compound = true;
      afterTime = 'time';
      return true;
    }
    if (w === 'coproc') {
      compound = true;
      afterCoproc = true;
      return true;
    }
    if (LEADING_WORDS.has(w) || FUNC_HEADER.test(w)) {
      compound = true;
      if (w === '{' || w === 'if' || w === 'while' || w === 'until') openFrame(false);
      return true;
    }
    if (w === 'for' || w === 'select') openFrame(false);
    if (w === 'function') {
      compound = true;
      expectFuncName = true;
      return true;
    }
    if (CLOSING_WORDS.has(w)) {
      compound = true;
      closeFrame(false);
      if (w === 'esac') cases.pop();
      closeAfter = true;
      return true;
    }
    if (w === 'case') {
      compound = true;
      openFrame(false);
      cases.push('header');
    }
    return false;
  };
  const pushSeg = () => {
    if (
      words.length > 0 ||
      redirects.length > 0 ||
      subs.length > 0 ||
      heredocs.length > 0 ||
      inputs.length > 0 ||
      herestrings.length > 0 ||
      fdVars.length > 0 ||
      pending.some((p) => p.into === heredocs) ||
      (flushArith && arith.length > 0)
    ) {
      const pipeFrom =
        elemPiped !== null && segs.length === elemStart
          ? elemPiped
          : elemPiped !== null || frames.some((f) => f.elemPiped !== null)
            ? 'compound'
            : null;
      segs.push({
        words,
        raw: raw.trim(),
        redirects,
        scopes: [...scopes],
        subs,
        arith,
        arithWhat,
        ...(arithCmd !== undefined ? { arithCmd } : {}),
        heredocs,
        rawWords,
        dyn,
        glob,
        inputs,
        herestrings,
        ...(fdVars.length > 0 ? { fdVars } : {}),
        ...(coprocName !== undefined ? { coprocName } : {}),
        rewritten,
        pipeFrom,
        opBefore,
      });
      opBefore = null;
      coprocName = undefined;
      // GWP-723: an `(( ))` text recorded at its `((` stays for the segment inside it until one is pushed
      arith = [];
      arithWhat = [];
    }
    words = [];
    redirects = [];
    subs = [];
    arithCmd = undefined;
    heredocs = [];
    rawWords = [];
    dyn = [];
    glob = [];
    inputs = [];
    herestrings = [];
    fdVars = [];
    rewritten = false;
    raw = '';
  };
  /**
   * GWP-749: `{NAME}` or `{NAME[sub]}` written right before a redirect operator: bash stores the new descriptor number in
   * NAME. Taken out of the words (it is not an argument) and recorded.
   */
  const takeNamedFd = () => {
    if (inWord && !curQuoted && raw.slice(wordRawStart) === cur && NAMED_FD.test(cur)) {
      fdVars.push(cur.slice(1, -1));
      cur = '';
      inWord = false;
    }
  };
  const endWord = () => {
    if (inWord && (cur !== '' || curQuoted)) {
      if (redirectNext || inputNext) {
        if (redirectNext) redirects.push(cur);
        if (inputNext) inputs.push(cur);
        redirectNext = false;
        inputNext = false;
      } else if (herestringNext) {
        herestrings.push({ text: cur, dyn: curDyn });
        herestringNext = false;
      } else if (!curQuoted && words.length === 0 && reserved(cur)) {
        raw = raw.slice(0, wordRawStart);
      } else if (!curQuoted && cur === '()' && words.length === 1 && FUNC_NAME.test(words[0] as string)) {
        // `f () { ...; }`: a function header, the body follows at command position
        compound = true;
        words = [];
        rawWords = [];
        dyn = [];
        glob = [];
        raw = '';
      } else {
        words.push(cur);
        rawWords.push(raw.slice(wordRawStart));
        dyn.push(curDyn);
        glob.push(curGlob && cur !== '[' && cur !== '[[');
        if (!curQuoted && cur === 'in' && words[0] === 'case' && cases[cases.length - 1] === 'header') {
          cases[cases.length - 1] = 'pattern';
          closeAfter = true;
        }
      }
    }
    cur = '';
    curQuoted = false;
    curDyn = false;
    curGlob = false;
    inWord = false;
    if (closeAfter) {
      closeAfter = false;
      pushSeg();
    }
  };
  const endSeg = () => {
    endWord();
    // GWP-749: `(( 1< )); ssh h`: a redirect whose target never came is a syntax error (or an arithmetic error that
    // runs the next command); the next command's first word is not its target
    if (redirectNext || inputNext || herestringNext) {
      fail('a redirect without its target');
      redirectNext = false;
      inputNext = false;
      herestringNext = false;
    }
    pushSeg();
  };
  /** GWP-723: at the end of the text, an arithmetic text no segment took gets a segment of its own (fail closed). */
  const endArith = () => {
    flushArith = true;
    pushSeg();
    flushArith = false;
  };
  /** `$(`, `<(` or `>(` with `(` at `open`: records the inner command line, returns the index of its `)`. */
  const readSub = (open: number): number => {
    const dollarArith = text[open - 1] === '$' && text[open + 1] === '(';
    const close = dollarArith ? matchClose(text, open, '(', ')') : -1;
    const inner = lexShell(text, open + 1, true, lenient, depth + 1, flat, arithCommand, close);
    shellSub ??= inner.shellSub ?? null;
    const body = text.slice(open + 1, inner.end);
    // GWP-726: `$(( E ))` is arithmetic expansion when bash reads it so (and the lexer and a plain count of the
    // parentheses agree where it ends): only the command texts inside it are judged, each as the line `: piece`
    const pieces = dollarArith && close === inner.end ? arithOf(body) : null;
    if (pieces) for (const p of pieces) subs.push(`: ${p}`);
    else {
      if (inner.error) fail(inner.error);
      subs.push(body);
      // GWP-749: `$(( 1 # $(ssh h)\n))`: the body read on its own takes the `#` for a comment; the commands this
      // reading found inside the arithmetic are judged too
      if (dollarArith) for (const s of inner.segments) subs.push(...s.subs);
    }
    // GWP-723: `$(( ))` is also arithmetic
    if (text[open - 1] === '$' && text[open + 1] === '(') pushArith(body, '`$(( ))`');
    return inner.end;
  };
  /** GWP-723: `$[ ]` and `${ }` at `dollar`: records the parts the shell evaluates as arithmetic. */
  const readDollarArith = (dollar: number) => {
    const open = text[dollar + 1];
    if (open === '[') {
      const e = matchClose(text, dollar + 1, '[', ']');
      pushArith(text.slice(dollar + 2, e), '`$[ ]`');
      inArith(e);
    } else if (open === '{')
      for (const p of braceArith(text.slice(dollar + 2, matchClose(text, dollar + 1, '{', '}'))))
        pushArith(p.text, p.what);
  };
  /** A backtick substitution opened at `open`: records the inner command line, returns the index of the closing backtick. */
  const readTick = (open: number): number => {
    let inner = '';
    let j = open + 1;
    for (; j < text.length; j++) {
      const ch = text[j] as string;
      if (ch === '`') break;
      if (ch === '\\' && j + 1 < text.length) {
        const nx = text[j + 1] as string;
        inner += nx === '`' || nx === '\\' || nx === '$' ? nx : ch + nx;
        j++;
        continue;
      }
      inner += ch;
    }
    if (j >= text.length) fail('an unterminated backtick');
    subs.push(inner);
    return j;
  };
  /**
   * GWP-749: `${ … }` with its `$` at `dollar`, read the way bash reads it: it ends at the first `}` outside quoted runs,
   * `$( )`, `$(( ))`, `$[ ]`, backticks and nested `${ }` (a bare `{` is not counted). Blanks, `|`, `&`, `;`, `<`, `>`,
   * `(`, `)`, `#` and newlines inside are text. The commands of `$( )`, backticks and `<( )`/`>( )` inside are recorded
   * (they run), and so are the parts the shell evaluates as arithmetic. `dq`: the `${` stands inside "…" (single quotes
   * are then kept as text, but still protect a `}`). Returns the index of the closing `}` (-1 when there is none) and the
   * text with quotes and backslashes removed.
   */
  const readBrace = (dollar: number, dq: boolean): { end: number; cooked: string } => {
    let cooked = '';
    /** A double-quoted run whose `"` is at `open`: returns the index of the closing `"`, -1 when there is none. */
    const readQuoted = (open: number): number => {
      for (let j = open + 1; j < text.length; j++) {
        const ch = text[j] as string;
        if (ch === '"') return j;
        if (ch === '\\' && j + 1 < text.length) {
          const nx = text[j + 1] as string;
          if (nx !== '\n') cooked += /[$`"\\]/.test(nx) ? nx : ch + nx;
          else rewritten = true;
          j++;
          continue;
        }
        const e = special(j, true);
        if (e === -1) return -1;
        if (e !== null) {
          j = e;
          continue;
        }
        cooked += ch;
      }
      return -1;
    };
    /**
     * `$( )`, `$(( ))`, `$[ ]`, a backtick run, a nested `${ }` or (outside double quotes) a process substitution at `j`:
     * read and appended to `cooked`; returns the index of its last character, -1 when it is not closed, null when no
     * such construct starts at `j`.
     */
    const special = (j: number, inDq: boolean): number | null => {
      const ch = text[j] as string;
      const nx = text[j + 1];
      let e: number;
      if (ch === '$') sawShellSub(j);
      if (ch === '$' && nx === '(') e = readSub(j + 1);
      else if (ch === '`') e = readTick(j);
      else if (!inDq && (ch === '<' || ch === '>') && nx === '(') e = readSub(j + 1);
      else if (ch === '$' && nx === '[') {
        e = matchClose(text, j + 1, '[', ']');
        pushArith(text.slice(j + 2, e), '`$[ ]`');
      } else if (ch === '$' && nx === '{') {
        if (currentShellSubAt(text, j) !== null) e = matchClose(text, j + 1, '{', '}');
        else {
          const inner = readBrace(j, inDq);
          if (inner.end < 0) return -1;
          e = inner.end;
        }
      } else return null;
      if (e >= text.length) return -1;
      cooked += text.slice(j, e + 1);
      return e;
    };
    for (let j = dollar + 2; j < text.length; j++) {
      const ch = text[j] as string;
      if (ch === '}') {
        for (const p of braceArith(text.slice(dollar + 2, j))) pushArith(p.text, p.what);
        return { end: j, cooked };
      }
      if (ch === '\\' && j + 1 < text.length) {
        const nx = text[j + 1] as string;
        if (nx === '\n') rewritten = true;
        else cooked += dq && !/[$`"\\}]/.test(nx) ? ch + nx : nx;
        j++;
        continue;
      }
      if (ch === "'") {
        const e = text.indexOf("'", j + 1);
        if (e < 0) return { end: -1, cooked };
        cooked += dq ? text.slice(j, e + 1) : text.slice(j + 1, e);
        j = e;
        continue;
      }
      if (ch === '"') {
        const e = readQuoted(j);
        if (e < 0) return { end: -1, cooked };
        j = e;
        continue;
      }
      if (!dq && ch === '$' && text[j + 1] === "'") {
        let e = j + 2;
        let body = '';
        for (; e < text.length && text[e] !== "'"; e++) {
          if (text[e] === '\\' && e + 1 < text.length) {
            body += text.slice(e, e + 2);
            e++;
          } else body += text[e];
        }
        if (e >= text.length) return { end: -1, cooked };
        cooked += decodeEscapes(body, 'ansi-c');
        rewritten = true;
        j = e;
        continue;
      }
      const e = special(j, dq);
      if (e === -1) return { end: -1, cooked };
      if (e !== null) {
        j = e;
        continue;
      }
      cooked += ch;
    }
    return { end: -1, cooked };
  };
  /**
   * GWP-749: a `${ … }` at `dollar` (not a `${ cmd; }`): read whole into the current word. False when it is never closed:
   * the line fails, and the text is read on character by character as before (for lenient callers).
   */
  const takeBrace = (dollar: number, dq: boolean): number | null => {
    if (currentShellSubAt(text, dollar) !== null) return null;
    const b = readBrace(dollar, dq);
    if (b.end < 0) {
      fail(UNTERMINATED_BRACE);
      return null;
    }
    begin();
    const part = text.slice(dollar, b.end + 1);
    curDyn = true;
    if (/[*?[]/.test(part)) curGlob = true;
    cur += `\${${b.cooked}}`;
    raw += part;
    return b.end;
  };
  /** A `( ... )` inside a word (`arr=(a b)`, `f()`, `for ((;;))`, `[[ ( -f a ) ]]`): returns the index of its `)`. */
  const readGroupWord = (open: number): number => {
    let d = 0;
    let q2: string | null = null;
    for (let j = open; j < text.length; j++) {
      const ch = text[j] as string;
      if (q2 === "'") {
        if (ch === "'") q2 = null;
        continue;
      }
      if (ch === '\\') {
        j++;
        continue;
      }
      if (ch === '`') {
        j = readTick(j);
        continue;
      }
      if (ch === '$') sawShellSub(j);
      if (ch === '$' && text[j + 1] === '(') {
        j = readSub(j + 1);
        continue;
      }
      // GWP-749: `a=(${X:-)})`: a `${ }` ends where bash ends it
      if (ch === '$' && text[j + 1] === '{' && currentShellSubAt(text, j) === null) {
        const b = readBrace(j, q2 === '"');
        if (b.end >= 0) {
          j = b.end;
          continue;
        }
      }
      if (q2 === '"') {
        if (ch === '"') q2 = null;
        continue;
      }
      if (ch === "'" || ch === '"') {
        q2 = ch;
        continue;
      }
      if ((ch === '<' || ch === '>') && text[j + 1] === '(') {
        j = readSub(j + 1);
        continue;
      }
      if (ch === '(') d++;
      else if (ch === ')' && --d === 0) return j;
    }
    fail('an unbalanced (');
    return text.length;
  };
  /** The heredoc bodies that start after the newline at `nl`: returns the index of the last character they use. */
  const readBodies = (nl: number): number => {
    let j = nl + 1;
    for (const h of pending) {
      const body: string[] = [];
      while (j < text.length) {
        const next = text.indexOf('\n', j);
        const lineEnd = next < 0 ? text.length : next;
        let ln = text.slice(j, lineEnd);
        j = next < 0 ? text.length : next + 1;
        if (h.strip) ln = ln.replace(/^\t+/, '');
        if (ln === h.delim) break;
        body.push(ln);
      }
      h.into.push({ body: body.join('\n'), quoted: h.quoted });
    }
    pending.length = 0;
    return j - 1;
  };
  /** Appends text[from..to] to the current word and the raw text. */
  const take = (from: number, to: number) => {
    begin();
    const part = text.slice(from, to + 1);
    if (/^[$`<>]/.test(part)) curDyn = true;
    cur += part;
    raw += part;
  };

  let q: '"' | "'" | null = null;
  for (let i = start; i < text.length; i++) {
    const c = text[i] as string;
    pos = i;
    if (q === "'") {
      raw += c;
      if (c === q) q = null;
      else cur += c;
      continue;
    }
    if (q === '"') {
      if (c === '"') {
        raw += c;
        q = null;
      } else if (c === '\\' && i + 1 < text.length) {
        if (text[i + 1] !== '\n') {
          cur += text[i + 1];
          raw += c + text[i + 1];
        } else rewritten = true;
        i++;
      } else if (c === '$' && text[i + 1] === '(') {
        const e = readSub(i + 1);
        take(i, e);
        i = e;
      } else if (c === '`') {
        const e = readTick(i);
        take(i, e);
        i = e;
      } else {
        if (c === '$') sawShellSub(i);
        if (c === '$' && text[i + 1] === '{') {
          // GWP-749: `"${X:-"a b"}"`: the quotes inside a `${ }` nest
          const e = takeBrace(i, true);
          if (e !== null) {
            i = e;
            continue;
          }
        }
        if (c === '$' && /[\w{@*#?$!-]/.test(text[i + 1] ?? '')) curDyn = true;
        if (c === '$') readDollarArith(i);
        cur += c;
        raw += c;
      }
      continue;
    }
    // `case WORD in`: a pattern list up to its `)` (or `esac`) comes before each branch
    if (cases[cases.length - 1] === 'pattern' && atCommand()) {
      if (/\s/.test(c)) continue;
      if (/^esac(?=[\s;&|)]|$)/.test(text.slice(i, i + 5))) {
        cases.pop();
        i += 3;
        continue;
      }
      let j = c === '(' ? i + 1 : i;
      let d = 0;
      let q2: string | null = null;
      for (; j < text.length; j++) {
        const ch = text[j] as string;
        if (q2) {
          if (q2 === '"' && ((ch === '$' && text[j + 1] === '(') || ch === '`'))
            fail('a command substitution in a case pattern');
          // GWP-737: `${ cmd; }` / `${| cmd; }` runs in double quotes too
          if (q2 === '"' && ch === '$') sawShellSub(j);
          if (ch === q2) q2 = null;
          else if (q2 === '"' && ch === '\\') j++;
          continue;
        }
        if (ch === '\\') j++;
        else if (ch === "'" || ch === '"') q2 = ch;
        else if ((ch === '$' && text[j + 1] === '(') || ch === '`')
          fail('a command substitution in a case pattern');
        else if (ch === '$') sawShellSub(j);
        else if (ch === '(') d++;
        else if (ch === ')') {
          if (d === 0) break;
          d--;
        }
      }
      if (j >= text.length) fail('an unterminated case');
      cases[cases.length - 1] = 'body';
      i = j;
      continue;
    }
    if (c === '$' && text[i + 1] === "'") {
      // GWP-641: ANSI-C quoting: the shell runs the decoded text
      let j = i + 2;
      let body = '';
      for (; j < text.length && text[j] !== "'"; j++) {
        if (text[j] === '\\' && j + 1 < text.length) {
          body += text.slice(j, j + 2);
          j++;
        } else body += text[j];
      }
      if (j >= text.length) fail('an unterminated quote');
      begin();
      cur += decodeEscapes(body, 'ansi-c');
      raw += text.slice(i, j + 1);
      curQuoted = true;
      rewritten = true;
      i = j;
      continue;
    }
    if (c === '$' && text[i + 1] === '"') {
      // GWP-641: `$"..."` (a translated string) is read like "..."
      begin();
      q = '"';
      curQuoted = true;
      rewritten = true;
      raw += '$"';
      i++;
      continue;
    }
    if (c === "'" || c === '"') {
      begin();
      q = c;
      curQuoted = true;
      raw += c;
      continue;
    }
    if (c === '\\' && i + 1 < text.length) {
      // `\` + newline continues the line
      if (text[i + 1] !== '\n') {
        begin();
        cur += text[i + 1];
        raw += c + text[i + 1];
      } else rewritten = true;
      i++;
      continue;
    }
    // GWP-749: inside `(( ))`, `$[ ]` and `$(( ))` a `#` is arithmetic text, not a comment
    if (c === '#' && !inWord && i >= arithEnd) {
      // a comment never runs
      const nl = text.indexOf('\n', i);
      i = (nl < 0 ? text.length : nl) - 1;
      continue;
    }
    // GWP-737: `${ cmd; }` / `${| cmd; }` (also across `\` + newline); the rest of the word is read as today
    if (c === '$') sawShellSub(i);
    if (c === '$' && text[i + 1] === '(') {
      const e = readSub(i + 1);
      take(i, e);
      i = e;
      continue;
    }
    if (c === '`') {
      const e = readTick(i);
      take(i, e);
      i = e;
      continue;
    }
    if ((c === '<' || c === '>') && text[i + 1] === '(') {
      // process substitution: runs a command, the word is a /dev/fd path
      const e = readSub(i + 1);
      take(i, e);
      i = e;
      continue;
    }
    if (c === '(') {
      // in bash an unquoted ( always ends the word in front of it: `if(`, `!(`, `time(`, `coproc NAME(` and `{(`
      // drop a reserved word and open a subshell, `f()` is a function header; only `NAME=(` keeps it (an array)
      if (inWord && words.length === 0 && !redirectNext && !(!curQuoted && ARRAY_ASSIGN.test(cur))) {
        const close = /^\(\s*\)/.exec(text.slice(i));
        if (close && !curQuoted && FUNC_NAME.test(cur) && !RESERVED.has(cur)) {
          // `f()` / `function f()` / `f( )`: the body follows at command position
          compound = true;
          expectFuncName = false;
          afterCoproc = false;
          afterTime = false;
          cur = '';
          inWord = false;
          raw = raw.slice(0, wordRawStart);
          i += close[0].length - 1;
          continue;
        }
        endWord();
      }
      if (atCommand()) {
        endSeg();
        // GWP-723: `(( ))` is an arithmetic command; it is also read as subshells, which can only refuse more
        if (text[i + 1] === '(' && text[i - 1] !== '(') {
          const e = matchClose(text, i, '(', ')');
          pushArith(text.slice(i + 1, e), '`(( ))`');
          inArith(e);
        }
        // GWP-726: in bash, zsh and ksh an `(( E ))` whose second `(` closes right before the last `)` is an arithmetic
        // command; it is one word, and only the command texts inside it run. Anything else stays subshells.
        if (arithCommand && text[i + 1] === '(' && text[i - 1] !== '(') {
          const m = matchClose(text, i + 1, '(', ')');
          const pieces = text[m + 1] === ')' ? arithPieces(text.slice(i + 2, m)) : null;
          if (pieces) {
            take(i, m + 1);
            endWord();
            arithCmd = text.slice(i + 2, m);
            for (const p of pieces) subs.push(`: ${p}`);
            compound = true;
            i = m + 1;
            continue;
          }
        }
        openFrame(true);
        scopes.push(nextScope++);
        compound = true;
        continue;
      }
      // what may hold a ( inside a word: `NAME=(a b)`, `for ((;;))`, `[[ ( -f a ) ]]` and `f ()`; anything else is
      // a syntax error in bash and is refused rather than guessed
      const first = words[0] ?? '';
      const inWordOk = inWord && !curQuoted && ARRAY_ASSIGN.test(cur);
      const spacedOk =
        !inWord &&
        !redirectNext &&
        ((first === 'for' && words.length === 1 && text[i + 1] === '(') ||
          (words.length === 1 && FUNC_NAME.test(first) && /^\(\s*\)/.test(text.slice(i))));
      // `[[ ( -f a ) ]]`, `[[ $x == @(a|b) ]]`
      if (!inWordOk && !spacedOk && !(first === '[[' && !words.includes(']]'))) fail('an unexpected (');
      const e = readGroupWord(i);
      // GWP-723: the `for (( ;; ))` header is arithmetic
      if (spacedOk && first === 'for') pushArith(text.slice(i, e + 1), 'A `for (( ))` header');
      take(i, e);
      i = e;
      // `)` ends the word: `f ()(ssh h)` opens a new subshell after the header
      endWord();
      continue;
    }
    if (c === ')') {
      if (scopes.length > 0) {
        endSeg();
        closeFrame(true);
        scopes.pop();
        continue;
      }
      if (nested) {
        endSeg();
        endArith();
        endElem();
        if (cases.length > 0) fail('an unterminated case');
        return { segments: segs, error, compound, wrapped, shellSub, end: i };
      }
      fail('an unbalanced )');
      endSeg();
      continue;
    }
    if (c === '\n') {
      endSeg();
      // GWP-737: a newline right after `&&` or `||` continues the list (also over blank lines and comments);
      // GWP-749: so does a newline right after `|` or `|&` (the pipeline goes on)
      if (opBefore === '&&' || opBefore === '||' || opBefore === '|') {
        if (pending.length > 0) i = readBodies(i);
        continue;
      }
      endElem();
      listStart = segs.length;
      opBefore = ';';
      if (pending.length > 0) i = readBodies(i);
      continue;
    }
    if (c === ';') {
      // `;;`, `;&` and `;;&` end a case branch
      if (cases[cases.length - 1] === 'body' && (text[i + 1] === ';' || text[i + 1] === '&')) {
        i += text[i + 1] === ';' && text[i + 2] === '&' ? 2 : 1;
        endSeg();
        endElem();
        listStart = segs.length;
        cases[cases.length - 1] = 'pattern';
        continue;
      }
      endSeg();
      endElem();
      listStart = segs.length;
      opBefore = ';';
      continue;
    }
    if (c === '|' || c === '&') {
      // `&&`, `||`, `|&`, `&>` and `2>&1`
      const next = text[i + 1];
      if (c === '&' && next === '>') {
        endWord();
        redirectNext = true;
        i += text[i + 2] === '>' ? 2 : 1;
        continue;
      }
      if (c === '&' && cur.endsWith('>')) {
        cur += c; // `2>&1`
        raw += c;
        continue;
      }
      const op = next === c ? c + c : c;
      if (next === c || (c === '|' && next === '&')) i++;
      endSeg();
      if (op === '|') pipeOp();
      else if (op === '&') {
        // a background list runs in a subshell: a `cd` in it does not move the commands after it
        endElem();
        wrap(listStart);
        listStart = segs.length;
      } else endElem();
      opBefore = op;
      continue;
    }
    if (c === '<' && text[i + 1] === '<' && text[i + 2] !== '<') {
      // a heredoc: its body starts after the next newline and is not part of the line
      takeNamedFd();
      endWord();
      let j = i + 2;
      const strip = text[j] === '-';
      if (strip) j++;
      while (text[j] === ' ' || text[j] === '\t') j++;
      let delim = '';
      let quoted = false;
      while (j < text.length && !/[\s;&|<>()]/.test(text[j] as string)) {
        const ch = text[j] as string;
        if (ch === "'" || ch === '"') {
          quoted = true;
          const e = text.indexOf(ch, j + 1);
          if (e < 0) {
            fail('an unterminated quote');
            j = text.length;
            break;
          }
          delim += text.slice(j + 1, e);
          j = e + 1;
          continue;
        }
        if (ch === '\\') {
          quoted = true;
          delim += text[j + 1] ?? '';
          j += 2;
          continue;
        }
        delim += ch;
        j++;
      }
      if (delim === '') fail('a heredoc without a delimiter');
      else pending.push({ delim, strip, quoted, into: heredocs });
      raw += text.slice(i, j);
      i = j - 1;
      continue;
    }
    if (c === '>' || c === '<') {
      takeNamedFd();
      if (c === '>') {
        // `2>`, `>>`: the digit before belongs to the redirect, not to a word
        if (/^\d+$/.test(cur)) {
          cur = '';
          inWord = false;
        }
        endWord();
        if (text[i + 1] === '>') i++;
        // GWP-749: `>|` is one operator (it writes even with noclobber), not a pipe
        else if (text[i + 1] === '|') i++;
        if (text[i + 1] === '&') {
          i++;
          raw += '>&';
          // `>&2` and `>&-` name a descriptor; `>&out.txt` writes a FILE (bash treats it like `&>out.txt`)
          if (/[\d-]/.test(text[i + 1] ?? '')) {
            while (/\d|-/.test(text[i + 1] ?? '')) i++;
          } else redirectNext = true;
          continue;
        }
        redirectNext = true;
        raw += c;
        continue;
      }
      // GWP-641: `<`, `N<`, `<>`, `<&N` and `<<<`: an input is never the command word
      if (/^\d+$/.test(cur) && !curQuoted) {
        cur = '';
        inWord = false;
      }
      endWord();
      if (text[i + 1] === '<' && text[i + 2] === '<') {
        raw += '<<<';
        i += 2;
        herestringNext = true;
        continue;
      }
      if (text[i + 1] === '&') {
        i++;
        raw += '<&';
        while (/[\d-]/.test(text[i + 1] ?? '')) raw += text[++i];
        continue;
      }
      if (text[i + 1] === '>') {
        i++;
        raw += '<>';
        redirectNext = true;
        inputNext = true;
        continue;
      }
      raw += c;
      inputNext = true;
      continue;
    }
    if (/\s/.test(c)) {
      endWord();
      raw += c;
      continue;
    }
    if (c === '$' && text[i + 1] === '{') {
      // GWP-749: `${ … }` is one piece of the word, whatever it holds
      const e = takeBrace(i, false);
      if (e !== null) {
        i = e;
        continue;
      }
    }
    begin();
    if (c === '$' && /[\w{@*#?$!-]/.test(text[i + 1] ?? '')) curDyn = true;
    if (c === '$') readDollarArith(i);
    if (c === '*' || c === '?' || c === '[') curGlob = true;
    if (c === '{') {
      const close = text.indexOf('}', i);
      const inner = close < 0 ? '' : text.slice(i + 1, close);
      if (!/\s/.test(inner) && (inner.includes(',') || inner.includes('..'))) curGlob = true;
    }
    cur += c;
    raw += c;
  }
  if (q) fail('an unterminated quote');
  pos = text.length;
  endSeg();
  endArith();
  endElem();
  if (nested) fail('an unterminated $(');
  if (scopes.length > 0) fail('an unbalanced (');
  if (cases.length > 0) fail('an unterminated case');
  return { segments: segs, error, compound, wrapped, shellSub, end: text.length };
}

/**
 * Parses a command line into its simple commands the way the shell runs them: subshells `( )`, groups `{ }`, shell
 * keywords, function bodies and case branches are opened up, substitutions and heredoc bodies are kept with the segment
 * that runs them. `error` says what the guard cannot read (an unbalanced `(`, an unterminated quote or `$(`); with
 * `lenient` it is never set and the line is read as well as it goes.
 */
export function parseShellLine(
  line: string,
  opts: { lenient?: boolean; flat?: boolean; arithCommand?: boolean } = {},
): ParsedShellLine {
  const { segments, error, compound, wrapped, shellSub } = lexShell(
    line,
    0,
    false,
    opts.lenient === true,
    0,
    opts.flat === true,
    opts.arithCommand === true,
  );
  return { segments, error, compound, wrapped, shellSub };
}

/** Splits a command line into simple commands at `;`, `&&`, `||`, `|`, `&` and newlines (quotes and escapes respected). */
export function splitSegments(line: string): ShellSegment[] {
  return parseShellLine(line, { lenient: true }).segments;
}

/** Command substitutions (`$( )`, `$(( ))`, backticks, `<( )`, `>( )`) of a line: each inner command line, recursively flat. */
export function substitutions(line: string, depth = 0): string[] {
  if (depth > MAX_SHELL_NESTING) return [];
  const out: string[] = [];
  for (const seg of splitSegments(line))
    for (const inner of seg.subs) out.push(inner, ...substitutions(inner, depth + 1));
  return out;
}

// ------------------------------------------------------------------------------------------- the rules

const DISK_TOOLS = new Set([
  'fdisk',
  'sfdisk',
  'cfdisk',
  'parted',
  'gparted',
  'partprobe',
  'mkswap',
  'wipefs',
  'resize2fs',
  'tune2fs',
  'e2fsck',
  'fsck',
  'lvremove',
  'lvreduce',
  'lvresize',
  'vgremove',
  'pvremove',
  'lvcreate',
  'vgcreate',
  'pvcreate',
  'cryptsetup',
  'blkdiscard',
  'diskpart',
  'format',
  'mount',
  'umount',
  'losetup',
  'sgdisk',
  'gdisk',
  'zpool',
  'zfs',
  'btrfs',
  'mdadm',
]);
const USER_TOOLS = new Set([
  'useradd',
  'userdel',
  'usermod',
  'adduser',
  'deluser',
  'groupadd',
  'groupdel',
  'groupmod',
  'addgroup',
  'delgroup',
  'passwd',
  'chpasswd',
  'chsh',
  'chfn',
  'visudo',
  'vipw',
  'vigr',
  'newusers',
  'gpasswd',
  'sudoedit',
]);
const PRIVILEGE_WRAPPERS = new Set(['sudo', 'su', 'doas', 'pkexec', 'run0']);
const REMOTE_TOOLS = new Set([
  'ssh',
  'scp',
  'sftp',
  'sshfs',
  'sshpass',
  'mosh',
  'autossh',
  'kubectl',
  'kubectx',
  'helm',
  'k9s',
  'oc',
  'eksctl',
  'aws',
  'az',
  'gcloud',
  'gsutil',
  'bq',
  'doctl',
  'heroku',
  'fly',
  'flyctl',
  'vercel',
  'netlify',
  'terraform',
  'tofu',
  'pulumi',
  'ansible',
  'ansible-playbook',
  'linode-cli',
  'hcloud',
  'scw',
  'ibmcloud',
  'oci',
  'aliyun',
  'railway',
  'supabase',
  'firebase',
  'wrangler',
]);
const DOCKER_LIKE = new Set(['docker', 'docker-compose', 'podman', 'nerdctl']);
const DB_DROP =
  /\bdrop\s+(database|schema)\b|\bdropDatabase\b|\bflushall\b|\bflushdb\b|\bmysqladmin\b.*\bdrop\b/i;
/** Tools that run a statement against a database: the drop rule looks at the statement only when one is in the command. */
const DB_TOOLS = new Set([
  'psql',
  'mysql',
  'mariadb',
  'sqlite3',
  'mongo',
  'mongosh',
  'redis-cli',
  'sqlcmd',
  'cockroach',
  'clickhouse-client',
  'dropdb',
  'mysqladmin',
  'pg_ctl',
]);
const SYSTEM_FILES = /^\/etc\/(sudoers(\.d(\/.*)?)?|passwd|shadow|group|gshadow|subuid|subgid)$/;
const BLOCK_DEVICE = /^\/dev\/(sd|hd|vd|xvd|nvme|mmcblk|loop|dm-|md|mapper\/|disk\/)/;
/** Words that only wrap another command; the wrapped command is judged. */
const WRAPPERS = new Set([
  'env',
  'nohup',
  'time',
  'command',
  'exec',
  'nice',
  'ionice',
  'timeout',
  'stdbuf',
  'setsid',
  'builtin',
  'xargs',
  'chronic',
  'unbuffer',
  'strace',
  'ltrace',
  'taskset',
  'chrt',
  'prlimit',
  'unshare',
  'xvfb-run',
  'ssh-agent',
  'dbus-run-session',
  'valgrind',
]);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'ash', 'mksh', 'hush', 'posh']);

const normWs = (s: string): string => s.trim().replace(/\s+/g, ' ');
const baseName = (w: string): string => w.slice(w.lastIndexOf('/') + 1);
/** `X=v`, `X+=v`, `X[i]=v` in front of a command (or on their own). */
const isAssign = (w: string): boolean => /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/.test(w);

/** What a refused root step says since 1.10.0 (no `aom sudo`, no sudo grant). */
const OWNER_TEXT = 'this runner has no root (1.10.0): tell the machine owner the exact command to run';

/**
 * GWP-759: a value a line writes into a name: the text as the guard reads the word, whether it holds an expansion, and
 * the word as written (`raw`, null when it is not known). Null when nothing about it is known (`+=`, a subscript, input).
 */
type LineValue = { text: string; dyn: boolean; raw: string | null } | null;

/** GWP-759: the text of a recorded value when it is written out on the line, else null. */
const lineText = (v: LineValue): string | null => (v === null || v.dyn ? null : v.text);

interface Ctx {
  cfg: GuardConfig;
  cwd: string;
  usedApproval: boolean;
  deps: GuardDeps;
  /** T10 (R3-B2): the whole line was approved: only the rules in APPROVAL_LIFTS are lifted. */
  lift?: boolean;
  /** gate-fixes-5 (B1): the working folder came from a `cd ~...` (outer box): a relative write target is `path_spelling`. */
  tildeCwd?: boolean;
  /** gate-fixes-5 Rework 2: the working folder is unknown but cannot be the box home (`cd "$(mktemp -d)"`): relative writes are not judged. */
  unknownCwd?: boolean;
  /** gate-fixes-5 Rework 2: shell variables set in this line whose value may point into the box home (`D=~/x`). */
  homeVars?: Set<string>;
  /**
   * GWP-641: the command text being judged was decoded from a word (a `-c` string, text fed to a shell, a trap action, a
   * resolved variable, a wrapper's command string, a find action): it never matches the approval of a single command.
   */
  derived?: boolean;
  /** GWP-641: the whole command line as the agent wrote it (a switch ask from a derived form names it). */
  line?: string;
  /** GWP-641: how many derived texts deep this is (refused past MAX_SHELL_NESTING). */
  depth?: number;
  /** GWP-641: what each variable set on this line may hold (`null`: a value the guard cannot know). */
  vars?: Map<string, Set<string | null>>;
  /** GWP-641: the line has eval, source, a function or a nameref: no variable value can be known. */
  varsUnknown?: boolean;
  /** GWP-641: the segments of the line being judged (the stdin rule looks up what feeds a pipe). */
  segments?: ShellSegment[];
  /** GWP-641: trap actions set in this shell, judged again when its line ends. */
  traps?: string[];
  /**
   * GWP-641: this text is judged inside the flat pass (a `cd` moves every later command): the lines inside it are judged
   * flat only, so a line is never judged twice per nesting level (that would cost 2^depth).
   */
  flatOnly?: boolean;
  /**
   * GWP-692: this segment is a run of an unknown program's arguments, judged as a command of its own: the general rule
   * does not judge its arguments again (the outer loop already judges every run).
   */
  noArgsRule?: boolean;
  /** GWP-692: how many argument texts deep this is (`a 'b "ssh h"'`), bounded by MAX_ARG_DEPTH. */
  argDepth?: number;
  /** GWP-692: the argument judgements left for this command line, shared by every level. */
  argBudget?: { left: number; exceeded?: boolean };
  /**
   * GWP-726: the shell that runs this line, when the guard knows it is bash, zsh or ksh. Only these read a bare
   * `(( … ))` as arithmetic; undefined (sh, dash, any other or unknown shell) keeps the command reading.
   */
  dialect?: 'bash' | 'zsh' | 'ksh';
  /**
   * GWP-750: every variable this shell's line writes (a plain assignment, `read`, `printf -v`, `for`, `${NAME:=}`, …), in
   * any order, with the values the guard can see (`null`: known only at run time). A bare `export NAME` of one of them is
   * judged as `export NAME=value`.
   */
  lineWrites?: Map<string, LineValue[]>;
  /**
   * GWP-752: the names the whole command line may give the integer attribute, scanned once from the top-level text and
   * kept for every text judged inside it (a child shell included: that only refuses more).
   */
  intNames?: IntegerNames;
  /** GWP-750: the line turns on `set -a` / `set -o allexport`: every assignment on it is exported. */
  allExport?: boolean;
  /**
   * GWP-750: the line is one command and nothing else (`read GIT_EXEC_PATH`): a variable it writes is not exported and
   * nothing runs after it, so a writer is judged like the plain assignment alone (`GIT_EXEC_PATH=/tmp/x` is allowed).
   */
  lone?: boolean;
}

/**
 * runner-authority-fixes T10 (R3-B2): the only guard rules a manager's approval of an exact command lifts. Never the card
 * worktrees, the policy fence, secrets, the delete floor, protected or frozen branches, app repositories or user admin.
 */
export const APPROVAL_LIFTS: ReadonlySet<string> = new Set([
  'off_workstation',
  'install_off',
  'docker_off',
  'paths',
]);

/** T10: the guard rule of each switch, and the `aom devops-approval --switch` word. */
export const SWITCH_OF_RULE: Readonly<
  Record<string, { word: 'install' | 'docker' | 'paths'; label: string }>
> = {
  install_off: { word: 'install', label: 'installs are off' },
  docker_off: { word: 'docker', label: 'Docker is off' },
  paths: { word: 'paths', label: 'writing outside the allowed folders is off' },
};

const inside = (child: string, parent: string): boolean => {
  const r = relative(parent, child);
  return r !== '' && !r.startsWith('..') && !isAbsolute(r);
};

/** The absolute path an argument means, or null when it cannot be known (variables, command substitution). */
export function resolveArg(arg: string, cwd: string, home: string): string | null {
  let a = arg;
  if (a === '~' || a.startsWith('~/')) a = join(home, a.slice(1));
  a = a.replace(/^\$\{?HOME\}?(?=\/|$)/, home);
  if (/[$`]/.test(a)) return null;
  return resolve(cwd, a);
}

/** Is deleting `arg` allowed: strictly inside a delete root (a glob that lands on the root itself counts as inside). */
function deletable(arg: string, c: Ctx): boolean {
  const glob = /[*?[]/.test(arg);
  // the literal part before the first glob segment
  let literal = arg;
  if (glob) {
    const parts = arg.split('/');
    const keep: string[] = [];
    for (const p of parts) {
      if (/[*?[]/.test(p)) break;
      keep.push(p);
    }
    literal = keep.join('/') || (arg.startsWith('/') ? '/' : '.');
  }
  const abs = resolveArg(literal, c.cwd, c.cfg.home);
  if (abs === null) return false;
  return c.cfg.deleteRoots.some((root) => {
    const r = resolve(root);
    return inside(abs, r) || (glob && abs === r);
  });
}

function refuse(rule: string, reason: string): GuardVerdict {
  return { decision: 'refused', rule, reason };
}
const ok = (rule = 'ok'): GuardVerdict => ({ decision: 'allowed', rule });

const ASK =
  'Ask for approval with `aom devops-approval --action "<what>" --reason "<why>" --command "<the exact command>"`; the shift then ends and resumes after the manager approves, with that command allowed.';

/** The segment itself was approved (or the whole line, `c.lift`): a lift-able rule lets it pass. */
function approvedHere(c: Ctx, seg: Segment): boolean {
  if (c.lift) {
    // the whole exact line was approved
    c.usedApproval = true;
    return true;
  }
  // GWP-641: a hidden form (decoded, rewritten) never matches the approval of a single command
  if (c.derived || (seg as Partial<ShellSegment>).rewritten) return false;
  const norm = normWs(seg.raw);
  if (c.cfg.approvedCommands.some((a) => normWs(a) === norm)) {
    c.usedApproval = true;
    return true;
  }
  return false;
}

/** GWP-641: the command a switch ask names: the line the agent ran when the refused command was derived from it. */
const askedCommand = (c: Ctx, seg: Segment): string => normWs(c.derived && c.line ? c.line : seg.raw);

/**
 * T10 (D5): a switch the owner turned off refuses, and the refusal asks: in a shift with `aom devops-approval --switch`,
 * which the runner checks against this refusal before the Desk item reads "installs are off on this computer".
 */
function switchRefusal(
  c: Ctx,
  seg: Segment,
  rule: 'install_off' | 'docker_off' | 'paths',
  what: string,
  target?: string,
  targetIsDir?: boolean,
): GuardVerdict {
  const sw = SWITCH_OF_RULE[rule] as { word: string; label: string };
  const cmd = askedCommand(c, seg).replace(/"/g, '\\"');
  const ask =
    c.cfg.kind === 'chat'
      ? `In a chat, tell the owner the exact command (\`${askedCommand(c, seg)}\`): they file it as a DevOps request to allow it once, or turn the switch on to always allow it.`
      : `Ask with \`aom devops-approval --switch ${sw.word} --command "${cmd}" --action "<what>" --reason "<why>"\`; the owner allows it once or always.`;
  // card 22: the paths switch is on the website, named where it lives
  const place = rule === 'paths' ? ` The switch is in ${SWITCH_PLACES.paths}.` : '';
  return {
    ...refuse(rule, `${what}: ${sw.label} on this computer.${place} ${ask}`),
    ...(target ? { target } : {}),
    ...(target && targetIsDir ? { targetIsDir: true } : {}),
  };
}

/**
 * gate-fixes-1 F3: `docker_off` in the outer box. An approval of the single command cannot open Docker (the socket gives the
 * whole proxied API), so the refusal asks for the switch: the owner turns Docker on for this workstation, once.
 */
function dockerSwitchRefusal(c: Ctx, seg: Segment, cmd: string): GuardVerdict {
  const line = askedCommand(c, seg).replace(/"/g, '\\"');
  return refuse(
    'docker_off',
    `\`${cmd}\`: Docker is off on this computer for this workstation. Only the Docker switch opens it (an approval of one command cannot). Ask with \`aom devops-approval --switch docker --command "${line}" --action "<what>" --reason "<why>"\`; the owner turns Docker on for this workstation and the request continues with Docker through the runner's gatekeeper.`,
  );
}

/** Package managers and installers (T10 `install_off`); `toolchain.add` is not one (the D2 pin gates it). */
const SYSTEM_PMS = new Set([
  'apt',
  'apt-get',
  'aptitude',
  'dnf',
  'yum',
  'zypper',
  'pacman',
  'apk',
  'snap',
  'flatpak',
  'port',
]);
const JS_PMS = new Set(['npm', 'pnpm', 'yarn', 'bun', 'cnpm']);
function installVerdict(cmd: string, words: string[], c: Ctx, seg: Segment): GuardVerdict | null {
  const what = installWhat(cmd, words);
  if (!what) return null;
  return approvedHere(c, seg) ? ok('install_approved') : switchRefusal(c, seg, 'install_off', what);
}

/** The install form a command is (`\`apt-get install\``), or null when it installs nothing. */
function installWhat(cmd: string, words: string[]): string | null {
  const args = words.slice(1);
  const sub = args.find((a) => !a.startsWith('-'));
  let what: string | null = null;
  if (SYSTEM_PMS.has(cmd) && sub && /^(install|reinstall|add|upgrade|dist-upgrade|refresh|update)$/.test(sub))
    what = `\`${cmd} ${sub}\``;
  else if (cmd === 'brew' && sub && /^(install|reinstall|upgrade|tap)$/.test(sub)) what = `\`brew ${sub}\``;
  else if (/^(pip|pip3|pipx)$/.test(cmd) && sub && /^(install|inject|upgrade)$/.test(sub))
    what = `\`${cmd} ${sub}\``;
  else if (
    /^python3?$/.test(cmd) &&
    args[0] === '-m' &&
    /^pip/.test(args[1] ?? '') &&
    args.includes('install')
  )
    what = '`python -m pip install`';
  else if (
    cmd === 'uv' &&
    (args.slice(0, 2).join(' ') === 'tool install' || args.slice(0, 2).join(' ') === 'pip install')
  )
    what = `\`uv ${args.slice(0, 2).join(' ')}\``;
  else if (
    JS_PMS.has(cmd) &&
    (sub === undefined ? cmd === 'yarn' : /^(add|a|install|i|in|ci|global|upgrade|up|update)$/.test(sub))
  )
    what = `\`${cmd} ${sub ?? 'install'}\``;
  else if (JS_PMS.has(cmd) && args.some((a) => a === '-g' || a === '--global')) what = `\`${cmd} --global\``;
  else if (
    /^(cargo|go|gem|dotnet)$/.test(cmd) &&
    (sub === 'install' || (cmd === 'dotnet' && args.slice(0, 2).join(' ') === 'tool install'))
  )
    what = `\`${cmd} install\``;
  return what;
}

/** Commands that write the path(s) they name (T10 `paths`): which arguments are targets. */
const WRITE_LAST = new Set(['cp', 'mv', 'ln', 'install', 'rsync']);
const WRITE_ALL = new Set(['tee', 'touch', 'mkdir', 'truncate']);

/** T10: may this session write `abs` without the paths switch (its own folders, plus allowed paths that are safe)? */
function writable(abs: string, c: Ctx): boolean {
  const roots = [
    ...(c.cfg.writeRoots ?? []),
    // gate-fixes-5: in the outer box an Always folder counts only once the runner opened it (it is then in `writeRoots`)
    ...(c.cfg.pathGrant ? [] : (c.cfg.access?.allowedPaths ?? [])).filter(
      (p) =>
        isAbsolute(p) &&
        alwaysPathRefusal(p, {
          home: c.cfg.home,
          policyRoot: c.cfg.policyRoot,
          worktrees: c.cfg.cardWorktreesRoot,
          runnerRoot: c.cfg.cardWorktreesRoot ? dirname(resolve(c.cfg.cardWorktreesRoot)) : undefined,
        }) === null,
    ),
  ];
  if (
    abs === '/dev/null' ||
    abs.startsWith('/dev/fd/') ||
    abs === '/dev/stdout' ||
    abs === '/dev/stderr' ||
    abs === '/dev/tty'
  )
    return true;
  return roots.some((r) => abs === resolve(r) || inside(abs, resolve(r)));
}

/**
 * card 22 (22-2): a `git clone` in one segment, judged on the words as written (`seg.words`, assignments and wrappers
 * included). `exact`: the one shape that names a new folder and may get that folder opened for writing (a per-repo grant):
 *
 *   `git clone [-q|--quiet] [--depth <digits>] [-b|--branch <safe ref>] [--single-branch] [--filter=blob:none] [--] <url> <dir>`
 *
 * with nothing before `git` (no `GIT_*=` assignment, no wrapper), no global option before `clone` (no `-C`, no `-c`),
 * a `https://`, `ssh://` or scp-form url, and an explicit `<dir>`. Any other clone (`-c`, `--config`, `--template`,
 * `--separate-git-dir`, `--reference`, `--shared`, `-u`, `--bare`, `--mirror`, `--recurse-submodules`, ...) is `exact:
 * false`: it can write `.git` content the guard cannot see, so it never gets a folder. Null: not a `git clone`.
 */
export function gitCloneShape(segWords: readonly string[]): { exact: boolean; dir: string | null } | null {
  const words = [...segWords];
  let i = 0;
  while (i < words.length && isAssign(words[i] as string)) i++;
  const assigned = i > 0;
  // through wrappers (`env`, `timeout 60`, `nice -n 5`, ...): such a clone is never the exact shape
  let wrapped = false;
  let n = 0;
  while (i < words.length && WRAPPERS.has(baseName(words[i] as string)) && n++ < 6) {
    wrapped = true;
    i++;
    while (
      i < words.length &&
      (/^-/.test(words[i] as string) || isAssign(words[i] as string) || /^\d/.test(words[i] as string))
    )
      i++;
  }
  if (baseName(words[i] ?? '') !== 'git') return null;
  let j = i + 1;
  let globals = false;
  while (j < words.length && (words[j] as string).startsWith('-')) {
    globals = true;
    const w = words[j] as string;
    j += /^(-C|-c|--git-dir|--work-tree|--namespace|--exec-path|--config-env)$/.test(w) ? 2 : 1;
  }
  if (words[j] !== 'clone') return null;
  const rest = words.slice(j + 1);
  const inexact = { exact: false, dir: null };
  if (assigned || wrapped || globals) return inexact;
  // options only before the url (or before `--`); then exactly `<url> <dir>` and nothing after them
  let k = 0;
  while (k < rest.length) {
    const w = rest[k] as string;
    if (w === '--') {
      k++;
      break;
    }
    if (!w.startsWith('-')) break;
    if (w === '-q' || w === '--quiet' || w === '--single-branch' || w === '--filter=blob:none') k++;
    else if (w === '--depth') {
      if (!/^\d{1,9}$/.test(rest[k + 1] ?? '')) return inexact;
      k += 2;
    } else if (/^--depth=\d{1,9}$/.test(w)) k++;
    else if (w === '-b' || w === '--branch') {
      const b = rest[k + 1] ?? '';
      if (b.startsWith('-') || !isSafeGitRef(b)) return inexact;
      k += 2;
    } else return inexact;
  }
  const positional = rest.slice(k);
  if (positional.length !== 2) return inexact;
  const [url, dir] = positional as [string, string];
  const urlOk =
    !url.startsWith('-') &&
    (/^https:\/\/[^\s/]+\/\S+$/i.test(url) ||
      /^ssh:\/\/[^\s/]+\/\S+$/i.test(url) ||
      /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[^\s/:-][^\s]*$/.test(url));
  if (!urlOk || dir.startsWith('-') || dir === '') return inexact;
  return { exact: true, dir };
}

/** card 22 (22-2): the refusal of every `git clone` that cannot get a folder. */
function cloneDenied(abs: string | null, pg: GuardConfig['pathGrant'] | undefined): GuardVerdict {
  return refuse(
    'path_denied',
    `\`git clone\`${abs ? ` into ${abs}` : ''}: only \`git clone [--depth N] [-b name] <url> /full/path/<new folder>\` can get a folder (one new folder per repository; no other clone option, no \`-C\`/\`-c\` before \`clone\`, no \`GIT_*=\` in front). Run it in exactly that shape. Do not ask with \`aom devops-approval\` for another shape (no approval opens it).${grantedNote(pg, false)}`,
  );
}

function pathsVerdict(cmd: string, words: string[], c: Ctx, seg: Segment): GuardVerdict | null {
  const clone = gitCloneShape(seg.words);
  // card 22 (pre-review 1): any clone that is not the exact allowlisted shape, in full, is refused; its target is never
  // guessed from the words (an option value after the folder would pass for it)
  if (clone && !clone.exact) return cloneDenied(null, c.cfg.pathGrant);
  const isDir = cmd === 'mkdir' || !!clone?.exact;
  for (const t of segmentWriteTargets(cmd, words, seg)) {
    const pg = c.cfg.pathGrant;
    // gate-fixes-5 (B1): FIRST, whatever else holds: in the box `~` is the private box home, never the real one the guard
    // resolves it to, so a `~` write would "succeed" into a folder that is wiped (a ghost)
    if (pg && (mayBeHome(t, c.homeVars) || (c.tildeCwd && !t.startsWith('/')))) {
      // after an unknown `cd`, or through a variable, the folder cannot be known: no guessed full path
      const abs = TILDE_WORD.test(t) ? resolveArg(t, c.cwd, c.cfg.home) : null;
      return refuse('path_spelling', pathSpellingReason(t, abs, pg.boxHome, c.cfg.home));
    }
    // Rework 2: after `cd "$(mktemp -d)"` (unknown, but never the box home) a relative write is not judged here
    if (pg && c.unknownCwd && !t.startsWith('/')) continue;
    const abs = resolveArg(t, c.cwd, c.cfg.home);
    if (abs === null) continue;
    const tc = toolchainVerdict(abs, t, c);
    if (tc === 'ok') continue;
    if (tc) return tc;
    if (writable(abs, c)) {
      // gate-fixes-6: a git folder that appeared inside an opened grant folder is never written (its hooks and config
      // would run in the owner's own git)
      if (
        pg?.granted?.some((g) => abs === resolve(g) || inside(abs, resolve(g))) &&
        abs.split('/').includes('.git')
      )
        return refuse(
          'path_denied',
          `Writing ${abs}: a git folder (.git) inside a folder opened for writing is never written. Do not ask with \`aom devops-approval\` (no approval opens it); say the write was not done.${grantedNote(pg, false)}`,
        );
      continue;
    }
    if (pg) {
      const refused = pathGrantVerdict(abs, isDir, c, pg);
      if (refused) return refused;
    }
    if (approvedHere(c, seg)) return ok('paths_approved');
    const v = switchRefusal(c, seg, 'paths', `Writing ${t}`, abs, isDir);
    return pg ? { ...v, reason: `${v.reason}${grantedNote(pg, true)}` } : v;
  }
  return null;
}

/** The write targets the guard parses in one segment (redirections, cp/mv/ln/install/rsync, tee/touch/mkdir/truncate, sed -i, dd of=). */
function segmentWriteTargets(cmd: string, words: string[], seg: Segment): string[] {
  const targets: string[] = [...seg.redirects];
  const args = words.slice(1).filter((a) => !a.startsWith('-'));
  if (WRITE_LAST.has(cmd) && args.length >= 2) targets.push(args[args.length - 1] as string);
  else if (WRITE_ALL.has(cmd)) targets.push(...args);
  else if (cmd === 'sed' && words.some((w) => /^-[a-zA-Z]*i/.test(w) || w.startsWith('--in-place')))
    targets.push(...args.slice(1));
  else if (cmd === 'dd') {
    for (const w of words) if (w.startsWith('of=')) targets.push(w.slice(3));
  } else if (cmd === 'git') {
    // card 22: the exact clone shape writes (creates) the folder it names
    const clone = gitCloneShape(seg.words);
    if (clone?.exact && clone.dir) targets.push(clone.dir);
  }
  return targets;
}

/**
 * gate-fixes-6 (B1): the sentence every write refusal ends with when the box opened folders for this shift: which folders
 * are writable, by full path. `outside`: the refused path is outside them.
 */
export function grantedNote(pg: GuardConfig['pathGrant'] | undefined, outside: boolean): string {
  const list = [...new Set(pg?.granted ?? [])];
  if (!list.length) return '';
  return ` Writable for this shift: ${list.join(', ')}. Write inside it by its full path.${outside ? ' This path is outside it.' : ''}`;
}

/**
 * gate-fixes-6 (S1): the write targets of a command line as the guard parses them (absolute paths), and whether some part
 * writes where the guard cannot see (`opaque`: `curl -o`, `wget -O`, `tar -C`/`-x`, `unzip -d`, `cp -t`, an interpreter's
 * `-c`/`-e`, `sh -c`, `eval`, or a target it cannot resolve). The runner tells the helper "the folder is writable" only
 * when nothing is opaque and every target is inside it.
 */
export function writeTargetsOf(
  command: string,
  cfg: Pick<GuardConfig, 'home'>,
  cwd: string,
): { targets: string[]; opaque: boolean } {
  const targets: string[] = [];
  let opaque = false;
  const walk = (line: string, depth: number) => {
    if (depth > 4) {
      opaque = true;
      return;
    }
    const parsed = parseShellLine(line);
    // GWP-636: a line the guard cannot read writes where the guard cannot see
    if (parsed.error) opaque = true;
    let here = cwd;
    for (const seg of parsed.segments) {
      for (const inner of seg.subs) walk(inner, depth + 1);
      for (const h of seg.heredocs) walk(h.body, depth + 1);
      const words = [...seg.words];
      while (words.length && isAssign(words[0] as string)) words.shift();
      let cmd = baseName(words[0] ?? '');
      let n = 0;
      while (WRAPPERS.has(cmd) && n++ < 6) {
        words.shift();
        while (
          words.length &&
          ((words[0] as string).startsWith('-') ||
            isAssign(words[0] as string) ||
            /^\d/.test(words[0] as string))
        )
          words.shift();
        cmd = baseName(words[0] ?? '');
      }
      if (cmd === 'cd' || cmd === 'pushd') {
        const next = words[1] !== undefined ? resolveArg(words[1], here, cfg.home) : null;
        // GWP-636: after a `( )` the shell is back where it was; the walk does not follow that
        if (next === null || seg.scopes.length > 0) opaque = true;
        else here = next;
        continue;
      }
      const has = (re: RegExp) => words.slice(1).some((w) => re.test(w));
      if (
        (cmd === 'curl' && has(/^(-o|--output|-O|--remote-name|-[a-zA-Z]*o)(=.*)?$/)) ||
        (cmd === 'wget' && !has(/^(-O-|--output-document=-)$/)) ||
        (cmd === 'tar' && (has(/^(-C|--directory)/) || has(/^(-?[a-zA-Z]*x[a-zA-Z]*|--extract|--get)$/))) ||
        cmd === 'unzip' ||
        (['cp', 'mv', 'install', 'ln'].includes(cmd) && has(/^(-t|--target-directory)/)) ||
        (/^(python[0-9.]*|node|perl|ruby|php)$/.test(cmd) && has(/^-[a-zA-Z]*[ce]$/)) ||
        (SHELLS.has(cmd) && has(/^-[a-z]*c[a-z]*$/)) ||
        cmd === 'eval' ||
        // card 22: a clone in any other shape can write `.git` content where the guard cannot see
        gitCloneShape(seg.words)?.exact === false
      )
        opaque = true;
      for (const t of segmentWriteTargets(cmd, words, seg)) {
        const abs = resolveArg(t, here, cfg.home);
        if (abs === null) opaque = true;
        else if (!/^\/dev\/(null|stdout|stderr|tty|fd\/)/.test(abs)) targets.push(abs);
      }
    }
  };
  walk(command, 0);
  return { targets: [...new Set(targets)], opaque };
}

/** gate-fixes-5: a write target spelled with the home folder (`~`, `~/x`, `$HOME/x`, `${HOME}/x`). */
const TILDE_WORD = /^(~(?=\/|$)|\$HOME(?=\/|$)|\$\{HOME\}(?=\/|$))/;

/**
 * gate-fixes-5 Rework 2: may this word name a path in the box home: spelled with `~`/`$HOME`, or starting with a variable
 * set in this line to such a value (`D=~/x; mkdir -p "$D"`).
 */
function mayBeHome(word: string, homeVars: ReadonlySet<string> | undefined): boolean {
  if (TILDE_WORD.test(word)) return true;
  const m = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?(?=\/|$)/.exec(word);
  return !!m && !!homeVars?.has(m[1] as string);
}

/** gate-fixes-5 (B1): the `path_spelling` message. */
export function pathSpellingReason(
  written: string,
  abs: string | null,
  boxHome: string | undefined,
  realHome: string,
): string {
  if (!abs)
    return `Writing ${written}: this may point into your private box home (after a bare \`cd\`, \`cd -\`, \`cd ~\` or \`popd\`, or through a variable that holds \`~\` or $HOME): that is ${boxHome ?? 'a folder of the box'}, not ${realHome}, and a write there is lost when the request ends. Write the full path from / instead (for example \`cd /full/path && ...\` or \`printf x > /full/path/file\`). Do not report such a write as done.`;
  return `Writing ${written}: here \`~\` (and $HOME) is your private box home (${boxHome ?? 'a folder of the box'}), not ${realHome}: a write there is lost when the request ends. Write the full path instead: ${abs}. Do not report a write through \`~\` as done.`;
}

/** gate-fixes-5 (Decision 2): the folder a write needs opened: the target itself for `mkdir`, else the folder it is in. */
export function grantFolder(target: string, isDir: boolean): string {
  const t = resolve(target);
  return isDir ? t : dirname(t);
}

/** gate-fixes-5: the guard's copy of the ceiling check (the runner's `grantPrecheck` decides; this one only refuses early). */
function pathGrantVerdict(
  abs: string,
  isDir: boolean,
  c: Ctx,
  pg: NonNullable<GuardConfig['pathGrant']>,
): GuardVerdict | null {
  const g = grantFolder(abs, isDir);
  const note = grantedNote(pg, true);
  const deny = pathGrantRefusal(g, {
    home: c.cfg.home,
    policyRoot: c.cfg.policyRoot,
    worktrees: c.cfg.cardWorktreesRoot,
    runnerRoot: c.cfg.cardWorktreesRoot ? dirname(resolve(c.cfg.cardWorktreesRoot)) : undefined,
    extraDeny: pg.deny,
  });
  const NO_ASK =
    'Do not ask with `aom devops-approval` (no approval opens it). Finish what you can, and name the folder in `aom devops-done`';
  if (deny)
    return refuse(
      'path_denied',
      `Writing ${abs}: ${g} is never opened for writing on this computer (${deny}). ${NO_ASK}: say the write was not done.${note}`,
    );
  if (pg.unavailable)
    return refuse(
      'path_unavailable',
      `Writing ${abs}: ${pg.unavailable}. ${NO_ASK}: say the write was not done.${note}`,
    );
  if (!pg.roots.some((r) => g === resolve(r) || inside(g, resolve(r))))
    return {
      ...refuse(
        'path_beyond_limit',
        `Writing ${abs}: ${g} is not inside a folder this computer lets DevOps write in. ${NO_ASK}; the owner adds it on that computer (${SWITCH_PLACES.ceiling}), then the request can run again.${note}`,
      ),
      target: abs,
      ...(isDir ? { targetIsDir: true } : {}),
    };
  return null;
}

/**
 * gate-fixes-3 (S3): a write in the Guildwise tool folder of an outside run with `toolchainWrite`: 'ok' inside its `devops`
 * folder but outside every pinned subroot, `toolchain_fixed` (a hard refusal, no switch) anywhere else in the tool folder;
 * null when the path is not in the tool folder at all (the usual rules).
 */
function toolchainVerdict(abs: string, written: string, c: Ctx): GuardVerdict | 'ok' | null {
  const tw = c.cfg.toolchainWrite;
  if (!tw) return null;
  const within = (p: string, r: string): boolean => p === resolve(r) || inside(p, resolve(r));
  if (!tw.roots.some((r) => within(abs, r))) return null;
  if (tw.dirs.some((d) => within(abs, d)) && !tw.pinned.some((p) => within(abs, p))) return 'ok';
  return refuse('toolchain_fixed', toolchainFixedReason(written, tw.dirs[0]));
}

/** gate-fixes-3: the `toolchain_fixed` message (the guard's and the runner's own check of an approval ask). */
export function toolchainFixedReason(written: string, devopsDir: string | undefined): string {
  const dir = devopsDir ?? 'the DevOps tools folder';
  return `Writing ${written}: the Guildwise tool folder is fixed outside ${dir}, and an approved tool version there is read-only. No approval opens it (do not ask with \`aom devops-approval\`): install into a new ${dir}/<tool>/<version> folder, then register it with \`aom toolchain add\`.`;
}

/**
 * gate-fixes-3 (REVIEW S-2): a path in the Guildwise tool folder outside the writable DevOps folder (or in a pinned version)
 * that a command NAMES anywhere, also where the guard does not parse a write target (`curl -o`, `tar -C`, `unzip -d`). The
 * runner rejects an approval ask naming one: the box refuses the write and no click can open it. Null when none.
 */
export function toolchainFixedPath(
  command: string,
  cfg: Pick<GuardConfig, 'home' | 'toolchainWrite'>,
): string | null {
  const tw = cfg.toolchainWrite;
  if (!tw) return null;
  const within = (p: string, r: string): boolean => p === resolve(r) || inside(p, resolve(r));
  const text = command
    .replace(/(^|[\s='"(:])~(?=\/|$|[\s'"])/g, `$1${cfg.home}`)
    .replace(/\$\{?HOME\}?(?=\/|$|[\s'"])/g, cfg.home);
  for (const root of tw.roots) {
    const r = resolve(root);
    let at = text.indexOf(r);
    while (at !== -1) {
      const m = /^[^\s'"`;|&<>()]*/.exec(text.slice(at));
      const p = resolve(m?.[0] ?? r);
      if (within(p, r) && !(tw.dirs.some((d) => within(p, d)) && !tw.pinned.some((x) => within(p, x))))
        return m?.[0] ?? r;
      at = text.indexOf(r, at + 1);
    }
  }
  return null;
}

/** The T10 switches for one segment (after the hard fences, before everything else): null when none applies. */
function switchVerdict(cmd: string, words: string[], c: Ctx, seg: Segment): GuardVerdict | null {
  if (c.cfg.dockerUnavailable && DOCKER_LIKE.has(cmd))
    return refuse(
      'docker_unavailable',
      `\`${cmd}\`: Docker cannot be used here: ${c.cfg.dockerUnavailable}. Do not ask for it with \`aom devops-approval\` (no approval opens it); finish what works without Docker and say in your report what needs it.`,
    );
  const access = c.cfg.access;
  if (!access) return null;
  if (!access.allowInstall) {
    const v = installVerdict(cmd, words, c, seg);
    if (v && v.decision === 'refused') return v;
  }
  if (!access.allowDocker && DOCKER_LIKE.has(cmd)) {
    // gate-fixes-1 F3: in the outer box only the switch opens Docker (checked before any approval of the command)
    if (c.cfg.dockerSwitchOnly) return dockerSwitchRefusal(c, seg, cmd);
    return approvedHere(c, seg) ? null : switchRefusal(c, seg, 'docker_off', `\`${cmd}\``);
  }
  return pathsVerdict(cmd, words, c, seg);
}

/** Folders "Always allow" never adds (R4-S2 and the round 5 nit): they or their contents hold secrets or settings. */
const SHELL_STARTUP = [
  '.bashrc',
  '.bash_profile',
  '.bash_login',
  '.bash_aliases',
  '.bash_logout',
  '.profile',
  '.zshrc',
  '.zprofile',
  '.zshenv',
  '.config/fish',
];

/**
 * Why `dir` may not be added to the allowed paths for good (null: it may). Never the home folder itself or `/`, a parent of
 * the runner's folder, the policy folder, the card worktrees, a credential store, a shell start-up file, or a folder that
 * CONTAINS any of those (for example `~/.config`, which holds `.config/gh` and the policy folder).
 */
export function alwaysPathRefusal(
  dir: string,
  o: {
    home: string;
    policyRoot?: string | undefined;
    worktrees?: string | undefined;
    runnerRoot?: string | undefined;
  },
): string | null {
  const d = resolve(dir);
  const home = resolve(o.home);
  if (d === '/' || d === home) return 'the home folder or / as a whole';
  const sensitive = [
    ...(o.runnerRoot ? [resolve(o.runnerRoot)] : []),
    ...(o.policyRoot ? [resolve(o.policyRoot)] : []),
    ...(o.worktrees ? [resolve(o.worktrees)] : []),
    ...homeSecretPaths(home),
    ...SHELL_STARTUP.map((e) => join(home, e)),
  ];
  for (const p of sensitive) {
    if (d === p || inside(d, p)) return `${p} holds secrets or settings`;
    if (inside(p, d)) return `it contains ${p}`;
  }
  return null;
}

/**
 * gate-fixes-5 (req 3, S7): folders under the home folder a write grant (Allow once or Always in the outer box) never opens,
 * with everything inside them and every folder containing one: settings and code the host runs later. Kept OUT of
 * `alwaysPathRefusal` (and so out of `checkFolder` and the ceiling check): gate-fixes-3's tool folder write grant lives in
 * `.local/share`.
 */
export const PATH_GRANT_DENY_REL: readonly string[] = [
  '.config',
  '.gitconfig',
  '.local/bin',
  'bin',
  '.local/lib',
  '.local/share',
  '.cargo/bin',
  'go/bin',
  '.nvm',
  '.bun',
  '.deno',
  '.volta',
  '.pyenv',
  '.rbenv',
];

/** gate-fixes-5 (B2): a base's real location (a link resolved), else the path as given (resolved). */
export function realBase(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

/**
 * gate-fixes-5: why `dir` may never be a write grant folder (null: it may), in both spellings of every base (as given and
 * real): `alwaysPathRefusal`, then `PATH_GRANT_DENY_REL` under each home, then `extraDeny` (each entry, inside it, or
 * containing it).
 */
export function pathGrantRefusal(
  dir: string,
  o: {
    home: string;
    accountHome?: string | undefined;
    policyRoot?: string | undefined;
    worktrees?: string | undefined;
    runnerRoot?: string | undefined;
    extraDeny?: readonly string[] | undefined;
  },
): string | null {
  const both = (p: string | undefined): string[] => (p ? [...new Set([resolve(p), realBase(p)])] : []);
  const dirs = both(dir);
  const homes = [...new Set([...both(o.home), ...both(o.accountHome)])];
  for (const d of dirs)
    for (const home of homes)
      for (const policyRoot of both(o.policyRoot).concat(o.policyRoot ? [] : ['']))
        for (const worktrees of both(o.worktrees).concat(o.worktrees ? [] : ['']))
          for (const runnerRoot of both(o.runnerRoot).concat(o.runnerRoot ? [] : [''])) {
            const why = alwaysPathRefusal(d, {
              home,
              policyRoot: policyRoot || undefined,
              worktrees: worktrees || undefined,
              runnerRoot: runnerRoot || undefined,
            });
            if (why) return why;
          }
  const deny = [
    ...homes.flatMap((h) => PATH_GRANT_DENY_REL.map((e) => join(h, e))),
    ...(o.extraDeny ?? []).flatMap((p) => both(p)),
  ];
  for (const d of dirs)
    for (const p of deny) {
      if (d === p || inside(d, p)) return `${p} holds settings or programs this computer runs`;
      if (inside(p, d)) return `it contains ${p}`;
    }
  return null;
}

function offWorkstation(c: Ctx, seg: Segment, what: string): GuardVerdict {
  if (approvedHere(c, seg)) return ok('off_workstation_approved');
  return refuse(
    'off_workstation',
    `${what} leaves this workstation, which needs the manager's approval. ${c.cfg.kind === 'chat' ? 'In a chat, tell the owner what you need and file a DevOps request (`aom devops "<request>"`) so it can be approved on the desk.' : ASK}`,
  );
}

/** git subcommands that talk to a remote, and those that make or move commits (HEAD). */
const GIT_NETWORK = new Set(['push', 'fetch', 'pull', 'ls-remote', 'clone']);
const GIT_HEAD_MOVING = new Set(['commit', 'merge', 'rebase', 'cherry-pick', 'revert', 'am', 'pull']);
const isLocalPath = (w: string): boolean => w.startsWith('/') || w.startsWith('.') || w.startsWith('file://');
const looksLikeUrl = (w: string): boolean =>
  /^[a-z][a-z0-9+.-]*:\/\//i.test(w) || /^[^\s/@]+@[^\s:]+:/.test(w);

function appFor(cfg: GuardConfig, normalized: string | null | undefined) {
  if (!normalized) return undefined;
  const n = normalized.toLowerCase().replace(/\.git$/, '');
  return cfg.appRepos?.find((a) => a.remote.toLowerCase().replace(/\.git$/, '') === n);
}

const appRepoRefusal = (label: string, repo: string, what: string): GuardVerdict =>
  refuse('app_repo', `${repo} posts as the app '${label}': ${what}`);

/**
 * `app_repo`: in a repository that posts as an app, the engineer's own git must not reach origin with the user's
 * credentials, nor make commits under another identity. Network git goes through `aom git push|fetch --repo <dir>`
 * (the runner uses the app's token); commits are made as the app (a card request runs with the bot identity).
 */
function appRepoGit(words: string[], c: Ctx): GuardVerdict | null {
  if (!c.cfg.appRepos?.length) return null;
  let i = 1;
  let dir = c.cwd;
  while (i < words.length) {
    const w = words[i] as string;
    if (w === '-C') {
      dir = resolve(c.cwd, (words[i + 1] as string) ?? '.');
      i += 2;
    } else if (w === '-c' || w === '--git-dir' || w === '--work-tree' || w === '--namespace') i += 2;
    else if (w.startsWith('-')) i++;
    else break;
  }
  const sub = words[i];
  if (!sub) return null;
  const positional = words.slice(i + 1).filter((a) => !a.startsWith('-'));
  const urlArg = positional.find(looksLikeUrl);
  const origin = (): string | null => c.deps.originUrl?.(dir) ?? null;
  if (GIT_NETWORK.has(sub)) {
    const target = urlArg ? normalizeRemoteUrl(urlArg) : sub === 'clone' ? null : origin();
    const app = appFor(c.cfg, target);
    if (app) {
      if (sub === 'clone')
        return appRepoRefusal(app.label, app.remote, 'the runner keeps its clone; work in it.');
      const use =
        sub === 'push'
          ? `use \`aom git push --repo ${shellQuote(dir)} <refspec>...\` (add --delete or --tags as needed)`
          : `use \`aom git fetch --repo ${shellQuote(dir)}\`${sub === 'pull' ? ' and then merge or rebase locally' : ''}`;
      return appRepoRefusal(app.label, app.remote, `${use}; the runner reaches origin with the app's token.`);
    }
  }
  if (GIT_HEAD_MOVING.has(sub)) {
    const app = appFor(c.cfg, origin());
    if (app && (c.cfg.identityEmail ?? '').toLowerCase() !== app.botEmail.toLowerCase())
      return appRepoRefusal(
        app.label,
        app.remote,
        'commits here must be made as the app; ask for this as a card request (it runs as the app); the daily tidy-up commits as the app by itself.',
      );
  }
  return null;
}

const GH_WRITES: Record<string, Set<string>> = {
  pr: new Set(['create', 'edit', 'comment', 'merge', 'close', 'reopen', 'review', 'ready']),
  issue: new Set(['create', 'edit', 'comment', 'close', 'reopen', 'delete', 'transfer', 'lock', 'unlock']),
  release: new Set(['create', 'edit', 'delete', 'upload', 'delete-asset']),
  label: new Set(['create', 'edit', 'delete', 'clone']),
};

/** `app_repo` for `gh`: a write aimed at an app repository (`-R/--repo`, else the directory's origin) is refused. */
function appRepoGh(words: string[], c: Ctx): GuardVerdict | null {
  if (!c.cfg.appRepos?.length) return null;
  const [group, action] = words.slice(1).filter((w) => !w.startsWith('-'));
  let write = !!(group && action && GH_WRITES[group]?.has(action));
  if (group === 'api') {
    const m = words.findIndex((w) => w === '-X' || w === '--method');
    const method = m >= 0 ? (words[m + 1] ?? '').toUpperCase() : '';
    write =
      (method !== '' && method !== 'GET') ||
      words.some(
        (w) => w === '-f' || w === '-F' || w === '--field' || w === '--raw-field' || w === '--input',
      );
  }
  if (!write) return null;
  const r = words.findIndex((w) => w === '-R' || w === '--repo');
  const named = r >= 0 ? words[r + 1] : words.find((w) => w.startsWith('--repo='))?.slice(7);
  let target: string | null;
  if (named)
    target =
      named.includes('/') && named.split('/').length === 2
        ? `github.com/${named}`
        : normalizeRemoteUrl(named);
  else target = c.deps.originUrl?.(c.cwd) ?? null;
  const app = appFor(c.cfg, target);
  if (!app) return null;
  return appRepoRefusal(
    app.label,
    app.remote,
    'pull requests, merges, comments and releases there are made by the runner as the app (the card finishes through it), not with your gh login.',
  );
}

/** The remote url of a remote name in a folder (`git remote get-url`); null when it cannot be read. */
function remoteUrlIn(dir: string, name: string, c: Ctx): string | null {
  if (name === 'origin' && c.deps.originUrl) return c.deps.originUrl(dir);
  const r = spawnSync('git', ['-C', dir, 'remote', 'get-url', '--', name], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 5_000,
  });
  return r.status === 0 ? r.stdout.trim() || null : null;
}

/**
 * The GitHub record the guard decides with. The hook process has nothing bound: the configuration's `githubLimit`
 * (written by the runner at session start) decides, failing closed when it is there but cannot be read. Without it, the
 * record bound in this process (the runner's own in-process checks), which is none in the hook: legacy.
 */
function guardAccess(c: Ctx): AccessRead {
  if (c.cfg.githubLimit !== undefined) return readGuardLimit(c.cfg.githubLimit, c.deps.readLimitFile);
  return boundAccess();
}

/**
 * `repo_limit` (GWP-247): where the team may work on GitHub, kept on this computer. A git or gh command that reaches a
 * GitHub repository outside the limit is refused before it runs, with the same message as the runner's own git; when
 * a GitHub limit is kept and the repository cannot be named, it is refused (fail closed). Legacy mode: no rule.
 */
function limitGit(cmd: string, words: string[], c: Ctx): GuardVerdict | null {
  const read = guardAccess(c);
  if (read.kind === 'none') return null;
  const computer =
    c.cfg.githubLimit &&
    typeof c.cfg.githubLimit === 'object' &&
    typeof c.cfg.githubLimit.computer === 'string'
      ? c.cfg.githubLimit.computer
      : undefined;
  const check = (op: RepoOp, target: RepoTarget | null): GuardVerdict | null => {
    const v = checkGitHubRepo(read, op, target ?? '', {
      defaultHost: 'github.com',
      ...(computer ? { computer } : {}),
    });
    if (v.ok) return null;
    return refuse('repo_limit', v.message);
  };
  if (cmd === 'git') {
    let i = 1;
    let dir = c.cwd;
    while (i < words.length) {
      const w = words[i] as string;
      if (w === '-C') {
        dir = resolve(c.cwd, words[i + 1] ?? '.');
        i += 2;
      } else if (w === '-c' || w === '--git-dir' || w === '--work-tree' || w === '--namespace') i += 2;
      else if (w.startsWith('-')) i++;
      else break;
    }
    const sub = words[i];
    const positional = words.slice(i + 1).filter((a) => !a.startsWith('-'));
    if (sub === 'clone') {
      const url = positional[0];
      return url ? check('clone', url) : null;
    }
    if (sub === 'push' || sub === 'fetch' || sub === 'pull' || sub === 'ls-remote') {
      const op: RepoOp = sub === 'push' ? 'push' : 'fetch';
      const first = positional[0] ?? 'origin';
      const url = looksLikeUrl(first) || isLocalPath(first) ? first : remoteUrlIn(dir, first, c);
      // a local repository or a remote that is not GitHub is not ours to judge; an unreadable one is refused
      if (url && isLocalPath(url)) return null;
      return check(op, url);
    }
    return null;
  }
  // gh
  const args = words.slice(1);
  const r = args.findIndex((w) => w === '-R' || w === '--repo');
  const named = r >= 0 ? args[r + 1] : args.find((w) => w.startsWith('--repo='))?.slice(7);
  const asTarget = (x: string): RepoTarget =>
    looksLikeUrl(x) || x.split('/').length > 2 ? x : { host: 'github.com', fullName: x };
  const [group, action, arg] = args.filter((w) => !w.startsWith('-'));
  if (group === 'repo' && (action === 'clone' || action === 'fork'))
    return arg ? check(action === 'clone' ? 'clone' : 'api', asTarget(arg)) : null;
  if (group === 'repo' && action === 'create') return arg ? check('create', asTarget(arg)) : null;
  if (named) return check('api', asTarget(named));
  return null;
}

function gitPush(words: string[], cfg: GuardConfig): GuardVerdict | null {
  // skip git's global options up to the subcommand
  let i = 1;
  while (i < words.length) {
    const w = words[i] as string;
    if (w === '-C' || w === '-c' || w === '--git-dir' || w === '--work-tree' || w === '--namespace') i += 2;
    else if (w.startsWith('-')) i++;
    else break;
  }
  if (words[i] !== 'push') return null;
  const args = words.slice(i + 1);
  const flags = args.filter((a) => a.startsWith('-') && a !== '-');
  const positional = args.filter((a) => !a.startsWith('-') || a === '-');
  const force =
    flags.some((f) => f === '-f' || f.startsWith('--force') || f === '--mirror') ||
    flags.some((f) => /^-[a-zA-Z]*f[a-zA-Z]*$/.test(f)) ||
    positional.slice(1).some((r) => r.startsWith('+'));
  const del =
    flags.some((f) => f === '--delete' || f === '-d') || positional.slice(1).some((r) => r.startsWith(':'));
  if (!force && !del) return null;
  const protectedSet = new Set([...PROTECTED_BRANCHES, ...cfg.protectedBranches]);
  const refspecs = positional.slice(1);
  const fail = (why: string) =>
    refuse(
      'force_push_protected',
      `${why}. Force-pushing or deleting main, master and the working branches is never allowed; push a normal commit, or ask the owner.`,
    );
  if (flags.includes('--mirror') || flags.includes('--all') || flags.includes('--prune'))
    return fail('A forced push of every branch (--mirror/--all/--prune) can rewrite protected branches');
  if (refspecs.length === 0)
    return fail('A forced push without a named branch would rewrite the current branch');
  for (const spec of refspecs) {
    const s = spec.replace(/^\+/, '');
    const dst = (s.includes(':') ? s.slice(s.lastIndexOf(':') + 1) : s).replace(/^refs\/heads\//, '');
    if (dst === 'HEAD' || dst === '')
      return fail('A forced push of HEAD does not name its branch; name the branch to push to');
    if (protectedSet.has(dst)) return fail(`Branch "${dst}" is protected`);
  }
  return null;
}

/** The git subcommand of a words list, with its arguments and the directory it acts on (null: cannot be known). */
function gitSubcommand(
  words: string[],
  cwd: string,
  home: string,
): { sub: string | undefined; args: string[]; dir: string | null } {
  let i = 1;
  let dir: string | null = cwd;
  while (i < words.length) {
    const w = words[i] as string;
    if (w === '-C') {
      const v = words[i + 1];
      dir = dir === null || v === undefined ? null : resolveArg(v, dir, home);
      i += 2;
    } else if (w === '--git-dir' || w === '--work-tree') {
      dir = null;
      i += 2;
    } else if (w.startsWith('--git-dir=') || w.startsWith('--work-tree=')) {
      dir = null;
      i++;
    } else if (w === '-c' || w === '--namespace') i += 2;
    else if (w.startsWith('-')) i++;
    else break;
  }
  return { sub: words[i], args: words.slice(i + 1), dir };
}

const frozenRefusal = (b: string, shiftKind?: GuardConfig['shiftKind']): GuardVerdict =>
  refuse(
    'frozen_branch',
    shiftKind === 'release_prep'
      ? `Branch "${b}" is the release branch of this release prep and may not be pushed, reset, moved, checked out or deleted here. Release prep never pushes: write your files and finish with \`aom prep done\`.`
      : `Branch "${b}" may not be pushed, reset, moved, checked out or deleted in this request. Resolve on your conflict/ branch in a scratch worktree and finish with \`aom devops-done --summary "Resolved: ..."\`: the runner then moves ${b} forward itself.`,
  );

/** GWP-566: the refusal of any push in a release prep: the runner commits the files and pushes the release work itself. */
export const PUSH_THROUGH_RUNNER_TEXT =
  'Release prep never pushes: the runner commits your files after `aom prep done` and pushes the release work itself.';

/** GWP-566: with `noPush`, every `git push` and `git send-pack` (any `-C`, any remote or refspec) is refused. */
function noPushGit(words: string[], c: Ctx): GuardVerdict | null {
  if (!c.cfg.noPush) return null;
  const cmd = words[0] ?? '';
  if (cmd === 'git-send-pack' || cmd === 'git-push')
    return refuse('push_through_runner', PUSH_THROUGH_RUNNER_TEXT);
  const { sub } = gitSubcommand(words, c.cwd, c.cfg.home);
  return sub === 'push' || sub === 'send-pack'
    ? refuse('push_through_runner', PUSH_THROUGH_RUNNER_TEXT)
    : null;
}

/** Commands that move the branch checked out in their directory. */
const HEAD_MOVING = new Set(['commit', 'merge', 'rebase', 'pull', 'cherry-pick', 'revert', 'am']);

/**
 * The release branch of a release prep is frozen: nothing may push it, delete it, move it or check it out, and no command
 * may move a branch that is checked out where the command runs when that branch is a frozen one (or cannot be told).
 */
function frozenGit(words: string[], c: Ctx): GuardVerdict | null {
  const frozen = new Set((c.cfg.frozenBranches ?? []).map((b) => b.replace(/^refs\/heads\//, '')));
  if (frozen.size === 0) return null;
  const first = [...frozen][0] as string;
  const { sub, args, dir } = gitSubcommand(words, c.cwd, c.cfg.home);
  if (sub === undefined) return null;
  const dd = args.indexOf('--');
  const beforeDd = dd === -1 ? args : args.slice(0, dd);
  const flags = beforeDd.filter((a) => a.startsWith('-') && a !== '-');
  const positional = beforeDd.filter((a) => !a.startsWith('-') || a === '-');
  const hit = (name: string): string | null => {
    const n = name.replace(/^\+/, '').replace(/^refs\/heads\//, '');
    return frozen.has(n) ? n : null;
  };

  if (sub === 'push') {
    if (flags.some((f) => f === '--all' || f === '--mirror' || f === '--prune'))
      return frozenRefusal(first, c.cfg.shiftKind);
    const refspecs = positional.slice(1);
    if (refspecs.length === 0) return frozenRefusal(first, c.cfg.shiftKind);
    for (const spec of refspecs) {
      const s = spec.replace(/^\+/, '');
      const dst = (s.includes(':') ? s.slice(s.lastIndexOf(':') + 1) : s).replace(/^refs\/heads\//, '');
      if (dst === 'HEAD' || dst === '') return frozenRefusal(first, c.cfg.shiftKind);
      const h = hit(dst);
      if (h) return frozenRefusal(h, c.cfg.shiftKind);
    }
    return null;
  }
  if (sub === 'branch') {
    const changes = flags.some(
      (f) => /^--(delete|force|move|copy)$/.test(f) || /^-[a-zA-Z]*[dDfmMcC][a-zA-Z]*$/.test(f),
    );
    if (!changes) return null;
    for (const p of positional) {
      const h = hit(p);
      if (h) return frozenRefusal(h, c.cfg.shiftKind);
    }
    return null;
  }
  if (sub === 'update-ref') {
    for (const a of args) {
      const h = hit(a);
      if (h) return frozenRefusal(h, c.cfg.shiftKind);
    }
    return null;
  }
  if (sub === 'checkout' || sub === 'switch') {
    let creating = false;
    let target: string | undefined;
    for (let i = 0; i < beforeDd.length; i++) {
      const a = beforeDd[i] as string;
      if (/^(-b|-B|-c|-C|--orphan)$/.test(a)) {
        creating = true;
        const h = hit(beforeDd[i + 1] ?? '');
        if (h) return frozenRefusal(h, c.cfg.shiftKind);
        i++;
      } else if (a === '--detach' || a === '-d') creating = true;
      else if (a.startsWith('-') && a !== '-') continue;
      else if (target === undefined) target = a;
    }
    // `git checkout <branch> -- <paths>` only reads the branch
    const h = target === undefined ? null : hit(target);
    if (h && !creating && !(sub === 'checkout' && dd !== -1)) return frozenRefusal(h, c.cfg.shiftKind);
    return null;
  }
  if (sub === 'worktree') {
    if (positional[0] !== 'add') return null;
    const named = beforeDd.findIndex((a) => a === '-b' || a === '-B');
    if (named !== -1) {
      const h = hit(beforeDd[named + 1] ?? '');
      return h ? frozenRefusal(h, c.cfg.shiftKind) : null;
    }
    for (const p of positional.slice(1)) {
      const h = hit(p);
      if (h) return frozenRefusal(h, c.cfg.shiftKind);
    }
    return null;
  }
  let moves = HEAD_MOVING.has(sub);
  if (sub === 'reset') {
    if (flags.some((f) => /^--(hard|soft|mixed|keep|merge)$/.test(f))) moves = true;
    else if (positional.length > 0) {
      // `git reset HEAD <paths>` only unstages
      moves = positional[0] !== 'HEAD';
    }
  }
  if (!moves) return null;
  // null (detached) must stay null: only a missing lookup counts as unknown
  const head = dir === null || !c.deps.headBranch ? 'unknown' : c.deps.headBranch(dir);
  if (head === null) return null;
  if (head === 'unknown') return frozenRefusal(first, c.cfg.shiftKind);
  return frozen.has(head) ? frozenRefusal(head, c.cfg.shiftKind) : null;
}

const CARD_FENCE_TEXT =
  'The DevOps engineer never writes, installs or commits in a card worktree and never moves a card branch, whoever asks and whatever was approved (the runner reverts it after the shift). A builder that needs a package asks the runner with `aom devops install <npm|pnpm|yarn|bun> ...` from its own shift; tell the requester that, and report.';

/** Commands that only read: allowed in a card worktree (with their read-only flags; `find` without -delete/-exec). */
const READ_ONLY_CMDS = new Set([
  'ls',
  'cat',
  'head',
  'tail',
  'less',
  'more',
  'grep',
  'egrep',
  'fgrep',
  'rg',
  'find',
  'wc',
  'stat',
  'file',
  'du',
  'tree',
  'pwd',
  'echo',
  'printf',
  'test',
  '[',
  'diff',
  'cmp',
  'sha256sum',
  'sha1sum',
  'md5sum',
  'realpath',
  'readlink',
  'basename',
  'dirname',
  'jq',
  'true',
  'false',
  'aom',
  'which',
  'type',
  'command',
]);
/** git subcommands that only read. */
const GIT_READ_ONLY = new Set([
  'status',
  'log',
  'diff',
  'show',
  'rev-parse',
  'rev-list',
  'cat-file',
  'ls-files',
  'ls-tree',
  'merge-base',
  'describe',
  'for-each-ref',
  'show-ref',
  'blame',
  'shortlog',
  'grep',
  'reflog',
  'symbolic-ref',
  'name-rev',
]);

export const isCardBranch = (name: string): boolean => {
  const n = name.replace(/^\+/, '').replace(/^refs\/heads\//, '');
  return CARD_BRANCH_PREFIXES.some((p) => n.startsWith(p));
};

/**
 * uat-runner-fixes-3 finding 2: refuses a DevOps command that writes in a card worktree or moves a card branch. The
 * request text, a prompt or a manager's approval cannot change it (it is configuration of the runner, not of the agent).
 */
function cardFence(cmd: string, words: string[], seg: Segment, c: Ctx): GuardVerdict | null {
  const root = c.cfg.cardWorktreesRoot;
  if (!root) return null;
  const r = resolve(root);
  const inCard = (p: string | null): boolean => p !== null && (p === r || inside(p, r));
  const refuseFence = (what: string) => refuse('card_worktree', `${what}. ${CARD_FENCE_TEXT}`);
  for (const t of seg.redirects)
    if (inCard(resolveArg(t, c.cwd, c.cfg.home))) return refuseFence(`Writing ${t} (a card worktree)`);
  if (cmd === 'git') {
    const { sub, args, dir } = gitSubcommand(words, c.cwd, c.cfg.home);
    if (sub === undefined) return null;
    const flags = args.filter((a) => a.startsWith('-'));
    const positional = args.filter((a) => !a.startsWith('-'));
    const head = dir === null ? 'unknown' : (c.deps.headBranch?.(dir) ?? 'unknown');
    // T7: no exception for a conflict request any more; the runner moves the card branch after "Resolved:"
    // a card branch named anywhere (the clone too): pushed, moved, deleted or re-pointed
    if (
      sub === 'push' &&
      positional.slice(1).some((spec) => isCardBranch(spec.slice(spec.lastIndexOf(':') + 1)))
    )
      return refuseFence('Pushing a card branch');
    if (sub === 'update-ref' && args.some(isCardBranch)) return refuseFence('Moving a card branch');
    if (
      sub === 'branch' &&
      flags.some((f) => /^--(delete|force|move|copy)$/.test(f) || /^-[a-zA-Z]*[dDfmMcC][a-zA-Z]*$/.test(f)) &&
      positional.some(isCardBranch)
    )
      return refuseFence('Changing a card branch');
    if (GIT_READ_ONLY.has(sub)) return null;
    if (
      sub === 'branch' &&
      flags.every((f) =>
        /^-(a|r|v|vv|l|-list|-all|-remotes|-show-current|-contains|-merged|-no-merged)$/.test(f),
      )
    )
      return null;
    if (
      sub === 'config' &&
      flags.some((f) => f === '--get' || f === '--get-all' || f === '--list' || f === '-l')
    )
      return null;
    if (sub === 'worktree') {
      // listing and scratch worktrees OUTSIDE the card folder (the conflict brief's step 1) are fine
      if (positional[0] === 'list' || positional[0] === 'prune') return null;
      if (positional[0] === 'add' || positional[0] === 'remove') {
        const named = new Set<string>();
        for (let i = 0; i < args.length; i++)
          if (/^-(b|B)$/.test(args[i] as string)) named.add(args[++i] as string);
        const target = args.slice(1).find((a) => !a.startsWith('-') && !named.has(a));
        const abs = target === undefined ? null : resolveArg(target, dir ?? c.cwd, c.cfg.home);
        if (abs !== null && !inCard(abs)) return null;
        return refuseFence('A worktree in the card worktrees folder');
      }
    }
    if (inCard(dir) || isCardBranch(head === null || head === 'unknown' ? '' : head))
      return refuseFence(`\`git ${sub}\` in a card worktree`);
    return null;
  }
  if (READ_ONLY_CMDS.has(cmd)) {
    if (cmd === 'find' && words.some((w) => /^-(delete|exec|execdir|ok|okdir|fprint\w*|fls)$/.test(w)))
      return words.slice(1).some((w) => inCard(resolveArg(w, c.cwd, c.cfg.home))) || inCard(c.cwd)
        ? refuseFence('`find` that changes files in a card worktree')
        : null;
    return null;
  }
  if (inCard(c.cwd)) return refuseFence(`\`${cmd}\` in a card worktree`);
  for (const w of words.slice(1)) {
    const v = w.includes('=') && w.startsWith('-') ? w.slice(w.indexOf('=') + 1) : w;
    if (!v.startsWith('-') && inCard(resolveArg(v, c.cwd, c.cfg.home)))
      return refuseFence(`\`${cmd}\` on ${v} (a card worktree)`);
  }
  return null;
}

const INSTALL_SCRIPTS_TEXT =
  'Install scripts are off in DevOps sessions on this workstation (a builder may have written them). Add the script-free flag';

/** Bun subcommands that install, update or link packages (and so run lifecycle scripts unless `--ignore-scripts`). */
const BUN_INSTALLING = new Set(['install', 'i', 'add', 'a', 'update', 'upgrade', 'remove', 'rm', 'link']);
/** Yarn subcommands that install (a bare `yarn` installs too). */
const YARN_INSTALLING = new Set(['install', 'add', 'upgrade', 'up', 'upgrade-interactive', 'import', 'link']);
const COMPOSER_INSTALLING = new Set([
  'install',
  'update',
  'upgrade',
  'require',
  'create-project',
  'reinstall',
]);

/**
 * T4 (S-A, S-B): while install scripts are off, the package managers without a safe environment switch must carry the
 * script-free flag: Bun `--ignore-scripts` (and never `bun pm trust`, which runs dependency scripts on purpose), Yarn 1
 * `--ignore-scripts` or Yarn 2+ `--mode=skip-build`, Composer `--no-scripts --no-plugins`. npm and pnpm are covered by
 * the environment. Bundler and pip still run code (residual, stated in the design).
 */
function installScriptGuard(cmd: string, words: string[]): GuardVerdict | null {
  const args = words.slice(1);
  const sub = args.find((a) => !a.startsWith('-'));
  if (cmd === 'bun') {
    if (sub === 'pm' && args[args.indexOf('pm') + 1] === 'trust')
      return refuse(
        'install_scripts',
        '`bun pm trust` runs dependency install scripts, which are off in DevOps sessions on this workstation.',
      );
    if (sub && BUN_INSTALLING.has(sub) && !args.includes('--ignore-scripts'))
      return refuse('install_scripts', `${INSTALL_SCRIPTS_TEXT}: \`bun ${sub} --ignore-scripts ...\`.`);
    return null;
  }
  if (cmd === 'yarn') {
    const installing =
      sub === undefined || YARN_INSTALLING.has(sub) || (sub === 'global' && args.includes('add'));
    if (installing && !args.includes('--ignore-scripts') && !args.includes('--mode=skip-build'))
      return refuse(
        'install_scripts',
        `${INSTALL_SCRIPTS_TEXT}: \`yarn ${sub ?? 'install'} --ignore-scripts\` (Yarn 1) or \`--mode=skip-build\` (Yarn 2+).`,
      );
    return null;
  }
  if (cmd === 'composer' || cmd === 'composer.phar') {
    if (
      sub &&
      COMPOSER_INSTALLING.has(sub) &&
      !(args.includes('--no-scripts') && args.includes('--no-plugins'))
    )
      return refuse(
        'install_scripts',
        `${INSTALL_SCRIPTS_TEXT}: \`composer ${sub} --no-scripts --no-plugins\`.`,
      );
  }
  return null;
}

/** The runner CLI's verbs that only read (T2, S3): `policy` prints (`policy accept` is refused), the rest list. */
const RUNNER_CLI_READ_ONLY = new Set([
  'policy',
  'pending',
  'status',
  'version',
  'help',
  '--version',
  '--help',
  '-h',
  '-V',
]);
const RUNNER_CLIS = new Set(['guildwise-runner', 'aom-runner']);
const POLICY_FENCE_TEXT =
  "The local approval settings of this computer are the owner's alone: no agent reads, changes or approves them, whatever it is asked. Tell the requester the owner must do it on this computer.";

/**
 * T2: refuses a command that reads, writes or runs in the local authority's folder, or runs the runner CLI beyond its
 * read-only verbs (`guildwise-runner approve`, `policy accept`, `devops grant`, `approvals pair`, ...). Direct commands
 * only: a script the agent wrote is the recorded D1 leftover.
 */
function policyFence(cmd: string, words: string[], seg: Segment, c: Ctx): GuardVerdict | null {
  const root = c.cfg.policyRoot;
  if (RUNNER_CLIS.has(cmd)) {
    const args = words.slice(1);
    const verb = args[0];
    const printOnly =
      verb !== undefined && RUNNER_CLI_READ_ONLY.has(verb) && (verb !== 'policy' || args.length === 1);
    if (!printOnly)
      return refuse(
        'policy_fence',
        `\`${cmd} ${args.join(' ')}\` changes or approves local settings. ${POLICY_FENCE_TEXT}`,
      );
  }
  if (!root) return null;
  const r = resolve(root);
  const inPolicy = (p: string | null): boolean => p !== null && (p === r || inside(p, r));
  for (const t of seg.redirects)
    if (inPolicy(resolveArg(t, c.cwd, c.cfg.home)))
      return refuse('policy_fence', `Writing ${t} (the local approval settings). ${POLICY_FENCE_TEXT}`);
  if (inPolicy(resolve(c.cwd)))
    return refuse('policy_fence', `\`${cmd}\` in the local approval settings folder. ${POLICY_FENCE_TEXT}`);
  // GWP-641: `cmd < file` reads the file like an argument
  for (const w of [...words.slice(1), ...((seg as Partial<ShellSegment>).inputs ?? [])]) {
    const v = w.includes('=') ? w.slice(w.indexOf('=') + 1) : w;
    if (v && !v.startsWith('-') && inPolicy(resolveArg(v, c.cwd, c.cfg.home)))
      return refuse('policy_fence', `\`${cmd}\` on ${v} (the local approval settings). ${POLICY_FENCE_TEXT}`);
  }
  return null;
}

// ------------------------------------------------------------------- GWP-641: hidden commands, wrappers, stdin

type MaybeShellSegment = Segment & Partial<ShellSegment>;

/** A derived command text, judged in the same shell (eval, trap, a resolved command word, find actions, xargs). */
const sameShell = (c: Ctx): Ctx => ({
  ...c,
  derived: true,
  depth: (c.depth ?? 0) + 1,
  noArgsRule: undefined,
});
/** A derived command text run by a new shell (`bash -c`, text fed to a shell, `env -S`, `watch`, `script -c`, ...). */
const childShell = (c: Ctx): Ctx => ({
  ...c,
  derived: true,
  depth: (c.depth ?? 0) + 1,
  noArgsRule: undefined,
  vars: new Map(),
  varsUnknown: false,
  traps: undefined,
  dialect: undefined,
  lineWrites: undefined,
  allExport: undefined,
});

const wrapperOption = (opt: string, wrapper: string): GuardVerdict =>
  refuse(
    'wrapper_option',
    `The DevOps guard does not know the option \`${opt}\` of \`${wrapper}\`, so it cannot tell where the command it runs starts; it was not run. Write the command without that option (or without \`${wrapper}\`).`,
  );
const shellStdin = (shell: string): GuardVerdict =>
  refuse(
    'shell_stdin',
    `\`${shell}\` would run commands it reads from its input, and the DevOps guard cannot see them, so it was not run. Save the input to a file, read it, then run the file (\`${shell} <file>\`).`,
  );
const commandUnknown = (word: string): GuardVerdict =>
  refuse(
    'command_unknown',
    `The DevOps guard cannot tell which command \`${word}\` runs (a variable, a substitution or a pattern it cannot resolve on this line), so it was not run. Write the command name out, for example \`ssh host ...\` instead of \`$CMD host ...\`.`,
  );

/** GWP-671: a program that starts another program in a way the guard does not look into. */
const wrapperRefused = (wrapper: string, why: string): GuardVerdict =>
  refuse(
    'wrapper_refused',
    `\`${wrapper}\` starts another program in a way the DevOps guard does not look into (${why}), so it was not run. Run the command without \`${wrapper}\`. No approval opens this.`,
  );
/** GWP-671: a program that runs a command later or outside the shift. */
const runsLater = (program: string, why: string): GuardVerdict =>
  refuse(
    'runs_later',
    `\`${program}\` runs a command later or outside this shift (${why}), where the guard cannot check it and the shift cannot see or stop it, so it was not run. Run the command directly in this shift (for a long job: \`timeout <seconds> <command>\`). No approval opens this.`,
  );
/** GWP-671: a shell form that turns a string or another name into a command. */
const stringCommand = (what: string): GuardVerdict =>
  refuse(
    'string_command',
    `${what} turns a string or another name into a command, which the DevOps guard cannot follow, so it was not run. Write the command out by its own name. No approval opens this.`,
  );

/** GWP-683: a variable or a builtin that makes the shell run or load code the guard cannot see. */
const loadsCode = (what: string, why: string, advice: string): GuardVerdict =>
  refuse(
    'loads_code',
    `${what} ${why}, code the DevOps guard cannot judge as a command, so it was not run. ${advice} No approval opens this.`,
  );

/** GWP-683: variables that name a file every (interactive) child shell runs first. */
const SHELL_ENV_VARS =
  /^(BASH_ENV|ENV|LD_PRELOAD|LD_AUDIT|VALGRIND_OPTS|VALGRIND_LIB|PERF_CONFIG|PERF_EXEC_PATH)$/;
/** GWP-683: `${BASH_ENV:=..}`, `${ENV=..}`: an expansion that sets one of them. */
const SHELL_ENV_DEFAULT =
  /\$\{(BASH_ENV|ENV|LD_PRELOAD|LD_AUDIT|VALGRIND_OPTS|VALGRIND_LIB|PERF_CONFIG|PERF_EXEC_PATH)(\[[^\]]*\])?:?=/;
/** GWP-692: the same names at the start of a `let` expression. */
const SHELL_ENV_LET =
  /^\s*(BASH_ENV|ENV|LD_PRELOAD|LD_AUDIT|VALGRIND_OPTS|VALGRIND_LIB|PERF_CONFIG|PERF_EXEC_PATH)\b/;

/** GWP-692: what each loader or tool variable makes a later program load or run. */
const LOAD_VARS: Readonly<Record<string, string>> = {
  LD_PRELOAD: 'makes every program started after it load the library it names',
  LD_AUDIT: 'makes every program started after it load the audit library it names',
  VALGRIND_OPTS: 'gives every later valgrind options, which can start another program',
  VALGRIND_LIB: 'makes every later valgrind load its tools from the folder it names',
  PERF_CONFIG: 'makes every later perf read a configuration file, which can start another program',
  PERF_EXEC_PATH: 'makes every later perf run its helper programs from the folder it names',
};

/**
 * GWP-683: setting BASH_ENV (any non-empty value) or ENV (a path, not a plain name or empty) makes later shells run a
 * file first; `value` null: the value cannot be known. Null when the value is harmless.
 * GWP-692: LD_PRELOAD, LD_AUDIT, VALGRIND_OPTS, VALGRIND_LIB, PERF_CONFIG and PERF_EXEC_PATH (any non-empty value).
 */
function shellEnvRefusal(name: string, value: string | null): GuardVerdict | null {
  if (value === '') return null;
  const loads = LOAD_VARS[name];
  if (loads)
    return loadsCode(
      `Setting \`${name}\``,
      loads,
      `Run the command without ${name}, or pass the setting on the command line of the one program that needs it.`,
    );
  if (name === 'ENV' && value !== null && /^[A-Za-z0-9_-]+$/.test(value)) return null;
  return name === 'BASH_ENV'
    ? loadsCode(
        'Setting `BASH_ENV`',
        'makes every bash started after it run the file it names first',
        'Run the file itself (`bash <file>`) or run the command without BASH_ENV.',
      )
    : loadsCode(
        'Setting `ENV` to a path',
        'makes every interactive sh, dash or ksh started after it run that file first',
        'Run the file itself (`sh <file>`) or run the command without ENV.',
      );
}

/** GWP-683: `ENV`/`BASH_ENV` set by a form whose value is not on the line (`read`, `for`, `printf -v`, a nameref). */
const shellEnvBy = (form: string, name: string): GuardVerdict =>
  LOAD_VARS[name]
    ? loadsCode(`${form} \`${name}\``, LOAD_VARS[name] as string, `Run the command without ${name}.`)
    : loadsCode(
        `${form} \`${name}\``,
        'sets the file that later shells run first',
        'Run the file itself (`bash <file>`) instead.',
      );

/** GWP-671: variables whose value the shell runs or prompt-expands. */
const CODE_VARS = /^(PS[0-4]|PROMPT_COMMAND)$/;
/** GWP-671: the alias and command-hash tables as arrays (`BASH_ALIASES[l]=ssh`, `BASH_CMDS[ls]=/usr/bin/ssh`). */
const NAME_TABLES = /^(BASH_ALIASES|BASH_CMDS)$/;
/**
 * GWP-671: code in a prompt string: backticks, backslash escapes (`\044` is `$`), `$(`, `$((`, `$[`, a subscript, nesting
 * or a transform (`${X@P}` prompt-expands another variable) in `${..}`.
 */
const PROMPT_CODE = /[`\\]|\$[([]|\$\{[^}]*[[(`$@]/;
/**
 * GWP-671: `${PS4:=..}`, `${PS4=..}`, `${BASH_CMDS[ls]=..}`: an expansion that assigns a code variable or fills the alias
 * or command-hash table.
 */
const CODE_VAR_DEFAULT = /\$\{(PS[0-4]|PROMPT_COMMAND|BASH_ALIASES|BASH_CMDS)(\[[^\]]*\])?:?=/;

/**
 * GWP-671: an assignment (`NAME=VALUE`, `NAME[i]+=VALUE`) that fills the alias or command-hash table, or gives a prompt
 * variable code to run (or a value the guard cannot know: `dyn`).
 */
function codeAssign(w: string, dyn: boolean): GuardVerdict | null {
  const m = /^([A-Za-z_][A-Za-z0-9_]*)(\[[^\]]*\])?\+?=([\s\S]*)$/.exec(w);
  if (!m) return null;
  const name = m[1] as string;
  if (NAME_TABLES.test(name)) return stringCommand(`Setting \`${name}\``);
  // GWP-683: BASH_ENV / ENV: a file later shells run first (`BASH_ENV=<(...)`: unknown, refused)
  if (SHELL_ENV_VARS.test(name)) {
    const value = m[3] ?? '';
    return shellEnvRefusal(name, dyn || /[$`]|<\(/.test(value) ? null : value);
  }
  if (CODE_VARS.test(name) && (dyn || PROMPT_CODE.test(m[3] ?? '')))
    return stringCommand(`Setting \`${name}\` to a value with code in it`);
  return null;
}

/**
 * GWP-732: `text` holds an array subscript with a command substitution (`a[$(cmd)]`, `` a[`cmd`] ``, also deeper:
 * `a[b[$(cmd)]]`). bash evaluates a variable's value as arithmetic wherever it is used as a number and expands such a
 * subscript, which runs the command. A name right after `${`, `${!` or `${#` is skipped: as a value bash stops at its
 * `$`; as an expansion it is the element, not the text. An unterminated subscript with a command counts (fail closed).
 * GWP-750: `skipExpansionName` false for text bash never expands (a here-string without an expansion, a quoted heredoc
 * body): `read -n 2 z; read q` takes `a[$(cmd)]}` out of `${a[$(cmd)]}`, so that name counts too.
 */
function subscriptRunsCode(text: string, skipExpansionName = true): boolean {
  for (const m of text.matchAll(/[A-Za-z_]\w*\[/g)) {
    if (skipExpansionName && /\$\{[!#]?$/.test(text.slice(0, m.index))) continue;
    let depth = 1;
    for (let j = m.index + m[0].length; j < text.length && depth > 0; j++) {
      const ch = text[j];
      if (substitutionAt(text, j)) return true;
      if (ch === '[') depth++;
      else if (ch === ']') depth--;
    }
  }
  return false;
}

/**
 * GWP-735: a command substitution starts at `i` of `t`: `$(` (also `$((`), a backtick, or bash 5.3's `${ cmd; }` and
 * `${| cmd; }` (a `${` followed by a blank, a newline or `|`). A parameter expansion (`${x}`, `${#a[@]}`) is not one.
 */
const substitutionAt = (t: string, i: number): boolean =>
  t[i] === '`' || (t[i] === '$' && t[i + 1] === '(') || currentShellSubAt(t, i) !== null;

/**
 * GWP-737: bash 5.3's command substitution in the current shell opens at `i` (the `$`): `${` and a space, tab, newline
 * or `|` (`${ cmd; }`, `${| cmd; }`). Line continuations (`\` + newline) between the characters are skipped, as bash
 * removes them first. Null when no such form opens at `i`.
 */
function currentShellSubAt(t: string, i: number): CurrentShellSub | null {
  if (t[i] !== '$') return null;
  let j = i + 1;
  while (t[j] === '\\' && t[j + 1] === '\n') j += 2;
  if (t[j] !== '{') return null;
  j++;
  while (t[j] === '\\' && t[j + 1] === '\n') j += 2;
  const c = t[j];
  if (c === '|') return '${| cmd; }';
  return c === ' ' || c === '\t' || c === '\n' ? '${ cmd; }' : null;
}

/** GWP-750: the first bash 5.3 command substitution in the current shell anywhere in `t`, or null. */
function currentShellSubIn(t: string): CurrentShellSub | null {
  for (let i = t.indexOf('$'); i >= 0; i = t.indexOf('$', i + 1)) {
    const form = currentShellSubAt(t, i);
    if (form !== null) return form;
  }
  return null;
}

/** GWP-737: bash 5.3 runs the command inside `${ cmd; }` / `${| cmd; }`; the guard does not read it. */
const currentShellSubRefusal = (form: CurrentShellSub): GuardVerdict =>
  loadsCode(
    `\`${form}\` (bash 5.3 command substitution in the current shell)`,
    'runs a command the DevOps guard does not read',
    'Write it as `$(cmd)` instead.',
  );

/** GWP-735: `t` holds a command substitution anywhere (every UTF-16 index, as `substitutionAt` reads them). */
function holdsSubstitution(t: string): boolean {
  for (let i = 0; i < t.length; i++) if (substitutionAt(t, i)) return true;
  return false;
}

/**
 * GWP-735: raw arithmetic text (quotes kept) with a command substitution inside single quotes, or in a `$'…'` whose
 * decoded text holds one. bash expands raw arithmetic text as in double quotes, so single quotes do not stop it
 * (`(( '$(cmd)' ))`, `${s:'$(cmd)'}`). A live substitution is not matched: the guard judges it as a command already.
 */
function quotedSubstitution(t: string): boolean {
  let q: '"' | "'" | null = null;
  for (let i = 0; i < t.length; i++) {
    const ch = t[i] as string;
    if (q === "'") {
      if (ch === "'") q = null;
      else if (substitutionAt(t, i)) return true;
      continue;
    }
    if (ch === '\\') {
      i++;
      continue;
    }
    if (q === null && ch === '$' && t[i + 1] === "'") {
      // `$'…'`: bash decodes it first
      let j = i + 2;
      for (; j < t.length && t[j] !== "'"; j++) if (t[j] === '\\') j++;
      if (holdsSubstitution(decodeEscapes(t.slice(i + 2, j), 'ansi-c'))) return true;
      i = j;
      continue;
    }
    if (q === '"') {
      if (ch === '"') q = null;
      continue;
    }
    if (ch === '"' || ch === "'") q = ch;
  }
  return false;
}

/**
 * GWP-735: arithmetic text that makes bash run a command the guard does not see as one. `raw`: the text as written
 * (quotes kept): `(( ))`, `$(( ))`, `$[ ]`, `for (( ))`, `${ }` subscripts and offsets, the subscripts of assignments in
 * front of a command and array-literal keys; a substitution in single quotes runs there (`quotedSubstitution`). Not
 * `raw`: a quote-removed word that a builtin evaluates (`let`, `[[ -eq ]]`, a name given to `unset`, `test -v`,
 * `printf -v`, `read`, `wait -p`, `declare`); there a substitution runs inside a subscript (`a[$(cmd)]`), also one
 * that a live substitution printed.
 */
function arithRunsCode(text: string, raw: boolean): boolean {
  const t = text.replace(/\\\n/g, '');
  return raw ? quotedSubstitution(t) : subscriptRunsCode(t);
}

/** GWP-735: `how` names the construct (`` `let` ``, ``A substring offset or length in `${ }` ``). Never echoes the text. */
const arithCode = (how: string): GuardVerdict =>
  loadsCode(
    `${how} holds a command in arithmetic text (\`a[$(…)]\`, or \`$(…)\` in single quotes),`,
    'which bash runs as soon as it reads that text as a number',
    'Run the command on its own line and use its result as a plain number or name.',
  );

/** GWP-735: the shared check of arithmetic text: refused, or null. */
const arithTextRefusal = (text: string, how: string, raw: boolean): GuardVerdict | null =>
  arithRunsCode(text, raw) ? arithCode(how) : null;

/** GWP-732: the value of `NAME=V`, `NAME+=V`, `NAME[i]=V`, or null. A `NAME=(…)` literal is also read without quotes. */
function assignValue(w: string): string | null {
  const m = /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=([\s\S]*)$/.exec(w);
  if (!m) return null;
  const v = m[2] as string;
  // an array literal keeps its raw text: `(a\[\$\(id\)\])` and `('a'"[\$(id)]")` hold the same value as `a[$(id)]`
  return v.startsWith('(') ? `${v} ${v.replace(/['"\\]/g, '')}` : v;
}

/** GWP-732: a value with a command in an array subscript, written by `how` (`Setting \`x\``). Never echoes the value. */
const subscriptCode = (how: string): GuardVerdict =>
  loadsCode(
    `${how} to a value with a command in an array subscript (\`a[$(…)]\`)`,
    'runs that command whenever the shell reads the value as a number (`(( ))`, `$(( ))`, `[[ -eq ]]`, an index, `declare -i`)',
    'Run the command on its own line and use a plain number or name as the index.',
  );

/** GWP-732: an assignment word whose value holds a command in an array subscript. */
function subscriptAssign(w: string): GuardVerdict | null {
  const v = assignValue(w);
  if (v === null || !subscriptRunsCode(v)) return null;
  return subscriptCode(`Setting \`${w.slice(0, w.search(/[[+=]/))}\``);
}

/**
 * GWP-732: a here-string or heredoc body of the segment holds a command in an array subscript. `read` without `-r`
 * drops every backslash (`a[$\(id)]`, `a\[$(id)\]` are stored as `a[$(id)]`) and joins a line that ends in a
 * backslash with the next one (`a[$\<newline>(id)]` is stored as `a[$(id)]`), so the text is also read without them;
 * dropping a backslash or a backslash-newline only adds matches. A heredoc body is also judged as command lines, but a
 * line with several fields (`0 a[$\(cmd\)]` for `read n y`) passes there as data. GWP-750: text bash does not expand
 * (a here-string without an expansion, a quoted heredoc body) is read whole: `read -n 2`, `read -d '{'`, `IFS='{'` or
 * `mapfile -d '{'` cut the `${` off `${a[$(cmd)]}`.
 */
const subscriptHerestring = (seg: MaybeShellSegment): boolean =>
  [
    ...(seg.herestrings ?? []).map((h) => ({ text: h.text, literal: !h.dyn })),
    ...(seg.heredocs ?? []).map((h) => ({ text: h.body, literal: h.quoted })),
  ].some(
    ({ text, literal }) =>
      subscriptRunsCode(text, !literal) || subscriptRunsCode(text.replace(/\\\n?/g, ''), !literal),
  );

/**
 * GWP-732: a `printf` format or argument that holds a command in an array subscript once printf decodes its escapes
 * (`a[\x24(id)]`, `a[\044(id)]` in the format, `a[\0044(id)]` for `%b`).
 */
const printfSubscript = (s: string): boolean =>
  subscriptRunsCode(s) ||
  subscriptRunsCode(decodeEscapes(s, 'printf')) ||
  subscriptRunsCode(decodeEscapes(s, 'echo'));

/**
 * GWP-671: the shell forms that turn a string or another name into a command: alias definitions, `shopt -s
 * expand_aliases`, `hash -p`, code in a prompt variable (also through export/declare/local, a nameref, read or printf -v).
 * `words` start at the command word, which is `seg.words[offset]`.
 */
function stringCommandVerdict(
  words: readonly string[],
  seg: MaybeShellSegment,
  offset: number,
): GuardVerdict | null {
  const cmd = baseName(words[0] ?? '');
  const args = words.slice(1);
  if (/^(export|declare|typeset|local|readonly)$/.test(cmd)) {
    // `declare -n r=PS4`: r writes PS4 (`export -n` only un-exports)
    const nameref = cmd !== 'export' && args.some((a) => /^-[a-zA-Z]*n/.test(a));
    for (let i = 0; i < args.length; i++) {
      const a = args[i] as string;
      if (!isAssign(a)) continue;
      const r = codeAssign(a, seg.dyn?.[offset + 1 + i] === true);
      if (r) return r;
      const value = a.slice(a.indexOf('=') + 1);
      if (nameref && SHELL_ENV_VARS.test(value)) return shellEnvBy('A name reference to', value);
      if (nameref && (CODE_VARS.test(value) || NAME_TABLES.test(value) || /[$`]/.test(value)))
        return stringCommand(`A name reference to \`${value}\``);
      // GWP-732: `export x='a[$(cmd)]'`: the command runs when x is later read as a number
      const sub = subscriptAssign(a);
      if (sub) return sub;
    }
  }
  // `for PS4 in '$(ssh h)'; do ...`: the loop variable is assigned each value
  if ((cmd === 'for' || cmd === 'select') && args[0] !== undefined) {
    if (SHELL_ENV_VARS.test(args[0])) return shellEnvBy(`A \`${cmd}\` loop over`, args[0]);
    if (CODE_VARS.test(args[0]) || NAME_TABLES.test(args[0]))
      return stringCommand(`A \`${cmd}\` loop over \`${args[0]}\``);
    // GWP-732: `for v in 'a[$(cmd)]'`: each value is assigned to the loop variable
    const at = args.indexOf('in');
    if (at >= 0 && args.slice(at + 1).some((a) => subscriptRunsCode(a)))
      return subscriptCode(`A \`${cmd}\` loop setting \`${args[0]}\``);
  }
  // GWP-683: `getopts OPTS BASH_ENV`, `let BASH_ENV=...` (only for these two names)
  if (cmd === 'getopts') {
    const target = args.find((a) => SHELL_ENV_VARS.test(a));
    if (target) return shellEnvBy('`getopts` into', target);
  }
  if (cmd === 'let') {
    const target = args.find((a) => SHELL_ENV_LET.test(a));
    if (target) return shellEnvBy('`let` on', SHELL_ENV_LET.exec(target)?.[1] as string);
  }
  // GWP-683: `enable -f LIB NAME` loads a builtin from a shared library
  if (cmd === 'enable') {
    for (const a of args) {
      if (a === '--' || !a.startsWith('-')) break;
      if (/^-[a-zA-Z]*f/.test(a))
        return loadsCode(
          '`enable -f`',
          'loads a shell builtin from a shared library',
          'Run the program the library belongs to instead.',
        );
    }
  }
  if (cmd === 'alias') {
    if (args.some((a) => a.includes('='))) return stringCommand('An alias definition');
  }
  if (cmd === 'shopt') {
    const set = args.some((a) => /^-[a-zA-Z]*s/.test(a));
    if (set && args.includes('expand_aliases')) return stringCommand('`shopt -s expand_aliases`');
  }
  if (cmd === 'hash') {
    if (args.some((a) => /^-[a-zA-Z]*p/.test(a)))
      return stringCommand('`hash -p` (it makes a name run another program)');
  }
  if (cmd === 'read' || cmd === 'mapfile' || cmd === 'readarray') {
    const env = args.find((a) => SHELL_ENV_VARS.test(a));
    if (env) return shellEnvBy(`\`${cmd}\` into`, env);
    const target = args.find((a) => CODE_VARS.test(a) || NAME_TABLES.test(a));
    if (target) return stringCommand(`\`${cmd}\` into \`${target}\``);
    // GWP-732: `read x <<< 'a[$(cmd)]'`: the text becomes the value of x
    if (subscriptHerestring(seg))
      return subscriptCode(`\`${cmd}\` setting a variable from a here-string or heredoc`);
  }
  if (cmd === 'printf') {
    for (let i = 0; i < args.length; i++) {
      const a = args[i] as string;
      const name = a === '-v' ? args[i + 1] : a.startsWith('-v') ? a.slice(2) : undefined;
      if (name !== undefined && SHELL_ENV_VARS.test(name.replace(/\[.*$/, '')))
        return shellEnvBy('`printf -v` into', name);
      if (name !== undefined && (CODE_VARS.test(name) || NAME_TABLES.test(name.replace(/\[.*$/, ''))))
        return stringCommand(`\`printf -v ${name}\``);
      // GWP-732: `printf -v x '%s' 'a[$(cmd)]'`: the format and its arguments become the value of x
      if (name !== undefined && args.slice(a === '-v' ? i + 2 : i + 1).some(printfSubscript))
        return subscriptCode('`printf -v` setting a variable');
      if (!a.startsWith('-')) break;
    }
  }
  return null;
}

/** `DOCKER_HOST=tcp://remote` (a prefix assignment or an `env` one) points Docker or Kubernetes elsewhere. */
/**
 * GWP-759: how an assignment's value is written: `raw` is the word as written (`G="ssh -i $K"`), `values` the values the
 * names in it may have (the current ones when absent).
 */
interface WrittenValue {
  dyn: boolean;
  raw: string | null;
  values?: Pick<Ctx, 'vars' | 'varsUnknown'>;
}

function assignRefusal(
  w: string,
  c: Ctx,
  seg: Segment,
  dyn = false,
  beforeGit = false,
  written?: WrittenValue,
): GuardVerdict | null {
  // GWP-671: code in a prompt variable, or a name in the alias/command-hash tables
  const code = codeAssign(w, dyn);
  if (code) return code;
  // GWP-732: `x='a[$(cmd)]'`: the command runs when x is later read as a number
  const sub = subscriptAssign(w);
  if (sub) return sub;
  // GWP-692: `PAGER='ssh h' git log`: a value a program runs as a command
  const runs = commandVarRefusal(w, c, dyn, written);
  if (runs) return runs;
  // GWP-692: `GIT_CONFIG_COUNT=0`: the session's git settings replaced or taken away (any value; before git itself
  // a value is refused by the git rules, which read the prefix words)
  const emptied = gitSessionEmptied(w);
  if (emptied && !(beforeGit && !w.endsWith('='))) return emptied;
  const m = /^(DOCKER_HOST|DOCKER_CONTEXT|KUBECONFIG)\+?=(.*)$/.exec(w);
  if (
    m &&
    !(m[1] === 'DOCKER_HOST' && m[2]?.startsWith('unix://')) &&
    m[2] !== '' &&
    !/^(default|desktop-linux)$/.test(m[2] ?? '')
  )
    return offWorkstation(c, seg, `Pointing ${m[1]} elsewhere`);
  return null;
}

/** The possible values of a variable on this line; `null` stands for a value the guard cannot know. */
function lookupVar(name: string, c: Pick<Ctx, 'vars' | 'varsUnknown'>): Array<string | null> {
  if (c.varsUnknown) return [null];
  const set = c.vars?.get(name);
  return set ? [...set] : [null];
}

const MAX_CANDIDATES = 16;

/**
 * GWP-641: what a command word that holds a variable, a substitution or a pattern can be. `cands`: the words it expands
 * to for each value the guard knows; `unknown`: it may also be something the guard cannot tell.
 */
export function resolveCommandWord(
  raw: string,
  glob: boolean,
  c: Pick<Ctx, 'vars' | 'varsUnknown'>,
): { cands: string[][]; unknown: boolean } {
  if (glob) return { cands: [], unknown: true };
  let alts: Array<string | null> = [''];
  let split = false;
  const add = (vals: Array<string | null>) => {
    const next: Array<string | null> = [];
    for (const a of alts) for (const v of vals) next.push(a === null || v === null ? null : a + v);
    alts = next.length > MAX_CANDIDATES * 4 ? [null] : next;
  };
  let q: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i] as string;
    if (q === "'") {
      if (ch === "'") q = null;
      else add([ch]);
      continue;
    }
    if (ch === '"') {
      q = q === '"' ? null : '"';
      continue;
    }
    if (ch === "'") {
      q = "'";
      continue;
    }
    if (ch === '\\' && i + 1 < raw.length) {
      add([raw[i + 1] as string]);
      i++;
      continue;
    }
    if (ch === '`') return { cands: [], unknown: true };
    if (ch === '$') {
      if (q === null) split = true;
      const rest = raw.slice(i + 1);
      const simple = /^[A-Za-z_]\w*/.exec(rest);
      if (simple) {
        add(lookupVar(simple[0], c));
        i += simple[0].length;
        continue;
      }
      const braced = /^\{([A-Za-z_]\w*)(?:(:?)([-=+])([^}$`"'\\]*))?\}/.exec(rest);
      if (braced) {
        const colon = braced[2] === ':';
        const op = braced[3];
        const w = braced[4] ?? '';
        const out: Array<string | null> = [];
        for (const v of lookupVar(braced[1] as string, c)) {
          if (!op) out.push(v);
          else if (op === '+') out.push(...(v === null ? [null, w, ''] : [colon && v === '' ? '' : w]));
          else out.push(...(v === null ? [null, w] : [colon && v === '' ? w : v]));
        }
        add(out);
        i += braced[0].length;
        continue;
      }
      return { cands: [], unknown: true };
    }
    add([ch]);
  }
  const known = [...new Set(alts.filter((a): a is string => a !== null))];
  const unknown = alts.some((a) => a === null) || known.length > MAX_CANDIDATES;
  const cands = known
    .slice(0, MAX_CANDIDATES)
    .map((a) => (split ? a.split(/\s+/).filter((x) => x !== '') : [a]))
    .filter((ws) => ws.length > 0);
  return { cands, unknown };
}

/** `$D/node_modules/.bin/pnpm`: only the folder is not known, the last part of the path is written out. */
const onlyFolderUnknown = (raw: string): boolean => {
  const slash = raw.lastIndexOf('/');
  return slash >= 0 && /^[\w.+@%-]+$/.test(raw.slice(slash + 1));
};

/**
 * GWP-641: variables set on the line (`X=ssh; $X h`): what the command word of a later segment may expand to.
 * GWP-759: returns true when no value is known after this segment: a declaration that may be a name reference through a
 * run-time option word (`F=n; declare -$F r=X; r=rm; $X`) or behind `command`/`builtin`. The caller sets `varsUnknown`
 * after the segment is judged, so the declaration itself still reads its option word with the known values.
 */
function trackVars(seg: MaybeShellSegment, here: Ctx, compound: boolean): boolean {
  const vars = here.vars as Map<string, Set<string | null>>;
  const words = seg.words;
  let start = 0;
  while (start < words.length && isAssign(words[start] as string)) start++;
  if (/^(command|builtin)$/.test(words[start] ?? ''))
    for (start++; start < words.length && /^(command|builtin|--|-p)$/.test(words[start] as string); ) start++;
  const unknownAfter =
    DECLARERS.test(baseName(words[start] ?? '')) && declOptions(words.slice(start), seg, start, here).nameref;
  const decl = /^(export|local|declare|readonly|typeset)$/.test(words[0] ?? '') ? 1 : 0;
  const rest = words.slice(decl);
  const mark = (name: string) => {
    const s = vars.get(name) ?? new Set<string | null>([null]);
    s.add(null);
    vars.set(name, s);
  };
  if (decl && rest.some((w) => /^-[a-zA-Z]*n/.test(w))) here.varsUnknown = true;
  // GWP-749: `exec {fd}>file` sets fd to a number known only when the line runs
  for (const fd of seg.fdVars ?? []) mark(fd.replace(/\[[\s\S]*$/, ''));
  const onlyAssigns =
    rest.length > 0 &&
    rest.every((w) => isAssign(w) || (decl === 1 && /^-[xrg]+$/.test(w))) &&
    rest.some((w) => isAssign(w));
  if (onlyAssigns) {
    const conditional = seg.opBefore === '&&' || seg.opBefore === '||' || compound;
    rest.forEach((w, j) => {
      if (!isAssign(w)) return;
      const eq = w.indexOf('=');
      const lhs = w.slice(0, eq);
      const name = lhs.replace(/(\[.*\])?\+?$/, '');
      const literal = !(seg.dyn?.[j + decl] ?? /[$`]/.test(w)) && lhs === name;
      const value = literal ? w.slice(eq + 1) : null;
      if (conditional) {
        const s = vars.get(name) ?? new Set<string | null>([null]);
        s.add(value);
        vars.set(name, s);
      } else vars.set(name, new Set([value]));
    });
    return unknownAfter;
  }
  // any other writer of a name (`read X`, `for X in`, `printf -v X`, `let X=..`, `${X:=..}`): its value is not known
  let k = 0;
  while (k < words.length && isAssign(words[k] as string)) k++;
  for (const w of words.slice(k + 1)) {
    if (/^[A-Za-z_]\w*$/.test(w) && vars.has(w)) mark(w);
    const m = /^([A-Za-z_]\w*)(\[[^\]]*\])?\+?=/.exec(w);
    if (m) mark(m[1] as string);
  }
  for (const r of seg.rawWords ?? [])
    for (const m of r.matchAll(/\$\{([A-Za-z_]\w*):?=/g)) mark(m[1] as string);
  return unknownAfter;
}

/** What a literal `echo` or `printf` writes (several readings when the shell may decode escapes), or null. */
export function stdinText(seg: MaybeShellSegment): string[] | null {
  const w = seg.words;
  const cmd = baseName(w[0] ?? '');
  if (cmd !== 'echo' && cmd !== 'printf') return null;
  if ((seg.dyn ?? []).some(Boolean) || (seg.glob ?? []).some(Boolean) || (seg.subs ?? []).length > 0)
    return null;
  if (seg.redirects.length > 0) return null;
  if (cmd === 'echo') {
    let i = 1;
    let e = false;
    while (i < w.length && /^-[neE]+$/.test(w[i] as string)) {
      for (const ch of (w[i] as string).slice(1)) if (ch === 'e') e = true;
      i++;
    }
    const text = w.slice(i).join(' ');
    if (e) return [decodeEscapes(text, 'echo')];
    return text.includes('\\') ? [text, decodeEscapes(text, 'echo')] : [text];
  }
  let i = 1;
  if (w[i] === '--') i++;
  if (w[i] === '-v') return [];
  const fmt = w[i];
  if (fmt === undefined) return [];
  const args = w.slice(i + 1);
  const parts = fmt.split(/(%%|%s|%b)/);
  if (parts.some((p, j) => j % 2 === 0 && p.includes('%'))) return null;
  const convs = parts.filter((p, j) => j % 2 === 1 && p !== '%%').length;
  let out = '';
  let ai = 0;
  do {
    parts.forEach((p, j) => {
      if (j % 2 === 0) out += decodeEscapes(p, 'printf');
      else if (p === '%%') out += '%';
      else if (p === '%s') out += args[ai++] ?? '';
      else out += decodeEscapes(args[ai++] ?? '', 'printf');
    });
  } while (convs > 0 && ai < args.length);
  return [out];
}

/** GWP-641: a shell that reads its commands from stdin: judge what feeds it, or refuse when the guard cannot see it. */
function stdinRule(shell: string, seg: MaybeShellSegment, c: Ctx): GuardVerdict {
  if ((seg.inputs ?? []).some((x) => x !== '/dev/null')) return shellStdin(shell);
  const judgeTexts = (texts: string[]): GuardVerdict => {
    for (const t of texts) {
      const v = judgeLine(t, childShell(c));
      if (v.decision === 'refused') return v;
    }
    return ok();
  };
  const here = seg.herestrings ?? [];
  if (here.length > 0)
    return here.some((h) => h.dyn) ? shellStdin(shell) : judgeTexts(here.map((h) => h.text));
  // heredoc bodies are judged as command lines where the line is read (judgeLine)
  if ((seg.heredocs ?? []).length > 0) return ok();
  if (typeof seg.pipeFrom === 'number') {
    const src = c.segments?.[seg.pipeFrom];
    const texts = src ? stdinText(src) : null;
    return texts ? judgeTexts(texts) : shellStdin(shell);
  }
  if (seg.pipeFrom == null && (seg.inputs ?? []).length > 0) return ok();
  return shellStdin(shell);
}

/** A process substitution `<(...)` given to a shell as its file: what its literal echo/printf writes is judged. */
function fedByProcess(shell: string, raw: string, c: Ctx): GuardVerdict {
  const segs = splitSegments(raw.slice(2, -1));
  const texts = segs.length === 1 ? stdinText(segs[0] as ShellSegment) : null;
  if (!texts) return shellStdin(shell);
  for (const t of texts) {
    const v = judgeLine(t, childShell(c));
    if (v.decision === 'refused') return v;
  }
  return ok();
}

const SHELL_FLAGS = 'abefhkmnptuvxBCEHPTilrsc';
const SHELL_LONG = new Set([
  '--login',
  '--noprofile',
  '--norc',
  '--posix',
  '--restricted',
  '--verbose',
  '--version',
  '--help',
  '--debugger',
  '--noediting',
  '--pretty-print',
]);
const SHELL_LONG_VALUES = new Set(['--rcfile', '--init-file']);
const STDIN_PATH = /^(\/dev\/stdin|\/dev\/fd\/\d+|\/proc\/self\/fd\/\d+)$/;

/** GWP-641: a shell, judged by where its commands come from: a `-c` string, a script file, or its input. */
/** GWP-759: a shell's options as bash reads them (`-o errexit`, `-O x`, `--rcfile f`, `-ec`, `--`). */
interface ShellOptions {
  /** An option the guard does not know (refused by `shellVerdict`). */
  bad?: string;
  cFlag: boolean;
  sFlag: boolean;
  info: boolean;
  /** The index of the first word after the options; with `-c` it is the script. */
  operand: number;
}

/** GWP-759: read the options of a shell command; `words[0]` is the shell. */
function shellOptions(words: readonly string[]): ShellOptions {
  let cFlag = false;
  let sFlag = false;
  let info = false;
  let i = 1;
  for (; i < words.length; i++) {
    const w = words[i] as string;
    if (w === '--' || w === '-') {
      i++;
      break;
    }
    if (w.startsWith('--')) {
      const name = w.includes('=') ? w.slice(0, w.indexOf('=')) : w;
      if (SHELL_LONG_VALUES.has(name)) {
        if (!w.includes('=')) i++;
        continue;
      }
      if (!SHELL_LONG.has(name)) return { bad: name, cFlag, sFlag, info, operand: i };
      if (name === '--version' || name === '--help') info = true;
      continue;
    }
    if (/^[-+]./.test(w)) {
      let values = 0;
      for (const ch of w.slice(1)) {
        if (ch === 'o' || ch === 'O') values++;
        else if (!SHELL_FLAGS.includes(ch)) return { bad: `${w[0]}${ch}`, cFlag, sFlag, info, operand: i };
        else if (ch === 'c' && w[0] === '-') cFlag = true;
        else if (ch === 's' && w[0] === '-') sFlag = true;
      }
      i += values;
      continue;
    }
    break;
  }
  return { cFlag, sFlag, info, operand: i };
}

function shellVerdict(seg: MaybeShellSegment, k: number, c: Ctx): GuardVerdict {
  const words = seg.words.slice(k);
  const shell = baseName(words[0] as string);
  const o = shellOptions(words);
  if (o.bad !== undefined) return wrapperOption(o.bad, shell);
  const { cFlag, sFlag, info } = o;
  const i = o.operand;
  // `bash -c -- 'cmd'`: the command string is the first operand after all options
  // GWP-726: bash, zsh and ksh read a bare `(( ))` as arithmetic; every other shell keeps the command reading
  if (cFlag)
    return i < words.length
      ? judgeLine(words[i] as string, { ...childShell(c), dialect: dialectOf(shell) })
      : ok();
  if (info) return ok();
  if (i < words.length && !sFlag) {
    const op = words[i] as string;
    const raw = seg.rawWords?.[k + i] ?? op;
    if (STDIN_PATH.test(op)) return stdinRule(shell, seg, c);
    if (raw.startsWith('<(') && raw.endsWith(')')) return fedByProcess(shell, raw, c);
    // a script file: what it does is out of the guard's scope (the sandbox is the boundary)
    return ok();
  }
  return stdinRule(shell, seg, c);
}

interface WrapperSpec {
  /** Short options without a value (clusters allowed: `-0r`). */
  flags?: string;
  /** Short options with a value (`-n 5`, `-n5`). */
  values?: string;
  /** Short options whose value is only ever attached (`xargs -i`, `-l5`). */
  attached?: string;
  longFlags?: string[];
  longValues?: string[];
  /** Long options with an optional, attached-only value (`--name` or `--name=value`). */
  longOptional?: string[];
  /** `nice -10`. */
  numeric?: boolean;
  /** One operand before the command (`timeout DURATION`, `flock FILE`). */
  operand?: (w: string) => boolean;
  /** `env NAME=VALUE` (each goes through the DOCKER_HOST/KUBECONFIG check). */
  assignments?: boolean;
  /** Options whose value is a command line (`env -S`, `flock -c`, `script -c`). */
  commandString?: string[];
  /** Options that set the folder the command runs in (`env -C`). */
  chdir?: string[];
  /** Options after which nothing runs (`ionice -p`, `--help`). */
  noCommand?: string[];
  /** GWP-671: getopt `+`: option parsing ends at the operand; the next word is the command (`chrt -f 10 CMD`, `taskset MASK CMD`). */
  stopAtOperand?: boolean;
  /** GWP-671: with no command the program starts `$SHELL`, which reads its input (`unshare -r`): judged like a shell's stdin. */
  shellWhenEmpty?: boolean;
  /** GWP-671: options whose value is NAME=VALUE for the command's environment (`strace -E`): each is judged like `env NAME=VALUE`. */
  envValues?: string[];
  /** GWP-671: options whose value, when it starts with `|` or `!`, is a second command line (`strace -o '|cmd'`): refused. */
  pipeOutput?: string[];
  /** GWP-671: the program is never unwrapped: refused with this rule unless only `noCommand` options are given. */
  refuse?: { rule: 'wrapper_refused' | 'runs_later'; why: string };
  /** GWP-683: options that run the command where the guard does not reach (`flatpak-spawn --host`): refused with the reason. */
  refuseOptions?: Readonly<Record<string, string>>;
}

const DURATION = /^\d+(\.\d+)?[smhd]?$/;
const HELP = ['--help', '--version'];

/**
 * GWP-641: the options of each wrapper (GNU coreutils, util-linux, procps-ng, findutils and GNU parallel), so the guard
 * knows where the command it runs starts. An option that is not listed is refused (`wrapper_option`).
 * GWP-671: also util-linux `unshare`, `prlimit`, `taskset` and `chrt`, strace, ltrace, xvfb-run and OpenSSH's
 * `ssh-agent`. Programs whose grammar cannot be read with certainty or that run a command later carry `refuse`: nsenter,
 * bwrap, firejail, proxychains, torsocks (`wrapper_refused`), systemd-run, at and batch (`runs_later`).
 */
export const WRAPPER_SPECS: Readonly<Record<string, WrapperSpec>> = {
  env: {
    flags: 'i0v',
    values: 'uCS',
    longFlags: ['--ignore-environment', '--null', '--debug', '--list-signal-handling', ...HELP],
    longValues: ['--unset', '--chdir', '--split-string'],
    longOptional: ['--default-signal', '--ignore-signal', '--block-signal'],
    assignments: true,
    commandString: ['-S', '--split-string'],
    chdir: ['-C', '--chdir'],
    noCommand: HELP,
  },
  nohup: { longFlags: HELP, noCommand: HELP },
  time: {
    flags: 'pvaqV',
    values: 'fo',
    longFlags: ['--portability', '--verbose', '--append', '--quiet', ...HELP],
    longValues: ['--format', '--output'],
    noCommand: [...HELP, '-V'],
  },
  command: { flags: 'pvV' },
  builtin: {},
  exec: { flags: 'cl', values: 'a' },
  nice: { values: 'n', longValues: ['--adjustment'], longFlags: HELP, numeric: true, noCommand: HELP },
  ionice: {
    flags: 't',
    values: 'cnpPu',
    longFlags: ['--ignore', ...HELP],
    longValues: ['--class', '--classdata', '--pid', '--pgid', '--uid'],
    noCommand: ['-p', '-P', '-u', '--pid', '--pgid', '--uid', ...HELP],
  },
  timeout: {
    flags: 'v',
    values: 'sk',
    longFlags: ['--preserve-status', '--foreground', '--verbose', ...HELP],
    longValues: ['--signal', '--kill-after'],
    operand: (w) => DURATION.test(w),
    noCommand: HELP,
  },
  stdbuf: { values: 'ioe', longValues: ['--input', '--output', '--error'], longFlags: HELP, noCommand: HELP },
  setsid: { flags: 'cfw', longFlags: ['--ctty', '--fork', '--wait', ...HELP], noCommand: HELP },
  xargs: {
    flags: '0rtpxo',
    values: 'adEILnPs',
    attached: 'ile',
    longFlags: [
      '--null',
      '--no-run-if-empty',
      '--verbose',
      '--interactive',
      '--exit',
      '--open-tty',
      '--show-limits',
      ...HELP,
    ],
    longValues: [
      '--arg-file',
      '--delimiter',
      '--max-args',
      '--max-procs',
      '--max-chars',
      '--process-slot-var',
    ],
    longOptional: ['--max-lines', '--replace', '--eof'],
    noCommand: HELP,
  },
  chronic: { flags: 'ev' },
  unbuffer: { flags: 'p' },
  watch: {
    flags: 'bcCdegtxwpr',
    values: 'nqs',
    longFlags: [
      '--beep',
      '--color',
      '--no-color',
      '--errexit',
      '--chgexit',
      '--exec',
      '--no-title',
      '--no-wrap',
      '--precise',
      '--no-rerun',
      ...HELP,
    ],
    longValues: ['--interval', '--equexit', '--shotsdir'],
    longOptional: ['--differences'],
    noCommand: HELP,
  },
  parallel: {
    flags: 'kqu0vt',
    values: 'jPNnLdaICS',
    longFlags: [
      '--keep-order',
      '--quote',
      '--ungroup',
      '--line-buffer',
      '--lb',
      '--null',
      '--bar',
      '--progress',
      '--eta',
      '--dry-run',
      '--will-cite',
      '--group',
      ...HELP,
    ],
    longValues: [
      '--jobs',
      '--max-procs',
      '--max-args',
      '--max-lines',
      '--delimiter',
      '--arg-file',
      '--colsep',
      '--joblog',
      '--results',
      '--timeout',
      '--delay',
      '--retries',
      '--tmpdir',
      '--halt',
      '--tag-string',
      '--sshlogin',
      '--slf',
      '--sshloginfile',
    ],
    noCommand: HELP,
  },
  flock: {
    flags: 'sxeunoF',
    values: 'wEc',
    longFlags: [
      '--shared',
      '--exclusive',
      '--unlock',
      '--nonblock',
      '--nb',
      '--close',
      '--no-fork',
      '--verbose',
      ...HELP,
    ],
    longValues: ['--wait', '--timeout', '--conflict-exit-code', '--command'],
    operand: () => true,
    commandString: ['-c', '--command'],
    noCommand: HELP,
  },
  script: {
    flags: 'aefq',
    values: 'cEBIOTmo',
    attached: 't',
    longFlags: ['--append', '--return', '--flush', '--quiet', ...HELP],
    longValues: [
      '--command',
      '--echo',
      '--log-io',
      '--log-in',
      '--log-out',
      '--log-timing',
      '--logging-format',
      '--output-limit',
    ],
    longOptional: ['--timing'],
    commandString: ['-c', '--command'],
    noCommand: HELP,
  },
  busybox: {},
  toybox: {},
  strace: {
    flags: 'cCdDfFhikqrtTvVwxyzZ',
    values: 'abeEIoOpPsSuUX',
    longFlags: [
      '--summary-only',
      '--summary',
      '--summary-wall-clock',
      '--follow-forks',
      '--output-separately',
      '--seccomp-bpf',
      '--syscall-times',
      '--quiet',
      '--no-abbrev',
      '--stack-traces',
      ...HELP,
    ],
    longValues: [
      '--trace',
      '--trace-path',
      '--signal',
      '--status',
      '--abbrev',
      '--verbose',
      '--raw',
      '--read',
      '--write',
      '--fault',
      '--inject',
      '--output',
      '--attach',
      '--env',
      '--user',
      '--string-limit',
      '--columns',
      '--summary-sort-by',
      '--interruptible',
      '--detach-on',
    ],
    longOptional: [
      '--daemonize',
      '--decode-fds',
      '--decode-pids',
      '--absolute-timestamps',
      '--timestamps',
      '--relative-timestamps',
    ],
    envValues: ['-E', '--env'],
    pipeOutput: ['-o', '--output'],
    noCommand: [...HELP, '-h', '-V'],
  },
  ltrace: {
    flags: 'bcCfhiLrStTV',
    values: 'aAeFlnopsuwxD',
    longFlags: ['--demangle', '--no-signals', ...HELP],
    longValues: ['--align', '--config', '--indent', '--library', '--output', '--where'],
    noCommand: [...HELP, '-h', '-V'],
  },
  taskset: {
    flags: 'apchV',
    longFlags: ['--all-tasks', '--pid', '--cpu-list', ...HELP],
    // the mask is always the first operand
    operand: () => true,
    stopAtOperand: true,
    noCommand: [...HELP, '-h', '-V'],
  },
  chrt: {
    flags: 'bdfiorRampvhV',
    values: 'TPD',
    longFlags: [
      '--batch',
      '--deadline',
      '--fifo',
      '--idle',
      '--other',
      '--rr',
      '--reset-on-fork',
      '--all-tasks',
      '--max',
      '--pid',
      '--verbose',
      ...HELP,
    ],
    longValues: ['--sched-runtime', '--sched-period', '--sched-deadline'],
    // a non-number is the command, whether or not this chrt needs a priority
    operand: (w) => /^\d+$/.test(w),
    stopAtOperand: true,
    noCommand: [...HELP, '-h', '-V'],
  },
  prlimit: {
    flags: 'hV',
    values: 'po',
    // `-n1024`: an optional value, attached only
    attached: 'cdefilmnqrstuvxy',
    longFlags: ['--noheadings', '--raw', '--verbose', ...HELP],
    longValues: ['--pid', '--output'],
    longOptional: [
      '--core',
      '--data',
      '--nice',
      '--fsize',
      '--sigpending',
      '--memlock',
      '--rss',
      '--nofile',
      '--msgqueue',
      '--rtprio',
      '--stack',
      '--cpu',
      '--nproc',
      '--as',
      '--locks',
      '--rttime',
    ],
    noCommand: [...HELP, '-h', '-V'],
  },
  unshare: {
    // short namespace options are plain flags; -R/--root, -l/--load-interp and --mount-binfmt are left out (refused)
    flags: 'muinpUCTrcfhV',
    values: 'wSG',
    longFlags: ['--map-root-user', '--map-current-user', '--map-auto', '--fork', '--keep-caps', ...HELP],
    longValues: [
      '--wd',
      '--setuid',
      '--setgid',
      '--propagation',
      '--map-user',
      '--map-group',
      '--map-users',
      '--map-groups',
      '--owner',
      '--setgroups',
      '--monotonic',
      '--boottime',
    ],
    longOptional: [
      '--mount',
      '--uts',
      '--ipc',
      '--net',
      '--pid',
      '--user',
      '--cgroup',
      '--time',
      '--mount-proc',
      '--kill-child',
    ],
    chdir: ['-w', '--wd'],
    shellWhenEmpty: true,
    noCommand: [...HELP, '-h', '-V'],
  },
  'xvfb-run': {
    flags: 'adhl',
    values: 'efnpsw',
    longFlags: ['--auto-servernum', '--auto-display', '--listen-tcp', ...HELP],
    longValues: [
      '--error-file',
      '--auth-file',
      '--server-num',
      '--xauth-protocol',
      '--server-args',
      '--wait',
    ],
    noCommand: [...HELP, '-h'],
  },
  'ssh-agent': { flags: 'cDdksTUu', values: 'aEOPt' },
  nsenter: {
    flags: 'hV',
    longFlags: HELP,
    noCommand: [...HELP, '-h', '-V'],
    refuse: {
      rule: 'wrapper_refused',
      why: "it enters another process's namespaces, where paths and users are not the ones the guard checks",
    },
  },
  bwrap: {
    longFlags: HELP,
    noCommand: HELP,
    refuse: {
      rule: 'wrapper_refused',
      why: 'a sandbox launcher whose options the guard cannot read with certainty',
    },
  },
  firejail: {
    longFlags: HELP,
    noCommand: HELP,
    refuse: {
      rule: 'wrapper_refused',
      why: 'a sandbox launcher whose options the guard cannot read with certainty',
    },
  },
  proxychains: {
    refuse: { rule: 'wrapper_refused', why: "it routes the command's network through a proxy" },
  },
  proxychains4: {
    refuse: { rule: 'wrapper_refused', why: "it routes the command's network through a proxy" },
  },
  torsocks: {
    longFlags: HELP,
    noCommand: HELP,
    refuse: { rule: 'wrapper_refused', why: "it routes the command's network through Tor" },
  },
  'systemd-run': {
    longFlags: HELP,
    noCommand: HELP,
    refuse: { rule: 'runs_later', why: 'it starts a service outside this shift' },
  },
  // `at -V` prints the version and still reads a job: only listing, removing and printing jobs pass
  at: {
    flags: 'VmMlvrdcb',
    values: 'qfut',
    noCommand: ['-l', '-r', '-d', '-c'],
    refuse: { rule: 'runs_later', why: 'it runs commands at a later time' },
  },
  batch: { refuse: { rule: 'runs_later', why: 'it runs commands later, when the load allows' } },
  // GWP-683: sg, newgrp, valgrind, perf, start-stop-daemon and gdb have a grammar of their own (see `launcherStep`)
  sg: {},
  newgrp: {},
  valgrind: {},
  perf: {},
  'start-stop-daemon': {},
  gdb: {},
  lldb: {},
  // --config-file (service files can start programs) and --dbus-daemon (runs that binary) are left out: refused
  'dbus-run-session': { longFlags: HELP, noCommand: HELP },
  daemonize: { flags: 'av', values: 'ceElopu', chdir: ['-c'], envValues: ['-E'] },
  // --app-path, --usr-path (changes which binary a name runs), --sandbox-expose* and --sandbox-flag are left out: refused
  'flatpak-spawn': {
    flags: 'vh',
    longFlags: [
      '--clear-env',
      '--latest-version',
      '--no-network',
      '--watch-bus',
      '--expose-pids',
      '--share-pids',
      '--sandbox',
      '--verbose',
      '--host',
      ...HELP,
    ],
    longValues: ['--forward-fd', '--env', '--unset-env', '--directory'],
    envValues: ['--env'],
    chdir: ['--directory'],
    noCommand: [...HELP, '-h'],
    refuseOptions: {
      '--host':
        "it runs the command on the host, outside this session's box, where neither the guard nor the sandbox reaches",
    },
  },
};

interface WrapperParse {
  next: number;
  seen: Set<string>;
  values: Array<{ opt: string; val: string | undefined }>;
  assigns: string[];
  /** GWP-671: the word index of each entry of `assigns`. */
  assignAt: number[];
  operand?: string;
  noCommand: boolean;
}

/** Reads a wrapper's options getopt-style from `words[k + 1]`: where its command starts, or the option it does not know. */
function parseWrapper(
  wrapper: string,
  spec: WrapperSpec,
  words: readonly string[],
  k: number,
): WrapperParse | { bad: string } {
  const out: WrapperParse = {
    next: k + 1,
    seen: new Set(),
    values: [],
    assigns: [],
    assignAt: [],
    noCommand: false,
  };
  let i = k + 1;
  while (i < words.length) {
    const w = words[i] as string;
    if (w === '--') {
      i++;
      break;
    }
    if (spec.assignments && isAssign(w)) {
      out.assigns.push(w);
      out.assignAt.push(i);
      i++;
      continue;
    }
    if (w === '-' && wrapper === 'env') {
      i++;
      continue;
    }
    if (w.startsWith('--') && w.length > 2) {
      const eq = w.indexOf('=');
      const name = eq < 0 ? w : w.slice(0, eq);
      out.seen.add(name);
      if (spec.noCommand?.includes(name)) out.noCommand = true;
      if ((spec.longFlags?.includes(name) && eq < 0) || spec.longOptional?.includes(name)) {
        i++;
        continue;
      }
      if (spec.longValues?.includes(name)) {
        out.values.push({ opt: name, val: eq < 0 ? words[i + 1] : w.slice(eq + 1) });
        i += eq < 0 ? 2 : 1;
        continue;
      }
      return { bad: name };
    }
    if (w.startsWith('-') && w.length > 1) {
      if (spec.numeric && /^-\d+$/.test(w)) {
        i++;
        continue;
      }
      let used = 1;
      for (let j = 1; j < w.length; j++) {
        const ch = w[j] as string;
        const opt = `-${ch}`;
        out.seen.add(opt);
        if (spec.noCommand?.includes(opt)) out.noCommand = true;
        if (spec.flags?.includes(ch)) continue;
        if (spec.attached?.includes(ch)) break;
        if (spec.values?.includes(ch)) {
          if (j + 1 < w.length) out.values.push({ opt, val: w.slice(j + 1) });
          else {
            out.values.push({ opt, val: words[i + 1] });
            used = 2;
          }
          break;
        }
        return { bad: opt };
      }
      i += used;
      continue;
    }
    if (spec.operand && out.operand === undefined && spec.operand(w)) {
      out.operand = w;
      i++;
      if (spec.stopAtOperand) break;
      continue;
    }
    break;
  }
  out.next = i;
  return out;
}

/** One wrapper step: the index where the wrapped command starts (and the folder it runs in), or a verdict. */
function unwrapStep(
  seg: MaybeShellSegment,
  k: number,
  c: Ctx,
): { next: number; cwd?: string } | GuardVerdict {
  const words = seg.words;
  const wrapper = baseName(words[k] as string);
  const spec = WRAPPER_SPECS[wrapper] as WrapperSpec;
  if (wrapper === 'busybox' || wrapper === 'toybox') {
    // the applet is the command (`busybox sh -c ..`, `busybox rm -rf ..`)
    const applet = words[k + 1];
    if (applet === undefined || applet.startsWith('-')) return ok();
    return { next: k + 1 };
  }
  const own = launcherStep(wrapper, seg, k, c);
  if (own) return own;
  const p = parseWrapper(wrapper, spec, words, k);
  // GWP-671: a program the guard never looks into (an unknown option of it gets the program's own reason)
  if (spec.refuse) {
    if ('bad' in p || !p.noCommand)
      return spec.refuse.rule === 'runs_later'
        ? runsLater(wrapper, spec.refuse.why)
        : wrapperRefused(wrapper, spec.refuse.why);
    return ok();
  }
  if ('bad' in p) return wrapperOption(p.bad, wrapper);
  for (const opt of p.seen) {
    const why = spec.refuseOptions?.[opt];
    if (why !== undefined) return wrapperRefused(`${wrapper} ${opt}`, why);
  }
  for (const [n, a] of p.assigns.entries()) {
    const r = assignRefusal(a, c, seg, seg.dyn?.[p.assignAt[n] as number] === true);
    if (r) return r;
  }
  for (const v of p.values) {
    if (v.val === undefined) continue;
    // GWP-671: `strace -E NAME=VALUE` sets the command's environment like `env NAME=VALUE`
    if (spec.envValues?.includes(v.opt)) {
      const r = assignRefusal(v.val, c, seg, /[$`]/.test(v.val));
      if (r) return r;
    }
    // GWP-671: `strace -o '|cmd'` pipes the trace into a second command
    if (spec.pipeOutput?.includes(v.opt) && /^[|!]/.test(v.val))
      return wrapperRefused(wrapper, 'its output option runs a second command');
  }
  if (p.noCommand) return ok();
  const rest = words.slice(p.next);
  // env -C DIR: the command (also an -S string) runs in DIR
  const dir = p.values.find((v) => spec.chdir?.includes(v.opt));
  const cwd =
    dir === undefined || dir.val === undefined
      ? c.cwd
      : (resolveArg(dir.val, c.cwd, c.cfg.home) ?? '/nonexistent-unknown');
  const cs = p.values.find((v) => spec.commandString?.includes(v.opt));
  if (cs) {
    if (cs.val === undefined) return ok();
    if (wrapper === 'env') {
      // env -S splits the string with escapes of its own: only a plain string is judged
      if (cs.val.includes('\\')) return wrapperOption(cs.opt, wrapper);
      return judgeLine([cs.val, ...rest.map(shellQuote)].join(' '), { ...childShell(c), cwd });
    }
    const v = judgeLine(cs.val, { ...childShell(c), cwd });
    // GWP-692: input fed to `script -c` is typed into the session's terminal
    if (wrapper === 'script' && v.decision === 'allowed' && fedStdin(seg)) return stdinRule('script', seg, c);
    return v;
  }
  if (wrapper === 'parallel') return parallelVerdict(seg, p, c);
  if (wrapper === 'script') return stdinRule('script', seg, c);
  if (rest.length === 0) return spec.shellWhenEmpty ? stdinRule(wrapper, seg, c) : ok();
  // watch runs its arguments with `sh -c` (with -x: as they are)
  if (wrapper === 'watch' && !p.seen.has('-x') && !p.seen.has('--exec'))
    return judgeLine(rest.join(' '), childShell(c));
  if (dir) return { next: p.next, cwd };
  return { next: p.next };
}

type StepResult = { next: number; cwd?: string } | GuardVerdict;

/** GWP-683: the launchers whose grammar is not plain getopt; null for every other wrapper. */
function launcherStep(wrapper: string, seg: MaybeShellSegment, k: number, c: Ctx): StepResult | null {
  switch (wrapper) {
    case 'sg':
      return sgStep(seg, k, c);
    case 'newgrp':
      return newgrpStep(seg, k, c);
    case 'valgrind':
      return valgrindStep(seg.words, k);
    case 'perf':
      return perfStep(seg.words, k, c);
    case 'start-stop-daemon':
      return startStopVerdict(seg, k, c);
    case 'gdb':
      return gdbStep(seg, k, c);
    case 'lldb':
      return lldbStep(seg, k);
    default:
      return null;
  }
}

/** GWP-683: `sg [-] GROUP [-c] COMMAND`: the one word after the group runs with `/bin/sh -c` (shadow newgrp.c). */
function sgStep(seg: MaybeShellSegment, k: number, c: Ctx): StepResult {
  const words = seg.words;
  let i = k + 1;
  if (words[i] === '-') i++;
  const group = words[i];
  if (group === undefined) return ok();
  if (group.startsWith('-')) return wrapperOption(group, 'sg');
  i++;
  if (words[i] === '-c') i++;
  const rest = words.slice(i);
  // no command: a shell that reads its input
  if (rest.length === 0) return stdinRule('sg', seg, c);
  if (rest.length > 1)
    return wrapperRefused(
      'sg',
      "it runs only the one word after the group, through `sh -c`; write it as `sg <group> -c '<command>'`",
    );
  return judgeLine(rest[0] as string, childShell(c));
}

/** GWP-683: `newgrp [-] [GROUP]` starts a shell that reads its input. */
function newgrpStep(seg: MaybeShellSegment, k: number, c: Ctx): StepResult {
  const words = seg.words;
  let i = k + 1;
  if (words[i] === '-') i++;
  if (words[i] !== undefined && !(words[i] as string).startsWith('-')) i++;
  if (i < words.length) return wrapperOption(words[i] as string, 'newgrp');
  return stdinRule('newgrp', seg, c);
}

const VALGRIND_TOOLS = new Set([
  'memcheck',
  'cachegrind',
  'callgrind',
  'helgrind',
  'drd',
  'massif',
  'dhat',
  'lackey',
  'none',
  'exp-bbv',
]);
/** GWP-683: valgrind options that start or reach another program. */
const VALGRIND_RUNS = new Set(['--db-command', '--db-attach', '--log-socket', '--xml-socket']);

/**
 * GWP-683: valgrind's own rule (coregrind/launcher-linux.c): every leading `-` word is one option, its value attached with
 * `=`; `--` ends them; the first other word is the program.
 */
function valgrindStep(words: readonly string[], k: number): StepResult {
  let i = k + 1;
  for (; i < words.length; i++) {
    const w = words[i] as string;
    if (w === '--') {
      i++;
      break;
    }
    if (!w.startsWith('-')) break;
    if (!/^--?[A-Za-z][\w-]*(=.*)?$/.test(w)) return wrapperOption(w, 'valgrind');
    const eq = w.indexOf('=');
    const name = eq < 0 ? w : w.slice(0, eq);
    if (['-h', '--help', '--help-debug', '--version'].includes(name)) return ok();
    if (VALGRIND_RUNS.has(name))
      return refuse(
        'wrapper_option',
        `\`valgrind ${name}\` starts or reaches another program, which the DevOps guard cannot judge, so it was not run. Run valgrind without ${name}.`,
      );
    if (name === '--tool' && (eq < 0 || !VALGRIND_TOOLS.has(w.slice(eq + 1))))
      return refuse(
        'wrapper_option',
        `\`valgrind ${w}\` loads a tool the DevOps guard does not know, so it was not run. Use one of the built-in tools (${[...VALGRIND_TOOLS].join(', ')}).`,
      );
  }
  return i >= words.length ? ok() : { next: i };
}

/** GWP-683: `perf record` (checked against perf 7.0 `perf record -h`). */
const PERF_RECORD: WrapperSpec = {
  flags: 'aRigqvsdTPnNBbW',
  values: 'eptrCcoFmGjDku',
  attached: 'zIS',
  longFlags: [
    '--all-cpus',
    '--no-buffering',
    '--raw-samples',
    '--no-inherit',
    '--quiet',
    '--verbose',
    '--stat',
    '--data',
    '--data-mmap',
    '--phys-data',
    '--data-page-size',
    '--code-page-size',
    '--timestamp',
    '--period',
    '--sample-cpu',
    '--sample-identifier',
    '--sample-mem-info',
    '--no-samples',
    '--no-buildid-cache',
    '--no-buildid',
    '--no-bpf-event',
    '--branch-any',
    '--weight',
    '--namespaces',
    '--all-cgroups',
    '--transaction',
    '--per-thread',
    '--running-time',
    '--switch-events',
    '--buildid-all',
    '--buildid-mmap',
    '--all-kernel',
    '--all-user',
    '--kernel-callchains',
    '--user-callchains',
    '--timestamp-filename',
    '--timestamp-boundary',
    '--tail-synthesize',
    '--overwrite',
    '--strict-freq',
    '--exclude-perf',
    '--dry-run',
    '--kcore',
    '--off-cpu',
    '--latency',
    ...HELP,
  ],
  longValues: [
    '--event',
    '--filter',
    '--pid',
    '--tid',
    '--realtime',
    '--cpu',
    '--count',
    '--output',
    '--freq',
    '--mmap-pages',
    '--call-graph',
    '--cgroup',
    '--branch-filter',
    '--delay',
    '--clockid',
    '--proc-map-timeout',
    '--vmlinux',
    '--mmap-flush',
    '--affinity',
    '--switch-output-event',
    '--switch-max-files',
    '--max-size',
    '--num-thread-synthesize',
    '--uid',
    '--synth',
    '--off-cpu-thresh',
    '--setup-filter',
  ],
  longOptional: [
    '--intr-regs',
    '--user-regs',
    '--snapshot',
    '--aux-sample',
    '--aio',
    '--compression-level',
    '--switch-output',
    '--threads',
  ],
  noCommand: HELP,
};
/** GWP-683: `perf stat` (checked against perf 7.0 `perf stat -h`); `--pre` / `--post` run through `sh -c`. */
const PERF_STAT: WrapperSpec = {
  flags: 'aigcvndSATBjq',
  values: 'eptrCxGoIDMb',
  longFlags: [
    '--no-inherit',
    '--all-cpus',
    '--group',
    '--scale',
    '--verbose',
    '--null',
    '--detailed',
    '--sync',
    '--no-aggr',
    '--no-merge',
    '--append',
    '--interval-clear',
    '--metric-only',
    '--per-socket',
    '--per-die',
    '--per-core',
    '--per-cluster',
    '--per-thread',
    '--per-node',
    '--transaction',
    '--topdown',
    '--smi-cost',
    '--all-kernel',
    '--all-user',
    '--percore-show-thread',
    '--summary',
    '--no-csv-summary',
    '--big-num',
    '--no-big-num',
    '--json',
    '--json-output',
    '--quiet',
    '--metric-no-group',
    '--metric-no-merge',
    '--metric-no-threshold',
    '--bpf-counters',
    '--affinity',
    '--hybrid-merge',
    '--table',
    '--record-tpebs',
    ...HELP,
  ],
  longValues: [
    '--event',
    '--filter',
    '--pid',
    '--tid',
    '--repeat',
    '--cpu',
    '--field-separator',
    '--cgroup',
    '--output',
    '--log-fd',
    '--interval-print',
    '--interval-count',
    '--timeout',
    '--delay',
    '--metrics',
    '--td-level',
    '--for-each-cgroup',
    '--cputype',
    '--bpf-prog',
    '--tpebs-mode',
    '--pre',
    '--post',
  ],
  longOptional: ['--iostat', '--per-cache'],
  noCommand: HELP,
};
/** GWP-683: perf subcommands that start a command the guard does not parse. */
const PERF_RUNS = new Set(['trace', 'ftrace', 'kvm', 'iostat']);
/** GWP-683: perf subcommands whose `record` starts a command (perf matches `rec`, `reco`, ... by prefix). */
const PERF_RECORDS = new Set(['sched', 'lock', 'mem', 'c2c', 'kmem', 'kwork', 'timechart', 'trace']);
/**
 * GWP-706: options of a perf subcommand that only read. Not listed = refused. Long names match exactly, so perf's
 * abbreviations (`--objd`) and unlisted `--no-x` forms are refused. Checked against perf 7.0 `perf <sub> -h` and the
 * man pages. Left off on purpose: `--objdump`, `--addr2line` (run that program), `-M`/`--disassembler-style`,
 * `--prefix`, `--prefix-strip` (pasted into the `sh -c` line that runs objdump), `--gtk`, `--tui`, and for
 * `perf script` every option that runs a script, loads a library or runs a decoder.
 */
interface PerfReadSpec {
  /** Short options without a value; bundles are allowed (`-nv`). */
  flags?: string;
  /** Short options with a value (`-i f`, `-if`). */
  values?: string;
  longFlags?: readonly string[];
  /** `--opt value` or `--opt=value`. */
  longValues?: readonly string[];
  /** A value that is only ever attached (`--itrace` or `--itrace=…`). */
  longOptional?: readonly string[];
  /** The bare words allowed (symbol names, setting names); absent: none. */
  operand?: (w: string) => boolean;
  /** Second-level subcommands (`perf sched latency`); each also accepts the parent's options. */
  subs?: Readonly<Record<string, PerfReadSpec>>;
  /** The refusal for a bare word that is not an allowed operand (default: an unlisted option). */
  badOperand?: (name: string, w: string) => GuardVerdict;
}

const notOption = (w: string): boolean => !w.startsWith('-');
/** GWP-706: a perf setting name (`section.name`), never `name=value`. */
const PERF_CONFIG_NAME = /^[A-Za-z0-9][\w-]*(\.[\w.-]+)+$/;

/** GWP-706: how to do the job with the perf forms the guard allows. */
const PERF_WAY =
  'To profile a command, put `perf record` or `perf stat` in front of it; read a profile with `perf report`, `perf annotate` or `perf script` and only their reading options; show perf settings with `perf config -l`. To disassemble or look up source lines, run `objdump` or `addr2line` as a command of its own.';

/** GWP-706: a perf subcommand, option or value outside the read-only lists. */
function perfRefused(kind: 'subcommand' | 'option' | 'value', what: string): GuardVerdict {
  const why = {
    subcommand:
      "is not on the DevOps guard's list of perf subcommands (perf runs an unknown name as an alias from a perfconfig file or as a `perf-<name>` program, either of which can start any command)",
    option:
      "is not on the DevOps guard's list of perf options that only read (an option such as `--objdump` or `--addr2line` starts another program)",
    value:
      'gives an option a value that looks like an option, which the DevOps guard cannot read with certainty; attach it (`--opt=value`) instead',
  }[kind];
  return refuse(
    kind === 'subcommand' ? 'wrapper_refused' : 'wrapper_option',
    `\`${what}\` ${why}, so it was not run. ${PERF_WAY} No approval opens this.`,
  );
}

/** GWP-706: perf config only shows settings. */
const perfConfigRefused = (_name: string, w: string): GuardVerdict =>
  refuse(
    'wrapper_refused',
    `\`perf config ${w}\` sets a perf setting or is not a setting name; a setting can name a program perf starts later (an alias, \`annotate.objdump\`, \`scripts.*\`), so it was not run. Show settings with \`perf config -l\` or \`perf config <section.name>\`; for one run, give the value as an option of that perf command. No approval opens this.`,
  );

/** GWP-706: the perf subcommands that only read, and their options. Any other subcommand is refused (a possible alias). */
const PERF_READ: Readonly<Record<string, PerfReadSpec>> = {
  report: {
    flags: 'vqnTUxDGmfIbHgh',
    values: 'icdSsFptwkC',
    longFlags: [
      '--verbose',
      '--quiet',
      '--progress',
      '--no-progress',
      '--show-nr-samples',
      '--show-cpu-utilization',
      '--threads',
      '--hide-unresolved',
      '--weights',
      '--no-weights',
      '--latency',
      '--exclude-other',
      '--dump-raw-trace',
      '--disable-order',
      '--children',
      '--no-children',
      '--inverted',
      '--stdio',
      '--ignore-vmlinux',
      '--modules',
      '--force',
      '--source',
      '--no-source',
      '--asm-raw',
      '--show-total-period',
      '--show-info',
      '--branch-stack',
      '--no-branch-stack',
      '--branch-history',
      '--group',
      '--demangle',
      '--no-demangle',
      '--demangle-kernel',
      '--mem-mode',
      '--header',
      '--header-only',
      '--show-on-off-events',
      '--no-itrace',
      '--full-source-path',
      '--show-ref-call-graph',
      '--stitch-lbr',
      '--raw-trace',
      '--hybrid-merge',
      '--hierarchy',
      '--inline',
      '--no-inline',
      '--mmaps',
      '--ns',
      '--stats',
      '--tasks',
      '--total-cycles',
      '--skip-empty',
      '--help',
    ],
    longValues: [
      '--input',
      '--comms',
      '--pid',
      '--tid',
      '--dsos',
      '--symbols',
      '--symbol-filter',
      '--parallelism',
      '--sort',
      '--fields',
      '--parent',
      '--column-widths',
      '--field-separator',
      '--max-stack',
      '--ignore-callees',
      '--pretty',
      '--vmlinux',
      '--kallsyms',
      '--symfs',
      '--cpu',
      '--group-sort-idx',
      '--percent-limit',
      '--percentage',
      '--time',
      '--switch-on',
      '--switch-off',
      '--socket-filter',
      '--samples',
      '--percent-type',
      '--time-quantum',
    ],
    longOptional: ['--call-graph', '--stdio-color', '--itrace'],
    operand: notOption,
  },
  annotate: {
    flags: 'fvqnDmlPh',
    values: 'idskC',
    longFlags: [
      '--force',
      '--verbose',
      '--quiet',
      '--show-nr-samples',
      '--dump-raw-trace',
      '--ignore-vmlinux',
      '--modules',
      '--print-line',
      '--full-paths',
      '--stdio',
      '--stdio2',
      '--weights',
      '--no-weights',
      '--asm-raw',
      '--show-total-period',
      '--source',
      '--no-source',
      '--skip-missing',
      '--group',
      '--demangle',
      '--no-demangle',
      '--demangle-kernel',
      '--type-stat',
      '--skip-empty',
      '--code-with-type',
      '--help',
    ],
    longValues: [
      '--input',
      '--dsos',
      '--symbol',
      '--vmlinux',
      '--cpu',
      '--symfs',
      '--percent-type',
      '--percent-limit',
    ],
    longOptional: ['--stdio-color', '--data-type', '--itrace'],
    operand: notOption,
  },
  script: {
    flags: 'fvDlGIh',
    values: 'iFkCcS',
    longFlags: [
      '--force',
      '--verbose',
      '--dump-raw-trace',
      '--header',
      '--header-only',
      '--help',
      '--hide-call-graph',
      '--show-info',
      '--show-kernel-path',
      '--show-task-events',
      '--show-mmap-events',
      '--show-namespace-events',
      '--show-switch-events',
      '--show-lost-events',
      '--show-round-events',
      '--show-bpf-events',
      '--show-cgroup-events',
      '--show-text-poke-events',
      '--demangle',
      '--no-demangle',
      '--demangle-kernel',
      '--full-source-path',
      '--ns',
      '--reltime',
      '--deltatime',
      '--inline',
      '--no-inline',
      '--show-on-off-events',
      '--merge-callchains',
      '--no-merge-callchains',
    ],
    longValues: [
      '--input',
      '--fields',
      '--vmlinux',
      '--kallsyms',
      '--symfs',
      '--cpu',
      '--comms',
      '--pid',
      '--tid',
      '--time',
      '--symbols',
      '--dsos',
      '--max-stack',
      '--switch-on',
      '--switch-off',
    ],
    longOptional: ['--list', '--itrace'],
    // GWP-683's refusal: a script, `record`/`report` or a command after it
    badOperand: () =>
      wrapperRefused(
        'perf script',
        'a script, `record` or a command after it runs code the guard cannot read',
      ),
  },
  config: {
    flags: 'lh',
    longFlags: ['--list', '--help'],
    operand: (w) => PERF_CONFIG_NAME.test(w),
    badOperand: perfConfigRefused,
  },
  list: {
    flags: 'dvjh',
    longFlags: [
      '--desc',
      '--no-desc',
      '--long-desc',
      '--details',
      '--deprecated',
      '--json',
      '--raw-dump',
      '--help',
    ],
    longValues: ['--cputype', '--unit'],
    operand: notOption,
  },
  version: { flags: 'h', longFlags: ['--build-options', '--help'] },
  sched: {
    flags: 'fvDh',
    values: 'i',
    longFlags: ['--force', '--verbose', '--dump-raw-trace', '--help'],
    longValues: ['--input'],
    subs: {
      latency: { flags: 'p', values: 'sC', longFlags: ['--pids'], longValues: ['--sort', '--CPU'] },
      map: {
        longFlags: ['--compact', '--fuzzy-name'],
        longValues: ['--color-pids', '--color-cpus', '--cpus', '--task-name'],
      },
      timehist: {
        flags: 'gsSwnMVI',
        values: 'kCpt',
        longFlags: [
          '--call-graph',
          '--summary',
          '--with-summary',
          '--wakeups',
          '--next',
          '--migrations',
          '--cpu-visual',
          '--idle-hist',
          '--state',
        ],
        longValues: [
          '--vmlinux',
          '--kallsyms',
          '--max-stack',
          '--time',
          '--cpu',
          '--pid',
          '--tid',
          '--symfs',
        ],
      },
    },
  },
  lock: {
    flags: 'fvDh',
    values: 'i',
    longFlags: ['--force', '--verbose', '--dump-raw-trace', '--help'],
    longValues: ['--input', '--vmlinux', '--kallsyms'],
    subs: {
      report: {
        flags: 'ct',
        values: 'kFE',
        longFlags: ['--combine-locks', '--threads'],
        longValues: ['--key', '--field', '--entries'],
      },
      // `-a` and `-b`/`--use-bpf` (and its abbreviations) start a workload: not listed
      contention: {
        flags: 'tl',
        values: 'kFExMYLSpG',
        longFlags: ['--threads', '--lock-addr'],
        longValues: [
          '--key',
          '--field',
          '--entries',
          '--field-separator',
          '--map-nr-entries',
          '--max-stack',
          '--stack-skip',
          '--type-filter',
          '--lock-filter',
          '--callstack-filter',
          '--pid',
          '--tid',
          '--cgroup-filter',
        ],
      },
      info: { flags: 'tm', longFlags: ['--threads', '--map'] },
    },
  },
};

/** GWP-706: judges a read-only perf subcommand's words against its list; null when every word is allowed. */
function perfReadVerdict(
  name: string,
  spec: PerfReadSpec,
  words: readonly string[],
  from: number,
): GuardVerdict | null {
  // the specs whose options count: the subcommand, and its parent after a second-level subcommand
  let specs: PerfReadSpec[] = [spec];
  const short = (key: 'flags' | 'values', ch: string) => specs.some((s) => (s[key] ?? '').includes(ch));
  const long = (key: 'longFlags' | 'longValues' | 'longOptional', opt: string) =>
    specs.some((s) => (s[key] ?? []).includes(opt));
  let operandsOnly = false;
  for (let j = from; j < words.length; j++) {
    const w = words[j] as string;
    const s = specs[0] as PerfReadSpec;
    if (!operandsOnly && w === '--') {
      operandsOnly = true;
      continue;
    }
    if (!operandsOnly && s.subs && !w.startsWith('-')) {
      // own keys only: `constructor`, `__proto__` and the like must not match Object.prototype
      const sub = Object.hasOwn(s.subs, w) ? s.subs[w] : undefined;
      if (sub === undefined) return perfRefused('subcommand', `${name} ${w}`);
      specs = [sub, ...specs];
      name = `${name} ${w}`;
      continue;
    }
    if (!operandsOnly && w.startsWith('--')) {
      const eq = w.indexOf('=');
      const opt = eq < 0 ? w : w.slice(0, eq);
      if (eq < 0 && long('longFlags', opt)) continue;
      if (long('longOptional', opt)) continue;
      if (long('longValues', opt)) {
        if (eq >= 0) continue;
        const next = words[j + 1];
        if (next?.startsWith('-')) return perfRefused('value', `${name} ${opt} ${next}`);
        j++;
        continue;
      }
      return perfRefused('option', `${name} ${opt}`);
    }
    if (!operandsOnly && w.startsWith('-') && w.length > 1) {
      for (let x = 1; x < w.length; x++) {
        const ch = w[x] as string;
        if (short('flags', ch)) continue;
        if (short('values', ch)) {
          if (x + 1 === w.length) {
            const next = words[j + 1];
            if (next?.startsWith('-')) return perfRefused('value', `${name} -${ch} ${next}`);
            j++;
          }
          break;
        }
        return perfRefused('option', `${name} -${ch}`);
      }
      continue;
    }
    // an operand (also everything after `--`); a word that looks like an option is never one
    if (w.startsWith('-') || !s.operand?.(w))
      return s.badOperand?.(name, w) ?? perfRefused('option', `${name} ${w}`);
  }
  return null;
}

/** GWP-683: `perf lock con*` runs a workload with `-b` / `--use-bpf`; refuse any word that may carry that flag. */
function perfLockBpf(rest: readonly string[]): boolean {
  return rest.some((w) => w.startsWith('--use-b') || (/^-[^-]/.test(w) && w.includes('b')));
}

/**
 * GWP-683: `perf [-P] SUBCOMMAND ...`: `record` and `stat` are wrappers; the subcommands that run a command otherwise
 * are refused. GWP-706: the rest must be on `PERF_READ` with only listed options.
 */
function perfStep(words: readonly string[], k: number, c: Ctx): StepResult {
  let i = k + 1;
  for (; i < words.length && (words[i] as string).startsWith('-'); i++) {
    const w = words[i] as string;
    if (w === '-P' || w === '--no-pager') continue;
    // perf turns `-h`/`--help` with more words into `perf help <words>`, which can start man, info or a browser
    if (['-h', '--help', '-v', '--version'].includes(w)) {
      if (i + 1 === words.length) return ok();
      return perfRefused('option', `perf ${w} ${words[i + 1]}`);
    }
    return perfRefused('option', `perf ${w.split('=')[0]}`);
  }
  const sub = words[i];
  if (sub === undefined) return ok();
  if (sub === 'record' || sub === 'stat') {
    const name = `perf ${sub}`;
    const p = parseWrapper(name, sub === 'record' ? PERF_RECORD : PERF_STAT, words, i);
    if ('bad' in p) return wrapperOption(p.bad, name);
    // `perf stat rec[ord]` records a workload with options the stat table does not hold
    if (sub === 'stat' && /^rec/.test(words[p.next] ?? ''))
      return wrapperRefused('perf stat record', 'use `perf record` or `perf stat` in front of the command');
    if (p.noCommand) return ok();
    for (const v of p.values) {
      // older perf compiled a BPF event source with clang
      if ((v.opt === '-e' || v.opt === '--event') && v.val !== undefined && /\.[co]$/.test(v.val))
        return wrapperOption(v.opt, name);
      if ((v.opt === '--pre' || v.opt === '--post') && v.val !== undefined) {
        const r = judgeLine(v.val, childShell(c));
        if (r.decision === 'refused') return r;
      }
    }
    return p.next >= words.length ? ok() : { next: p.next };
  }
  if (PERF_RUNS.has(sub))
    return wrapperRefused(`perf ${sub}`, 'use `perf record` or `perf stat` in front of the command');
  if (sub === 'daemon') {
    if (words.slice(i + 1).every((w) => ['-h', '--help'].includes(w)) && i + 1 < words.length) return ok();
    return runsLater('perf daemon', 'it starts sessions in the background that outlive the command');
  }
  const rest = words.slice(i + 1);
  if (PERF_RECORDS.has(sub) && rest.some((w) => w.startsWith('rec')))
    return wrapperRefused(`perf ${sub} record`, 'use `perf record` or `perf stat` in front of the command');
  if (sub === 'lock' && rest.some((w) => w.startsWith('con')) && perfLockBpf(rest))
    return wrapperRefused('perf lock contention', 'with `-b` it starts the command after its options');
  // GWP-706: everything else is an allow list; an unknown name may be an alias or a `perf-<name>` program
  // own keys only: `perf constructor` or `perf __proto__` must not match Object.prototype
  const spec = Object.hasOwn(PERF_READ, sub) ? PERF_READ[sub] : undefined;
  if (spec === undefined) return perfRefused('subcommand', `perf ${sub}`);
  return perfReadVerdict(`perf ${sub}`, spec, words, i + 1) ?? ok();
}

/** GWP-683: start-stop-daemon (dpkg) options: the short letter of each long name, and whether it takes a value. */
const SSD_LONG: Readonly<Record<string, string>> = {
  '--help': 'H',
  '--stop': 'K',
  '--start': 'S',
  '--version': 'V',
  '--status': 'T',
  '--startas': 'a',
  '--name': 'n',
  '--oknodo': 'o',
  '--pidfile': 'p',
  '--quiet': 'q',
  '--chroot': 'r',
  '--signal': 's',
  '--test': 't',
  '--user': 'u',
  '--group': 'g',
  '--chdir': 'd',
  '--background': 'b',
  '--no-close': 'C',
  '--output': 'O',
  '--make-pidfile': 'm',
  '--retry': 'R',
  '--verbose': 'v',
  '--exec': 'x',
  '--chuid': 'c',
  '--nicelevel': 'N',
  '--procsched': 'P',
  '--iosched': 'I',
  '--umask': 'k',
  '--remove-pidfile': '',
  '--notify-await': '',
  '--notify-timeout': ':',
  '--ppid': ':',
};
const SSD_FLAGS = 'HKSVTotqbCmv';
const SSD_VALUES = 'anprsugdORxcNPIk';

/**
 * GWP-683: `start-stop-daemon --start --exec PROG [-- ARGS]`: GNU getopt with permutation (operands anywhere are the
 * program's arguments); the program is `--startas`, else `--exec`. Judged as the argv it starts.
 */
function startStopVerdict(seg: MaybeShellSegment, k: number, c: Ctx): StepResult {
  const words = seg.words;
  const seen = new Set<string>();
  const vals = new Map<string, { val: string; at: number }>();
  const args: string[] = [];
  let i = k + 1;
  for (; i < words.length; i++) {
    const w = words[i] as string;
    if (w === '--') {
      args.push(...words.slice(i + 1));
      break;
    }
    if (w.startsWith('--')) {
      const eq = w.indexOf('=');
      const name = eq < 0 ? w : w.slice(0, eq);
      const short = SSD_LONG[name];
      if (short === undefined) return wrapperOption(name, 'start-stop-daemon');
      const key = short === '' || short === ':' ? name : short;
      seen.add(key);
      if (short === ':' || SSD_VALUES.includes(short)) {
        if (eq >= 0) vals.set(key, { val: w.slice(eq + 1), at: i });
        else {
          vals.set(key, { val: words[i + 1] ?? '', at: i + 1 });
          i++;
        }
      }
      continue;
    }
    if (w.startsWith('-') && w.length > 1) {
      for (let j = 1; j < w.length; j++) {
        const ch = w[j] as string;
        seen.add(ch);
        if (SSD_FLAGS.includes(ch)) continue;
        if (SSD_VALUES.includes(ch)) {
          if (j + 1 < w.length) vals.set(ch, { val: w.slice(j + 1), at: i });
          else {
            vals.set(ch, { val: words[i + 1] ?? '', at: i + 1 });
            i++;
          }
          break;
        }
        return wrapperOption(`-${ch}`, 'start-stop-daemon');
      }
      continue;
    }
    args.push(w);
  }
  // nothing is started: --stop, --status, --help, --version, --test
  if (!seen.has('S') || ['H', 'V', 't'].some((o) => seen.has(o))) return ok();
  const prog = vals.get('a') ?? vals.get('x');
  if (!prog || prog.val === '')
    return wrapperRefused(
      'start-stop-daemon',
      'it starts a program named neither by --exec nor by --startas',
    );
  if (seg.dyn?.[prog.at]) return commandUnknown(prog.val);
  const dir = vals.get('d');
  const cwd = dir ? (resolveArg(dir.val, c.cwd, c.cfg.home) ?? '/nonexistent-unknown') : c.cwd;
  const argv = [prog.val, ...args];
  return judgeSegment(
    { words: argv, raw: argv.map(shellQuote).join(' '), redirects: [] },
    { ...sameShell(c), cwd },
  );
}

/** GWP-683: gdb options that give gdb commands (a gdb command can start any program) or load python start files. */
const GDB_RUNS = new Set([
  'ex',
  'eval-command',
  'x',
  'command',
  'iex',
  'init-eval-command',
  'ix',
  'init-command',
  'eiex',
  'early-init-eval-command',
  'eix',
  'early-init-command',
  'D',
  'data-directory',
]);
const GDB_INFO = new Set(['help', 'h', 'version', 'v', 'configuration']);
const GDB_FLAGS = new Set([
  'batch',
  'batch-silent',
  'q',
  'quiet',
  'silent',
  'nx',
  'n',
  'nh',
  'readnow',
  'readnever',
  'write',
  'tui',
  'statistics',
  'return-child-result',
]);
const GDB_VALUES = new Set([
  'p',
  'pid',
  'c',
  'core',
  's',
  'symbols',
  'e',
  'exec',
  'se',
  'd',
  'directory',
  'cd',
  'tty',
  'l',
  'b',
  'i',
  'interpreter',
]);

/**
 * GWP-683: gdb. Options that give gdb commands are refused; without `--batch` gdb reads gdb commands from its input
 * (refused unless that is /dev/null); `--args PROG ...` is judged as PROG.
 */
function gdbStep(seg: MaybeShellSegment, k: number, c: Ctx): StepResult {
  const words = seg.words;
  let batch = false;
  let info = false;
  let argsAt = -1;
  let cd: string | undefined;
  for (let i = k + 1; i < words.length; i++) {
    const w = words[i] as string;
    if (w === '--') break;
    if (!w.startsWith('-') || w === '-') continue;
    const bare = w.replace(/^--?/, '');
    const eq = bare.indexOf('=');
    const name = eq < 0 ? bare : bare.slice(0, eq);
    if (GDB_RUNS.has(name))
      return wrapperRefused(
        `gdb -${name}`,
        'it gives gdb commands, and a gdb command can start any program (`shell`, `!`, `python`); run the program itself, or read a core with `gdb --batch <program> <core>` (no -ex/-x)',
      );
    if (GDB_INFO.has(name)) info = true;
    else if (GDB_FLAGS.has(name)) {
      if (name === 'batch' || name === 'batch-silent') batch = true;
    } else if (GDB_VALUES.has(name)) {
      const val = eq < 0 ? words[i + 1] : bare.slice(eq + 1);
      if (name === 'cd' && val !== undefined) cd = val;
      if (eq < 0) i++;
    } else if (name === 'args') {
      argsAt = i + 1;
      break;
    } else return wrapperOption(w, 'gdb');
  }
  if (info) return ok();
  const onlyNull =
    (seg.inputs ?? []).length > 0 &&
    (seg.inputs ?? []).every((x) => x === '/dev/null') &&
    typeof seg.pipeFrom !== 'number' &&
    (seg.herestrings ?? []).length === 0 &&
    (seg.heredocs ?? []).length === 0;
  if (!batch && !onlyNull)
    return wrapperRefused(
      'gdb',
      'without --batch it reads gdb commands from its input, which the guard cannot see; add --batch',
    );
  if (argsAt < 0 || argsAt >= words.length) return ok();
  if (cd === undefined) return { next: argsAt };
  return { next: argsAt, cwd: resolveArg(cd, c.cwd, c.cfg.home) ?? '/nonexistent-unknown' };
}

/**
 * GWP-683: crontab installs or edits a schedule (runs later); listing (`-l`), removing (`-r`) and info pass, another
 * account's schedule (`-u`) is refused.
 */
function crontabVerdict(words: readonly string[]): GuardVerdict | null {
  const args = words.slice(1);
  if (args.some((a) => /^-[a-zA-Z]*u/.test(a))) return wrapperOption('-u', 'crontab');
  if (args.length === 1 && ['-V', '-h', '--help'].includes(args[0] as string)) return null;
  const letters = args.every((a) => /^-[a-zA-Z]+$/.test(a)) ? args.map((a) => a.slice(1)).join('') : null;
  if (letters && /^[li]+$/.test(letters) && letters.includes('l')) return null;
  if (letters && /^[ri]+$/.test(letters) && letters.includes('r')) return null;
  return runsLater(
    'crontab',
    'it installs or edits a schedule; scheduled commands are not allowed from this session, `crontab -l` lists the schedule',
  );
}

const PARALLEL_MARKS = new Set([':::', '::::', ':::+', '::::+']);
const PIPE_DELETES = ['rm', 'rmdir', 'unlink', 'shred'];
const PIPE_DELETE_TEXT =
  'Deleting paths that come from a pipe (xargs rm) cannot be checked; delete named paths inside a worktree or data folder.';

/** GNU parallel: the command (up to `:::`) runs through a shell with the arguments appended. */
function parallelVerdict(seg: MaybeShellSegment, p: WrapperParse, c: Ctx): GuardVerdict {
  if (['-S', '--sshlogin', '--slf', '--sshloginfile'].some((o) => p.seen.has(o)))
    return offWorkstation(c, seg, '`parallel --sshlogin`');
  const rest = seg.words.slice(p.next);
  const mark = rest.findIndex((w) => PARALLEL_MARKS.has(w));
  const cmdWords = mark < 0 ? rest : rest.slice(0, mark);
  const after = mark < 0 ? [] : rest.slice(mark);
  const fromInput = mark < 0 || after.some((w) => w === '::::' || w === '::::+');
  const args = after.filter((w) => !PARALLEL_MARKS.has(w));
  if (cmdWords.length === 0) {
    // the arguments are the commands
    if (fromInput) return shellStdin('parallel');
    for (const a of args) {
      const v = judgeLine(a, childShell(c));
      if (v.decision === 'refused') return v;
    }
    return ok();
  }
  const base = cmdWords.join(' ');
  const quoted = args.map(shellQuote).join(' ');
  const line =
    args.length === 0 ? base : base.includes('{}') ? base.replace(/\{\}/g, quoted) : `${base} ${quoted}`;
  const v = judgeLine(line, childShell(c));
  if (v.decision === 'refused') return v;
  if (fromInput && PIPE_DELETES.includes(baseName(cmdWords[0] as string)))
    return refuse('delete_outside', PIPE_DELETE_TEXT);
  return v;
}

/** `trap ACTION SIGNAL...`: the action, or null when it sets none (`trap -p`, `trap - INT`, `trap INT`). */
function trapAction(words: readonly string[]): string | null {
  let i = 1;
  if (/^-[pl]+$/.test(words[i] ?? '')) return null;
  if (words[i] === '--') i++;
  const ops = words.slice(i);
  if (ops.length < 2) return null;
  const action = ops[0] as string;
  return action === '-' || action === '' ? null : action;
}

/** GWP-671: tmux commands that neither run nor type a command (exact names and aliases only: a prefix is refused). */
const TMUX_SAFE = new Set([
  'list-sessions',
  'ls',
  'list-windows',
  'lsw',
  'list-panes',
  'lsp',
  'list-clients',
  'lsc',
  'list-buffers',
  'lsb',
  'list-keys',
  'lsk',
  'list-commands',
  'lscm',
  'has-session',
  'has',
  'attach-session',
  'attach',
  'a',
  'detach-client',
  'detach',
  'kill-server',
  'kill-session',
  'kill-window',
  'killw',
  'kill-pane',
  'killp',
  'capture-pane',
  'capturep',
  'show-options',
  'show',
  'show-window-options',
  'showw',
  'show-environment',
  'showenv',
  'show-messages',
  'showmsgs',
  'show-buffer',
  'showb',
  'display-message',
  'display',
  'rename-session',
  'rename',
  'rename-window',
  'renamew',
  'select-window',
  'selectw',
  'select-pane',
  'selectp',
]);
const TMUX_FLAGS = '2CDlNuvV';
const TMUX_VALUES = 'LST';

/** GWP-671: `tmux ...`: refused when it runs, types or chains a command; null when it only lists or attaches. */
function tmuxVerdict(words: readonly string[], seg: MaybeShellSegment): GuardVerdict | null {
  let i = 1;
  let version = false;
  for (; i < words.length; i++) {
    const w = words[i] as string;
    if (w === '--') {
      i++;
      break;
    }
    if (!w.startsWith('-') || w.length < 2) break;
    for (let j = 1; j < w.length; j++) {
      const ch = w[j] as string;
      if (ch === 'c' || ch === 'f')
        return runsLater('tmux', 'it runs a shell command or a configuration file with commands');
      if (TMUX_FLAGS.includes(ch)) {
        if (ch === 'V') version = true;
        continue;
      }
      if (TMUX_VALUES.includes(ch)) {
        if (j + 1 === w.length) i++;
        break;
      }
      return runsLater('tmux', `its option -${ch} is not one the guard reads`);
    }
  }
  if (i >= words.length)
    return version ? ok() : runsLater('tmux', 'it starts a session that outlives this shift');
  const rest = words.slice(i);
  if (rest.some((w) => w === ';' || w.endsWith(';'))) return runsLater('tmux', 'it chains tmux commands');
  if (rest.some((w) => w.includes('#('))) return runsLater('tmux', 'a format runs #(command)');
  const name = rest[0] as string;
  if (!TMUX_SAFE.has(name))
    return runsLater(
      'tmux',
      `\`tmux ${name}\` runs or types a command in a session that outlives this shift`,
    );
  // GWP-692: input fed to an attach is typed into the session
  if (/^(attach-session|attach|a)$/.test(name) && fedStdin(seg))
    return runsLater('tmux', 'its input is typed into a session, where it runs as commands');
  return null;
}

/** GWP-671: `screen` options that only list, reattach, detach or print. */
const SCREEN_INFO = new Set(['-ls', '-list', '-wipe', '-v', '-version', '--version', '-help', '--help']);
const SCREEN_SESSION_OPTS = new Set(['-ls', '-list', '-wipe']);

/**
 * GWP-692: stdin is fed (a pipe, a here-string, a heredoc or an input file other than /dev/null): a session tool types it
 * into its terminal.
 */
const fedStdin = (seg: MaybeShellSegment): boolean =>
  typeof seg.pipeFrom === 'number' ||
  seg.pipeFrom === 'compound' ||
  (seg.herestrings ?? []).length > 0 ||
  (seg.heredocs ?? []).length > 0 ||
  (seg.inputs ?? []).some((x) => x !== '/dev/null');

/**
 * GWP-671: `screen ...`: refused unless it only lists, reattaches or detaches (`screen -ls`, `screen -r s`).
 * GWP-692: `screen -q` and `screen -S s` start a session with a shell (refused); with fed input only listing passes.
 */
function screenVerdict(words: readonly string[], seg: MaybeShellSegment): GuardVerdict | null {
  const later = runsLater('screen', 'it runs a command in a session that outlives this shift');
  let operands = 0;
  let session = false;
  let info = false;
  let reattach = false;
  for (let i = 1; i < words.length; i++) {
    const w = words[i] as string;
    if (SCREEN_INFO.has(w)) {
      if (SCREEN_SESSION_OPTS.has(w)) session = true;
      info = true;
      continue;
    }
    // quiet: it does not make the line a listing or a reattach
    if (w === '-q') continue;
    if (/^-[rxdD]+$/.test(w)) {
      session = true;
      reattach = true;
      continue;
    }
    if (w === '-S' && i + 1 < words.length) {
      i++;
      continue;
    }
    if (w.startsWith('-')) return later;
    operands++;
  }
  // a bare `screen` opens a shell in a new session; an operand is a command unless it names a session to reattach
  if (words.length < 2 || operands > 1 || (operands === 1 && !session)) return later;
  if (!info && !reattach) return later;
  if (fedStdin(seg) && !(info && !reattach))
    return runsLater('screen', 'its input is typed into a session, where it runs as commands');
  return null;
}

const FIND_ACTIONS = new Set(['-exec', '-execdir', '-ok', '-okdir']);

/**
 * GWP-641: `find S -exec CMD ;`: CMD is judged for each start S with `{}` read as the full path of S (the widest match).
 * `-exec` and `-ok` run CMD in find's own folder; `-execdir` and `-okdir` run it in the folder of the match: the folder
 * above S (for S itself) or S (and the folders under it), so it is judged in both.
 */
function findActions(words: readonly string[], c: Ctx): GuardVerdict | null {
  const starts: string[] = [];
  for (const w of words.slice(1)) {
    if (w.startsWith('-') || w === '(' || w === '!') break;
    starts.push(w);
  }
  if (starts.length === 0) starts.push('.');
  for (let i = 1; i < words.length; i++) {
    if (!FIND_ACTIONS.has(words[i] as string)) continue;
    const inDir = words[i] === '-execdir' || words[i] === '-okdir';
    let j = i + 1;
    while (j < words.length && words[j] !== ';' && words[j] !== '+') j++;
    const action = words.slice(i + 1, j);
    i = j;
    if (action.length === 0) continue;
    for (const s of starts) {
      const abs = resolveArg(s, c.cwd, c.cfg.home) ?? '/nonexistent-unknown';
      const inner = action.map((w) => w.replace(/\{\}/g, abs));
      for (const cwd of inDir ? [dirname(abs), abs] : [c.cwd]) {
        const v = judgeSegment(
          { words: inner, raw: inner.join(' '), redirects: [] },
          { ...sameShell(c), cwd },
        );
        if (v.decision === 'refused') return v;
      }
    }
  }
  return null;
}

/** The verdict for one simple command. */
/**
 * GWP-692 R2: programs whose arguments are only data: none of them starts a command with any argument (`unless`: the
 * option that does, which takes the program off the list for that line).
 */
export const DATA_ONLY: Readonly<Record<string, { why: string; unless?: RegExp }>> = {
  echo: { why: 'prints its arguments' },
  printf: { why: 'prints its arguments; `-v NAME` is judged by the assignment rules' },
  grep: { why: 'a pattern and file names' },
  egrep: { why: 'as grep' },
  fgrep: { why: 'as grep' },
  rg: { why: 'a pattern and file names', unless: /^--pre(-glob)?(=|$)/ },
  test: { why: 'compares values', unless: /^-v$/ },
  '[': { why: 'as test', unless: /^-v$/ },
  true: { why: 'ignores its arguments' },
  false: { why: 'ignores its arguments' },
  ':': { why: 'ignores its arguments' },
  which: { why: 'looks names up' },
  type: { why: 'looks names up' },
  whereis: { why: 'looks names up' },
  ls: { why: 'lists files' },
  cat: { why: 'prints files' },
  head: { why: 'prints files' },
  tail: { why: 'prints files' },
  wc: { why: 'counts' },
  stat: { why: 'prints file facts' },
  du: { why: 'prints sizes' },
  df: { why: 'prints sizes' },
  basename: { why: 'prints a name' },
  dirname: { why: 'prints a name' },
  realpath: { why: 'prints a name' },
  readlink: { why: 'prints a name' },
  pwd: { why: 'takes no argument that runs' },
  sleep: { why: 'a duration' },
  ps: { why: 'lists processes' },
  kill: { why: 'sends signals' },
  pkill: { why: 'a pattern' },
  pgrep: { why: 'a pattern' },
  killall: { why: 'names' },
  journalctl: { why: 'reads the journal; its pager comes from variables, judged by the assignment rules' },
  tee: { why: 'file names (their writes are judged by the write rules)' },
  mkdir: { why: 'folder names (judged by the write rules)' },
  touch: { why: 'file names (judged by the write rules)' },
  chmod: { why: 'modes and file names' },
  cp: { why: 'file names (judged by the write rules)' },
  mv: { why: 'file names (judged by the write rules)' },
  ln: { why: 'file names (judged by the write rules)' },
  jq: { why: 'a jq filter; jq has no way to run a program' },
};

const dataOnly = (cmd: string, words: readonly string[]): boolean => {
  const e = DATA_ONLY[cmd];
  if (!e) return false;
  const unless = e.unless;
  return !(unless && words.slice(1).some((w) => unless.test(w)));
};

/**
 * GWP-692: programs judged by a branch of judgeSegment that lets them fall through when it finds nothing: the general
 * rule does not judge their arguments (their dangerous forms are judged by that branch).
 */
export const KNOWN_TAIL: ReadonlySet<string> = new Set([
  'gh', // limitGit + appRepoGh: `gh pr create --title "fix ssh"` is data
  'find', // findActions and -delete: `find . -name ssh` is a name
  'tmux', // tmuxVerdict
  'screen', // screenVerdict
  'crontab', // crontabVerdict
  'source', // a file (stdin forms judged)
  '.', // as source
  'trap', // its action is judged
  'dd', // device checks; operands are files
  'shred', // device checks
  'git-send-pack', // noPushGit
  'git-push', // noPushGit
  'cd', // folder changes (tracked by judgeParsed)
  'pushd', // as cd
  'popd', // as cd
  'loginctl', // enable-linger judged; `loginctl show-user ssh` names a user
  'service', // `service ssh status` names a unit; needs root
  // builtins judged by stringCommandVerdict / assignRefusal: their values are data
  'local',
  'typeset',
  'readonly',
  'alias',
  'unalias',
  'hash',
  'shopt',
  'read',
  'mapfile',
  'readarray',
  'getopts',
  'let',
  'enable',
  'unset',
  'for',
  'select',
  'wait',
  'exit',
  'return',
  'shift',
  'umask',
]);

/** GWP-692: the most argument judgements one command line may cost; more is refused. */
const MAX_ARG_JUDGEMENTS = 4000;
/** GWP-692: how many argument texts deep the general rule reads (`a 'b "c ssh h"'`). */
const MAX_ARG_DEPTH = 3;
/** GWP-692: the most arguments of one program the general rule reads. */
const MAX_ARG_WORDS = 512;
/** GWP-692: rules that mean "could not read", not "dangerous": an argument that gets one is data. */
const READ_FAILURES: ReadonlySet<string> = new Set(['shell_syntax', 'command_unknown', 'wrapper_option']);
/** GWP-692: a character that makes an argument a possible command line. */
const SHELL_TEXT = /[\s;&|<>()$`'"]/;

/** Over a bound: refused, and marked on the shared budget so no outer level reads it as unreadable data. */
const tooManyArgs = (prog: string, c: Ctx): GuardVerdict => {
  if (!c.argBudget) c.argBudget = { left: MAX_ARG_JUDGEMENTS };
  c.argBudget.exceeded = true;
  return refuse('shell_syntax', shellSyntaxText(`too many arguments of \`${prog.slice(0, 80)}\` to check`));
};

/**
 * GWP-692: an argument that can be the program of a command (not an option, a URL or a relative path with a `/` that
 * stays below the current folder; `../../usr/bin/ssh` climbs out of it and is judged like `/usr/bin/ssh`).
 */
function commandLike(w: string): boolean {
  if (w === '' || w.startsWith('-')) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(w)) return false;
  if (w.includes('/') && !/^(\/|~|\$HOME|\$\{HOME\})/.test(w) && !/(^|\/)\.\.(\/|$)/.test(w)) return false;
  return true;
}

/**
 * GWP-692: the value of an option joined to it that may be the program of a run with the words after it
 * (`--exec=ssh host`, `-essh host`), or null.
 */
function joinedValue(w: string): string | null {
  const v = /^--?[A-Za-z0-9][\w-]*=([\s\S]+)$/.exec(w)?.[1] ?? /^-[A-Za-z](.+)$/.exec(w)?.[1] ?? null;
  return v !== null && commandLike(v) && !SHELL_TEXT.test(v) ? v : null;
}

/** GWP-692: the texts of an argument that may be a command line: itself, each `=`-value, a one-letter option's value. */
function argTexts(w: string): string[] {
  const out: string[] = [];
  const add = (t: string) => {
    if (!SHELL_TEXT.test(t) || out.includes(t)) return;
    let first: string | undefined;
    try {
      first = splitSegments(t)[0]?.words[0];
    } catch {
      first = undefined;
    }
    if (first !== undefined && !commandLike(first)) return;
    out.push(t);
  };
  add(w);
  for (let i = w.indexOf('='); i >= 0; i = w.indexOf('=', i + 1)) add(w.slice(i + 1));
  if (/^-[A-Za-z]./.test(w)) add(w.slice(2));
  return out;
}

const spendArg = (c: Ctx): boolean => {
  if (!c.argBudget) c.argBudget = { left: MAX_ARG_JUDGEMENTS };
  c.argBudget.left--;
  return c.argBudget.left >= 0;
};

/** GWP-692: an inner refusal of the general rule, with the program and the inner command named (redacted). */
function launched(prog: string, inner: string, v: GuardVerdict): GuardVerdict {
  const shown = redactCommand(inner).slice(0, 200);
  return {
    ...v,
    reason:
      `\`${prog.slice(0, 80)}\` is not a program the DevOps guard knows, so its arguments were judged as a command: \`${shown}\` would be refused on its own. ${v.reason ?? ''}`.trimEnd(),
  };
}

/**
 * GWP-692: a value that a program runs as a command line (a git setting, a pager or editor variable): judged as a
 * command of its own. Every refusal counts (the value is a command, not data). Null when it would run.
 */
function commandValueRefusal(what: string, text: string, c: Ctx): GuardVerdict | null {
  if ((c.argDepth ?? 0) >= MAX_ARG_DEPTH || !spendArg(c)) return tooManyArgs(what, c);
  const v = judgeLine(text, { ...childShell(c), argDepth: (c.argDepth ?? 0) + 1 });
  if (v.decision !== 'refused') return null;
  const shown = redactCommand(text).slice(0, 200);
  return {
    ...v,
    reason:
      `${what} runs its value as a command, so it was judged as one: \`${shown}\` would be refused on its own. ${v.reason ?? ''}`.trimEnd(),
  };
}

/** GWP-692: ssh options that run a local command (`-o ProxyCommand=...`). */
const SSH_RUNS =
  /ProxyCommand|LocalCommand|KnownHostsCommand|PKCS11Provider|SecurityKeyProvider|Match\s+exec/i;

/**
 * GWP-692: `GIT_SSH_COMMAND="ssh -i key"`, `core.sshCommand=ssh`: plain ssh (git adds the remote and the remote command
 * itself, and the push and fetch rules judge those) is the intended use; ssh options that run a local command are not.
 */
function plainSsh(text: string): boolean {
  if (/[;&|`<>\n]|\$\(/.test(text) || SSH_RUNS.test(text)) return false;
  const first =
    text
      .trim()
      .split(/\s+/)[0]
      ?.replace(/^['"]|['"]$/g, '') ?? '';
  return baseName(first) === 'ssh';
}

/** GWP-692: variables whose value a program runs as a command (a pager, an editor, an askpass, git's ssh or diff). */
const COMMAND_VARS =
  /^(PAGER|MANPAGER|SYSTEMD_PAGER|GIT_PAGER|EDITOR|VISUAL|GIT_EDITOR|GIT_SEQUENCE_EDITOR|GIT_EXTERNAL_DIFF|GIT_ASKPASS|SSH_ASKPASS|GIT_PROXY_COMMAND|LESSOPEN|LESSCLOSE|GIT_SSH_COMMAND|GIT_SSH)$/;
/**
 * GWP-692/737: the names of the plain-assignment rule. `n` marks a numbered family (`GIT_CONFIG_KEY_<digits>`),
 * `session` the variables the runner gives a DevOps session its git settings through.
 */
const GIT_LOAD_NAMES: ReadonlyArray<{ stem: string; n?: true; session?: true }> = [
  { stem: 'GIT_CONFIG_PARAMETERS' },
  { stem: 'GIT_CONFIG_COUNT', session: true },
  { stem: 'GIT_CONFIG_KEY_', n: true, session: true },
  { stem: 'GIT_CONFIG_VALUE_', n: true, session: true },
  { stem: 'GIT_EXEC_PATH' },
  { stem: 'GIT_TEMPLATE_DIR' },
];
const namesRegex = (names: typeof GIT_LOAD_NAMES): RegExp =>
  new RegExp(`^(${names.map((e) => (e.n ? `${e.stem}\\d+` : e.stem)).join('|')})$`);
/** GWP-692: variables that point git at programs or settings the guard cannot read on this line. */
const GIT_LOAD_VARS = namesRegex(GIT_LOAD_NAMES);

/**
 * GWP-692 (7.2): `PAGER='ssh h' git log`, `export GIT_SSH_COMMAND='ssh h ls'`: the value of a command-valued variable is
 * judged as a command line. A value the guard cannot know is refused (unless it is plain ssh for git's ssh variables).
 */
function commandVarRefusal(w: string, c: Ctx, dyn: boolean, written?: WrittenValue): GuardVerdict | null {
  const m = /^([A-Za-z_][A-Za-z0-9_]*)\+?=([\s\S]*)$/.exec(w);
  if (!m || !COMMAND_VARS.test(m[1] as string)) return null;
  const name = m[1] as string;
  // GWP-759: `K='x; ssh h'; GIT_SSH_COMMAND="ssh -i $K"`: a value with expansions is also judged with every value the
  // line gives them, besides the text as written below (this only adds refusals)
  const raw = written?.raw ?? null;
  if (dyn && raw !== null && raw.includes('=')) {
    const r = resolveCommandWord(raw.slice(raw.indexOf('=') + 1), false, written?.values ?? c);
    for (const fields of r.cands) {
      const v = commandVarRefusal(`${name}=${fields.join(' ')}`, c, false);
      if (v) return v;
    }
  }
  // LESSOPEN='|lesspipe %s', '||lesspipe %s', '-|...': the leading pipe marks are less's own syntax
  const value = (name.startsWith('LESS') ? (m[2] as string).replace(/^-?\|{1,2}/, '') : (m[2] as string))
    .replace(/%s/g, 'x')
    .trim();
  if (value === '') return null;
  if (/^GIT_SSH(_COMMAND)?$/.test(name) && plainSsh(value)) return null;
  if (dyn)
    return loadsCode(
      `Setting \`${name}\` to a value that is only known when the line runs`,
      'gives a program a command to run',
      `Write the value of ${name} out on the line.`,
    );
  return commandValueRefusal(`\`${name}\``, value, c);
}

/**
 * GWP-692 (7.2): `export PAGER='ssh h'`, `declare -x GIT_CONFIG_COUNT=1`: the command-valued and git variables set for
 * every later command of the shell. `words` start at the builtin, which is `seg.words[offset]`.
 */
function exportedCommandVars(
  words: readonly string[],
  seg: MaybeShellSegment,
  offset: number,
  c: Ctx,
): GuardVerdict | null {
  const cmd = baseName(words[0] ?? '');
  if (!/^(export|declare|typeset|local|readonly)$/.test(cmd)) return null;
  for (let i = 1; i < words.length; i++) {
    const a = words[i] as string;
    if (isAssign(a)) {
      // GWP-759: the plain assignment's rules, the same ones a bare `export NAME` of a value the line wrote gets
      const dyn = seg.dyn?.[offset + i] === true;
      const r =
        assignRefusal(a, c, seg as Segment, dyn, false, { dyn, raw: rawWordAt(seg, offset + i) }) ??
        gitLoadVarRefusal(a);
      if (r) return r;
    }
    // GWP-737: a word that is not an assignment as written is expanded and split by bash first
    const g = gluedNameRefusal(cmd, rawWordAt(seg, offset + i), a, 'assign', GIT_LOAD_NAMES);
    if (g) return g;
    // GWP-752: `export PAG${U}ER='ssh h'`: any other protected name built next to an expansion gets the plain verdict
    const p = gluedPlainRefusal(rawWordAt(seg, offset + i) ?? a, c, seg);
    if (p) return p;
  }
  return null;
}

/** The names of an alternation regex `^(A|B|C)$`. */
const alternatives = (re: RegExp): string[] => re.source.replace(/^\^\(|\)\$$/g, '').split('|');

/**
 * GWP-752: every name a plain assignment or export refuses besides the git load names (pagers, editors, ssh and
 * askpass helpers, the shell startup files, the preload and profiler variables, the prompts, the alias and command
 * tables, and where Docker and Kubernetes connect).
 */
const PLAIN_PROTECTED_NAMES: ReadonlyArray<{ stem: string }> = [
  ...alternatives(COMMAND_VARS),
  ...alternatives(SHELL_ENV_VARS),
  'PS0',
  'PS1',
  'PS2',
  'PS3',
  'PS4',
  'PROMPT_COMMAND',
  ...alternatives(NAME_TABLES),
  'DOCKER_HOST',
  'DOCKER_CONTEXT',
  'KUBECONFIG',
].map((stem) => ({ stem }));

/**
 * GWP-752: a word that is not an assignment as written but builds one of PLAIN_PROTECTED_NAMES next to an expansion
 * (`PAG${U}ER=…`, `BASH_${U}ENV=…`) is judged as the plain assignment of every such name it may build. The expansion
 * comes before the `=`, so it may also hold the `=` and part of the value (`E${U}NV=x` with `U='DITOR=ssh h;'` sets
 * EDITOR): the value is only known when the line runs.
 */
function gluedPlainRefusal(raw: string, c: Ctx, seg: Segment): GuardVerdict | null {
  if (RAW_ASSIGN.test(raw)) return null;
  const pieces = wordPieces(raw);
  for (const entry of PLAIN_PROTECTED_NAMES) {
    const name = gluedProtectedName(pieces, 'assign', [entry]);
    const r = name === null ? null : varWriteRefusal(name, null, c, seg);
    if (r) return r;
  }
  return null;
}

/** GWP-737: a word that is an assignment as written (`NAME=`, `NAME+=`, `NAME[sub]=`): its name is literal. */
const RAW_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/;

/** GWP-737: a word as literal text and holes (an expansion, a pattern or a brace expansion: any text, kept as written). */
type Piece = { lit: string } | { hole: string; quoted?: true };

/**
 * GWP-737: reads a word as written into literal pieces and holes. Quotes are removed (quoted text is literal, also a
 * quoted `=`), `$'…'` is decoded; `$X`, `${…}`, `$(…)`, `$[…]`, backticks, unquoted `*`, `?`, `[`, `]`, `{`, `}`, and a
 * `,` or `=` inside an unquoted brace group are holes. What it cannot close is a hole to the end (fail closed).
 */
function wordPieces(w: string): Piece[] {
  const out: Piece[] = [];
  let lit = '';
  const hole = (from: number, to: number, quoted = false) => {
    if (lit !== '') out.push({ lit });
    lit = '';
    out.push(quoted ? { hole: w.slice(from, to + 1), quoted } : { hole: w.slice(from, to + 1) });
  };
  /** A `$` expansion at `i`: returns the index of its last character, or -1 when `$` is literal there. */
  const dollar = (i: number): number => {
    const n = w[i + 1] ?? '';
    if (n === '(') return matchClose(w, i + 1, '(', ')');
    if (n === '{') return matchClose(w, i + 1, '{', '}');
    if (n === '[') return matchClose(w, i + 1, '[', ']');
    if (/[A-Za-z_]/.test(n)) {
      let j = i + 1;
      while (/\w/.test(w[j + 1] ?? '')) j++;
      return j;
    }
    if (/[0-9@*#?$!-]/.test(n)) return i + 1;
    // `$` + `\` + newline: bash removes the continuation first
    if (n === '\\' && w[i + 2] === '\n') return currentShellSubAt(w, i) !== null ? w.length : -1;
    return -1;
  };
  const tick = (i: number): number => {
    let j = i + 1;
    for (; j < w.length && w[j] !== '`'; j++) if (w[j] === '\\') j++;
    return j;
  };
  let brace = 0;
  for (let i = 0; i < w.length; i++) {
    const ch = w[i] as string;
    if (ch === '\\') {
      if (w[i + 1] !== '\n') lit += w[i + 1] ?? '';
      i++;
    } else if (ch === "'") {
      const e = w.indexOf("'", i + 1);
      if (e < 0) return [...out, ...(lit ? [{ lit }] : []), { hole: w.slice(i) }];
      lit += w.slice(i + 1, e);
      i = e;
    } else if (ch === '$' && w[i + 1] === "'") {
      let j = i + 2;
      for (; j < w.length && w[j] !== "'"; j++) if (w[j] === '\\') j++;
      lit += decodeEscapes(w.slice(i + 2, j), 'ansi-c');
      i = j;
    } else if (ch === '"' || (ch === '$' && w[i + 1] === '"')) {
      let j = ch === '$' ? i + 2 : i + 1;
      for (; j < w.length && w[j] !== '"'; j++) {
        const d = w[j] as string;
        if (d === '\\' && /[$`"\\\n]/.test(w[j + 1] ?? '')) {
          if (w[j + 1] !== '\n') lit += w[j + 1];
          j++;
        } else if (d === '$' && dollar(j) >= 0) {
          hole(j, dollar(j), true);
          j = dollar(j);
        } else if (d === '`') {
          hole(j, tick(j), true);
          j = tick(j);
        } else lit += d;
      }
      i = j;
    } else if (ch === '$' && dollar(i) >= 0) {
      hole(i, dollar(i));
      i = dollar(i);
    } else if (ch === '`') {
      hole(i, tick(i));
      i = tick(i);
    } else if ('*?[]'.includes(ch)) hole(i, i);
    else if (ch === '{') {
      brace++;
      hole(i, i);
    } else if (ch === '}') {
      if (brace > 0) brace--;
      hole(i, i);
    } else if (brace > 0 && (ch === ',' || ch === '=')) hole(i, i);
    else lit += ch;
  }
  if (lit !== '') out.push({ lit });
  return out;
}

/** GWP-737: a glob token: one literal character, one digit, or a run (maybe empty) of any characters or of digits. */
type Tok = { kind: 'lit'; c: string } | { kind: 'digit' } | { kind: 'any' } | { kind: 'digits' };
const isRun = (t: Tok): boolean => t.kind === 'any' || t.kind === 'digits';
const isDigit = (t: Tok): boolean =>
  t.kind === 'digit' || t.kind === 'digits' || (t.kind === 'lit' && /[0-9]/.test(t.c));
/** One character both tokens can match. */
const overlap = (a: Tok, b: Tok): boolean =>
  a.kind === 'any' ||
  b.kind === 'any' ||
  (a.kind === 'lit' && b.kind === 'lit' ? a.c === b.c : isDigit(a) && isDigit(b));

/** GWP-737: is there a text both globs match? */
function globsMeet(a: readonly Tok[], b: readonly Tok[]): boolean {
  const seen = new Map<number, boolean>();
  const meet = (i: number, j: number): boolean => {
    const key = i * (b.length + 1) + j;
    const known = seen.get(key);
    if (known !== undefined) return known;
    seen.set(key, false);
    const x = a[i];
    const y = b[j];
    let r = false;
    if (x === undefined && y === undefined) r = true;
    else if (
      x !== undefined &&
      isRun(x) &&
      (meet(i + 1, j) || (y !== undefined && !isRun(y) && overlap(x, y) && meet(i, j + 1)))
    )
      r = true;
    else if (
      y !== undefined &&
      isRun(y) &&
      (meet(i, j + 1) || (x !== undefined && !isRun(x) && overlap(x, y) && meet(i + 1, j)))
    )
      r = true;
    else if (x !== undefined && y !== undefined && !isRun(x) && !isRun(y))
      r = overlap(x, y) && meet(i + 1, j + 1);
    seen.set(key, r);
    return r;
  };
  return meet(0, 0);
}

/** GWP-737: the glob of a protected name; a numbered family is its stem then one or more digits. */
const nameGlob = (e: (typeof GIT_LOAD_NAMES)[number]): Tok[] => [
  ...[...e.stem].map((c): Tok => ({ kind: 'lit', c })),
  ...(e.n ? [{ kind: 'digit' } as Tok, { kind: 'digits' } as Tok] : []),
];
const nameLabel = (e: (typeof GIT_LOAD_NAMES)[number]): string => (e.n ? `${e.stem}<n>` : e.stem);

/**
 * GWP-737: a protected name written inside a hole (`${X:-GIT_CONFIG_COUNT}`, `$(echo GIT_CONFIG_COUNT)`,
 * `` `echo GIT_CONFIG_""COUNT` ``, `${!GIT_CONFIG_*}`): bash may put it into the word. Quotes and backslashes are left
 * out first; a numbered family counts by its stem.
 */
function holeNamed(hole: string, names: typeof GIT_LOAD_NAMES): (typeof GIT_LOAD_NAMES)[number] | undefined {
  // GWP-759: a plain read (`APP_${ENV}`, `APP_$ENV`) puts the variable's value into the word, not its name; that value
  // is judged like any other run-time text (`APP_$SUFFIX`)
  if (/^\$(?:[A-Za-z_]\w*|\{[A-Za-z_]\w*\})$/.test(hole)) return undefined;
  const text = hole.replace(/["'\\]/g, '');
  return names.find((e) => text.includes(e.stem));
}

/** GWP-737: the parameter a `${ }` reads (`${X`, `${#a`, `${a[i]`, `${1`, `${@`). */
const PARAM_READ = /^\$\{#?(?:[A-Za-z_]\w*|\d+|[@*#?$!-])(?:\[[^\]]*\])?/;

/**
 * GWP-737: a hole that can put letters written on the line into the word: a `${ }` with text after the parameter it
 * reads (`${X:-GIT_CONF}`, `${X/a/GIT}`), a `${!…}` (it gives the names or the value of another variable), a pattern
 * (`*`, `?`, `[`: the names of files). A plain read (`$X`, `${X}`, `${#a}`), a command substitution and a brace mark do not.
 */
function holeLetters(hole: string): boolean {
  if ('*?['.includes(hole)) return true;
  if (!hole.startsWith('${')) return false;
  if (hole.startsWith('${!')) return true;
  const m = PARAM_READ.exec(hole);
  return m === null || /[A-Za-z_]/.test(hole.slice(m[0].length));
}

/**
 * GWP-737: can bash make a protected name out of these pieces? A word bash makes from them starts at the start or at a
 * hole (word splitting), and ends at the cut (the first literal `=`, in `assign` mode) or at a hole (the hole can supply
 * the `=`). Returns the name, or null. Only windows with a letter written on the line count, in a literal piece or in a
 * hole that can supply it (`holeLetters`); `"$NAME=1"` stays allowed. A protected name written inside a hole before the
 * cut counts on its own (`holeNamed`).
 */
function gluedProtectedName(
  pieces: readonly Piece[],
  mode: 'assign' | 'name',
  names: typeof GIT_LOAD_NAMES,
): string | null {
  if (!pieces.some((p) => 'hole' in p)) return null; // no hole: the cooked word is exact, the existing rule sees it
  if (pieces.length > 64) return nameLabel(names[0] as (typeof GIT_LOAD_NAMES)[number]); // fail closed
  for (const p of pieces) {
    if ('lit' in p) {
      if (mode === 'assign' && p.lit.includes('=')) break;
      continue;
    }
    const named = holeNamed(p.hole, names);
    if (named) return nameLabel(named);
  }
  const hitOf = (glob: Tok[]) => {
    const e = names.find((n) => globsMeet(glob, nameGlob(n)));
    return e ? nameLabel(e) : null;
  };
  // a hole in double quotes is not split by bash, so no word starts there (`"$@"` and `"${a[@]}"` are split)
  const starts = [
    0,
    ...pieces.flatMap((p, k) => ('hole' in p && (!p.quoted || p.hole.includes('@')) ? [k] : [])),
  ];
  for (const s of starts) {
    const first = pieces[s] as Piece;
    const fromHole = 'hole' in first;
    let glob: Tok[] = fromHole ? [{ kind: 'any' }] : [];
    let letters = fromHole && holeLetters(first.hole);
    for (let k = fromHole ? s + 1 : s; k <= pieces.length; k++) {
      const p = pieces[k];
      if (p === undefined || 'hole' in p) {
        const window: Tok[] = p === undefined ? glob : [...glob, { kind: 'any' }];
        if (p !== undefined) letters ||= holeLetters(p.hole);
        const hit = letters ? hitOf(window) : null;
        if (hit) return hit;
        if (p === undefined) break;
        glob = window;
        continue;
      }
      const cut = mode === 'assign' ? p.lit.indexOf('=') : -1;
      const text = cut >= 0 ? p.lit.slice(0, cut) : p.lit;
      glob = [...glob, ...[...text].map((c): Tok => ({ kind: 'lit', c }))];
      letters ||= /[A-Za-z_]/.test(text); // digits alone do not count (`{a=1,b=2}` stays allowed)
      if (cut >= 0) {
        const hit = letters ? hitOf(glob) : null;
        if (hit) return hit;
        break;
      }
    }
  }
  return null;
}

/**
 * GWP-737: an argument of `cmd` from which bash can make a protected name together with an expansion
 * (``export y= GIT_CONFIG_COUNT`:`=5``, `declare GIT_CONFIG_COUNT${X}"="6`). The guard decides on the word as written
 * (`raw`; the cooked word when the raw words are not aligned): an assignment word as written is not split by bash and
 * is judged by the plain-assignment rule.
 */
function gluedNameRefusal(
  cmd: string,
  raw: string | null,
  cooked: string,
  mode: 'assign' | 'name',
  names: typeof GIT_LOAD_NAMES,
): GuardVerdict | null {
  const w = raw ?? cooked;
  if (mode === 'assign' && RAW_ASSIGN.test(w)) return null;
  const name = gluedProtectedName(wordPieces(w), mode, names);
  return name === null
    ? null
    : loadsCode(
        `An argument of \`${cmd}\` builds the name ${name} from text next to an expansion`,
        'which sets a git variable this session depends on',
        `Set it on its own as \`${name}=…\` if it is really needed, or pick another name.`,
      );
}

/**
 * GWP-692: the variables through which the runner gives a DevOps session its git settings (such as the push
 * protection). Emptying, unsetting or replacing them takes those settings away.
 */
const GIT_SESSION_VARS = namesRegex(GIT_LOAD_NAMES.filter((e) => e.session));

/** GWP-692: `${GIT_CONFIG_COUNT:=0}`, `${GIT_CONFIG_KEY_0=x}`: an expansion that sets one of them. */
const GIT_SESSION_DEFAULT = /\$\{(GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+))(\[[^\]]*\])?:?=/;

/** GWP-692: `GIT_CONFIG_COUNT=`, `unset GIT_CONFIG_COUNT`: the session's git settings taken away. */
const gitSessionDropped = (name: string, how: string): GuardVerdict =>
  loadsCode(
    `${how} \`${name}\``,
    'takes away the git settings this session runs with (such as the protection of push), and git would then run with settings the guard did not see',
    'Leave the GIT_CONFIG_ variables as they are; pass a setting as `git -c key=value` so it can be judged.',
  );

/**
 * GWP-692: any assignment of `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_n` / `GIT_CONFIG_VALUE_n` (alone, as a prefix of any
 * command, through env, export or declare). The session exports them, so a plain assignment replaces the session's git
 * settings for every later command of the shell, not only for git.
 */
function gitSessionEmptied(w: string): GuardVerdict | null {
  const m = /^([A-Za-z_][A-Za-z0-9_]*)(\[[^\]]*\])?\+?=([\s\S]*)$/.exec(w);
  if (!m || !GIT_SESSION_VARS.test(m[1] as string)) return null;
  return gitSessionDropped(m[1] as string, m[3] === '' ? 'Emptying' : 'Setting');
}

/**
 * GWP-692: the other writers of a name (`read GIT_CONFIG_COUNT`, `printf -v`, `let`, `getopts`, a `for` loop, a nameref,
 * `${GIT_CONFIG_COUNT:=0}`) aimed at the session's git variables. `words` start at the command word.
 */
function gitSessionWriter(words: readonly string[], seg: MaybeShellSegment): GuardVerdict | null {
  const def = [seg.raw, ...(seg.rawWords ?? [])].map((w) => GIT_SESSION_DEFAULT.exec(w)).find(Boolean);
  if (def) return gitSessionDropped(def[1] as string, 'An expansion that sets');
  const cmd = baseName(words[0] ?? '');
  const args = words.slice(1);
  const plain = (a: string) => a.replace(/\[.*$/, '');
  let target: string | undefined;
  if (cmd === 'read' || cmd === 'mapfile' || cmd === 'readarray' || cmd === 'getopts')
    target = args.find((a) => GIT_SESSION_VARS.test(plain(a)));
  else if ((cmd === 'for' || cmd === 'select') && args[0] !== undefined && GIT_SESSION_VARS.test(args[0]))
    target = args[0];
  else if (cmd === 'let') {
    // GWP-723: each argument is an arithmetic expression (comma lists, `++x`, `x += 1`); GWP-749: a `${ }` is part of
    // the argument it stands in (`let ${X:- GIT_CONFIG_COUNT|=8 }` is one argument)
    for (let k = 0; k < args.length; k++) {
      // an unquoted argument bash expands into other words first; the guard cannot tell the words: a brace expansion
      // (`GIT_CONFIG_COUNT{,=0}` is two arguments, the second a write) counts as a target it cannot read, a pattern a
      // file name may match (`GIT_CONFIG_COUNT*`) as a write to the protected name in it
      const at = seg.words.length - args.length + k;
      const raw = rawWordAt(seg, at) ?? (args[k] as string);
      const expanded = braceExpands(raw) ? '$' : seg.glob?.[at] ? protectedNameIn(args[k] as string) : null;
      if (expanded !== null) return gitSessionArith(expanded, '`let`');
      const name = arithWrite(args[k] as string);
      if (name !== null) return gitSessionArith(name, '`let`');
    }
  } else if (cmd === 'printf') {
    for (let i = 0; i < args.length && target === undefined; i++) {
      const a = args[i] as string;
      const name = a === '-v' ? args[i + 1] : a.startsWith('-v') ? a.slice(2) : undefined;
      if (name !== undefined && GIT_SESSION_VARS.test(plain(name))) target = plain(name);
      if (!a.startsWith('-')) break;
    }
  } else if (/^(declare|typeset|local|readonly)$/.test(cmd) && args.some((a) => /^-[a-zA-Z]*n/.test(a)))
    // `declare -n r=GIT_CONFIG_COUNT`: r writes the session variable
    target = args
      .filter(isAssign)
      .map((a) => a.slice(a.indexOf('=') + 1))
      .find((v) => GIT_SESSION_VARS.test(plain(v)));
  if (target !== undefined) return gitSessionDropped(plain(target), `\`${cmd}\` into`);
  return (
    gluedNameArgs(cmd, args, seg) ?? gitSessionArithArgs(cmd, args, seg) ?? arithCodeArgs(cmd, args, seg)
  );
}

/**
 * GWP-737: the names `gitSessionWriter` reads (`read`, `mapfile`, `readarray`, `getopts` arguments, the `printf -v`
 * name, a `for`/`select` variable, a `declare -n` target) when bash can make a session variable out of them together
 * with an expansion (`read GIT_CONFIG_COUNT${X}`). `args` start after the command word.
 */
function gluedNameArgs(cmd: string, args: readonly string[], seg: MaybeShellSegment): GuardVerdict | null {
  const session = GIT_LOAD_NAMES.filter((e) => e.session);
  const at = (k: number) => rawWordAt(seg, seg.words.length - args.length + k);
  /** The names to check: the argument index and the text of the name in it. */
  const names: Array<[number, string]> = [];
  const word = (k: number) => at(k) ?? (args[k] as string);
  if (cmd === 'read' || cmd === 'mapfile' || cmd === 'readarray' || cmd === 'getopts')
    for (let k = 0; k < args.length; k++) names.push([k, word(k)]);
  else if ((cmd === 'for' || cmd === 'select') && args.length > 0) names.push([0, word(0)]);
  else if (cmd === 'printf')
    for (let k = 0; k < args.length; k++) {
      const a = args[k] as string;
      if (a === '-v' && k + 1 < args.length) names.push([k + 1, word(k + 1)]);
      else if (a.startsWith('-v')) names.push([k, word(k).replace(/^-v/, '')]); // `printf -vNAME`
      if (!a.startsWith('-')) break;
    }
  else if (/^(declare|typeset|local|readonly)$/.test(cmd) && args.some((a) => /^-[a-zA-Z]*n/.test(a)))
    for (let k = 0; k < args.length; k++) {
      // `declare -n r=GIT_CONFIG_COUNT${X}`: the target after the `=`
      const w = word(k);
      if (RAW_ASSIGN.test(w)) names.push([k, w.slice(w.indexOf('=') + 1)]);
    }
  for (const [k, text] of names) {
    const r = gluedNameRefusal(cmd, text, args[k] as string, 'name', session);
    if (r) return r;
  }
  return null;
}

/** GWP-723: an arithmetic write: `=`, `op=` (not `==`, `!=`, `<=`, `>=`), `++` or `--` right after the target. */
const ARITH_WRITE = /^(?:\+\+|--|<<=|>>=|\*\*=|[-+*/%&^|]?=(?!=))/;

/** GWP-723: the variables arithmetic may not write: the git load variables of the plain-assignment rule. */
const arithProtected = (name: string): boolean => GIT_LOAD_VARS.test(name);

/** GWP-723: every arithmetic operator that holds `=`, `++` or `--`; the comparisons among them are not writes. */
const ARITH_OPS = /<<=|>>=|\*\*=|==|!=|<=|>=|\+\+|--|[-+*/%&^|]=|=/g;
const ARITH_COMPARE = /^(?:==|!=|<=|>=)$/;

/** GWP-723: the index of the first `${` that the text does not close, -1 when every `${` closes in it. */
function unclosedBrace(w: string): number {
  for (const m of w.matchAll(/\$\{/g))
    if (matchClose(w, (m.index ?? 0) + 1, '{', '}') >= w.length) return m.index ?? 0;
  return -1;
}

/**
 * GWP-723: the first protected name (`arithProtected`) in a text: a whole name, or the end of a `$NAME` run
 * (`$XGIT_CONFIG_COUNT`, where a removed quote may have ended `$X`); null when there is none.
 */
function protectedNameIn(text: string): string | null {
  for (const m of text.matchAll(/[A-Za-z_]\w*/g)) {
    const name = m[0];
    if (arithProtected(name)) return name;
    if (text[(m.index ?? 0) - 1] !== '$') continue;
    for (let s = 1; s < name.length; s++) {
      const tail = name.slice(s);
      if (/^[A-Za-z_]/.test(tail) && arithProtected(tail)) return tail;
    }
  }
  return null;
}

/** GWP-750: at most this many words from one brace expansion; more is not read (fail closed). */
const MAX_BRACE_WORDS = 1024;

/**
 * GWP-750: the words bash makes of a quote-removed name operand by brace expansion (`{a,GIT_EXEC_PATH}`,
 * `GIT_CONFIG_KEY_{0..3}`, nested), leftmost first like bash. Quotes are not read here: the caller asks `braceExpands`
 * on the word as written first, and a quoted brace only adds words that are no variable name. Null when there are more
 * than `MAX_BRACE_WORDS` words.
 */
function braceWords(w: string): string[] | null {
  const out: string[] = [];
  const expand = (s: string): boolean => {
    for (let i = s.indexOf('{'); i >= 0; i = s.indexOf('{', i + 1)) {
      if (s[i - 1] === '$') continue;
      let depth = 0;
      let close = -1;
      const commas: number[] = [];
      for (let j = i; j < s.length; j++) {
        if (s[j] === '\\') j++;
        else if (s[j] === '{') depth++;
        else if (s[j] === '}' && --depth === 0) {
          close = j;
          break;
        } else if (s[j] === ',' && depth === 1) commas.push(j);
      }
      if (close < 0) continue; // an unmatched `{` is plain text
      const body = s.slice(i + 1, close);
      const alts =
        commas.length > 0
          ? [i, ...commas].map((at, n) => s.slice(at + 1, n < commas.length ? commas[n] : close))
          : braceSequence(body);
      if (alts === null) continue;
      const pre = s.slice(0, i);
      const post = s.slice(close + 1);
      for (const a of alts) if (!expand(pre + a + post)) return false;
      return true;
    }
    out.push(s);
    return out.length <= MAX_BRACE_WORDS;
  };
  return expand(w) ? out : null;
}

/** GWP-750: the words of a `{x..y[..step]}` body (numbers, zero-padded like bash, or single letters); null if none. */
function braceSequence(body: string): string[] | null {
  const num = /^(-?\d+)\.\.(-?\d+)(?:\.\.(-?\d+))?$/.exec(body);
  const chr = /^([A-Za-z])\.\.([A-Za-z])(?:\.\.(-?\d+))?$/.exec(body);
  const m = num ?? chr;
  if (!m) return null;
  const from = num ? Number(m[1]) : (m[1] as string).charCodeAt(0);
  const to = num ? Number(m[2]) : (m[2] as string).charCodeAt(0);
  const step = Math.abs(Number(m[3] ?? 1)) || 1;
  const [a, b] = [m[1] as string, m[2] as string];
  const pad = num && (/^-?0\d/.test(a) || /^-?0\d/.test(b)) ? Math.max(a.length, b.length) : 0;
  const words: string[] = [];
  for (let v = from; from <= to ? v <= to : v >= to; v += from <= to ? step : -step) {
    if (!num) words.push(String.fromCharCode(v));
    else words.push((v < 0 ? '-' : '') + String(Math.abs(v)).padStart(pad - (v < 0 ? 1 : 0), '0'));
    if (words.length > MAX_BRACE_WORDS) break;
  }
  return words;
}

/**
 * GWP-723: a word as written (quotes kept) that bash makes into several words by brace expansion before the command
 * reads them (`let GIT_CONFIG_COUNT{,' =0'}` runs `let GIT_CONFIG_COUNT 'GIT_CONFIG_COUNT =0'`): an unquoted `{` that is
 * not the `{` of a `${`, then an unquoted `,` or `..`, then an unquoted `}`. Quoted and escaped text neither counts nor
 * cancels it (the lexer's brace mark of a word misses `{,' =0'}`, `{,\ =0}` and `{${X},=0}`), and the commands of `$( )`,
 * `<( )` and `>( )` are skipped (they are judged on their own), as are backticks outside double quotes. Inside double
 * quotes bash reads only a backslash and a `$( )` here, so a backtick there is plain text and a `"` inside its run ends
 * the quotes: the braces after it are unquoted. A superset, so it fails closed: the braces are not paired, a `{` inside
 * a `${ }` counts too, and text it cannot read to its end counts as a brace expansion.
 */
function braceExpands(raw: string): boolean {
  // the index of the `)` of a substitution whose `(` is at `open`, -1 when the guard cannot read it to its end
  const subEnd = (open: number): number => {
    const inner = lexShell(raw, open + 1, true, false, 1);
    return inner.error || inner.end >= raw.length ? -1 : inner.end;
  };
  // the index of the quote or backtick that closes the one at `open` (backslash pairs skipped), -1 when none does
  const closeAt = (open: number, escapes: boolean): number => {
    for (let j = open + 1; j < raw.length; j++) {
      if (escapes && raw[j] === '\\') j++;
      else if (raw[j] === raw[open]) return j;
    }
    return -1;
  };
  let stage = 0; // 1: an unquoted `{` seen; 2: then an unquoted `,` or `..`
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i] as string;
    const next = raw[i + 1];
    if (c === '\\') i++;
    else if (c === "'") i = closeAt(i, false);
    else if (c === '$' && next === "'") i = closeAt(++i, true);
    else if (c === '`') i = closeAt(i, true);
    else if ((c === '$' || c === '<' || c === '>') && next === '(') i = subEnd(i + 1);
    else if (c === '$' && next === '{') i++;
    else if (c === '"') {
      // inside double quotes only a backslash or a substitution is read, to find the quote that ends them (as bash
      // does: a backtick there is plain text)
      for (i++; i < raw.length && raw[i] !== '"'; i++) {
        if (raw[i] === '\\') i++;
        else if (raw[i] === '$' && raw[i + 1] === '(') i = subEnd(i + 1);
        if (i < 0) return true;
      }
      if (i >= raw.length) return true;
    } else if (c === '{') stage = Math.max(stage, 1);
    else if (stage >= 1 && (c === ',' || (c === '.' && next === '.'))) stage = 2;
    else if (c === '}' && stage === 2) return true;
    if (i < 0) return true;
  }
  return false;
}

/**
 * GWP-723: the first protected variable (`arithProtected`) an arithmetic expression assigns, increments or decrements;
 * '$' when the target is an expansion (`$N=0`, `${N}++`, `GIT$(:)_CONFIG_COUNT++`: the guard cannot tell which variable
 * it is); null when it writes none of them. Reads and comparisons never match, and names match whole.
 *
 * Fails closed. The guard cannot tell from the text where a command substitution ends (its quotes are gone, its comments
 * and `case` patterns are not counted), so nothing here depends on that end: the text of every expansion is walked as
 * well; a protected name next to an expansion (which may expand to nothing, or to an operator) counts as written; every
 * write operator whose target is not a plain name counts as a write to an expansion; and an unbalanced `[` after a
 * target counts as a write. Nor can it tell where `$NAME` ends once a quote or backslash after it is gone
 * (`"$X"GIT_CONFIG_COUNT`), so a protected name that ends the text after a `$` counts as a name glued to an expansion.
 *
 * With `expansions` false (a value that is only maybe arithmetic, such as `ARGS="$ARGS --x"`), no expansion is ever a
 * target, and a protected name next to an expansion, or one that may stand inside an expansion (a `)`, `}` or backtick
 * after it: `${X:-GIT_CONFIG_COUNT}=5`), counts only when the value holds a write operator: only a write to a protected
 * name the text shows is refused. The parameter a `${ }` reads (`${GIT_CONFIG_COUNT}=x`) is not such a name.
 */
function arithWrite(expr: string, expansions = true): string | null {
  // bash joins a backslash-newline before it reads arithmetic; it removes quotes inside `(( ))`; `let` words are unquoted
  const t = expr.replace(/\\\n/g, '').replace(/["'\\]/g, '');
  // `let ${X:-GIT_CONFIG_COUNT|=8}`: the guard ends a word at `|`, `&`, `;`, `<` or `>` even inside `${ }`, where bash
  // does not, so the rest of the word (and its write operator) is not in this text: a protected name after a `${` the
  // text does not close counts as written
  const cut = unclosedBrace(t);
  if (cut >= 0) {
    const hidden = protectedNameIn(t.slice(cut));
    if (hidden !== null) return hidden;
  }
  const space = (p: number): boolean => t[p] === ' ' || t[p] === '\t' || t[p] === '\n';
  /** `$1`, `$$`, `$@`, ...: a parameter of one character ends at `p` (a name may start right after it). */
  const shortParam = (p: number): boolean => t[p - 1] === '$' && /[\d$@*#?!-]/.test(t[p] ?? '');
  /** The text that ends at `p` is (or is glued to) an expansion: `$N`, `${N}`, `$(cmd)`, a backtick run, `$1`, `$''`. */
  const expansionEnd = (p: number): boolean => {
    const c = t[p] ?? '';
    if (/[)}`$]/.test(c) || shortParam(p)) return true;
    if (!/\w/.test(c)) return false;
    let r = p;
    while (r > 0 && /\w/.test(t[r - 1] as string)) r--;
    return /[)}`$]/.test(t[r - 1] ?? '');
  };
  /** A name starts at `i`: not inside another name or a `$NAME`, but right after `$1` or `$$` it does. */
  const nameStart = (i: number): boolean =>
    /[A-Za-z_]/.test(t[i] ?? '') && (!/[\w$]/.test(t[i - 1] ?? '') || shortParam(i - 1));
  /** The name at `i` is the parameter a `${ }` reads (`${GIT_CONFIG_COUNT}`, `${#GIT_CONFIG_COUNT}`), not text it yields. */
  const braceParam = (i: number): boolean =>
    (t[i - 1] === '{' && t[i - 2] === '$') ||
    (/[#!]/.test(t[i - 1] ?? '') && t[i - 2] === '{' && t[i - 3] === '$');
  const writeOps = [...t.matchAll(ARITH_OPS)].filter((m) => !ARITH_COMPARE.test(m[0]));
  /** The protected name at `[i, e)` is written, or may be (it stands next to an expansion). */
  const nameWritten = (i: number, e: number): boolean => {
    let a = e;
    while (space(a)) a++;
    if (t[a] === '[') {
      const close = matchClose(t, a, '[', ']');
      if (close >= t.length) return true;
      // an expansion in the subscript: where it ends is not known, so any later write operator may be this one
      if (/[$`]/.test(t.slice(a, close))) return writeOps.some((m) => (m.index ?? 0) > a);
      a = close + 1;
      while (space(a)) a++;
    }
    if (ARITH_WRITE.test(t.slice(a))) return true;
    // GWP-726: `GIT_CONFIG_COUNT+$X+`: one or two operator characters glued to an expansion may become `++` or `+=`
    if (expansions && /^[-+*/%&^|<>]{1,2}[$`]/.test(t.slice(a))) return true;
    // `${X:-GIT_CONFIG_COUNT}=5`, `$(echo GIT_CONFIG_COUNT) = 5`: a `}` or `)` after the name may end an expansion whose
    // text ends with the name, which then stands right before what follows (not the `}` of `${GIT_CONFIG_COUNT}`)
    let c = a;
    if (!braceParam(i)) while (t[c] === '}' || t[c] === ')' || space(c)) c++;
    if (c > a && ARITH_WRITE.test(t.slice(c))) return true;
    let b = i;
    while (b > 0 && space(b - 1)) b--;
    const two = t.slice(Math.max(0, b - 2), b);
    if (two === '++' || two === '--') return true;
    // in a value, a name with a `)`, `}` or backtick after it may stand inside an expansion (`$(echo GIT_CONFIG_COUNT;
    // true)=5`, `++${X:-GIT_CONFIG_COUNT}`) whose text the guard cannot cut out; in arithmetic those are mostly grouping
    // parentheses, and a write operator after them is judged below
    const inside = !expansions && !braceParam(i) && /[)}`]/.test(t.slice(a));
    const glued = t[c] === '$' || t[c] === '`' || (b > 0 && expansionEnd(b - 1)) || inside;
    return glued && (expansions || writeOps.length > 0 || cut >= 0);
  };
  for (let i = 0; i < t.length; i++) {
    const start = nameStart(i);
    const param = t[i - 1] === '$' && /[A-Za-z_]/.test(t[i] ?? '');
    if (!start && !param) continue;
    const name = /^[A-Za-z_]\w*/.exec(t.slice(i))?.[0] as string;
    const end = i + name.length;
    if (start && arithProtected(name) && nameWritten(i, end)) return name;
    // `"$X"GIT_CONFIG_COUNT=0` and `$X\GIT_CONFIG_COUNT=0` arrive here as `$XGIT_CONFIG_COUNT=0`: the quote or backslash
    // that ended `$X` is gone, so where the parameter's name ends is not known; a protected name the run ends with may be
    // a name of its own, glued to the expansion
    if (param)
      for (let s = i + 1; s < end; s++) {
        const tail = t.slice(s, end);
        if (/^[A-Za-z_]/.test(tail) && arithProtected(tail) && nameWritten(s, end)) return tail;
      }
    i = end - 1;
  }
  if (!expansions) return null;
  // every write operator: its target is a plain name (judged above), or the guard cannot tell which variable it is
  for (const m of writeOps) {
    let p = m.index ?? 0;
    while (p > 0 && space(p - 1)) p--;
    if (t[p - 1] === ']') {
      let d = 0;
      let q = p - 1;
      for (; q >= 0; q--) {
        if (t[q] === ']') d++;
        else if (t[q] === '[' && --d === 0) break;
      }
      if (q < 0) return '$';
      p = q;
      while (p > 0 && space(p - 1)) p--;
    }
    if (p > 0 && expansionEnd(p - 1)) return '$';
    if (m[0] !== '++' && m[0] !== '--') continue;
    // `++`/`--` may also be a prefix: its target is what follows
    let n = (m.index ?? 0) + 2;
    while (space(n)) n++;
    if (t[n] === '$' || t[n] === '`') return '$';
    const after = /^[A-Za-z_]\w*/.exec(t.slice(n))?.[0];
    if (after !== undefined && /[$`]/.test(t[n + after.length] ?? '')) return '$';
  }
  return null;
}

/** GWP-723: arithmetic (let, (( )), $(( )), a subscript, an integer variable) that writes a protected git variable. */
const gitSessionArith = (name: string, how: string): GuardVerdict =>
  name === '$'
    ? loadsCode(
        `${how} that assigns to a variable named by an expansion`,
        "may change the session's git variables, and arithmetic may not change them; the DevOps guard cannot tell which variable it is",
        'Write the variable name out; leave the GIT_CONFIG_ variables as they are.',
      )
    : loadsCode(
        `${how} that changes \`${name}\``,
        "changes the session's git variables, and arithmetic may not change them: it takes away the git settings this session runs with (such as the protection of push), and git would then run with settings the guard did not see",
        'Leave the GIT_CONFIG_ variables as they are; reading them is fine (`(( GIT_CONFIG_COUNT == 0 ))`). Pass a setting as `git -c key=value` so it can be judged.',
      );

/** GWP-723: the subscript of `NAME[...]` or `NAME[...]=value`, null without one. */
const subscriptOf = (w: string): string | null => {
  const m = /^[A-Za-z_]\w*\[/.exec(w);
  if (!m) return null;
  const e = matchClose(w, m[0].length - 1, '[', ']');
  return w.slice(m[0].length, e);
};

/**
 * GWP-749: bash brace-expands the argument `args[k]` before the command reads it (`unset a[GIT_CONFIG_COUNT{,=0}]`
 * becomes `a[GIT_CONFIG_COUNT] a[GIT_CONFIG_COUNT=0]`): the subscripts or integer values it makes are not in the text.
 * Uses the word as written when the segment has it.
 */
function argBraces(seg: MaybeShellSegment, args: readonly string[], k: number): boolean {
  return braceExpands(rawWordAt(seg, seg.words.length - args.length + k) ?? (args[k] as string));
}

/**
 * GWP-723: `NAME[sub]=value` (in front of a command or as an argument of declare): the subscript is arithmetic, and so
 * may the value be (an integer variable, or a variable later used in arithmetic: `y=GIT_CONFIG_COUNT=0; (( y ))`).
 * `integer`: the value is surely arithmetic (`declare -i`), so an expansion as its target counts too; otherwise only a
 * named protected target does (`ARGS="$ARGS --verbose"` is a plain string).
 */
function arithAssign(w: string, how: string, integer = false): GuardVerdict | null {
  const sub = subscriptOf(w);
  const inSub = sub === null ? null : arithWrite(sub);
  if (inSub !== null) return gitSessionArith(inSub, 'An array subscript');
  const value = arithWrite(w.slice(w.indexOf('=') + 1), integer);
  if (value !== null) return gitSessionArith(value, how);
  // GWP-749: `y=${X:- $N|=0 }; (( y ))`, `y=${Y/y/ $N|=0}`: a write whose target is an expansion inside the default
  // word or the replacement text of a `${ }` (a plain value of text, such as `ARGS="$ARGS --x"`, is still read as text)
  if (!integer && /\$\{[^}]*?(?::?[-=?+]|\/)/.test(w)) {
    const fields = fieldsOf(w.slice(w.indexOf('=') + 1));
    if (fields !== null && arithWrite(fields.join(' ')) === '$') return gitSessionArith('$', how);
  }
  return null;
}

/**
 * GWP-723: the arithmetic in a command's arguments: declare/typeset/local/export/readonly values and `-i` of a protected
 * name, the subscripts of the names unset, read, mapfile, getopts, wait or printf -v write, and the operands of `[[`
 * that are evaluated as arithmetic (`-eq`-style tests, `-v`). `args` start after the command word.
 */
function gitSessionArithArgs(
  cmd: string,
  args: readonly string[],
  seg: MaybeShellSegment,
): GuardVerdict | null {
  if (/^(declare|typeset|local|export|readonly)$/.test(cmd)) {
    const integer = args.some((a) => /^-[a-zA-Z]*i/.test(a));
    for (let k = 0; k < args.length; k++) {
      const a = args[k] as string;
      if (a.startsWith('-') || a.startsWith('+')) continue;
      if (integer && arithProtected(a.replace(/[[=+][\s\S]*$/, '')))
        return gitSessionArith(a.replace(/[[=+][\s\S]*$/, ''), 'An integer declaration (`declare -i`)');
      if (isAssign(a)) {
        const r = arithAssign(a, 'A value for an integer variable', integer);
        if (r) return r;
        // GWP-749: `declare -i n=GIT_CONFIG_COUNT{,=0}` is brace-expanded into values the text does not show
        if (integer && argBraces(seg, args, k))
          return gitSessionArith('$', 'A value for an integer variable');
      }
      const sub = isAssign(a) ? null : subscriptOf(a);
      const inSub = sub === null ? null : arithWrite(sub);
      if (inSub !== null) return gitSessionArith(inSub, 'An array subscript');
      if (sub !== null && argBraces(seg, args, k)) return gitSessionArith('$', 'An array subscript');
    }
    return null;
  }
  if (/^(unset|read|mapfile|readarray|getopts|wait|printf)$/.test(cmd)) {
    for (let i = 0; i < args.length; i++) {
      const a = args[i] as string;
      // printf: only the name after -v; its other arguments are data
      if (cmd === 'printf' && args[i - 1] !== '-v' && !/^-v./.test(a)) continue;
      const sub = subscriptOf(cmd === 'printf' && a.startsWith('-v') ? a.slice(2) : a);
      const inSub = sub === null ? null : arithWrite(sub);
      if (inSub !== null) return gitSessionArith(inSub, 'An array subscript');
      if (sub !== null && argBraces(seg, args, i)) return gitSessionArith('$', 'An array subscript');
    }
    return null;
  }
  if (cmd === '[[') {
    const arithOp = (w: string | undefined): boolean => w !== undefined && /^-(eq|ne|lt|le|gt|ge)$/.test(w);
    for (let i = 0; i < args.length; i++) {
      const a = args[i] as string;
      const operands: (string | undefined)[] = arithOp(a)
        ? [args[i - 1], args[i + 1]]
        : a === '-v'
          ? [args[i + 1]]
          : [];
      // GWP-749: `[[ --${X:-GIT_CONFIG_COUNT = 5 } -eq 1 ]]` is one operand; an operand whose `${` does not close (a
      // lenient reading) is judged as well, since what it is compared with is not known
      if (unclosedBrace(a) >= 0) operands.push(a);
      for (const o of operands) {
        const name = o === undefined ? null : arithWrite(o);
        if (name !== null) return gitSessionArith(name, 'An arithmetic test in `[[ ]]`');
      }
    }
  }
  return null;
}

/**
 * GWP-723: the arithmetic a segment holds outside its command's arguments: `$(( ))`, `$[ ]`, `(( ))`, `for (( ))`, the
 * arithmetic parts of `${ }`, and the subscripts and values of the assignments in front of the command.
 */
function gitSessionArithSeg(seg: MaybeShellSegment): GuardVerdict | null {
  for (const a of seg.arith ?? []) {
    const name = arithWrite(a);
    if (name !== null)
      return gitSessionArith(name, 'Arithmetic (`(( ))`, `$(( ))`, a `for (( ))` header or `${ }`)');
  }
  // the assignments in front of the command (GWP-749: `n=${X:- GIT_CONFIG_COUNT = 5 }` is one word)
  const how = 'A value that may be evaluated as arithmetic';
  for (const a of seg.words) {
    if (!isAssign(a)) break;
    const r = arithAssign(a, how);
    if (r) return r;
  }
  return arithCodeSeg(seg);
}

/** GWP-735: an arithmetic comparison of `[[ ]]`. */
const ARITH_TEST_OP = /^-(eq|ne|lt|le|gt|ge)$/;
const ARITH_TEST = 'An arithmetic test in `[[ ]]`';

/**
 * GWP-735: the end (the `]`) of the subscript of `NAME[sub]=…` or `NAME[sub]+=…`, with nested brackets and quoted runs
 * skipped (`a['b[$(x)]']=v`); -1 when `w` is not such an assignment.
 */
function assignSubscriptEnd(w: string): number {
  const m = /^[A-Za-z_]\w*\[/.exec(w);
  if (!m) return -1;
  const e = matchClose(w, m[0].length - 1, '[', ']');
  return e < w.length && /^\+?=/.test(w.slice(e + 1)) ? e : -1;
}

/** GWP-735: the `[key]` of each element of an array literal `NAME=(…)` or `NAME+=(…)` (raw text, quotes kept). */
function arrayLiteralKeys(raw: string): string[] {
  const m = /^[A-Za-z_]\w*\+?=\(/.exec(raw);
  if (!m) return [];
  const keys: string[] = [];
  for (let i = m[0].length; i < raw.length; i++) {
    const ch = raw[i] as string;
    if (ch === '\\') i++;
    else if (ch === "'" || ch === '"') {
      // a quoted run of an element value
      const q = ch;
      for (i++; i < raw.length && raw[i] !== q; i++) if (q === '"' && raw[i] === '\\') i++;
    } else if (ch === '[' && /[(\s]/.test(raw[i - 1] as string)) {
      const e = matchClose(raw, i, '[', ']');
      if (/^\+?=/.test(raw.slice(e + 1))) keys.push(raw.slice(i, e + 1));
      i = e;
    }
  }
  return keys;
}

/** GWP-735: the raw text of word `i` of the segment, or null when the segment holds no raw words for its words. */
const rawWordAt = (seg: MaybeShellSegment, i: number): string | null =>
  seg.rawWords !== undefined && seg.rawWords.length === seg.words.length ? (seg.rawWords[i] ?? null) : null;

/**
 * GWP-735: a command's arguments that bash evaluates as arithmetic and that hold a command (`arithTextRefusal`): every
 * `let` argument, the operands of the arithmetic tests of `[[ ]]` (also a `( … )` group word holding one) and the name
 * after `-v` there and in `test`/`[`, the names given to `unset`, `read`, `mapfile`, `readarray`, `getopts`, `wait` and
 * `printf -v`, and the subscripts and array-literal keys of `declare`/`typeset`/`local`/`export`/`readonly` arguments.
 * Their values are GWP-732's. `args` start after the command word.
 */
function arithCodeArgs(cmd: string, args: readonly string[], seg: MaybeShellSegment): GuardVerdict | null {
  const cooked = (t: string | undefined, how: string) =>
    t === undefined ? null : arithTextRefusal(t, how, false);
  if (cmd === 'let') {
    for (const a of args) {
      const r = cooked(a, '`let`');
      if (r) return r;
    }
    return null;
  }
  if (/^(declare|typeset|local|export|readonly)$/.test(cmd)) {
    const at = seg.words.length - args.length;
    for (let k = 0; k < args.length; k++) {
      const a = args[k] as string;
      if (a.startsWith('-') || a.startsWith('+')) continue;
      // `declare "a[\$(cmd)]=v"`: bash evaluates the subscript after quote removal, so the cooked left side counts
      const m = /^[A-Za-z_]\w*\[/.exec(a);
      const lhs = m ? a.slice(0, matchClose(a, m[0].length - 1, '[', ']') + 1) : undefined;
      const r = cooked(lhs, `An array subscript in an argument of \`${cmd}\``);
      if (r) return r;
      for (const key of arrayLiteralKeys(rawWordAt(seg, at + k) ?? a)) {
        const rk = arithTextRefusal(key, 'An array-literal key', true);
        if (rk) return rk;
      }
    }
    return null;
  }
  if (/^(unset|read|mapfile|readarray|getopts|wait)$/.test(cmd)) {
    // every word that is not an option: a name bash may evaluate, or data around it (fail closed)
    for (const a of args) {
      if (a.startsWith('-')) continue;
      const r = cooked(a, `A name given to \`${cmd}\``);
      if (r) return r;
    }
    return null;
  }
  if (cmd === 'printf') {
    for (let i = 0; i < args.length; i++) {
      const a = args[i] as string;
      const name = a === '-v' ? args[i + 1] : /^-v./.test(a) ? a.slice(2) : undefined;
      const r = cooked(name, 'A name given to `printf -v`');
      if (r) return r;
      if (!a.startsWith('-')) break;
    }
    return null;
  }
  if (cmd === 'test' || cmd === '[') {
    for (let i = 0; i < args.length; i++) {
      const r = args[i] === '-v' ? cooked(args[i + 1], `A name given to \`${cmd} -v\``) : null;
      if (r) return r;
    }
    return null;
  }
  if (cmd === '[[') {
    for (let i = 0; i < args.length; i++) {
      const a = args[i] as string;
      const r = ARITH_TEST_OP.test(a)
        ? (cooked(args[i - 1], ARITH_TEST) ?? cooked(args[i + 1], ARITH_TEST))
        : a === '-v'
          ? cooked(args[i + 1], 'A name given to `[[ -v ]]`')
          : // `[[ ( 'a[$(cmd)]' -eq 1 ) ]]`: the group is one word; only one with an arithmetic test counts
            a.startsWith('(') && /(^|\s)-(eq|ne|lt|le|gt|ge)(\s|$)/.test(a)
            ? cooked(a, ARITH_TEST)
            : null;
      if (r) return r;
    }
  }
  return null;
}

/**
 * GWP-735: `[[ x && 1 -eq 'a[$(cmd)]' ]]`: the lexer splits `[[ ]]` at `&&` and `||`, so a part after them is a segment
 * of its own whose command word is not `[[`. The operands next to each arithmetic test word are read as in `[[ ]]`
 * (GWP-723's protected names first). Outside `[[ ]]` such a segment is a program called with `-eq`, and only an
 * operand that holds a command in a subscript is refused there.
 */
function testPartArith(seg: MaybeShellSegment): GuardVerdict | null {
  if ((seg.opBefore !== '&&' && seg.opBefore !== '||') || seg.words[0] === '[[') return null;
  for (let i = 0; i < seg.words.length; i++) {
    if (!ARITH_TEST_OP.test(seg.words[i] as string)) continue;
    for (const o of [seg.words[i - 1], seg.words[i + 1]]) {
      if (o === undefined) continue;
      const name = arithWrite(o);
      if (name !== null) return gitSessionArith(name, ARITH_TEST);
      const r = arithTextRefusal(o, ARITH_TEST, false);
      if (r) return r;
    }
  }
  return null;
}

/**
 * GWP-735: the arithmetic text a segment holds outside its command's arguments that holds a command: each `seg.arith`
 * entry (raw), the raw subscripts and array-literal keys of the assignments in front of the command (or alone), and the
 * parts of a `[[ ]]` after `&&`/`||`. A live substitution in raw text is judged as a command, not here.
 */
function arithCodeSeg(seg: MaybeShellSegment): GuardVerdict | null {
  const arith = seg.arith ?? [];
  for (let i = 0; i < arith.length; i++) {
    const r = arithTextRefusal(
      arith[i] as string,
      seg.arithWhat?.[i] ?? 'Arithmetic (`(( ))`, `$(( ))`, a `for (( ))` header or `${ }`)',
      true,
    );
    if (r) return r;
  }
  for (let k = 0; k < seg.words.length; k++) {
    const w = seg.words[k] as string;
    const raw = rawWordAt(seg, k);
    const end = assignSubscriptEnd(raw ?? w);
    if (!isAssign(w) && end < 0) break;
    // `a['$(cmd)']=v` runs cmd; a live `a[$(date +%s)]=1` is judged as the command it is. Without the raw word the
    // quotes are gone, so the cooked text is read instead (fail closed)
    if (end >= 0) {
      const lhs = (raw ?? w).slice(0, end + 1);
      const r = arithTextRefusal(lhs, 'An array subscript', raw !== null);
      if (r) return r;
    }
    for (const key of arrayLiteralKeys(raw ?? w)) {
      const r = arithTextRefusal(key, 'An array-literal key', true);
      if (r) return r;
    }
  }
  return testPartArith(seg);
}

/**
 * GWP-692: `unset GIT_CONFIG_COUNT`, `export -n GIT_CONFIG_COUNT`, `declare +x GIT_CONFIG_KEY_0`, `local GIT_CONFIG_COUNT`:
 * the session's git settings unset or hidden from the programs the shell starts. `words` start at the builtin.
 */
function gitSessionUnset(words: readonly string[]): GuardVerdict | null {
  const cmd = baseName(words[0] ?? '');
  const args = words.slice(1);
  // GWP-749: `unset GIT_CONFIG_COUNT[0]` unsets the scalar, `unset GIT_CONFIG_COUNT{,_X}` is brace-expanded first
  // and `unset $X""GIT_CONFIG_COUNT` (the quote that ended `$X` is gone here): a session variable glued to an expansion
  const glued = (a: string): string[] =>
    a.includes('$')
      ? [...a.matchAll(/[A-Za-z_]\w*/g)].flatMap((m) => m[0].split('').map((_, s) => m[0].slice(s)))
      : [];
  // GWP-750: `unset {a,GIT_CONFIG_COUNT}`: every name the brace expansion makes; a bare name among them (no `=`) is
  // one `local` hides too. A word with more words than the guard reads counts as a session variable (fail closed).
  const braced = args.flatMap((a) => (a.includes('{') ? (braceWords(a) ?? [a]) : []));
  const bareBraced = braced.filter((n) => !n.includes('='));
  const overflow = args.find((a) => a.includes('{') && braceWords(a) === null);
  const names = args
    .flatMap((a) => [a.replace(/[=+[{][\s\S]*$/, ''), ...glued(a)])
    .concat(braced.map((n) => n.replace(/[=+[][\s\S]*$/, '')))
    .filter((n) => GIT_SESSION_VARS.test(n))
    .concat(overflow === undefined ? [] : [overflow]);
  if (names.length === 0) return null;
  const opts = args.filter((a) => /^[-+]/.test(a));
  const drops =
    cmd === 'unset' ||
    cmd === 'local' ||
    (cmd === 'export' && opts.some((o) => /^-[a-z]*n/.test(o))) ||
    (/^(declare|typeset)$/.test(cmd) && opts.some((o) => /^\+[a-z]*x/.test(o)));
  if (!drops) return null;
  // `local X=1` is an assignment, judged by the assignment rules; a bare `local X` hides the session's value
  const name = names.find(
    (n) => cmd !== 'local' || args.includes(n) || bareBraced.includes(n) || n === overflow,
  );
  return name === undefined ? null : gitSessionDropped(name, `\`${cmd}\` of`);
}

/** GWP-692: `env -u GIT_CONFIG_COUNT`, `env --unset=GIT_CONFIG_KEY_0`: the session's git settings unset for a program. */
function gitSessionEnvUnset(words: readonly string[], k: number): GuardVerdict | null {
  for (let i = k + 1; i < words.length; i++) {
    const w = words[i] as string;
    if (!w.startsWith('-') || w === '--') break;
    const joined = /^(?:-u|--unset=)(.+)$/.exec(w)?.[1];
    const name = joined ?? (w === '-u' || w === '--unset' ? words[i + 1] : undefined);
    if (name !== undefined && GIT_SESSION_VARS.test(name)) return gitSessionDropped(name, '`env -u` of');
  }
  return null;
}

/** GWP-692: `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=...`, `GIT_EXEC_PATH=/tmp/x`: git settings or helpers off the line. */
/**
 * GWP-749: `{NAME}>file` (any redirect operator) stores the new descriptor number in NAME, like `NAME=10`: refused where
 * a plain assignment of NAME is refused. A subscript (`{a[GIT_CONFIG_COUNT=7]}>x`) is evaluated as arithmetic.
 */
function fdVarRefusal(target: string, c: Ctx, seg: Segment): GuardVerdict | null {
  return varWriteRefusal(target, null, c, seg);
}

/**
 * GWP-750: the one answer to "may this line set the variable `target`?" for every way bash sets a variable other than a
 * plain assignment: a `{NAME}` redirect, `read`, `mapfile`, `getopts`, `printf -v`, `wait -p`, `coproc NAME`, `for`,
 * `select`, a nameref, `${NAME=word}` and a bare `export` of a name the line wrote. It asks the plain assignment's own
 * rules (`assignRefusal`, and `gitLoadVarRefusal` because the value may be exported), so there is no list of its own.
 * `target` may carry a subscript, which bash evaluates as arithmetic. `value` is the text the variable gets when the line
 * shows it, null when it is only known at run time: that is judged as GWP-749's placeholder `10` built at run time, never
 * as an empty value (every value rule allows an empty value).
 */
function varWriteRefusal(
  target: string,
  value: string | null,
  c: Ctx,
  seg: Segment,
  how = 'A subscript of a `{NAME}` redirect',
  exported = true,
  written?: WrittenValue,
): GuardVerdict | null {
  const sub = subscriptOf(target);
  const inSub = sub === null ? null : arithWrite(sub);
  if (inSub !== null) return gitSessionArith(inSub, how);
  const w = `${target.replace(/\[[\s\S]*$/, '')}=${value ?? '10'}`;
  return (
    assignRefusal(w, c, seg, written?.dyn ?? value === null, false, written) ??
    (exported ? gitLoadVarRefusal(w) : null)
  );
}

/** GWP-750: a variable a builtin writes. `dyn`: the name itself is built when the line runs (`read $N`). */
interface WriterTarget {
  target: string;
  value: string | null;
  dyn: boolean;
  /** The word as written, for the variable expander; null when the name is glued to an option (`-a$N`). */
  raw: string | null;
}

/**
 * GWP-750: the options of the builtins that write a variable named by an option (bash `internal_getopt`): `arg` letters
 * take an argument, `name` is the letter whose argument is the variable.
 */
const WRITER_OPTIONS: Record<string, { arg: string; name?: string; flags: string }> = {
  read: { arg: 'dinNptu', name: 'a', flags: 'eErs' },
  mapfile: { arg: 'dnOsucC', flags: 't' },
  readarray: { arg: 'dnOsucC', flags: 't' },
  wait: { arg: '', name: 'p', flags: 'fn' },
};

const VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]*(\[[\s\S]*\])?$/;

/**
 * GWP-750: the variables `read`, `mapfile`/`readarray`, `getopts`, `printf -v`, `wait -p`, `for` and `select` write, with
 * the value when the line shows it. `words` start at the command word, which is word `k` of `seg`. Options are read like
 * bash reads them: glued arguments (`-aV`, `-vV`), `--`, options only before the operands; an unknown option makes every
 * later word a possible target (fail closed). `mapfile -C`'s callback is returned to be judged as a command.
 */
function writerTargets(
  words: readonly string[],
  seg: MaybeShellSegment,
  k: number,
): { targets: WriterTarget[]; callback?: string } {
  const cmd = baseName(words[0] ?? '');
  const targets: WriterTarget[] = [];
  const dynAt = (i: number) => seg.dyn?.[k + i] === true || seg.glob?.[k + i] === true;
  const add = (i: number, target: string, value: string | null, glued = false) => {
    const dyn = dynAt(i);
    if (!dyn && !VAR_NAME.test(target)) return;
    targets.push({ target, value, dyn, raw: glued ? null : (rawWordAt(seg, k + i) ?? target) });
  };
  if (cmd === 'for' || cmd === 'select') {
    const name = words[1];
    if (name === undefined || name.startsWith('((')) return { targets };
    const inAt = words.indexOf('in', 2);
    if (inAt !== 2) add(1, name, null);
    else for (let i = 3; i < words.length; i++) add(1, name, dynAt(i) ? null : (words[i] as string));
    return { targets };
  }
  if (cmd === 'printf') {
    // only a first option `-v`: `printf -- -v x` prints `-v`
    const a = words[1] ?? '';
    if (!a.startsWith('-v')) return { targets };
    const glued = a.length > 2;
    const name = glued ? a.slice(2) : words[2];
    if (name === undefined) return { targets };
    let f = glued ? 2 : 3;
    if (words[f] === '--') f++;
    const fmt = words[f];
    const args = words.slice(f + 1);
    const visible = (i: number) => !dynAt(i);
    let value: string | null = null;
    if (fmt !== undefined && visible(f)) {
      if (args.length === 0 && !/[%\\]/.test(fmt)) value = fmt;
      else if (fmt === '%s' && args.length === 1 && visible(f + 1)) value = args[0] as string;
    }
    add(glued ? 1 : 2, name, value, glued);
    return { targets };
  }
  if (cmd === 'getopts') {
    let i = 1;
    if (words[i] === '--') i++;
    if (words[i + 1] !== undefined) add(i + 1, words[i + 1] as string, null);
    return { targets };
  }
  const spec = WRITER_OPTIONS[cmd];
  if (spec === undefined) return { targets };
  let callback: string | undefined;
  let i = 1;
  for (; i < words.length; i++) {
    const w = words[i] as string;
    if (w === '--') {
      i++;
      break;
    }
    if (!w.startsWith('-') || w === '-') break;
    let unknown = false;
    for (let j = 1; j < w.length; j++) {
      const l = w[j] as string;
      if (l === spec.name || spec.arg.includes(l)) {
        const glued = j + 1 < w.length;
        const arg = glued ? w.slice(j + 1) : words[++i];
        if (arg !== undefined && l === spec.name) add(i, arg, null, glued);
        if (arg !== undefined && l === 'C' && cmd !== 'read') callback = arg;
        break;
      }
      if (!spec.flags.includes(l)) unknown = true;
    }
    if (unknown) {
      // an option the guard does not know: every later word may be a variable it writes
      for (let r = i + 1; r < words.length; r++) add(r, words[r] as string, null);
      return { targets, ...(callback !== undefined ? { callback } : {}) };
    }
  }
  if (cmd !== 'wait') for (; i < words.length; i++) add(i, words[i] as string, null);
  return { targets, ...(callback !== undefined ? { callback } : {}) };
}

/** GWP-750: a `${NAME=word}` or `${NAME:=word}` in a text: bash sets NAME to the word when it is unset (or empty). */
interface AssignDefault {
  target: string;
  value: string | null;
  rawDefault: string;
  /** `${!N:=word}`: the variable set is the one N names. */
  indirect: boolean;
}

const ASSIGN_DEFAULT = /^\$\{(!?)([A-Za-z_][A-Za-z0-9_]*)(\[[^\]]*\])?(:?=)/;

/**
 * GWP-750: every `${NAME=word}` / `${NAME:=word}` bash may expand in `text`, nested ones included. Single-quoted text,
 * `$'…'` and a backslash-escaped `$` are skipped only outside double quotes and outside any `${ }` (bash writes in
 * `"'${V:=x}'"`); where the reading is unsure the text is scanned, which can only find more.
 */
function assignDefaults(text: string): AssignDefault[] {
  const out: AssignDefault[] = [];
  let dq = false;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (ch === '\\') {
      i++;
      continue;
    }
    if (depth === 0 && !dq && ch === "'") {
      // `'…'` and `$'…'` (with its backslash escapes)
      const ansi = i > 0 && text[i - 1] === '$';
      let j = i + 1;
      while (j < text.length && text[j] !== "'") j += ansi && text[j] === '\\' ? 2 : 1;
      i = j;
      continue;
    }
    if (depth === 0 && ch === '"') {
      dq = !dq;
      continue;
    }
    if (ch === '$' && text[i + 1] === '{') {
      const m = ASSIGN_DEFAULT.exec(text.slice(i, i + 4096));
      if (m) {
        const from = i + m[0].length;
        const close = matchClose(text, i + 1, '{', '}');
        const rawDefault = text.slice(from, close);
        out.push({
          target: `${m[2]}${m[3] ?? ''}`,
          value: /^[^$`'"\\*?[\]{}]*$/.test(rawDefault) ? rawDefault : null,
          rawDefault,
          indirect: m[1] === '!',
        });
      }
      depth++;
      i++;
      continue;
    }
    if (ch === '}' && depth > 0) depth--;
  }
  return out;
}

/** GWP-750: a variable name the guard cannot read: it may be one a plain assignment may not set. */
const dynNameRefusal = (raw: string): GuardVerdict =>
  loadsCode(
    `A variable name built at run time (\`${raw.slice(0, 80)}\`)`,
    'may name a variable the guard protects (git helpers, a pager, the shell startup file)',
    'Write the variable name out.',
  );

/**
 * GWP-750: `${NAME:=word}` / `${NAME=word}` in any text of the segment sets NAME: refused where a plain assignment of NAME
 * is. A default with a command in an array subscript is refused for any name, like the plain assignment `x='a[$(id)]'`.
 */
function assignDefaultRefusal(seg: MaybeShellSegment, c: Ctx): GuardVerdict | null {
  for (const text of [seg.raw, ...(seg.rawWords ?? [])]) {
    if (!text.includes('${')) continue;
    for (const d of assignDefaults(text)) {
      const plain = subscriptAssign(`x=${d.rawDefault.replace(/['"]/g, '')}`);
      if (plain) return plain;
      if (d.indirect) {
        for (const v of lookupVar(d.target, c)) {
          if (v === null || !VAR_NAME.test(v)) return dynNameRefusal(`\${!${d.target}}`);
          const r =
            varWriteRefusal(v, d.value, c, seg, 'A subscript of a `${NAME:=word}` name') ??
            integerWriterRefusal('${NAME:=word}', v, d.value, c, seg);
          if (r) return r;
        }
        continue;
      }
      const r =
        varWriteRefusal(d.target, d.value, c, seg, 'A subscript of a `${NAME:=word}` name') ??
        integerWriterRefusal('${NAME:=word}', d.target, d.value, c, seg);
      if (r) return r;
    }
  }
  return null;
}

const DECLARERS = /^(declare|typeset|local)$/;

/** GWP-752: built-in variables bash starts with the integer attribute and that a write can set (bash 5.3 `declare -pi`). */
const BASH_INTEGER_VARS = ['OPTIND', 'RANDOM', 'SRANDOM', 'HISTCMD'];

/** GWP-752: the names that may carry the integer attribute on a command line. */
interface IntegerNames {
  names: Set<string>;
  /** A declaration whose operand is built at run time: any name may be an integer. */
  any: boolean;
  /** How often each name-like piece occurs in the line, quotes and backslashes dropped. */
  tokens: Map<string, number>;
}

const NAME_RUN = /[A-Za-z_][A-Za-z0-9_]*/g;
/** GWP-752: a word that assigns (`X=…`, `a[1]=…`, `X+=…`): it stays in front of the command word. */
const ASSIGNMENT_WORD = /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/;
/** GWP-752: words after which bash still looks for a command word. */
const INT_SCAN_KEYWORDS = new Set([
  'if',
  'then',
  'else',
  'elif',
  'do',
  'while',
  'until',
  '!',
  'time',
  'coproc',
]);
/** GWP-752: commands that run the next word as a command, possibly a builtin, after their own flags. GWP-766: `trap` too. */
const INT_SCAN_WRAPPERS = new Set([
  'command',
  'builtin',
  'eval',
  'trap',
  'exec',
  'time',
  'nohup',
  'env',
  'nice',
]);

/**
 * GWP-752: the words and operator characters of a flattened line for the integer scan. `$(` opens a nested text like
 * `(`; a simple `${…}` (no blank, no brace inside) becomes one `$…` word, so `${x} -i n` reads as a run-time command word.
 */
function integerScanTokens(flat: string): string[] {
  const words = flat
    .replace(/\$\{([^\s{}]*)\}/g, (_m, inner: string) => `$${inner.replace(/[^A-Za-z0-9_]/g, '_')}`)
    .replace(/\$\(/g, ' ( ');
  return words.match(/[;&|(){}<>`\n]|[^\s;&|(){}<>`]+/g) ?? [];
}

/**
 * GWP-752: which tokens stand where bash looks for a command word (start of a command, after a separator, a keyword,
 * a wrapper such as `command`, assignments or a redirection). Only a word built at run time there may be `declare`; an
 * argument such as `"$f"` may not. `(`, `$(` and a backtick open a nested text whose end gives back the state before it
 * (`cp $(pwd)/$a $b`); with `case` on the line a `)` may end a pattern, so every `)` starts a command again.
 */
function commandPositions(toks: readonly string[], sep: (t: string) => boolean): boolean[] {
  const at: boolean[] = [];
  const outer: boolean[] = [];
  const hasCase = toks.includes('case');
  let tick = false;
  let cmd = true;
  let wrapper = false;
  let target = false;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i] as string;
    at.push(cmd && !target && !sep(t));
    const next = toks[i + 1];
    // a descriptor number in front of a redirection (`2>f $x -i n`) is not the command word
    if (/^[0-9]+$/.test(t) && (next === '<' || next === '>')) continue;
    if (t === '<' || t === '>') {
      target = true;
      continue;
    }
    if (t === '(' || (t === '`' && !tick)) {
      if (t === '`') tick = true;
      outer.push(cmd);
      cmd = true;
    } else if (t === '`' || (t === ')' && !hasCase && outer.length > 0)) {
      if (t === '`') tick = false;
      cmd = outer.pop() ?? true;
    } else if (sep(t)) cmd = true;
    else if (target) {
      // the file name of a redirection; a command word may still follow it (`>f $x -i n`)
      target = false;
      continue;
    } else if (!cmd) continue;
    else if (INT_SCAN_KEYWORDS.has(t) || INT_SCAN_WRAPPERS.has(t)) {
      wrapper = INT_SCAN_WRAPPERS.has(t);
      continue;
    } else if (wrapper && t.startsWith('-')) continue;
    else if (!ASSIGNMENT_WORD.test(t)) cmd = false;
    wrapper = false;
    target = false;
  }
  return at;
}

/** GWP-760: a redirection operator, longest first. `<(` and `>(` are process substitutions, never one. */
const REDIRECT_OP = /^(?:&>>|&>|<<<|<<-|<<|<>|<&|>&|>>|>\||<|>)/;
/** GWP-760: a descriptor number or a `{NAME}`/`{NAME[sub]}` written as a whole word right before the operator. */
const REDIRECT_FD = /(?:^|(?<=[\s;&|()<>]))(?:[0-9]+|\{[A-Za-z_]\w*(?:\[[^\]]*\])?\})$/;
/** GWP-760: the characters that end an unquoted shell word. */
const WORD_END = /[\s;&|()<>]/;

/**
 * GWP-760: the index after the shell word that starts at `from`: it ends at an unquoted blank or operator character and
 * skips `\x`, quoted runs, backticks, `$( )` and `${ }`. Unterminated means the end of the text (fail closed).
 */
function wordEnd(s: string, from: number): number {
  let j = from;
  while (j < s.length) {
    const c = s[j] as string;
    if (WORD_END.test(c)) return j;
    if (c === '\\') j += 2;
    else if (c === "'") j = closingQuote(s, j + 1, "'", false) + 1;
    else if (c === '$' && s[j + 1] === "'") j = closingQuote(s, j + 2, "'", true) + 1;
    else if (c === '"') j = closingQuote(s, j + 1, '"', true) + 1;
    else if (c === '`') j = closingQuote(s, j + 1, '`', true) + 1;
    else if (c === '$' && s[j + 1] === '(') j = matchClose(s, j + 1, '(', ')') + 1;
    else if (c === '$' && s[j + 1] === '{') j = matchClose(s, j + 1, '{', '}') + 1;
    else j++;
  }
  return s.length;
}

/** GWP-760: the index of the quote that closes a run started before `from`, `\x` skipped when `escapes`; else the end. */
function closingQuote(s: string, from: number, quote: string, escapes: boolean): number {
  for (let j = from; j < s.length; j++) {
    const c = s[j];
    if (escapes && c === '\\') j++;
    else if (c === quote) return j;
  }
  return s.length;
}

/** GWP-766: `case` and `esac` as whole words. */
const CASE_WORD = /(?<![A-Za-z0-9_])case(?![A-Za-z0-9_])/g;
const ESAC_WORD = /(?<![A-Za-z0-9_])esac(?![A-Za-z0-9_])/g;

/** GWP-766: whether `s` holds more `case` than `esac` words outside quotes: a case is still open. */
function openCase(s: string): boolean {
  const bare = s.replace(/\\[\s\S]|'[^']*'|"(?:\\[\s\S]|[^"\\])*"/g, ' ');
  return (bare.match(CASE_WORD)?.length ?? 0) > (bare.match(ESAC_WORD)?.length ?? 0);
}

/**
 * GWP-766: the `)` that ends the substitution whose `(` is at `open`. The `)` of a case pattern is not its end: while the
 * text up to the `)` found holds an open `case`, the next unmatched `)` is taken. No end: the text's length (fail closed).
 */
function substitutionEnd(s: string, open: number): number {
  let end = matchClose(s, open, '(', ')');
  while (end < s.length && openCase(s.slice(open + 1, end))) {
    let d = 0;
    let next = s.length;
    for (let j = end + 1; j < s.length; j++) {
      const ch = s[j] as string;
      if (ch === '\\') j++;
      else if (ch === "'" || ch === '"') j = closingQuote(s, j + 1, ch, ch === '"');
      else if (ch === '(') d++;
      else if (ch === ')' && d-- === 0) {
        next = j;
        break;
      }
    }
    end = next;
  }
  return end;
}

/**
 * GWP-760: quote removal for one level of a word: `'…'` gives its content, `"…"` gives its content with its escapes
 * taken out (`$( )` and backticks inside are copied raw), `\x` gives `x`. The value is shorter than the word.
 * GWP-766: `$'…'` gives its content decoded as bash decodes it (`$'decl\x61re'` is `declare`), `$"…"` is read as `"…"`.
 */
function wordValue(span: string): string {
  let out = '';
  for (let j = 0; j < span.length; ) {
    const c = span[j] as string;
    if (c === '\\') {
      out += span[j + 1] ?? '';
      j += 2;
    } else if (c === "'") {
      const e = closingQuote(span, j + 1, "'", false);
      out += span.slice(j + 1, e);
      j = e + 1;
    } else if (c === '$' && span[j + 1] === "'") {
      const e = closingQuote(span, j + 2, "'", true);
      out += decodeEscapes(span.slice(j + 2, e), 'ansi-c');
      j = e + 1;
    } else if (c === '"' || (c === '$' && span[j + 1] === '"')) {
      const from = c === '$' ? j + 2 : j + 1;
      const e = closingQuote(span, from, '"', true);
      out += span.slice(from, e).replace(/\\(["\\`$])/g, '$1');
      j = e + 1;
    } else {
      out += c;
      j++;
    }
  }
  return out;
}

/** GWP-760: what the redirection walker moves out of a text, and whether it gave up on a level nested too deep. */
interface RedirectionWalk {
  moved: string[];
  /** GWP-766: the commands of each substitution, and each quoted value or array value, read as a line of its own. */
  extra: string[];
  deep: boolean;
}

/** GWP-766: a character that ends a word or a command where it stands unquoted (a quoted value is masked there). */
const VALUE_OPERATOR = /[;&|()<>[\]{}`\n]/;
const VALUE_MASK = /[;&|()<>[\]{}`\n]/g;
/** GWP-766: the same without braces, for a value that holds a `${ }` (it keeps its reading as a run-time word). */
const VALUE_MASK_KEEP_BRACES = /[;&|()<>[\]`\n]/g;
/** GWP-766: what stands in place of a substitution or an array value: a word known only at run time. */
const RUN_TIME_WORD = '$_';
/** GWP-766: the name and `=` of an array value (`a=(`, `a[1]+=(`) right before its `(`. */
const ARRAY_VALUE = /(?:^|(?<=[\s;&|()<>]))[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=$/;

/**
 * GWP-760: `s` with every redirection taken out (see `redirectionsOut`); each target, and each `{NAME}`, is pushed onto
 * `walk.moved`. Past `MAX_SHELL_NESTING` levels the text is kept as it is and `walk.deep` is set (fail closed). `${ }` is
 * copied as it is, so `${x}` keeps its reading as a run-time word.
 * GWP-766: a quoted word and a substitution are one word where they stand, and what they hold is read once more as a line
 * of its own (`walk.extra`). A `$( )`, `<( )`, `>( )`, backtick run or array value `a=( )` becomes a run-time word in
 * place, and its text goes to `walk.extra`. A quoted word becomes its value, walked again as a script; when the value
 * holds an operator character or a newline, each of those is masked in place and the value goes to `walk.extra` too, as
 * the argument of `:` (it is data, unless `eval`, `trap` or `bash -c` runs it). The level is then also put on
 * `walk.extra` with each masked value as it is, so a value that `eval` or `trap` joins with its neighbours is read there.
 * Each level returns both readings (`out` masked, `live` unmasked), and a quoted word puts its inner `live` into the
 * outer `live`, so the unmasked line of the outermost level is the reading of the text with no value masked at any
 * quoting level (`eval eval declare -i "'n;'"`).
 */
function walkLevel(s: string, walk: RedirectionWalk, depth: number): { out: string; live: string } {
  if (depth > MAX_SHELL_NESTING) {
    walk.deep = true;
    return { out: s, live: s };
  }
  const moved = walk.moved;
  let out = '';
  // the same text with each masked value put back as it is: bash joins the words of `eval` and `trap` (and of a value
  // a later level runs) into one script, where a quoted operator character does end a command or a word
  let live = '';
  let i = 0;
  const add = (text: string, asLive: string = text) => {
    out += text;
    live += asLive;
  };
  const aside = (open: number, end: number, lead: string) => {
    walk.extra.push(lead + withoutRedirections(s.slice(open, end), walk, depth + 1));
    add(RUN_TIME_WORD);
  };
  while (i < s.length) {
    const c = s[i] as string;
    const n = s[i + 1];
    if ((c === '<' || c === '>' || c === '$') && n === '(') {
      // a process substitution or a command substitution: its commands are a line of their own
      const end = substitutionEnd(s, i + 1);
      aside(i + 2, end, '');
      i = end + 1;
    } else if (c === '`') {
      const end = closingQuote(s, i + 1, '`', true);
      aside(i + 1, end, '');
      i = end + 1;
    } else if (c === '(' && ARRAY_VALUE.test(out)) {
      // an array value: its words are read as the arguments of a command of their own
      const end = matchClose(s, i, '(', ')');
      aside(i + 1, end, ': ');
      i = end + 1;
    } else if (c === '$' && n === '{') {
      const end = Math.min(matchClose(s, i + 1, '{', '}') + 1, s.length);
      add(s.slice(i, end));
      i = end;
    } else if (c === "'" || c === '"' || c === '\\' || (c === '$' && (n === "'" || n === '"'))) {
      // a quoted word: bash may run its value (`eval`, `bash -c`, `trap`), so its value is read as a script
      const end = Math.max(wordEnd(s, i), i + 1);
      // the inner level's unmasked reading goes into this level's `live`, so it holds at every quoting level
      const inner = walkLevel(wordValue(s.slice(i, end)), walk, depth + 1);
      const value = inner.out;
      if (VALUE_OPERATOR.test(value)) {
        add(value.replace(value.includes('${') ? VALUE_MASK_KEEP_BRACES : VALUE_MASK, '_'), inner.live);
        walk.extra.push(`: ${value}`);
      } else add(value, inner.live);
      i = end;
    } else if ((c === '<' || c === '>' || (c === '&' && n === '>')) && REDIRECT_OP.test(s.slice(i))) {
      const fd = REDIRECT_FD.exec(out);
      if (fd !== null) {
        // the descriptor holds no masked character, so it is the same suffix of `live`
        out = out.slice(0, fd.index);
        live = live.slice(0, live.length - fd[0].length);
        if (fd[0].startsWith('{')) moved.push(fd[0]);
      }
      i += (REDIRECT_OP.exec(s.slice(i)) as RegExpExecArray)[0].length;
      while (s[i] === ' ' || s[i] === '\t') i++;
      // the target: a process substitution as a whole, otherwise the word
      const end =
        (s[i] === '<' || s[i] === '>') && s[i + 1] === '(' ? substitutionEnd(s, i + 1) + 1 : wordEnd(s, i);
      const target = s.slice(i, Math.min(end, s.length));
      if (target !== '') moved.push(withoutRedirections(target, walk, depth + 1));
      add(' ');
      i = Math.max(end, i);
    } else {
      add(c);
      i++;
    }
  }
  // a masked value is also read where it stands, joined with its neighbours (`eval declare -i "n;"`)
  if (live !== out) walk.extra.push(live);
  return { out, live };
}

/** GWP-760: `walkLevel` with only the masked reading (the unmasked one is on `walk.extra` already when it differs). */
function withoutRedirections(s: string, walk: RedirectionWalk, depth: number): string {
  return walkLevel(s, walk, depth).out;
}

/**
 * GWP-760: the text for the integer scan with every redirection taken out: the descriptor, the operator and the whole
 * target word (quotes, escapes, expansions). bash allows a redirection anywhere in a command (`declare 2>&1 -i n`), and
 * there it would end the operands. Each target, and each `{NAME}`, is put back at the end as the argument of a command of
 * its own (`: target`). A here-string value and a command in a target are still read there, and every name keeps its
 * count. A word with quotes or backslashes is read again as a script, because `eval`, `bash -c` and `trap` run its value.
 * `deep` is set when a level was nested too deep to walk.
 * GWP-766: the lines of `walk.extra` (substitutions, array values, quoted values with an operator character) are put at
 * the end too, so a quoted `;` or a `$( )` among the operands no longer ends a declaration (`declare -i ';' n`).
 */
function redirectionsOut(text: string): { text: string; deep: boolean } {
  const walk: RedirectionWalk = { moved: [], extra: [], deep: false };
  const body = withoutRedirections(text, walk, 0);
  const lines = [...walk.extra, ...walk.moved.map((t) => `: ${t}`)];
  return { text: lines.length === 0 ? body : `${body}\n${lines.join('\n')}`, deep: walk.deep };
}

/** GWP-760: a word that declares, also as the value of an assignment (`X=declare`). */
const DECLARATION_WORD = /(^|=)(declare|typeset|local|export|readonly)$/;

/**
 * GWP-760: a word with more words than the brace reader reads may build a declaration only with an expansion, a letter
 * inside its braces (`d{e..e}clare`) or a declaration word once the braces and commas are gone (`de{,}clare`).
 */
function mayBuildDeclaration(w: string): boolean {
  return (
    /[$`]/.test(w) ||
    /\{[^}]*[A-Za-z]/.test(w) ||
    /(declare|typeset|local|export|readonly)/.test(w.replace(/[{},]/g, ''))
  );
}

/**
 * GWP-752: the names a command line gives the integer attribute through `declare`, `typeset` or `local` with `-i` (any
 * flag order or word, also in `eval`/`trap` strings, function bodies, `$( )` and `bash -c` texts, through a nameref, and
 * with a command word or flags built at run time), plus the built-in integer variables. bash evaluates a value written
 * into such a name as arithmetic, and an array subscript in it runs a command. The scan reads the raw text with quotes
 * and backslashes dropped: finding too much only refuses more. GWP-766: quoted values and substitutions are read in place
 * as one word and again as lines of their own.
 */
function integerNames(text: string): IntegerNames {
  let any = false;
  const long: string[] = [];
  // GWP-759: join continued lines first (bash removes a backslash-newline before it splits words), then drop quotes and
  // backslashes, and read each word as bash brace-expands it (`declare {-i,n}`, `declare -g{i,} n`, `declare -i {m,n}`).
  // GWP-760: redirections are taken out before the quotes are dropped (`declare 2>&1 -i n`, `declare >'a;b' -i n`)
  const walked = redirectionsOut(text.replace(/\\\n/g, ''));
  // nested too deep to take the redirections out: a declaration may hide there, so every name counts (fail closed)
  if (walked.deep) any = true;
  const joined = walked.text.replace(/\\([\s\S])/g, '$1').replace(/['"]/g, '');
  // the odd pieces are blanks and operator characters, kept as they are (`$(` stays one piece)
  const flat = joined
    .split(/([\s;&|()<>`]+)/)
    .map((w, n) => {
      if (n % 2 === 1 || w === '') return w;
      const words = braceWords(w);
      if (words !== null) return words.join(' ');
      // more words than the brace reader reads: judged below, once the line's command words are known
      long.push(w);
      return w;
    })
    .join('');
  // words, and each operator character as a token of its own (a declaration's operands end there)
  const toks = flat.replace(/\$\(/g, ' ( ').match(/[;&|(){}<>`\n]|[^\s;&|(){}<>`]+/g) ?? [];
  const sep = (t: string) => /^[;&|(){}<>`\n]$/.test(t);
  const names = new Set<string>(BASH_INTEGER_VARS);
  const refs: Array<[string, string | null]> = [];
  const tokens = new Map<string, number>();
  for (const t of toks) for (const m of t.match(NAME_RUN) ?? []) tokens.set(m, (tokens.get(m) ?? 0) + 1);
  const nameOf = (t: string) => /^[A-Za-z_][A-Za-z0-9_]*/.exec(t)?.[0] ?? null;
  const scan = integerScanTokens(flat);
  const atCommand = commandPositions(scan, sep);
  // a command word built at run time (`$x -i n`)
  const runTimeAt = (i: number) => {
    const t = scan[i] as string;
    return t.includes('$') && atCommand[i] === true && !ASSIGNMENT_WORD.test(t);
  };
  // GWP-760: a word with more words than the brace reader reads makes every name count only where it may hide a
  // declaration: the word itself may build one, or the line declares or runs a command word built at run time
  if (
    long.length > 0 &&
    (long.some(mayBuildDeclaration) || scan.some((t, i) => DECLARATION_WORD.test(t) || runTimeAt(i)))
  )
    any = true;
  for (let i = 0; i < scan.length; i++) {
    const t = scan[i] as string;
    // `declare`, `X=declare` (a command word from a variable), or a command word built at run time (`$x -i n`)
    if (!/(^|=)(declare|typeset|local)$/.test(t) && !runTimeAt(i)) continue;
    let integer = false;
    let nameref = false;
    let j = i + 1;
    for (; j < scan.length; j++) {
      const f = scan[j] as string;
      if (sep(f)) break;
      if (f === '--') {
        j++;
        break;
      }
      if (f.startsWith('$')) {
        // `declare $F n`, `declare $O`: the flags (or the whole declaration) are built at run time
        integer = true;
        any = true;
        continue;
      }
      if (!/^[-+]/.test(f)) break;
      if (f.startsWith('-') && /[i$]/.test(f)) integer = true;
      if (f.startsWith('-') && f.includes('n')) nameref = true;
    }
    for (; j < scan.length; j++) {
      const op = scan[j] as string;
      if (sep(op)) break;
      if (/^[-+]/.test(op)) continue;
      const name = nameOf(op);
      if (name === null) {
        if (integer) any = true;
        continue;
      }
      if (integer) names.add(name);
      if (nameref) {
        const target = op.startsWith(`${name}=`) ? nameOf(op.slice(name.length + 1)) : null;
        refs.push([name, target]);
      }
      if (!integer && !nameref) break;
    }
  }
  // `declare -n r=n; declare -i r` gives n the attribute; `declare -i n; declare -n r=n; read r` writes n through r
  for (let changed = true; changed; ) {
    changed = false;
    for (const [r, target] of refs) {
      if (target === null) continue;
      for (const [a, b] of [
        [r, target],
        [target, r],
      ] as const)
        if (names.has(a) && !names.has(b)) {
          names.add(b);
          changed = true;
        }
    }
  }
  return { names, any, tokens };
}

/** GWP-752: an optionally signed decimal number, the only value text arithmetic cannot run a command from. */
const PLAIN_NUMBER = /^[-+]?[0-9]+$/;
/** GWP-752: a name bash never fills itself (it fills only upper-case names and `_`). */
const PLAIN_LOWER_NAME = /^[a-z][a-z0-9_]*$/;

/**
 * GWP-752: a plain lower-case name as an integer value is evaluated as the value of that variable, recursively. It is
 * safe only when it is not protected, and occurs nowhere else on the line (no eval, trap, function, nameref or child
 * shell on it can have filled it with text).
 */
function plainIntegerName(name: string, c: Ctx, seg: Segment): boolean {
  return (
    PLAIN_LOWER_NAME.test(name) &&
    c.varsUnknown !== true &&
    c.intNames?.tokens.get(name) === 1 &&
    varWriteRefusal(name, null, c, seg) === null
  );
}

/**
 * GWP-752: the text `read`/`mapfile` store when the segment shows all of its input: one literal here-string and no other
 * input (no here-doc, file, descriptor or `-u`). Null when the input is only known when the line runs.
 */
function visibleInput(words: readonly string[], seg: MaybeShellSegment): string | null {
  const here = seg.herestrings ?? [];
  if (here.length !== 1 || (here[0] as { dyn: boolean }).dyn) return null;
  if ((seg.heredocs ?? []).length > 0 || (seg.inputs ?? []).length > 0) return null;
  // only the `<<<` itself: no `<file`, `<&3`, `<(…)`, `<>` around it
  if ((seg.raw.match(/</g) ?? []).length !== 3) return null;
  for (const w of words.slice(1)) {
    if (w === '--' || !w.startsWith('-')) break;
    if (w.includes('u')) return null;
  }
  return (here[0] as { text: string }).text;
}

/**
 * GWP-752: may `writer` store `value` (null: known only when the line runs) into `name`? Refused when the line may give
 * `name` the integer attribute, unless the value is a plain number or a plain lower-case name the line uses nowhere else.
 * `whole`: the value is a `read`/`mapfile` input text, which bash may split.
 */
function integerWriterRefusal(
  writer: string,
  name: string,
  value: string | null,
  c: Ctx,
  seg: Segment,
  whole?: { single: boolean },
): GuardVerdict | null {
  const ints = c.intNames;
  const base = name.replace(/\[[\s\S]*$/, '');
  if (!ints || !(ints.any || ints.names.has(base))) return null;
  if (value !== null) {
    if (whole === undefined) {
      if (PLAIN_NUMBER.test(value) || plainIntegerName(value, c, seg)) return null;
    } else {
      // split at any IFS, delimiter or count, digits and signs stay numbers or a harmless syntax error
      if (/^[\s0-9+-]*$/.test(value)) return null;
      const one = value.replace(/^[ \t]+|[ \t]*\n?$/g, '');
      if (whole.single && !ints.tokens.has('IFS') && plainIntegerName(one, c, seg)) return null;
    }
  }
  return loadsCode(
    `\`${writer}\` writing into \`${base}\``,
    'which may have the integer attribute on this line: bash evaluates the value as arithmetic, and an array subscript in it runs a command',
    'Write a plain number (or a plain lower-case name the line uses nowhere else) as the value, or drop the integer attribute.',
  );
}

/**
 * GWP-752: the integer rule for the variables a writer sets, the ones bash fills implicitly included (`REPLY` for `read`
 * without a name and for `select`, `MAPFILE`, `OPTARG`).
 */
function integerTargetsRefusal(
  words: readonly string[],
  seg: MaybeShellSegment,
  targets: readonly WriterTarget[],
  c: Ctx,
): GuardVerdict | null {
  const ints = c.intNames;
  if (!ints) return null;
  const cmd = baseName(words[0] ?? '');
  const writer = cmd === 'printf' ? 'printf -v' : cmd;
  const input =
    cmd === 'read' || cmd === 'mapfile' || cmd === 'readarray' ? visibleInput(words, seg) : undefined;
  const opts = words.slice(1).filter((w) => /^-[a-zA-Z]/.test(w));
  const single =
    cmd === 'read' &&
    targets.length === 1 &&
    !opts.some((o) => /[adnN]/.test(o.slice(1))) &&
    !targets[0]?.dyn;
  const judge = (name: string, value: string | null) =>
    input === undefined
      ? integerWriterRefusal(writer, name, value, c, seg)
      : integerWriterRefusal(writer, name, input, c, seg, { single });
  for (const t of targets) {
    if (!t.dyn) {
      const r = judge(t.target, cmd === 'getopts' ? null : t.value);
      if (r) return r;
      continue;
    }
    // a name built at run time: every name it may be
    if (t.raw === null) return dynNameRefusal(t.target);
    const res = resolveCommandWord(t.raw, false, c);
    if (res.unknown) return dynNameRefusal(t.raw);
    for (const name of res.cands.flat()) {
      const r = VAR_NAME.test(name) ? judge(name, null) : null;
      if (r) return r;
    }
  }
  const implicit: string[] = [];
  if (cmd === 'read' && targets.length === 0) implicit.push('REPLY');
  if ((cmd === 'mapfile' || cmd === 'readarray') && targets.length === 0) implicit.push('MAPFILE');
  if (cmd === 'getopts') implicit.push('OPTARG');
  if (cmd === 'select') implicit.push('REPLY');
  for (const name of implicit) {
    const r =
      cmd === 'read' || cmd === 'mapfile' || cmd === 'readarray'
        ? judge(name, null)
        : integerWriterRefusal(writer, name, null, c, seg);
    if (r) return r;
  }
  return null;
}

/**
 * GWP-750: `read`, `mapfile`, `getopts`, `printf -v`, `wait -p`, `for` and `select` may not set what a plain assignment
 * may not set; neither may a nameref, nor a bare `export NAME` of a variable the line wrote. `words` start at the command
 * word, word `k` of `seg`.
 */
function varWriterRefusal(
  words: readonly string[],
  seg: MaybeShellSegment,
  k: number,
  c: Ctx,
): GuardVerdict | null {
  const { targets, callback } = writerTargets(words, seg, k);
  for (const t of targets) {
    if (t.dyn) {
      if (t.raw === null) return dynNameRefusal(t.target);
      // `read {a,GIT_EXEC_PATH}`: bash makes two names of the word and sets both
      if (braceExpands(t.raw)) {
        const names = braceWords(t.target);
        if (names === null) return dynNameRefusal(t.raw);
        for (const name of names) {
          if (!VAR_NAME.test(name)) continue;
          const v = varWriteRefusal(name, null, c, seg, 'An array subscript');
          if (v) return v;
        }
      }
      const r = resolveCommandWord(t.raw, false, c);
      if (r.unknown) return dynNameRefusal(t.raw);
      for (const name of r.cands.flat()) {
        if (!VAR_NAME.test(name)) continue;
        const v = varWriteRefusal(name, null, c, seg, 'An array subscript');
        if (v) return v;
      }
      continue;
    }
    const v = varWriteRefusal(t.target, t.value, c, seg, 'An array subscript', c.lone !== true);
    if (v) return v;
  }
  // GWP-752: after the rules above, so a refusal they give keeps its reason; not lifted for a lone command
  const integer = integerTargetsRefusal(words, seg, targets, c);
  if (integer) return integer;
  // `mapfile -C callback`: bash runs the callback as a command
  if (callback !== undefined) {
    const v = judgeLine(`${callback} 0 x`, sameShell(c));
    if (v.decision === 'refused') return v;
  }
  return namerefRefusal(words, seg, k, c) ?? bareExportRefusal(words, c, seg);
}

/**
 * GWP-750: `declare -n r=GIT_EXEC_PATH` (also `typeset -n`, `local -n`): every later write to r writes the target. Refused
 * when the target is protected, and when there is none (`declare -n r`: the first write chooses the target). An option
 * built at run time (`declare -$F r=…`) is read with the values the line gave it; one the guard cannot know counts as
 * `-n`, and unquoted it may hold a whole `-n r=TARGET`, so it is refused.
 */
/** GWP-759: the option words and operands of `declare`/`typeset`/`local`, read as bash makes them. */
interface DeclOptions {
  /** `run`: the word is one of the values a run-time word may have; the values are alternatives, not words in a row. */
  args: Array<{ word: string; dyn: boolean; run?: boolean }>;
  /** Run-time words the guard cannot resolve (as written). */
  unknown: string[];
  /** A run-time word after a written-out `-n`: it stays refused, whatever it resolves to. */
  literalDyn?: string;
  /** Some reading of the words makes the declaration a name reference. */
  nameref: boolean;
}

/**
 * GWP-759 (taken from GWP-750's `namerefRefusal`): `F=n; declare -$F r=GIT_EXEC_PATH`, `O='-n r=PAGER'; declare $O`: a
 * word built at run time is read as the words bash makes of it; one the guard cannot know may be `-n` (and, unquoted, a
 * whole `-n r=TARGET`). `words` start at the declarer, word `k` of `seg`; `c` gives the values the line set so far.
 */
function declOptions(
  words: readonly string[],
  seg: MaybeShellSegment,
  k: number,
  c: Pick<Ctx, 'vars' | 'varsUnknown'>,
): DeclOptions {
  const args: DeclOptions['args'] = [];
  const unknown: string[] = [];
  // after a written-out `-n`, a word built at run time stays refused as it was before, whatever it resolves to
  let literal = false;
  for (const a of words.slice(1)) {
    if (/^-[a-zA-Z]+$/.test(a) && a.includes('n')) literal = true;
    else if (/^\+[a-zA-Z]+$/.test(a) && a.includes('n')) literal = false;
  }
  for (let i = 1; i < words.length; i++) {
    const a = words[i] as string;
    const raw = rawWordAt(seg, k + i);
    if (!seg.dyn?.[k + i] || isAssign(a)) {
      args.push({ word: a, dyn: seg.dyn?.[k + i] === true });
      continue;
    }
    if (literal) return { args, unknown, literalDyn: a, nameref: true };
    // without its raw text the word cannot be resolved: it counts as unknown
    const r = raw === null ? { cands: [], unknown: true } : resolveCommandWord(raw, false, c);
    if (r.unknown) unknown.push(raw ?? a);
    for (const w of r.cands.flat()) args.push({ word: w, dyn: false, run: true });
  }
  // `O=-n; [ -z x ] && O=+n; declare $O r=…`: a declaration is a nameref when any value of a run-time word makes one,
  // so a `+n` that comes from a run-time word never clears it
  let nameref = unknown.length > 0;
  for (const { word: a, run } of args) {
    if (/^-[a-zA-Z]+$/.test(a) && a.includes('n')) nameref = true;
    else if (/^\+[a-zA-Z]+$/.test(a) && a.includes('n') && unknown.length === 0 && !run) nameref = false;
  }
  return { args, unknown, nameref };
}

function namerefRefusal(
  words: readonly string[],
  seg: MaybeShellSegment,
  k: number,
  c: Ctx,
): GuardVerdict | null {
  if (!DECLARERS.test(baseName(words[0] ?? ''))) return null;
  const { args, unknown, literalDyn, nameref } = declOptions(words, seg, k, c);
  if (literalDyn !== undefined)
    return loadsCode(
      `A name reference without a target (\`${literalDyn.slice(0, 80)}\`)`,
      'takes its target from the first write, which may be a variable the guard protects',
      'Give the name reference its target, or use the variable itself.',
    );
  if (!nameref) return null;
  const split = unknown.find((raw) => !/^"[^"]*"$/.test(raw));
  if (split !== undefined)
    return loadsCode(
      `A \`${baseName(words[0] ?? '')}\` with the run-time word \`${split.slice(0, 80)}\``,
      'may make a name reference (`-n r=TARGET`) to a variable the guard protects',
      'Write the options and names of the declaration out.',
    );
  for (const { word: a, dyn } of args) {
    if (/^[-+][a-zA-Z]*$/.test(a) || a === '--') continue;
    if (!isAssign(a)) {
      if (dyn || VAR_NAME.test(a))
        return loadsCode(
          `A name reference without a target (\`${a.slice(0, 80)}\`)`,
          'takes its target from the first write, which may be a variable the guard protects',
          'Give the name reference its target, or use the variable itself.',
        );
      continue;
    }
    const target = a.slice(a.indexOf('=') + 1);
    if (dyn) {
      // a target built at run time after a written-out `-n` is refused by stringCommandVerdict, which reads only the
      // words as written: after a `-n` from a run-time word (`F=n; declare -$F r=$T`) it is refused here
      if (unknown.length === 0 && args.some(({ word, run }) => !run && /^-[a-zA-Z]*n/.test(word))) continue;
      return loadsCode(
        `A name reference to the run-time target \`${target.slice(0, 80)}\``,
        'may point at a variable the guard protects',
        'Write the target of the name reference out.',
      );
    }
    const v = varWriteRefusal(target, null, c, seg, 'A subscript of a name reference target');
    if (v) return v;
  }
  return null;
}

/**
 * GWP-750: `read GIT_EXEC_PATH; export GIT_EXEC_PATH` (also `declare -x`, `typeset -x`, `local -x`, in any order): a bare
 * export of a variable the line wrote is judged as `export NAME=value`. After `set -a` the declarers' assignments are
 * exported too.
 */
function bareExportRefusal(words: readonly string[], c: Ctx, seg: Segment): GuardVerdict | null {
  const cmd = baseName(words[0] ?? '');
  const args = words.slice(1);
  const flags = args.filter((a) => /^[-+][a-zA-Z]+$/.test(a));
  let exporting: boolean;
  if (cmd === 'export') exporting = !flags.some((f) => f.startsWith('-') && /[nf]/.test(f));
  else if (DECLARERS.test(cmd) || cmd === 'readonly')
    exporting =
      flags.some((f) => f.startsWith('-') && f.includes('x')) ||
      (c.allExport === true && !flags.some((f) => /[fn]/.test(f)));
  else return null;
  if (!exporting) return null;
  for (const a of args) {
    if (a === '--' || /^[-+][a-zA-Z]+$/.test(a)) continue;
    if (isAssign(a)) {
      if (c.allExport) {
        const r = gitLoadVarRefusal(a);
        if (r) return r;
      }
      continue;
    }
    // GWP-759: a value with an expansion is judged like the one-step `export NAME=value` with the same text, with the
    // values the line gives the names in it, in any order (the assignment may have run earlier)
    const values = lineValues(c);
    for (const value of c.lineWrites?.get(a.replace(/\[[\s\S]*$/, '')) ?? []) {
      const r = varWriteRefusal(
        a,
        value?.text ?? null,
        c,
        seg,
        'A subscript of an exported name',
        true,
        value === null ? undefined : { dyn: value.dyn, raw: value.raw, values },
      );
      if (r) return r;
    }
  }
  return null;
}

/**
 * GWP-750: every variable the segments write, in any order (subshells and groups included: more can only refuse more),
 * into `into`. Returns whether a segment turns on `set -a`.
 */
function recordLineWrites(segs: readonly MaybeShellSegment[], into: Map<string, LineValue[]>): boolean {
  let allExport = false;
  const add = (name: string, value: LineValue) => {
    const base = name.replace(/\[[\s\S]*$/, '').replace(/\+$/, '');
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(base)) return;
    const values = into.get(base) ?? [];
    const same = (v: LineValue) =>
      v === null || value === null ? v === value : v.text === value.text && v.dyn === value.dyn;
    if (!values.some(same)) {
      // GWP-759: a name with too many values gets one that is not known (fail closed) instead of losing the new one
      if (values.length < MAX_CANDIDATES) values.push(value);
      else values[values.length - 1] = null;
    }
    into.set(base, values);
  };
  const known = (text: string | null): LineValue => (text === null ? null : { text, dyn: false, raw: null });
  // GWP-759: a value with an expansion keeps its text and its word as written, so a bare export is judged like the
  // one-step `export NAME=value`
  const assign = (w: string, dyn: boolean, raw: string | null) => {
    const eq = w.indexOf('=');
    const lhs = w.slice(0, eq);
    add(lhs, /[[+]/.test(lhs) ? null : { text: w.slice(eq + 1), dyn, raw });
  };
  for (const seg of segs) {
    for (const fd of seg.fdVars ?? []) add(fd, null);
    if (seg.coprocName !== undefined) {
      add(seg.coprocName, null);
      add(`${seg.coprocName}_PID`, null);
    }
    for (const text of [seg.raw, ...(seg.rawWords ?? [])])
      if (text.includes('${'))
        for (const d of assignDefaults(text)) if (!d.indirect) add(d.target, known(d.value));
    const words = seg.words;
    let k = 0;
    while (k < words.length && isAssign(words[k] as string)) {
      assign(words[k] as string, seg.dyn?.[k] === true, rawWordAt(seg, k));
      k++;
    }
    while (k < words.length && (words[k] === 'command' || words[k] === 'builtin')) k++;
    const cmd = baseName(words[k] ?? '');
    if (cmd === 'set') {
      const args = words.slice(k + 1);
      if (args.some((a, i) => /^-[a-zA-Z]*a/.test(a) || (a === '-o' && args[i + 1] === 'allexport')))
        allExport = true;
    }
    if (DECLARERS.test(cmd) || cmd === 'export' || cmd === 'readonly')
      for (let i = k + 1; i < words.length; i++)
        if (isAssign(words[i] as string))
          assign(words[i] as string, seg.dyn?.[i] === true, rawWordAt(seg, i));
    for (const t of writerTargets(words.slice(k), seg, k).targets) if (!t.dyn) add(t.target, known(t.value));
  }
  // GWP-759: `N=PAGER; declare $N=v; export PAGER`: a name taken from a variable the line set to a known value is a
  // write to that name; its value counts as not known
  const view = {
    vars: new Map([...into].map(([n, v]): [string, Set<string | null>] => [n, new Set(v.map(lineText))])),
    varsUnknown: false,
  };
  for (const seg of segs) {
    const words = seg.words;
    let k = 0;
    while (k < words.length && isAssign(words[k] as string)) k++;
    while (k < words.length && (words[k] === 'command' || words[k] === 'builtin')) k++;
    const cmd = baseName(words[k] ?? '');
    if (!(DECLARERS.test(cmd) || cmd === 'export' || cmd === 'readonly')) continue;
    for (let i = k + 1; i < words.length; i++) {
      const raw = rawWordAt(seg, i);
      if (raw === null || !seg.dyn?.[i] || /^[-+]/.test(words[i] as string)) continue;
      const parts = runtimeNameParts(raw, seg.glob?.[i] === true, view);
      for (const fields of parts?.cands ?? [])
        for (const f of fields) {
          const name = f.includes('=') ? f.slice(0, f.indexOf('=')) : f;
          if (VAR_NAME.test(name)) add(name, null);
        }
    }
  }
  return allExport;
}

function gitLoadVarRefusal(w: string): GuardVerdict | null {
  const emptied = gitSessionEmptied(w);
  if (emptied) return emptied;
  const m = /^([A-Za-z_][A-Za-z0-9_]*)\+?=([\s\S]*)$/.exec(w);
  if (!m || !GIT_LOAD_VARS.test(m[1] as string) || m[2] === '') return null;
  return loadsCode(
    `Setting \`${m[1]}\``,
    'gives git settings or helper programs the guard cannot read on this line, and a git setting can start a program',
    'Pass the setting as `git -c key=value` so it can be judged.',
  );
}

/**
 * GWP-692 (7.4): git settings whose value git runs as a command. `shell`: the value is a shell line; `alias`: `!...` is
 * a shell line, anything else a git command line.
 */
const GIT_COMMAND_KEYS =
  /^(core\.(sshcommand|pager|editor|askpass|gitproxy)|pager\..+|sequence\.editor|diff\.external|diff\..+\.(command|textconv)|difftool\..+\.cmd|mergetool\..+\.cmd|merge\..+\.driver|filter\..+\.(clean|smudge|process)|gpg\.program|gpg\..+\.program|uploadpack\.packobjectshook|remote\..+\.(uploadpack|receivepack|proxy)|sendemail\.(smtpserver|sendmailcmd|tocmd|cccmd)|sendemail\..+\.(smtpserver|sendmailcmd|tocmd|cccmd)|web\.browser|browser\..+\.cmd|man\..+\.cmd|instaweb\.(httpd|browser)|interactive\.difffilter|trailer\..+\.(cmd|command)|core\.alternaterefscommand|gpg\.ssh\.defaultkeycommand)$/;
/** GWP-692 (7.4): git settings that make git load settings, hooks or helpers from a place the guard cannot read. */
const GIT_LOAD_KEYS = /^(include\.path|includeif\..+\.path|core\.hookspath|init\.templatedir)$/;

/** GWP-692 (7.4): one git setting (`-c key=value`, `git config key value`): null when it starts nothing. */
function gitKeyRefusal(rawKey: string, value: string, c: Ctx): GuardVerdict | null {
  const key = rawKey.toLowerCase();
  const what = `The git setting \`${rawKey.slice(0, 80)}\``;
  if (key === 'protocol.ext.allow' || key === 'protocol.allow')
    return /^(never|user)$/.test(value)
      ? null
      : wrapperRefused(`git ${rawKey}`, 'it lets git run ext:: urls as commands');
  // `url.<base>.insteadOf <prefix>`: a url starting with <prefix> becomes <base>
  if (
    key.startsWith('url.ext::') ||
    (/^url\..+\.(insteadof|pushinsteadof)$/.test(key) && /^ext::/i.test(value))
  )
    return wrapperRefused('git url.ext::', 'it turns a url into an ext:: command');
  if (/^url\..+\.(insteadof|pushinsteadof)$/.test(key)) return null;
  if (GIT_LOAD_KEYS.test(key)) {
    if (value === '' || (key === 'core.hookspath' && value === '/dev/null')) return null;
    return loadsCode(
      what,
      'makes git load settings, hooks or templates from a place the guard cannot read, and those can start a program',
      'Run git without it.',
    );
  }
  if (key === 'core.fsmonitor') {
    if (/^(true|false|)$/i.test(value)) return null;
    return commandValueRefusal(what, value, c);
  }
  if (key === 'credential.helper' || /^credential\..+\.helper$/.test(key)) {
    // a bare name runs `git credential-<name>`; `!...` is a shell line, a path a program
    if (value.startsWith('!')) return commandValueRefusal(what, value.slice(1), c);
    return value.startsWith('/') || value.startsWith('~') ? commandValueRefusal(what, value, c) : null;
  }
  // `submodule.<name>.update=!cmd`: `git submodule update` runs the command
  if (/^submodule\..+\.update$/.test(key))
    return value.trimStart().startsWith('!')
      ? commandValueRefusal(what, value.trimStart().slice(1), c)
      : null;
  if (key.startsWith('alias.')) {
    if (value.startsWith('!')) return commandValueRefusal(what, value.slice(1), c);
    return value.trim() === '' ? null : commandValueRefusal(what, `git ${value}`, c);
  }
  if (!GIT_COMMAND_KEYS.test(key) || value.trim() === '') return null;
  if (key === 'core.sshcommand' && plainSsh(value)) return null;
  return commandValueRefusal(what, value, c);
}

/** GWP-692 (7.4): `git -c key=value` / `--config key=value`: null when it starts nothing. */
const gitPairRefusal = (pair: string, c: Ctx): GuardVerdict | null => {
  const eq = pair.indexOf('=');
  return eq < 0 ? null : gitKeyRefusal(pair.slice(0, eq), pair.slice(eq + 1), c);
};

/** GWP-692 (7.4): subcommand options whose value git runs as a command. */
const GIT_COMMAND_OPTIONS: Readonly<Record<string, readonly string[]>> = {
  rebase: ['-x', '--exec'],
  difftool: ['-x', '--extcmd'],
  clone: ['-u', '--upload-pack'],
  fetch: ['--upload-pack'],
  pull: ['--upload-pack'],
  'ls-remote': ['--upload-pack'],
  push: ['--receive-pack', '--exec'],
  'send-pack': ['--receive-pack', '--exec'],
  'fetch-pack': ['--upload-pack', '--exec'],
  archive: ['--exec'],
  instaweb: ['-d', '--httpd', '-b', '--browser'],
  'send-email': ['--smtp-server', '--sendmail-cmd', '--to-cmd', '--cc-cmd'],
  'filter-branch': [
    '--setup',
    '--env-filter',
    '--tree-filter',
    '--index-filter',
    '--parent-filter',
    '--msg-filter',
    '--commit-filter',
    '--tag-name-filter',
  ],
};
/** GWP-692 (7.4): options that only take their value joined (`git grep -O<pager>`, `--open-files-in-pager=<pager>`). */
const GIT_JOINED_OPTIONS: Readonly<Record<string, readonly string[]>> = {
  grep: ['-O', '--open-files-in-pager'],
};
/** git's own options that take the next word as their value. */
const GIT_GLOBAL_VALUES =
  /^(-C|-c|--git-dir|--work-tree|--namespace|--exec-path|--config-env|--super-prefix)$/;

/**
 * GWP-692 (7.4): the places where git itself starts a command: command-valued `-c` and `git config` settings, aliases
 * with `!`, `rebase --exec`, `bisect run`, `submodule foreach`, `difftool --extcmd`, `filter-branch` filters, upload-pack
 * options and `ext::` urls. A commit message, a `--grep` or a `git grep` pattern is never judged (git is known).
 */
function gitRuns(words: readonly string[], c: Ctx): GuardVerdict | null {
  let i = 1;
  for (; i < words.length; i++) {
    const w = words[i] as string;
    if (!w.startsWith('-') || w === '--') break;
    const next = words[i + 1] ?? '';
    if (w === '-c' || w.startsWith('-c')) {
      const r = gitPairRefusal(w === '-c' ? next : w.slice(2), c);
      if (r) return r;
    } else if (w === '--config-env' || w.startsWith('--config-env=')) {
      const pair = w === '--config-env' ? next : w.slice('--config-env='.length);
      const key = pair.slice(0, Math.max(0, pair.indexOf('=')));
      // the value is in a variable: refused when any value could start a command
      if (
        ['x', 'sudo ls; ssh h', '!ssh h ls', 'ext::ssh h ls'].some((v) => gitKeyRefusal(key, v, c) !== null)
      )
        return wrapperRefused(
          `git --config-env=${key.slice(0, 80)}`,
          'the value of the setting cannot be read on this line',
        );
    } else if (w.startsWith('--exec-path=') && w.length > '--exec-path='.length)
      return loadsCode(
        '`git --exec-path`',
        'makes git run its helper programs from the folder it names',
        'Run git without it.',
      );
    if (GIT_GLOBAL_VALUES.test(w)) i++;
  }
  const sub = words[i];
  if (sub === undefined) return null;
  const args = words.slice(i + 1);
  // `ext::` urls run the text after `ext::` as a command (`%S`, `%s` stand for git's own words)
  for (const a of args) {
    if (/^ext::/i.test(a)) {
      const r = commandValueRefusal(
        'An `ext::` url',
        a
          .slice(5)
          .replace(/%[sSG]/g, 'x')
          .replace(/% /g, ' '),
        c,
      );
      if (r) return r;
    }
  }
  if (sub === 'clone' || sub === 'init') {
    for (let j = 0; j < args.length; j++) {
      const a = args[j] as string;
      const pair =
        a === '-c' || a === '--config' ? args[j + 1] : a.startsWith('--config=') ? a.slice(9) : undefined;
      if (pair !== undefined) {
        const r = gitPairRefusal(pair, c);
        if (r) return r;
      }
      if (/^--template(=.+)?$/.test(a) && (a !== '--template' || args[j + 1] !== undefined))
        return loadsCode(
          '`git --template`',
          'copies hooks into the new repository, which git runs later',
          'Run it without --template.',
        );
    }
  }
  if (sub === 'config') {
    let j = 0;
    const valued = /^(-f|--file|--blob|--type|--default|--comment|--value|--fixed-value)$/;
    let read = false;
    for (; j < args.length; j++) {
      const a = args[j] as string;
      if (!a.startsWith('-')) break;
      if (
        /^(--get|--get-all|--get-regexp|--get-urlmatch|--get-color|--get-colorbool|-l|--list|--unset|--unset-all|--remove-section|--rename-section|-e|--edit|--show-origin|--show-scope|-z|--null|--name-only)$/.test(
          a,
        )
      )
        read = true;
      if (valued.test(a)) j++;
    }
    if (/^(set)$/.test(args[j] ?? '')) j++;
    else if (/^(get|list|unset|edit|rename-section|remove-section)$/.test(args[j] ?? '')) read = true;
    const key = args[j];
    const value = args[j + 1];
    if (!read && key !== undefined && value !== undefined) {
      const r = gitKeyRefusal(key, value, c);
      if (r) return r;
    }
  }
  if (sub === 'bisect' && args[0] === 'run' && args.length > 1)
    return commandValueRefusal('`git bisect run`', args.slice(1).map(shellQuote).join(' '), c);
  if (sub === 'submodule') {
    const f = args.indexOf('foreach');
    if (f >= 0) {
      let j = f + 1;
      while (j < args.length && /^(--recursive|-q|--quiet)$/.test(args[j] as string)) j++;
      if (j < args.length) {
        const r = commandValueRefusal('`git submodule foreach`', args.slice(j).join(' '), c);
        if (r) return r;
      }
    }
  }
  const spaced = GIT_COMMAND_OPTIONS[sub] ?? [];
  const joined = GIT_JOINED_OPTIONS[sub] ?? [];
  for (let j = 0; j < args.length; j++) {
    const a = args[j] as string;
    if (a === '--') break;
    for (const opt of [...spaced, ...joined]) {
      let value: string | undefined;
      if (a.startsWith(`${opt}=`) && opt.startsWith('--')) value = a.slice(opt.length + 1);
      else if (a === opt && spaced.includes(opt)) value = args[j + 1];
      else if (!opt.startsWith('--') && a.startsWith(opt) && a.length > opt.length)
        value = a.slice(opt.length);
      if (value === undefined || value === '') continue;
      const r = commandValueRefusal(`\`git ${sub} ${opt}\``, value, c);
      if (r) return r;
    }
  }
  return null;
}

/**
 * GWP-692 R4: files a program reads when it starts later (gdb, lldb, valgrind, perf, screen, tmux, the user service
 * manager, the desktop session): what they run cannot be judged now.
 */
const PERSIST_PATH =
  /(^|\/)(\.gdbinit|\.gdbearlyinit|\.lldbinit|\.valgrindrc|\.perfconfig|\.screenrc|\.tmux\.conf)$|(^|\/)\.config\/(gdb|systemd\/user|autostart|environment\.d|tmux)(\/|$)|(^|\/)\.local\/share\/systemd\/user(\/|$)/;
/** GWP-692: folders a copy into could create one of those files (`cp -r gdb ~/.config/`). */
const PERSIST_PARENT =
  /(^|\/)(\.config|\.local|\.local\/share|\.config\/systemd|\.local\/share\/systemd)\/?$/;
const HOME_WORD = /^(~|\$HOME|\$\{HOME\})\/?$/;

const persistRefused = (target: string): GuardVerdict =>
  runsLater(
    target.slice(0, 200),
    'a debugger, a profiler, a session tool, the user service manager or the desktop session reads this file when it starts later; pass the settings on the command line instead (for example `gdb -nx`, `valgrind --tool=...`)',
  );

/** GWP-692 R4: a write target that prepares what a later program runs, or null. */
function persistTarget(t: string, c: Ctx): string | null {
  if (PERSIST_PATH.test(t)) return t;
  const abs = resolveArg(t, c.cwd, c.cfg.home);
  if (abs !== null && PERSIST_PATH.test(abs)) return t;
  return null;
}

/** GWP-692 R4: writes (redirections, tee, cp/mv/ln/install, sed -i, downloads, unpacking) into a start-up file. */
function persistRefusal(cmd: string, words: string[], seg: MaybeShellSegment, c: Ctx): GuardVerdict | null {
  // an empty folder runs nothing (`mkdir -p ~/.config/systemd/user` keeps its folder rules)
  const targets = cmd === 'mkdir' ? [...seg.redirects] : segmentWriteTargets(cmd, words, seg);
  for (let i = 1; i < words.length; i++) {
    const w = words[i] as string;
    const next = words[i + 1];
    if (cmd === 'curl' && (w === '-o' || w === '--output') && next) targets.push(next);
    if (cmd === 'curl' && w.startsWith('--output=')) targets.push(w.slice(9));
    if (cmd === 'wget' && w === '-O' && next) targets.push(next);
    if ((cmd === 'tar' && (w === '-C' || w === '--directory')) || (cmd === 'unzip' && w === '-d'))
      if (next) targets.push(next);
    if ((WRITE_LAST.has(cmd) || cmd === 'cp') && (w === '-t' || w === '--target-directory') && next)
      targets.push(next);
    if (WRITE_LAST.has(cmd) && w.startsWith('--target-directory=')) targets.push(w.slice(19));
  }
  for (const t of targets) {
    const hit = persistTarget(t, c);
    if (hit) return persistRefused(hit);
  }
  // a folder copied into a home folder or ~/.config could create one of the files
  if (WRITE_LAST.has(cmd) || cmd === 'tar' || cmd === 'unzip') {
    const homes = [c.cfg.home, c.cfg.pathGrant?.boxHome].filter((h): h is string => !!h);
    for (const t of targets) {
      const abs = resolveArg(t, c.cwd, c.cfg.home);
      if (
        HOME_WORD.test(t) ||
        PERSIST_PARENT.test(t) ||
        (abs !== null && (homes.includes(abs) || PERSIST_PARENT.test(abs)))
      )
        return persistRefused(t);
    }
  }
  return null;
}

/** GWP-692 R3: the dynamic loader run as a program (`ld.so PROG`, `/lib64/ld-linux-x86-64.so.2 PROG`). */
const LD_SO = /^ld(-linux[\w.-]*)?\.so(\.\d+)*$/;

/** GWP-692 R3: `capsh ... -- ARGS` runs `/bin/bash ARGS`: judged as that bash. */
function capshVerdict(seg: MaybeShellSegment, k: number, c: Ctx): GuardVerdict {
  const words = seg.words;
  for (let i = k + 1; i < words.length; i++) {
    const w = words[i] as string;
    if (w === '==' || w.startsWith('--shell')) return wrapperOption(w, 'capsh');
    if (w === '--') {
      const at = i + 1;
      return shellVerdict(
        {
          ...seg,
          words: ['bash', ...words.slice(at)],
          rawWords: ['bash', ...(seg.rawWords ?? words).slice(at)],
          dyn: [false, ...(seg.dyn ?? []).slice(at)],
          glob: [false, ...(seg.glob ?? []).slice(at)],
        },
        0,
        c,
      );
    }
  }
  return ok();
}

/** GWP-692 R3: `expect` runs a Tcl script (`-c`, `-i`, its input) that can start any program. */
function expectVerdict(words: readonly string[]): GuardVerdict {
  const args = words.slice(1);
  if (args.length === 1 && /^(-v|--version)$/.test(args[0] as string)) return ok();
  const file = args.find((a) => !a.startsWith('-'));
  if (args.some((a) => /^-[a-zA-Z]*[ci]/.test(a) || a === '-' || a === '-f') || file === undefined)
    return wrapperRefused(
      'expect',
      'it runs a Tcl script that can start any program (`spawn`, `exec`), which the DevOps guard cannot judge',
    );
  return ok();
}

/** GWP-692 R3: lldb options that give lldb commands (or a file of them). */
const LLDB_RUNS =
  /^(-[oOsSkK]|--one-line(-before-file|-on-crash)?|--source(-before-file|-on-crash|-quietly)?)(=|$)|^-[oOsSkK]./;
const LLDB_INFO = /^(-v|--version|-h|--help)$/;
const LLDB_FLAGS =
  /^(-b|--batch|-x|--no-lldbinit|-X|--no-use-colors|-Q|--source-quietly|-w|--wait-for|--debug|-d)$/;
const LLDB_VALUES = /^(-a|--arch|-c|--core|-p|--attach-pid|-n|--attach-name|-f|--file|-l|--script-language)$/;

/**
 * GWP-692 R3: lldb (as gdbStep). Options that give lldb commands are refused; without `--batch` lldb reads lldb
 * commands from its input (refused unless that is /dev/null); the program after `--` is only loaded.
 */
function lldbStep(seg: MaybeShellSegment, k: number): StepResult {
  const words = seg.words;
  let batch = false;
  let info = false;
  for (let i = k + 1; i < words.length; i++) {
    const w = words[i] as string;
    if (w === '--') break;
    if (!w.startsWith('-') || w === '-') continue;
    if (LLDB_RUNS.test(w))
      return wrapperRefused(
        `lldb ${w.replace(/=.*$/, '')}`,
        'it gives lldb commands, and an lldb command can start any program (`platform shell`, `script`); run the program itself',
      );
    if (LLDB_INFO.test(w)) info = true;
    else if (LLDB_FLAGS.test(w)) {
      if (w === '-b' || w === '--batch') batch = true;
    } else if (LLDB_VALUES.test(w)) i++;
    else if (!/^--(arch|core|attach-pid|attach-name|file|script-language)=/.test(w))
      return wrapperOption(w, 'lldb');
  }
  if (info) return ok();
  const onlyNull =
    (seg.inputs ?? []).length > 0 &&
    (seg.inputs ?? []).every((x) => x === '/dev/null') &&
    typeof seg.pipeFrom !== 'number' &&
    (seg.herestrings ?? []).length === 0 &&
    (seg.heredocs ?? []).length === 0;
  if (!batch && !onlyNull)
    return wrapperRefused(
      'lldb',
      'without --batch it reads lldb commands from its input, which the guard cannot see; add --batch',
    );
  return ok();
}

/** GWP-692 R4: `systemctl --user` verbs that neither install, start nor load anything. */
const SYSTEMCTL_USER_SAFE = new Set([
  'status',
  'show',
  'cat',
  'list-units',
  'list-unit-files',
  'list-timers',
  'list-sockets',
  'list-dependencies',
  'list-jobs',
  'is-active',
  'is-enabled',
  'is-failed',
  'is-system-running',
  'show-environment',
  'help',
  'stop',
  'kill',
  'disable',
  'reset-failed',
]);

/** GWP-692 R4: systemctl: another host is off the workstation; the user manager may only be read or stopped. */
function systemctlVerdict(words: readonly string[], c: Ctx, seg: Segment): GuardVerdict {
  const args = words.slice(1);
  if (args.some((a) => /^(-H|--host)(=|$)/.test(a))) return offWorkstation(c, seg, '`systemctl --host`');
  if (args.some((a) => /^(-M|--machine)(=|$)/.test(a)))
    return wrapperRefused('systemctl --machine', 'it runs in another machine or container');
  if (!args.includes('--user')) return ok();
  const verb = args.find(
    (a, i) =>
      !a.startsWith('-') && !/^(-t|--type|-p|--property|-n|--lines|-o|--output)$/.test(args[i - 1] ?? ''),
  );
  if (verb === undefined || SYSTEMCTL_USER_SAFE.has(verb)) return ok();
  return runsLater(
    `systemctl --user ${verb}`,
    'the user service manager runs it later, outside this session and its box',
  );
}

/**
 * GWP-692 R1: a program the guard has no rules for: every run of its arguments (`zz ssh h`: `ssh h`) and the text of
 * every argument (`zz -c 'ssh h'`, `zz --run="ssh h"`) is judged as a command. A refusal of any of them refuses the
 * line with the inner rule, naming the program and the inner command. Bounded: over a limit is refused.
 */
function generalVerdict(seg: MaybeShellSegment, k: number, words: string[], c: Ctx): GuardVerdict {
  const prog = words[0] as string;
  // R4: an argument naming a start-up file (`vim -es -c wq ~/.gdbinit`, `python -c "open('~/.gdbinit','w')"`)
  for (const w of words.slice(1)) {
    for (const part of [w, ...w.split('=').slice(1), ...w.split(/[\s'"(),]+/)]) {
      const hit = part && persistTarget(part, c);
      if (hit) return persistRefused(hit);
    }
  }
  if (words.length - 1 > MAX_ARG_WORDS) return tooManyArgs(prog, c);
  const counts = (v: GuardVerdict) =>
    v.decision === 'refused' && (!READ_FAILURES.has(v.rule) || c.argBudget?.exceeded === true);
  // (a) every run words[i..] as a command of its own, in this shell, with this segment's input; an option's joined
  // value starts a run with the words after it (`--exec=ssh host`: `ssh host`)
  for (let i = 1; i < words.length; i++) {
    const w = words[i] as string;
    const joined = seg.dyn?.[k + i] || seg.glob?.[k + i] ? null : joinedValue(w);
    if (!commandLike(w) && joined === null) continue;
    if (!spendArg(c)) return tooManyArgs(prog, c);
    const at = k + i;
    const run = joined === null ? words.slice(i) : [joined, ...words.slice(i + 1)];
    const v = judgeSegment(
      {
        ...seg,
        words: run,
        raw: run.join(' '),
        rawWords:
          joined === null || !seg.rawWords
            ? seg.rawWords?.slice(at)
            : [shellQuote(joined), ...seg.rawWords.slice(at + 1)],
        dyn: seg.dyn?.slice(at),
        glob: seg.glob?.slice(at),
        redirects: [],
      },
      { ...sameShell(c), noArgsRule: true },
    );
    if (counts(v)) return launched(prog, run.join(' '), v);
  }
  // (b) the text of an argument (its `=`-values, a one-letter option's value) as a command line
  const texts = words.slice(1).flatMap(argTexts);
  if (texts.length === 0) return ok();
  if ((c.argDepth ?? 0) >= MAX_ARG_DEPTH) return tooManyArgs(prog, c);
  for (const t of texts) {
    if (!spendArg(c)) return tooManyArgs(prog, c);
    // GWP-750: `f 'a[${ cmd; }]'`: a function that reads its argument as a number runs the command; the text as a
    // command line reads as a name it cannot resolve, which does not count, so the form is refused here
    const form = currentShellSubIn(t);
    if (form !== null) return launched(prog, t, currentShellSubRefusal(form));
    const v = judgeLine(t, { ...childShell(c), argDepth: (c.argDepth ?? 0) + 1 });
    if (c.argBudget?.exceeded && v.decision === 'refused') return v;
    if (counts(v)) return launched(prog, t, v);
  }
  return ok();
}

/** GWP-749: the operators of `${NAME op word}` that yield `word` when NAME is unset or empty. */
const DEFAULT_OP = /^[#!]?(?:[A-Za-z_]\w*|\d+|[@*#?$!-])(?:\[[^\]]*\])?:?[-=?+]/;

/** GWP-749: the start of `${NAME/pattern/replacement}` (also `//`, `/#` and `/%`), up to the pattern. */
const REPLACE_OP = /^!?(?:[A-Za-z_]\w*|\d+|[@*])(?:\[[^\]]*\])?\/[/#%]?/;

/**
 * GWP-749: the replacement text of `${NAME/pattern/replacement}` (`inner` is the text between `${` and `}`): it is put
 * into the result as a default word is. Null for another expansion or one without a replacement.
 */
function replacementOf(inner: string): string | null {
  const m = REPLACE_OP.exec(inner);
  if (!m) return null;
  let q: string | null = null;
  for (let i = m[0].length; i < inner.length; i++) {
    const ch = inner[i] as string;
    if (q !== null) {
      if (ch === q) q = null;
      else if (ch === '\\' && q === '"') i++;
      continue;
    }
    if (ch === '\\') i++;
    else if (ch === "'" || ch === '"') q = ch;
    else if (ch === '$' && (inner[i + 1] === '{' || inner[i + 1] === '(')) {
      const e = matchClose(inner, i + 1, inner[i + 1] as string, inner[i + 1] === '{' ? '}' : ')');
      i = e;
    } else if (ch === '/') return inner.slice(i + 1);
  }
  return null;
}

/**
 * GWP-749: the words bash may make of a word as written when each `${NAME op word}` in it yields its `word`: the default
 * words (and the replacement texts of `${NAME/pattern/replacement}`) put in place (nested ones too), then split at the
 * blanks that are not quoted. Null when the word holds no such expansion. Quotes and backslashes are removed from the
 * result.
 */
function fieldsOf(raw: string): string[] | null {
  let changed = false;
  const subst = (s: string): string => {
    let out = '';
    let q: string | null = null;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i] as string;
      if (q === "'") {
        out += ch;
        if (ch === "'") q = null;
        continue;
      }
      if (ch === '\\') {
        out += s.slice(i, i + 2);
        i++;
        continue;
      }
      if (ch === "'" && q === null) q = "'";
      else if (ch === '"') q = q === '"' ? null : '"';
      if (ch !== '$' || s[i + 1] !== '{') {
        out += ch;
        continue;
      }
      // the `}` that closes this `${` (nested `${ }`, quoted runs and backslash pairs skipped)
      let d = 0;
      let e = i + 1;
      let q2: string | null = null;
      for (; e < s.length; e++) {
        const c2 = s[e] as string;
        if (q2 !== null) {
          if (c2 === q2) q2 = null;
          else if (c2 === '\\' && q2 === '"') e++;
          continue;
        }
        if (c2 === '\\') e++;
        else if (c2 === "'" || c2 === '"') q2 = c2;
        else if (c2 === '$' && s[e + 1] === '{') {
          d++;
          e++;
        } else if (c2 === '{' && e === i + 1) d++;
        else if (c2 === '}' && --d === 0) break;
      }
      const inner = s.slice(i + 2, e);
      const m = DEFAULT_OP.exec(inner);
      const word = e >= s.length ? null : m ? inner.slice(m[0].length) : replacementOf(inner);
      if (word === null) {
        out += s.slice(i, e + 1);
        i = e;
        continue;
      }
      changed = true;
      out += subst(word);
      i = e;
    }
    return out;
  };
  const text = subst(raw);
  if (!changed) return null;
  const fields: string[] = [];
  let cur: string | null = null;
  let q: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (q !== null) {
      if (ch === q) q = null;
      else if (ch === '\\' && q === '"' && i + 1 < text.length) cur += text[++i] as string;
      else cur += ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur !== null) fields.push(cur);
      cur = null;
      continue;
    }
    cur ??= '';
    if (ch === "'" || ch === '"') q = ch;
    else if (ch === '\\' && i + 1 < text.length) cur += text[++i] as string;
    else cur += ch;
  }
  if (cur !== null) fields.push(cur);
  return fields;
}

/**
 * GWP-749: the rules that decide which variable a command writes (code in a variable, an exported command variable, the
 * session's git variables), for the command at word `k`. They are run on the words as read and, when a word holds a
 * `${NAME op word}`, again on the words bash makes of it with the default words in place (`unset ${X:-GIT_CONFIG_COUNT}`,
 * `export ${X:- a GIT_CONFIG_COUNT=5}`): a `${ }` is one word, but its result is split at blanks.
 */
/**
 * GWP-759: the first `=` of a word as written that bash's `export`/`declare` sees after expansion: outside single quotes,
 * `${ }`, `$( )`, `$[ ]` and backticks (an `=` in double quotes counts: `"$N=v"`). -1 when there is none.
 */
function assignEqOf(raw: string): number {
  let depth = 0;
  let tick = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i] as string;
    if (ch === '\\') i++;
    else if (ch === "'" && depth === 0 && !tick) {
      const end = raw.indexOf("'", i + 1);
      if (end < 0) return -1;
      i = end;
    } else if (ch === '`') tick = !tick;
    else if (ch === '$' && /[{([]/.test(raw[i + 1] ?? '')) {
      depth++;
      i++;
    } else if (depth > 0 && /[})\]]/.test(ch)) depth--;
    else if (depth > 0 && /[{([]/.test(ch)) depth++;
    else if (ch === '=' && depth === 0 && !tick) return i;
  }
  return -1;
}

/**
 * GWP-759: every value a name may have on this line, in any order: the ones known here and every value the line writes
 * anywhere (`lineWrites`). A name the guard cannot know also may be anything (`null`), so the view is only used to find
 * more values to judge, never fewer. With `varsUnknown` (a function or `eval` on the line) the written values still count.
 */
function lineValues(c: Ctx): Pick<Ctx, 'vars' | 'varsUnknown'> {
  const vars = new Map<string, Set<string | null>>();
  for (const [n, s] of c.vars ?? []) vars.set(n, new Set(c.varsUnknown ? [...s, null] : s));
  for (const [n, vs] of c.lineWrites ?? []) {
    const s = vars.get(n) ?? new Set<string | null>(c.varsUnknown ? [null] : []);
    for (const v of vs) s.add(lineText(v));
    vars.set(n, s);
  }
  return { vars, varsUnknown: false };
}

/** GWP-759: the names a run-time name operand of `export`/`declare`/`typeset`/`local`/`readonly` may be, and the rest. */
function runtimeNameParts(
  raw: string,
  glob: boolean,
  c: Pick<Ctx, 'vars' | 'varsUnknown'>,
): { cands: string[][]; rawValue: string | null } | null {
  if (RAW_ASSIGN.test(raw)) return null;
  const cut = assignEqOf(raw);
  let rawName = cut < 0 ? raw : raw.slice(0, cut);
  let rawValue = cut < 0 ? null : raw.slice(cut + 1);
  // `"$N=v"`: the `=` is inside the double quotes; close them on the name and open them again on the value
  if (rawValue !== null && (rawName.replace(/\\[\s\S]|'[^']*'/g, '').match(/"/g) ?? []).length % 2 === 1) {
    rawName += '"';
    rawValue = `"${rawValue}`;
  }
  if (!/[$`]/.test(rawName)) return null;
  // every name the guard knows it may be (`true && N=PAGER`: N may also be unset); a name the guard cannot know keeps
  // the verdict it has without this rule
  const r = resolveCommandWord(rawName, glob, c);
  return { cands: r.cands, rawValue };
}

/**
 * GWP-759: `N=PAGER; export $N='ssh h'` (also `"$N=v"`, `"$N"=v`, `declare -x $N=v`, `typeset`, `local`, `readonly`):
 * a name taken from a variable the line set to a known value is judged as that name. The segment is rebuilt with the
 * name written out and judged again in the same shell, so every rule for a written-out name applies.
 */
function runtimeNameRefusal(
  words: readonly string[],
  seg: MaybeShellSegment,
  k: number,
  c: Ctx,
): GuardVerdict | null {
  const cmd = baseName(words[0] ?? '');
  if (!(DECLARERS.test(cmd) || cmd === 'export' || cmd === 'readonly')) return null;
  if (rawWordAt(seg, 0) === null) return null;
  const raws = seg.rawWords as string[];
  const values = lineValues(c);
  for (let i = 1; i < words.length; i++) {
    const raw = raws[k + i] as string;
    if (!seg.dyn?.[k + i] || /^[-+]/.test(words[i] as string)) continue;
    const parts = runtimeNameParts(raw, seg.glob?.[k + i] === true, values);
    if (parts === null) continue;
    for (const fields of parts.cands) {
      if (fields.length === 0) continue;
      let rebuilt: string[];
      if (parts.rawValue === null) rebuilt = fields.map(shellQuote);
      else {
        const name = fields[fields.length - 1] as string;
        // not a name: bash refuses the word and sets nothing
        if (!VAR_NAME.test(name)) continue;
        rebuilt = [...fields.slice(0, -1).map(shellQuote), `${name}=${parts.rawValue}`];
      }
      if (!spendArg(c)) return tooManyArgs(cmd, c);
      const text = [...raws.slice(0, k + i), ...rebuilt, ...raws.slice(k + i + 1)].join(' ');
      const v = judgeLine(text, sameShell(c));
      if (v.decision === 'refused') return v;
    }
  }
  return null;
}

function writerVerdict(seg: MaybeShellSegment, k: number, c: Ctx): GuardVerdict | null {
  const run = (s: MaybeShellSegment): GuardVerdict | null => {
    const words = s.words.slice(k);
    return (
      stringCommandVerdict(words, s, k) ??
      exportedCommandVars(words, s, k, c) ??
      runtimeNameRefusal(words, s, k, c) ??
      gitSessionUnset(words) ??
      gitSessionWriter(words, s) ??
      varWriterRefusal(words, s, k, c)
    );
  };
  const first = run(seg);
  if (first) return first;
  const raws = rawWordAt(seg, 0) === null ? null : (seg.rawWords as string[]);
  if (raws === null) return null;
  let any = false;
  const words: string[] = seg.words.slice(0, k);
  const rawWords: string[] = raws.slice(0, k);
  const dyn: boolean[] = (seg.dyn ?? []).slice(0, k);
  const glob: boolean[] = (seg.glob ?? []).slice(0, k);
  for (let i = k; i < seg.words.length; i++) {
    const f = fieldsOf(raws[i] as string);
    if (f !== null) any = true;
    const parts = f ?? [seg.words[i] as string];
    words.push(...parts);
    rawWords.push(...(f === null ? [raws[i] as string] : parts));
    dyn.push(...parts.map(() => seg.dyn?.[i] === true));
    glob.push(...parts.map(() => seg.glob?.[i] === true));
  }
  if (!any || words.length <= k) return null;
  return run({ ...seg, words, rawWords, dyn, glob });
}

/** GWP-752: wrappers that run the words after them as a command and add nothing of their own. */
const XARGS_PASS_WRAPPERS = new Set([
  'env',
  'nice',
  'nohup',
  'timeout',
  'stdbuf',
  'setsid',
  'ionice',
  'chrt',
  'taskset',
  'time',
  'command',
  'builtin',
  'exec',
]);

const xargsInputRefusal = (): GuardVerdict =>
  refuse(
    'shell_stdin',
    "`xargs` would run text from its input as a command or as shell script (the command after the wrappers is missing, a shell's `-c` script is missing, or the command or script holds the replace string), and the DevOps guard cannot see that input, so it was not run. Keep the input a separate argument, for example `xargs -I{} sh -c 'echo \"$1\"' _ {}`, or `xargs -I{} echo {}`.",
  );

/**
 * GWP-752: does this `xargs` (word `k`, options read into `p`) run its input as code? It does when the command after
 * wrappers that add nothing (`env`, `nice`, `timeout 5`, …) is missing (the input words are the command), when that
 * command is a shell with `-c` and no script (the input is the script), or when the command word or a shell's `-c`
 * script holds the replace string (`-I R`, `-iR`, `-i`, `--replace[=R]`): xargs puts the input into it before it runs.
 */
function xargsRunsInput(words: readonly string[], k: number, p: WrapperParse): boolean {
  let replace: string | null = null;
  for (const v of p.values) if (v.opt === '-I' && v.val !== undefined) replace = v.val;
  for (const w of words.slice(k + 1, p.next)) {
    const long = /^--replace(?:=([\s\S]*))?$/.exec(w);
    if (long) replace = long[1] || '{}';
    const short = /^-[0rtpxo]*i([\s\S]*)$/.exec(w);
    if (short) replace = short[1] || '{}';
  }
  let i = p.next;
  let wrapped = false;
  while (i < words.length) {
    const name = baseName(words[i] as string);
    if (!XARGS_PASS_WRAPPERS.has(name)) break;
    wrapped = true;
    const spec = WRAPPER_SPECS[name] as WrapperSpec | undefined;
    if (spec === undefined) {
      i++;
      while (i < words.length && (words[i] as string).startsWith('-')) i++;
      continue;
    }
    const q = parseWrapper(name, spec, words, i);
    // an option the guard cannot read: whatever follows may be the input
    if ('bad' in q) return true;
    if (q.noCommand) return false;
    i = q.next;
  }
  if (i >= words.length) return wrapped;
  const head = words[i] as string;
  if (replace !== null && replace !== '' && head.includes(replace)) return true;
  if (!SHELLS.has(baseName(head))) return false;
  // GWP-759: the shell's options as bash reads them (`sh -o errexit -c {}`, `bash -c -- {}`)
  const o = shellOptions(words.slice(i));
  // an option the guard cannot read: the input may be the script
  if (o.bad !== undefined) return true;
  if (!o.cFlag) return false;
  const script = words[i + o.operand];
  return script === undefined || (replace !== null && replace !== '' && script.includes(replace));
}

function judgeSegment(seg: MaybeShellSegment, ctx: Ctx): GuardVerdict {
  let c = ctx;
  // writing to a block device or a system account file by redirect
  for (const t of seg.redirects) {
    if (BLOCK_DEVICE.test(t))
      return refuse('disk_tools', `Writing to the block device ${t} is never allowed.`);
    if (SYSTEM_FILES.test(t))
      return refuse('user_admin', `${t} holds accounts or sudo rules; ${OWNER_TEXT}.`);
  }
  for (const name of seg.fdVars ?? []) {
    const r = fdVarRefusal(name, c, seg);
    if (r) return r;
  }
  // GWP-750: `coproc NAME { …; }` sets NAME (the descriptors) and NAME_PID
  if (seg.coprocName !== undefined)
    for (const name of [seg.coprocName, `${seg.coprocName}_PID`]) {
      const r = varWriteRefusal(name, null, c, seg);
      if (r) return r;
    }
  // variable assignments in front of the command (DOCKER_HOST=tcp://remote docker ps)
  // GWP-671: `${PS4:=...}` assigns a prompt variable wherever it is expanded
  if (CODE_VAR_DEFAULT.test(seg.raw) || (seg.rawWords ?? []).some((w) => CODE_VAR_DEFAULT.test(w)))
    return stringCommand('Assigning a prompt variable or the alias or command-hash table in an expansion');
  // GWP-683: `${BASH_ENV:=...}` sets the file later shells run first
  const envDefault = [seg.raw, ...(seg.rawWords ?? [])].map((w) => SHELL_ENV_DEFAULT.exec(w)).find(Boolean);
  if (envDefault) return shellEnvBy('An expansion that sets', envDefault[1] as string);
  // GWP-692: `${GIT_CONFIG_COUNT:=0}` and the other writers of the session's git variables
  const gitWriter = gitSessionWriter([], seg) ?? gitSessionArithSeg(seg);
  if (gitWriter) return gitWriter;
  // GWP-750: `${GIT_EXEC_PATH:=/tmp/x}` and `${PAGER=…}`, wherever bash expands them
  const assignDefault = assignDefaultRefusal(seg, c);
  if (assignDefault) return assignDefault;
  if (seg.arithCmd !== undefined) {
    // GWP-726: `(( 1 > 0 )) foo` is a syntax error in bash
    if (seg.words.length > 1)
      return refuse('shell_syntax', shellSyntaxText('a word after an arithmetic command `(( ))`'));
    // a program its command reading would start stays refused (`((su - root))`, and a shell that is not bash after
    // all); what only comes from reading arithmetic as a command (`$#` as a command word, `>` as a redirect, a parse
    // error) does not count
    const asCommand = judgeLine(seg.arithCmd.replace(/[<>]/g, ' '), c);
    if (
      asCommand.decision === 'refused' &&
      asCommand.rule !== 'command_unknown' &&
      asCommand.rule !== 'shell_syntax'
    )
      return asCommand;
    // its redirects are judged like those of the no-op command `:`
    if (seg.redirects.length === 0) return ok();
    return judgeSegment(
      { ...seg, arithCmd: undefined, words: [':'], rawWords: [':'], dyn: [false], glob: [false] },
      c,
    );
  }
  let k = 0;
  while (k < seg.words.length && isAssign(seg.words[k] as string)) k++;
  // GWP-692: in front of git itself the session's git variables are refused by the git rules (after the path rules)
  const directGit = k < seg.words.length && !seg.dyn?.[k] && baseName(seg.words[k] as string) === 'git';
  for (let i = 0; i < k; i++) {
    const w = seg.words[i] as string;
    const refused =
      assignRefusal(w, c, seg, seg.dyn?.[i] === true, directGit, {
        dyn: seg.dyn?.[i] === true,
        raw: rawWordAt(seg, i),
      }) ??
      // GWP-750: after `set -a` bash exports every assignment; a bare `export` of it is judged the same way
      (c.allExport ? gitLoadVarRefusal(w) : null);
    if (refused) return refused;
  }
  if (k >= seg.words.length) {
    // GWP-732: `while read x; do …; done <<< 'a[$(cmd)]'`, `{ read x; } <<EOF`: the input feeds the compound
    if (subscriptHerestring(seg))
      return subscriptCode('A here-string or heredoc setting a variable in a compound command');
    if (seg.redirects.length === 0) return ok();
    // GWP-636: `(echo x) > f`, `} > f`, `> f`: the redirects are judged like those of the no-op command `:`
    return judgeSegment({ ...seg, words: [':'], rawWords: [':'], dyn: [false], glob: [false] }, c);
  }

  // `export DOCKER_HOST=tcp://...`
  const lead = baseName(seg.words[k] as string);
  if (lead === 'export' || lead === 'declare' || lead === 'set') {
    for (const w of seg.words.slice(k + 1)) {
      const m = /^(DOCKER_HOST|DOCKER_CONTEXT)\+?=(.*)$/.exec(w);
      if (
        m &&
        !(m[1] === 'DOCKER_HOST' && m[2]?.startsWith('unix://')) &&
        !/^(default|desktop-linux|)$/.test(m[2] ?? '')
      )
        return offWorkstation(c, seg, `Pointing ${m[1]} elsewhere`);
    }
    return writerVerdict(seg, k, c) ?? ok();
  }

  // GWP-641: the command word, through variables and wrappers (each with its own option table)
  for (let steps = 0; ; steps++) {
    if (steps > MAX_SHELL_NESTING) return refuse('shell_syntax', shellSyntaxText('too many wrappers'));
    const head = seg.words[k] as string;
    // GWP-636: a command word that is a lone brace or holds a ( ) or backtick means the line was not read the way the
    // shell reads it (a group, a subshell or a substitution would hide the command): refused, never guessed
    if (head === '{' || head === '}' || /[()`]/.test(head))
      return refuse('shell_syntax', shellSyntaxText(`the command word ${head}`));
    if (seg.dyn?.[k] || seg.glob?.[k]) {
      // a variable or a pattern as the command word: judged as each value it can have on this line
      const raw = seg.rawWords?.[k] ?? head;
      const r = resolveCommandWord(raw, seg.glob?.[k] === true, c);
      let verdict: GuardVerdict = ok();
      for (const cand of r.cands) {
        const rest = seg.words.slice(k + 1);
        const v = judgeSegment(
          {
            ...seg,
            words: [...cand, ...rest],
            rawWords: [...cand.map(shellQuote), ...(seg.rawWords ?? seg.words).slice(k + 1)],
            dyn: [...cand.map(() => false), ...(seg.dyn ?? []).slice(k + 1)],
            glob: [...cand.map(() => false), ...(seg.glob ?? []).slice(k + 1)],
          },
          sameShell(c),
        );
        if (v.decision === 'refused') return v;
        if (v.rule !== 'ok') verdict = v;
      }
      if (!r.unknown) return verdict;
      // `$D/node_modules/.bin/pnpm`: only the folder is unknown, the command is judged by its name as written
      if (!onlyFolderUnknown(raw)) return commandUnknown(head);
    }
    const name = baseName(head);
    if (!(name in WRAPPER_SPECS)) break;
    if (name === 'xargs') {
      const p = parseWrapper(name, WRAPPER_SPECS.xargs as WrapperSpec, seg.words, k);
      if ('bad' in p) return wrapperOption(p.bad, name);
      if (p.noCommand) return ok();
      // GWP-752: `xargs env`, `xargs sh -c`, `xargs -I{} sh -c 'echo {}'`: the input becomes the command or the script
      if (xargsRunsInput(seg.words, k, p)) return xargsInputRefusal();
      if (p.next >= seg.words.length) return ok();
      // the arguments come from a pipe: a delete or a remote command cannot be checked
      const rest = seg.words.slice(p.next);
      const inner = judgeSegment({ words: rest, raw: rest.join(' '), redirects: [] }, sameShell(c));
      if (inner.decision === 'refused') return inner;
      if (PIPE_DELETES.includes(baseName(rest[0] as string)))
        return refuse('delete_outside', PIPE_DELETE_TEXT);
      return inner;
    }
    if (name === 'env') {
      const dropped = gitSessionEnvUnset(seg.words, k);
      if (dropped) return dropped;
    }
    const step = unwrapStep(seg, k, c);
    if ('decision' in step) return step;
    if (step.cwd !== undefined) c = { ...c, cwd: step.cwd };
    k = step.next;
    if (k >= seg.words.length) return ok();
    if (name === 'busybox' || name === 'toybox') c = sameShell(c);
  }
  const words = seg.words.slice(k);
  const cmd = baseName(words[0] as string);
  const head = words[0] as string;
  // GWP-636: a command word that looks like an option (`--`, `-p`) means a keyword or a wrapper was not read: refused
  if (head.startsWith('-')) return refuse('shell_syntax', shellSyntaxText(`the command word ${head}`));
  // GWP-692 R4: a write into a file a program reads when it starts later
  const persist = persistRefusal(cmd, words, seg, c);
  if (persist) return persist;
  // GWP-671: alias, hash -p, shopt -s expand_aliases, code in a prompt variable
  const written = writerVerdict(seg, k, c);
  if (written) return written;

  const policyFenced = policyFence(cmd, words, seg, c);
  if (policyFenced) return policyFenced;
  const fenced = cardFence(cmd, words, seg, c);
  if (fenced) return fenced;
  if (c.cfg.installScriptsOff) {
    const scripts = installScriptGuard(cmd, words);
    if (scripts) return scripts;
  }
  // T10: the owner's switches (installs, Docker, paths); a refusal asks
  const switched = switchVerdict(cmd, words, c, seg);
  if (switched && switched.decision === 'refused') return switched;

  // `aom sudo` was removed in 1.10.0 (no standing root path): refused like raw sudo
  if (cmd === 'aom') {
    if (words[1] === 'sudo') return refuse('user_admin', `aom sudo was removed in 1.10.0; ${OWNER_TEXT}.`);
    return ok('aom');
  }
  if (PRIVILEGE_WRAPPERS.has(cmd))
    return refuse(
      'user_admin',
      `sudo/su is not available in your shell; install stack tools in your own home, and for a system package ${OWNER_TEXT}.`,
    );
  if (USER_TOOLS.has(cmd))
    return refuse('user_admin', `${cmd} changes users, groups or passwords on this machine; ${OWNER_TEXT}.`);
  if (DISK_TOOLS.has(cmd) || /^mkfs(\.|$)/.test(cmd) || /^(mke2fs|mkntfs|mkdosfs)$/.test(cmd))
    return refuse(
      'disk_tools',
      `${cmd} changes disks or partitions; that is never allowed from this session.`,
    );
  if (cmd === 'dd' && words.some((w) => w.startsWith('of=') && BLOCK_DEVICE.test(w.slice(3))))
    return refuse('disk_tools', 'dd to a block device is never allowed from this session.');
  if (cmd === 'shred' || cmd === 'blkdiscard') {
    // shred of a plain file is a delete
    if (words.slice(1).some((w) => BLOCK_DEVICE.test(w)))
      return refuse('disk_tools', `${cmd} of a device is never allowed.`);
  }
  if (
    ['tee', 'sed', 'cp', 'mv', 'install', 'ln', 'truncate', 'rm'].includes(cmd) &&
    words.slice(1).some((w) => SYSTEM_FILES.test(w))
  )
    return refuse('user_admin', `Accounts and sudo rules are not edited from this session; ${OWNER_TEXT}.`);

  // dropping databases: any command that carries the statement or the tool
  if (
    words.some((w) => w === 'dropdb') ||
    (words.some((w) => DB_TOOLS.has(baseName(w))) && DB_DROP.test(seg.raw))
  )
    return refuse(
      'drop_database',
      'Dropping a database or schema is never allowed from this session; ask the owner to do it.',
    );

  // deleting
  if (['rm', 'rmdir', 'unlink', 'shred', 'trash', 'trash-put'].includes(cmd)) {
    const targets = words.slice(1).filter((w) => !w.startsWith('-') || w === '-');
    for (const t of targets) {
      if (!deletable(t, c))
        return refuse(
          'delete_outside',
          `Deleting "${t}" is outside the worktrees and the runner's data folders (${c.cfg.deleteRoots.slice(0, 3).join(', ')}, ...). Delete only inside a worktree or data folder.`,
        );
    }
    return ok('delete_inside');
  }
  if (cmd === 'find') {
    const action = findActions(words, c);
    if (action) return action;
  }
  if (
    cmd === 'find' &&
    (words.includes('-delete') ||
      words.some((w, i) => w === '-exec' && ['rm', 'rmdir', 'shred'].includes(baseName(words[i + 1] ?? ''))))
  ) {
    const starts: string[] = [];
    for (const w of words.slice(1)) {
      if (w.startsWith('-') || w === '(' || w === '!') break;
      starts.push(w);
    }
    if (starts.length === 0) starts.push('.');
    for (const s of starts)
      if (!deletable(s, c))
        return refuse(
          'delete_outside',
          `find -delete under "${s}" is outside the worktrees and the runner's data folders.`,
        );
    return ok('delete_inside');
  }
  if (cmd === 'git-send-pack' || cmd === 'git-push') {
    const noPush = noPushGit(words, c);
    if (noPush) return noPush;
  }
  if (cmd === 'git') {
    const noPush = noPushGit(words, c);
    if (noPush) return noPush;
    const limited = limitGit('git', words, c);
    if (limited) return limited;
    const app = appRepoGit(words, c);
    if (app) return app;
    const push = gitPush(words, c.cfg);
    if (push) return push;
    if (c.cfg.frozenBranches?.length) {
      const frozen = frozenGit(words, c);
      if (frozen) return frozen;
    }
    // `git clean` and `git rm -r` act on the working copy: only inside a worktree or data folder
    let dir = c.cwd;
    for (let i = 1; i < words.length - 1; i++)
      if (words[i] === '-C') dir = resolve(c.cwd, words[i + 1] as string);
    const sub = words.slice(1).find((w) => !w.startsWith('-') && w !== dir && !/^(.*\/.*|.*=.*)$/.test(w));
    if (sub === 'clean' && !c.cfg.deleteRoots.some((r) => inside(dir, resolve(r)) || dir === resolve(r)))
      return refuse('delete_outside', 'git clean outside a worktree or data folder is not allowed.');
    // GWP-692 (7.4): git settings and options that start a command, and settings given off the line
    for (const w of seg.words.slice(0, k)) {
      const loads = isAssign(w) ? gitLoadVarRefusal(w) : null;
      if (loads) return loads;
    }
    const runs = gitRuns(words, c);
    if (runs) return runs;
    return ok();
  }

  if (cmd === 'gh') {
    const limited = limitGit('gh', words, c);
    if (limited) return limited;
    const app = appRepoGh(words, c);
    if (app) return app;
  }

  // leaving the workstation
  if (REMOTE_TOOLS.has(cmd)) return offWorkstation(c, seg, `\`${cmd}\``);
  // GWP-671: a terminal multiplexer that runs a command in a session outliving the shift
  if (cmd === 'tmux') {
    const v = tmuxVerdict(words, seg);
    if (v) return v;
  }
  if (cmd === 'screen') {
    const v = screenVerdict(words, seg);
    if (v) return v;
  }
  // GWP-683: a schedule runs its commands later, outside the shift
  if (cmd === 'crontab') {
    const v = crontabVerdict(words);
    if (v) return v;
  }
  if (cmd === 'rsync') {
    const remote = words
      .slice(1)
      .some(
        (w) =>
          !w.startsWith('-') &&
          ((/^[\w.@-]+:(?!\/\/)/.test(w) && !w.startsWith('/')) || w.startsWith('rsync://')),
      );
    if (remote) return offWorkstation(c, seg, '`rsync` to or from a remote host');
    return ok();
  }
  if (DOCKER_LIKE.has(cmd)) {
    const args = words.slice(1);
    for (let i = 0; i < args.length; i++) {
      const w = args[i] as string;
      if (!w.startsWith('-')) break; // the subcommand: global options are over
      if (w === '--config' || w === '--log-level' || w === '-l') {
        i++;
        continue;
      }
      const m = /^(--host|-H|--context|-c|--url|--connection|-r|--remote)(?:=(.*))?$/.exec(w);
      if (m) {
        const value = m[2] ?? args[i + 1] ?? '';
        const flag = m[1] ?? '';
        if (
          flag === '-r' ||
          flag === '--remote' ||
          (flag !== '-r' && !/^(default|desktop-linux|unix:\/\/.*)$/.test(value))
        )
          return offWorkstation(c, seg, `\`${cmd} ${flag}\` against another host or context`);
      }
    }
    if (args[0] === 'context' && ['use', 'create', 'import', 'update'].includes(args[1] ?? ''))
      return offWorkstation(c, seg, '`docker context` (it changes where docker commands go)');
    return ok();
  }

  // a shell, eval, source or trap: judge what it runs
  if (SHELLS.has(cmd)) return shellVerdict(seg, k, c);
  if (cmd === 'eval') return judgeLine(words.slice(1).join(' '), sameShell(c));
  if ((cmd === 'source' || cmd === '.') && words[1] !== undefined) {
    const raw = seg.rawWords?.[k + 1] ?? (words[1] as string);
    if (STDIN_PATH.test(words[1] as string)) return stdinRule(cmd, seg, c);
    if (raw.startsWith('<(') && raw.endsWith(')')) return fedByProcess(cmd, raw, c);
  }
  if (cmd === 'trap') {
    const action = trapAction(words);
    if (action !== null) {
      // judged now, and again where the shell is when the line ends (an EXIT trap runs there)
      c.traps?.push(action);
      return judgeLine(action, sameShell(c));
    }
  }
  // GWP-692: the programs with a rule of their own here, then the general rule for every other program
  if (cmd === 'systemctl') return systemctlVerdict(words, c, seg);
  if (cmd === 'loginctl' && words.includes('enable-linger'))
    return runsLater(
      'loginctl enable-linger',
      'it keeps the user service manager running after the session ends',
    );
  if (cmd === 'capsh') return capshVerdict(seg, k, c);
  if (cmd === 'expect') return expectVerdict(words);
  if (LD_SO.test(cmd) && words.some((w) => /^--(preload|audit)(=|$)/.test(w)))
    return loadsCode(
      `\`${cmd} --preload/--audit\``,
      'loads a library into the program it starts',
      'Run the program itself.',
    );
  if (KNOWN_TAIL.has(cmd)) return ok();
  if (dataOnly(cmd, words)) return ok();
  if (installWhat(cmd, words)) return installOptionVerdict(cmd, words, c);
  return c.noArgsRule ? ok() : generalVerdict(seg, k, words, c);
}

/**
 * GWP-692: the operands of an install form are package names (data); only the options that run a command are judged
 * (apt `-o` hooks, the npm-likes' script shell).
 */
function installOptionVerdict(cmd: string, words: readonly string[], c: Ctx): GuardVerdict {
  for (let i = 1; i < words.length; i++) {
    const w = words[i] as string;
    let value: string | undefined;
    if (SYSTEM_PMS.has(cmd) && (w === '-o' || w === '--option')) value = words[i + 1];
    else if (SYSTEM_PMS.has(cmd) && /^(-o.|--option=)/.test(w)) value = w.replace(/^(-o|--option=)/, '');
    else if (JS_PMS.has(cmd) && /^--(script-)?shell$/.test(w)) value = words[i + 1];
    else if (JS_PMS.has(cmd) && /^--(script-)?shell=/.test(w)) value = w.slice(w.indexOf('=') + 1);
    if (value === undefined) continue;
    let run = value;
    if (SYSTEM_PMS.has(cmd)) {
      const eq = value.indexOf('=');
      if (eq < 0 || !/(Pre-Invoke|Post-Invoke|Pre-Install-Pkgs)/i.test(value.slice(0, eq))) continue;
      run = value.slice(eq + 1).replace(/^:?=?/, '');
    }
    const v = judgeLine(run, childShell(c));
    if (v.decision === 'refused' && !READ_FAILURES.has(v.rule)) return v;
  }
  return ok();
}

const shellQuote = (w: string): string => (/^[\w@%+=:,./-]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`);

/** GWP-636: a line the lexer cannot read is never run: the guard cannot tell what it would run. */
const shellSyntaxText = (what: string): string =>
  `The DevOps guard cannot read this command line (${what}), so it cannot tell what it runs and it was not run. ` +
  'Write it as plain commands joined by && or ; and close every quote, ( and $( it opens.';

/** Where the shell is: what a `( )` subshell restores when it ends. */
interface CwdState {
  cwd: string;
  tildeCwd: boolean | undefined;
  unknownCwd: boolean | undefined;
  homeVars: Set<string>;
  /** GWP-641: the variables set on the line (a subshell's assignments end with it). */
  vars: Map<string, Set<string | null>>;
  varsUnknown: boolean | undefined;
}

const copyVars = (v: Ctx['vars']): Map<string, Set<string | null>> =>
  new Map([...(v ?? new Map<string, Set<string | null>>())].map(([n, s]) => [n, new Set(s)]));

const saveCwd = (c: Ctx): CwdState => ({
  cwd: c.cwd,
  tildeCwd: c.tildeCwd,
  unknownCwd: c.unknownCwd,
  homeVars: new Set(c.homeVars ?? []),
  vars: copyVars(c.vars),
  varsUnknown: c.varsUnknown,
});

function restoreCwd(c: Ctx, s: CwdState): void {
  c.cwd = s.cwd;
  c.tildeCwd = s.tildeCwd;
  c.unknownCwd = s.unknownCwd;
  c.homeVars = new Set(s.homeVars);
  c.vars = copyVars(s.vars);
  c.varsUnknown = s.varsUnknown;
}

/** GWP-692 R5: `${X@P}` expands a variable as a prompt, which runs the command substitutions in its value. */
const PROMPT_EXPANSION = /\$\{[!#]?[A-Za-z_0-9@*]*(\[[^\]]*\])?@P\}/;

function judgeLine(line: string, ctx: Ctx, lenient = false): GuardVerdict {
  if ((ctx.depth ?? 0) > MAX_SHELL_NESTING)
    return refuse('shell_syntax', shellSyntaxText('too many shells inside shells'));
  // GWP-752: the integer names of the whole line, read once from the top-level text
  const c = ctx.intNames === undefined ? { ...ctx, intNames: integerNames(line) } : ctx;
  if (c.intNames?.names.has('_'))
    return loadsCode(
      '`_` with the integer attribute',
      'bash writes the last argument of every command into it and evaluates it as arithmetic, where an array subscript runs a command',
      'Do not give `_` the integer attribute.',
    );
  if (PROMPT_EXPANSION.test(line))
    return stringCommand(
      '`${X@P}` expands a variable as a prompt, which runs the command substitutions inside its value; it',
    );
  const arithCommand = c.dialect !== undefined;
  const parsed = parseShellLine(line, { lenient, flat: c.flatOnly === true, arithCommand });
  if (parsed.error === UNTERMINATED_BRACE) {
    // GWP-749: a `${` that never closes is a syntax error in bash; a rule that refuses the words read as before keeps its
    // reason, and the line is refused either way
    const loose = judgeParsed(
      line,
      parseShellLine(line, { lenient: true, flat: c.flatOnly === true, arithCommand }),
      c,
      true,
    );
    if (loose.decision === 'refused') return loose;
  }
  if (parsed.error) return refuse('shell_syntax', shellSyntaxText(parsed.error));
  const v = judgeParsed(line, parsed, c, lenient);
  if (v.decision === 'refused') return v;
  // GWP-737: after the other rules, so a line they refuse keeps their reason
  if (parsed.shellSub) return currentShellSubRefusal(parsed.shellSub);
  if (!parsed.wrapped || c.flatOnly) return v;
  // GWP-641: a `cd` in a pipe part or a background job does not move the commands after it; the line is also judged as
  // if it did, so no line is judged more leniently than before. Everything inside the flat pass is judged flat only.
  const flat = judgeParsed(
    line,
    parseShellLine(line, { lenient, flat: true, arithCommand }),
    { ...c, flatOnly: true },
    lenient,
  );
  return flat.decision === 'refused' ? flat : v;
}

function judgeParsed(line: string, parsed: ParsedShellLine, c: Ctx, lenient: boolean): GuardVerdict {
  let verdict: GuardVerdict = ok();
  // `cd x && rm -rf y`: the following commands run where the `cd` went (unknown places count as outside)
  const here: Ctx = {
    ...c,
    homeVars: new Set(c.homeVars ?? []),
    vars: copyVars(c.vars),
    segments: parsed.segments,
    traps: c.traps ?? [],
  };
  // GWP-750: what the line writes, in any order, for a bare `export NAME` and `set -a`
  const writes = new Map<string, LineValue[]>(
    [...(c.lineWrites ?? [])].map(([n, v]): [string, LineValue[]] => [n, [...v]]),
  );
  here.allExport = recordLineWrites(parsed.segments, writes) || c.allExport === true;
  here.lineWrites = writes;
  here.lone = parsed.segments.length === 1 && c.lone !== false;
  // GWP-641: eval, source and functions can set any variable: none is known on this line
  if (
    /(^|[\s;&|(])function\s|\(\s*\)/.test(line) ||
    parsed.segments.some((s) => /^(eval|source|\.)$/.test(baseName(s.words[0] ?? '')))
  )
    here.varsUnknown = true;
  // GWP-636: the `( )` subshells open at the current segment, with where the shell was at their `(`
  const open: Array<{ id: number; state: CwdState }> = [];
  for (const seg of parsed.segments) {
    let keep = 0;
    while (keep < open.length && keep < seg.scopes.length && open[keep]?.id === seg.scopes[keep]) keep++;
    // leaving a subshell: a `cd` inside it does not move the shell outside it
    if (open.length > keep) {
      restoreCwd(here, (open[keep] as { state: CwdState }).state);
      open.length = keep;
    }
    for (const id of seg.scopes.slice(keep)) open.push({ id, state: saveCwd(here) });
    // GWP-723: arithmetic that writes a session git variable, before `$(( ))` is judged again as a command line
    const arith = gitSessionArithSeg(seg);
    if (arith) return arith;
    // substitutions and heredoc bodies run where this segment runs
    for (const inner of seg.subs) {
      const v = judgeLine(inner, here, lenient);
      if (v.decision === 'refused') return v;
    }
    for (const h of seg.heredocs) {
      const v = judgeLine(h.body, here, true);
      if (v.decision === 'refused') return v;
    }
    // GWP-759: a declaration that may be a name reference makes every value unknown once it has been judged
    const unknownAfter = trackVars(seg, here, parsed.compound);
    const first = baseName(seg.words[0] ?? '');
    // gate-fixes-5 Rework 2: `D=~/x` (also after export/local/declare/readonly): remember whether D may name the box home
    if (c.cfg.pathGrant) {
      const assigns = /^(export|local|declare|readonly|typeset)$/.test(first)
        ? seg.words.slice(1)
        : seg.words;
      if (assigns.length && assigns.every((w) => isAssign(w) || /^-[a-zA-Z]+$/.test(w))) {
        for (const w of assigns.filter((x) => isAssign(x))) {
          const lhs = w.slice(0, w.indexOf('='));
          const name = lhs.replace(/(\[.*\])?\+?$/, '');
          const value = w.slice(w.indexOf('=') + 1);
          // `D+=x` and `D[1]=x` keep what D may already name
          if (lhs !== name && here.homeVars?.has(name)) continue;
          if (mayBeHome(value, here.homeVars)) here.homeVars?.add(name);
          else here.homeVars?.delete(name);
        }
      }
    }
    // gate-fixes-5 (B1, Rework 1): in the outer box a bare `cd`, `cd -`, `cd ~...`, `popd` or a target the guard cannot
    // resolve leaves the shell somewhere the guard cannot know (the box home, an earlier folder): a relative write after
    // it is `path_spelling` (write the full path), never judged against a guessed folder
    if (c.cfg.pathGrant && (first === 'cd' || first === 'pushd' || first === 'popd')) {
      const arg = seg.words.slice(1).find((w) => w !== '--' && !/^-[LPe@]+$/.test(w));
      if (first === 'popd' || arg === undefined || arg === '-' || mayBeHome(arg, here.homeVars)) {
        here.tildeCwd = true;
        here.unknownCwd = false;
        continue;
      }
      const abs = resolveArg(arg, here.cwd, c.cfg.home);
      if (abs === null) {
        // Rework 2: `cd "$(mktemp -d)"`, `cd "$DIR"`: unknown, but not the box home (unless already there)
        if (!here.tildeCwd) here.unknownCwd = true;
        continue;
      }
      here.cwd = abs;
      if (arg.startsWith('/')) {
        here.tildeCwd = false;
        here.unknownCwd = false;
      }
      continue;
    }
    if ((first === 'cd' || first === 'pushd') && seg.words[1] !== undefined) {
      here.cwd = resolveArg(seg.words[1], here.cwd, c.cfg.home) ?? '/nonexistent-unknown';
      continue;
    }
    const v = judgeSegment(seg, here);
    if (v.decision === 'refused') return v;
    if (v.rule !== 'ok') verdict = v;
    if (unknownAfter) here.varsUnknown = true;
  }
  // GWP-641: the traps this shell set run where it is when the line ends
  if (!c.traps)
    for (const t of here.traps ?? []) {
      const v = judgeLine(t, { ...sameShell(here), traps: [] });
      if (v.decision === 'refused') return v;
    }
  return verdict;
}

/** Classifies a Bash command line. `cwd` is where it runs (relative paths resolve against it). */
export function classifyCommand(
  command: string,
  cfg: GuardConfig,
  cwd: string = process.cwd(),
  deps: GuardDeps = {},
): GuardVerdict {
  if (cfg.readOnlyScan) {
    const scan = scanVerdict(command, cfg, cwd);
    if (scan) return scan;
  }
  // T10 (R3-B2): `curl ... | sh` installs
  if (
    cfg.access &&
    !cfg.access.allowInstall &&
    /\b(curl|wget)\b[^|]*\|\s*(sudo\s+)?(ba|z|da|k)?sh\b/.test(command)
  ) {
    const whole = normWs(command);
    if (!cfg.approvedCommands.some((a) => normWs(a) === whole)) {
      // GWP-671: the switch is offered only where a yes allows the line (`curl x | sh -c '...'`); `curl x | sh` stays refused
      const afterYes = judgeLine(command, {
        cfg,
        cwd,
        usedApproval: false,
        deps,
        dialect: 'bash',
        lift: true,
        line: command,
        argBudget: { left: MAX_ARG_JUDGEMENTS },
      });
      if (afterYes.decision === 'refused')
        return refuse(
          'install_off',
          'Running a downloaded script straight from the network (`curl | sh`) is never allowed from this session, also not ' +
            'with an approval or with installs on: the guard cannot see what the download runs. Do not ask for it with ' +
            '`aom devops-approval`. Save the download to a file, read it, then run the file (`sh <file>`).',
        );
      return switchRefusal(
        { cfg, cwd, usedApproval: false, deps },
        { words: [], raw: command, redirects: [] },
        'install_off',
        'Running a downloaded installer (`curl | sh`)',
      );
    }
  }
  // a whole-command approval matches however the line is built: the line is judged again with only the lift-able rules
  // lifted, and passes only when nothing else refuses it
  // GWP-726: the DevOps line runs in bash (zsh on macOS reads `(( ))` the same way)
  const c: Ctx = {
    cfg,
    cwd,
    usedApproval: false,
    deps,
    dialect: 'bash',
    line: command,
    argBudget: { left: MAX_ARG_JUDGEMENTS },
  };
  const whole = normWs(command);
  const v = judgeLine(command, c);
  if (
    v.decision === 'refused' &&
    APPROVAL_LIFTS.has(v.rule) &&
    cfg.approvedCommands.some((a) => normWs(a) === whole)
  ) {
    const again = judgeLine(command, {
      cfg,
      cwd,
      usedApproval: false,
      deps,
      dialect: 'bash',
      lift: true,
      line: command,
      argBudget: { left: MAX_ARG_JUDGEMENTS },
    });
    return again.decision === 'allowed' ? ok(`${v.rule}_approved`) : again;
  }
  return v;
}

/**
 * GWP-683: the guard configuration as if the owner said yes to a switch ask for `command`: the switch on, and the exact
 * line approved once.
 */
export function grantedSwitchConfig(
  cfg: GuardConfig,
  command: string,
  rule: keyof typeof SWITCH_OF_RULE,
): GuardConfig {
  const access = cfg.access ?? { allowInstall: false, allowDocker: false, allowedPaths: [] };
  return {
    ...cfg,
    approvedCommands: [...cfg.approvedCommands, command],
    access: {
      ...access,
      ...(rule === 'install_off' ? { allowInstall: true } : {}),
      ...(rule === 'docker_off' ? { allowDocker: true } : {}),
    },
  };
}

/**
 * GWP-683: the refusal a switch ask cannot change. `first` is the guard's verdict on `command`; when it is a switch
 * refusal, the command is judged again with that switch on and the line approved. Returns the verdict that still refuses
 * it with a rule no switch and no approval lifts, or null (a click could let it run: the ask is a real one).
 */
export function refusedEvenWithSwitch(
  command: string,
  first: GuardVerdict,
  cfg: GuardConfig,
  cwd: string,
  deps: GuardDeps = {},
): GuardVerdict | null {
  if (first.decision !== 'refused' || !(first.rule in SWITCH_OF_RULE)) return null;
  let again: GuardVerdict;
  try {
    again = classifyCommand(command, grantedSwitchConfig(cfg, command, first.rule), cwd, deps);
  } catch {
    // in doubt: the Desk, as before
    return null;
  }
  if (again.decision !== 'refused') return null;
  if (again.rule in SWITCH_OF_RULE || APPROVAL_LIFTS.has(again.rule)) return null;
  return again;
}

// ------------------------------------------------------------------------------------- read-only scans

/**
 * A scan is an ALLOWLIST at the level of single flags: a segment is allowed only when its command is one of these and EVERY
 * flag is on that command's list (an unknown flag is refused, so an abbreviation such as `--out=` or a flag added by a
 * newer version never slips through). Everything else is refused: shells and interpreters, wrappers (env, xargs, nohup,
 * timeout), scripts (`./x`), package scripts, anything that builds, starts, installs, connects or writes.
 *
 * Also refused, wherever they appear outside single quotes: `$` (variables, `$( )`), backticks, `<( )` and `>( )` (a command
 * hidden in an argument). Pipes are fine between allowed commands; redirections to files are not (the proposal is written
 * with the Write tool, which is limited to the scratch folder). And secrets cannot be read: ssh, cloud and git credentials,
 * `.env` files (not `.env.example`), key files, the runner's private folders, process environments.
 */
interface FlagSpec {
  /** Boolean short flags, as one string of letters. */
  shorts?: string;
  /** Short flags that take a value. */
  valueShorts?: string;
  /** Boolean long flags (without `--`). */
  longs?: string[];
  /** Long flags that take a value (`--name value` or `--name=value`). */
  valueLongs?: string[];
  /** Long flags that take a value only as `--name=value`. */
  optionalValueLongs?: string[];
  /** `-5` style count flags. */
  numeric?: boolean;
  /** At most this many positionals (after the command). */
  maxPositionals?: number;
  /** The command searches folders below its path arguments (or the current folder). */
  recursiveShorts?: string;
  recursiveLongs?: string[];
  alwaysRecursive?: boolean;
}

interface ParsedFlags {
  positionals: string[];
  values: string[];
  flags: string[];
  bad?: string;
}

function parseFlags(args: string[], spec: FlagSpec): ParsedFlags {
  const out: ParsedFlags = { positionals: [], values: [], flags: [] };
  let done = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (done || a === '-' || !a.startsWith('-')) {
      out.positionals.push(a);
      continue;
    }
    if (a === '--') {
      done = true;
      continue;
    }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const name = eq < 0 ? a.slice(2) : a.slice(2, eq);
      if (spec.valueLongs?.includes(name)) {
        out.flags.push(name);
        if (eq >= 0) out.values.push(a.slice(eq + 1));
        else if (i + 1 < args.length) out.values.push(args[++i] as string);
        else return { ...out, bad: a };
      } else if (spec.optionalValueLongs?.includes(name)) {
        out.flags.push(name);
        if (eq >= 0) out.values.push(a.slice(eq + 1));
      } else if (spec.longs?.includes(name) && eq < 0) out.flags.push(name);
      else return { ...out, bad: a };
      continue;
    }
    // a cluster of short flags: -la, -n5, -A3
    const cluster = a.slice(1);
    if (spec.numeric && /^\d+$/.test(cluster)) continue;
    for (let k = 0; k < cluster.length; k++) {
      const ch = cluster[k] as string;
      if (spec.valueShorts?.includes(ch)) {
        out.flags.push(ch);
        const rest = cluster.slice(k + 1);
        if (rest) out.values.push(rest);
        else if (i + 1 < args.length) out.values.push(args[++i] as string);
        else return { ...out, bad: a };
        break;
      }
      if (spec.shorts?.includes(ch)) {
        out.flags.push(ch);
        continue;
      }
      if (spec.numeric && /\d/.test(ch)) continue;
      return { ...out, bad: `-${ch}` };
    }
  }
  if (spec.maxPositionals !== undefined && out.positionals.length > spec.maxPositionals)
    return { ...out, bad: out.positionals[spec.maxPositionals] as string };
  return out;
}

const SCAN_SPECS: Record<string, FlagSpec> = {
  ls: {
    shorts: 'aAlh1RtrSdFipsLCx',
    longs: ['all', 'almost-all', 'human-readable', 'recursive', 'directory', 'classify', 'reverse', 'size'],
    recursiveShorts: 'R',
    recursiveLongs: ['recursive'],
  },
  cat: { shorts: 'nbsAETv', longs: ['number', 'number-nonblank', 'squeeze-blank', 'show-all'] },
  head: {
    shorts: 'qv',
    valueShorts: 'nc',
    longs: ['quiet', 'verbose'],
    valueLongs: ['lines', 'bytes'],
    numeric: true,
  },
  tail: {
    shorts: 'qv',
    valueShorts: 'nc',
    longs: ['quiet', 'verbose'],
    valueLongs: ['lines', 'bytes'],
    numeric: true,
  },
  wc: { shorts: 'lwcmL', longs: ['lines', 'words', 'bytes', 'chars'] },
  grep: {
    shorts: 'ivwxclLnhHrRoqsEFPaIzZT',
    valueShorts: 'ABCmefd',
    longs: [
      'ignore-case',
      'invert-match',
      'word-regexp',
      'line-regexp',
      'count',
      'files-with-matches',
      'files-without-match',
      'line-number',
      'no-filename',
      'with-filename',
      'recursive',
      'dereference-recursive',
      'only-matching',
      'quiet',
      'no-messages',
      'extended-regexp',
      'fixed-strings',
      'perl-regexp',
      'text',
      'binary',
      'null',
      'initial-tab',
      'no-color',
    ],
    optionalValueLongs: ['color'],
    valueLongs: [
      'after-context',
      'before-context',
      'context',
      'max-count',
      'regexp',
      'include',
      'exclude',
      'exclude-dir',
      'binary-files',
      'directories',
    ],
    recursiveShorts: 'rR',
    recursiveLongs: ['recursive', 'dereference-recursive'],
  },
  rg: {
    // no -u/--hidden/--no-ignore/--unrestricted/--follow: they make `rg` read the hidden and ignored files, `.env` among them
    shorts: 'inlcwvFsUaHhoqNI',
    valueShorts: 'egtTABCmdf',
    longs: [
      'ignore-case',
      'smart-case',
      'case-sensitive',
      'line-number',
      'no-line-number',
      'files-with-matches',
      'files-without-match',
      'count',
      'word-regexp',
      'invert-match',
      'fixed-strings',
      'files',
      'json',
      'heading',
      'no-heading',
      'only-matching',
      'no-filename',
      'with-filename',
      'quiet',
      'no-messages',
      'text',
      'no-config',
      'multiline',
      'pcre2',
      'stats',
      'type-list',
    ],
    optionalValueLongs: ['color'],
    valueLongs: [
      'regexp',
      'glob',
      'type',
      'type-not',
      'after-context',
      'before-context',
      'context',
      'max-count',
      'max-depth',
      'max-filesize',
      'file',
    ],
    alwaysRecursive: true,
  },
  echo: { shorts: 'n' },
  pwd: { maxPositionals: 0 },
  true: { maxPositionals: 0 },
  stat: { shorts: 'L', valueShorts: 'c', longs: ['dereference'], valueLongs: ['format'] },
  file: { shorts: 'biL', longs: ['brief', 'mime', 'dereference'] },
  du: {
    shorts: 'hsackx',
    valueShorts: 'd',
    longs: ['human-readable', 'summarize', 'all', 'total', 'apparent-size'],
    valueLongs: ['max-depth'],
    alwaysRecursive: true,
  },
  sort: {
    shorts: 'nrufbdghVsc',
    valueShorts: 'kt',
    longs: ['numeric-sort', 'reverse', 'unique', 'ignore-case'],
  },
  uniq: { shorts: 'cduiD', valueShorts: 'fsw', maxPositionals: 1 },
  cut: { shorts: 's', valueShorts: 'dfcb', longs: ['complement'], valueLongs: ['output-delimiter'] },
  tr: { shorts: 'dsct' },
  basename: { shorts: 'as', maxPositionals: 2 },
  dirname: { maxPositionals: 20 },
  realpath: { shorts: 'sme' },
  readlink: { shorts: 'fme' },
  which: { shorts: 'a' },
  jq: {
    shorts: 'rceMSsajRnC',
    longs: [
      'raw-output',
      'compact-output',
      'exit-status',
      'monochrome-output',
      'sort-keys',
      'slurp',
      'ascii-output',
      'join-output',
      'raw-input',
      'null-input',
      'tab',
    ],
    valueLongs: ['indent'],
  },
};

const SECRET_FILE_NAMES =
  /(^|\/)(\.env(\.[^/]*)?|id_(rsa|dsa|ecdsa|ed25519)[^/]*|[^/]*\.(pem|key|p12|pfx|keystore|jks|kdbx)|credentials(\.json)?|secrets?\.(env|json|ya?ml)|secret\.env|\.netrc|\.pgpass|\.htpasswd|known_hosts|authorized_keys|service-?account[^/]*\.json)$/i;
const ENV_TEMPLATES = /(^|\/)\.env\.(example|sample|template|dist|defaults)$/i;

function secretDirs(cfg: GuardConfig): string[] {
  return [
    ...homeSecretPaths(cfg.home, { extra: cfg.signInDirs ?? [] }),
    ...(cfg.secretRoots ?? []),
    '/proc/self/environ',
    '/etc/shadow',
    '/etc/sudoers',
    '/etc/ssh',
    '/root/.ssh',
  ];
}

/** An absolute path that names (or sits below) a credential, or - when `recursive` - a folder that contains one. */
export function secretPathOf(
  absPath: string,
  cfg: Pick<GuardConfig, 'home' | 'secretRoots'>,
  recursive: boolean,
): string | null {
  return secretPath(absPath, '/', cfg as GuardConfig, recursive);
}

/** A word that names (or sits below) a credential, or - when `recursive` - a folder that contains one. */
function secretPath(word: string, cwd: string, cfg: GuardConfig, recursive: boolean): string | null {
  const parts = word.includes(':') && !word.includes('://') ? word.split(':') : [word];
  for (const part of parts) {
    if (!part) continue;
    const eq = part.startsWith('-') ? part.indexOf('=') : -1;
    const w = eq >= 0 ? part.slice(eq + 1) : part;
    if (!w || w.startsWith('-')) continue;
    const abs = resolveArg(w, cwd, cfg.home);
    if (abs === null) continue;
    const p = abs.replace(/\/+$/, '') || '/';
    if (/^\/proc\/[^/]+\/environ$/.test(p) || /^\/proc\/[^/]+\/(cmdline|fd)(\/|$)/.test(p)) return p;
    if (SECRET_FILE_NAMES.test(p) && !ENV_TEMPLATES.test(p)) return p;
    // a folder made after the guard file was written (a new `*-gw-*` account folder) and a link into a secret folder
    if (isHomeSecretPath(p, cfg.home, { extra: cfg.signInDirs ?? [] })) return p;
    for (const d of secretDirs(cfg)) {
      if (p === d || p.startsWith(`${d}/`)) return p;
      // searching a folder that contains a credential folder
      if (recursive && (d.startsWith(`${p}/`) || p === '/')) return p;
    }
    if (/(^|\/)\.env(\.[^/]*)?$/.test(p) && !ENV_TEMPLATES.test(p)) return p;
    // /proc/<pid>/environ below a recursive search of /proc
    if (recursive && (p === '/proc' || p === '/')) return p;
  }
  return null;
}

/** `$`, backticks, `<( )` and `>( )` outside single quotes: a command or a secret hidden in an argument. */
export function hiddenExpansion(command: string): string | null {
  let q: '"' | "'" | null = null;
  for (let i = 0; i < command.length; i++) {
    const c = command[i] as string;
    if (q === "'") {
      if (c === "'") q = null;
      continue;
    }
    if (c === '\\' && i + 1 < command.length) {
      i++;
      continue;
    }
    if (q === '"') {
      if (c === '"') q = null;
      else if (c === '$' || c === '`') return c === '$' ? '`$`' : 'a backtick';
      continue;
    }
    if (c === "'" || c === '"') {
      q = c;
      continue;
    }
    if (c === '$') return '`$` (a variable or a command substitution)';
    if (c === '`') return 'a backtick (a command substitution)';
    if ((c === '<' || c === '>') && command[i + 1] === '(') return `\`${c}(\` (a process substitution)`;
  }
  return null;
}

const refuseScan = (what: string): GuardVerdict =>
  refuse(
    'scan_read_only',
    `${what} is not allowed in a scan: this is a READ-ONLY look at the project. Read files instead (cat, ls, grep, git log), then submit your findings with \`aom setup propose\`.`,
  );
const refuseSecret = (p: string): GuardVerdict =>
  refuse(
    'scan_read_only',
    `Reading ${p} is not allowed in a scan: credentials and settings files stay private (read .env.example for the names a project needs). This is a READ-ONLY look at the project.`,
  );

const GIT_FLAGS: Record<string, FlagSpec> = {
  log: {
    shorts: 'p',
    valueShorts: 'nSG',
    numeric: true,
    longs: [
      'oneline',
      'stat',
      'shortstat',
      'numstat',
      'graph',
      'decorate',
      'all',
      'no-merges',
      'merges',
      'first-parent',
      'reverse',
      'name-only',
      'name-status',
      'patch',
      'no-color',
      'abbrev-commit',
      'follow',
      'no-patch',
      'date-order',
      'topo-order',
      'branches',
      'tags',
      'remotes',
      'full-history',
      'simplify-by-decoration',
    ],
    valueLongs: [
      'max-count',
      'since',
      'until',
      'author',
      'committer',
      'grep',
      'date',
      'format',
      'pretty',
      'skip',
    ],
  },
  show: {
    shorts: 's',
    longs: [
      'stat',
      'shortstat',
      'numstat',
      'name-only',
      'name-status',
      'no-color',
      'oneline',
      'patch',
      'no-patch',
      'abbrev-commit',
    ],
    valueLongs: ['format', 'pretty', 'date'],
  },
  status: {
    shorts: 'sb',
    longs: ['short', 'branch'],
    optionalValueLongs: ['porcelain', 'untracked-files', 'ignored'],
  },
  diff: {
    shorts: 'w',
    valueShorts: 'U',
    longs: [
      'stat',
      'shortstat',
      'numstat',
      'name-only',
      'name-status',
      'cached',
      'staged',
      'no-color',
      'ignore-all-space',
      'ignore-space-change',
      'summary',
      'patch',
      'no-patch',
      'check',
    ],
    valueLongs: ['unified', 'diff-filter'],
  },
  'ls-files': {
    shorts: 'comd',
    longs: ['cached', 'others', 'modified', 'deleted', 'exclude-standard', 'full-name'],
  },
  'rev-parse': {
    longs: [
      'show-toplevel',
      'abbrev-ref',
      'show-prefix',
      'git-dir',
      'is-inside-work-tree',
      'verify',
      'symbolic-full-name',
    ],
    optionalValueLongs: ['short'],
  },
  remote: { shorts: 'v', longs: ['verbose'], maxPositionals: 0 },
  branch: {
    shorts: 'lavr',
    longs: ['list', 'all', 'remotes', 'verbose', 'show-current'],
    maxPositionals: 0,
  },
  tag: { shorts: 'l', valueShorts: 'n', longs: ['list'] },
};

function scanGit(args: string[], cwd: string, cfg: GuardConfig): GuardVerdict | null {
  let i = 0;
  let dir = cwd;
  while (i < args.length) {
    const a = args[i] as string;
    if (a === '-C') {
      const p = args[i + 1];
      if (p === undefined) return refuseScan('`git -C`');
      const bad = secretPath(p, dir, cfg, false);
      if (bad) return refuseSecret(bad);
      dir = resolveArg(p, dir, cfg.home) ?? dir;
      i += 2;
    } else if (a === '--no-pager' || a === '--no-optional-locks') i++;
    else if (a.startsWith('-')) return refuseScan(`\`git ${a}\``);
    else break;
  }
  const verb = args[i];
  const spec = verb ? GIT_FLAGS[verb] : undefined;
  if (!verb || !spec) return refuseScan(`\`git ${verb ?? ''}\``.trim());
  const p = parseFlags(args.slice(i + 1), spec);
  if (p.bad) return refuseScan(`\`git ${verb} ${p.bad}\``);
  if (verb === 'tag' && p.positionals.length > 0 && !p.flags.includes('l') && !p.flags.includes('list'))
    return refuseScan('Changing tags');
  if (verb === 'tag' && p.flags.includes('n') === false && p.positionals.length > 1)
    return refuseScan('Changing tags');
  for (const w of [...p.positionals, ...p.values]) {
    if (/[*?[]/.test(w) && verb !== 'log' && verb !== 'tag')
      return refuseScan(`A pattern in a path (\`${w}\`)`);
    if (/[*?[]/.test(w) && p.positionals.includes(w) && verb === 'log')
      return refuseScan(`A pattern in a path (\`${w}\`)`);
    const bad = secretPath(w, dir, cfg, false);
    if (bad) return refuseSecret(bad);
  }
  return null;
}

/** `docker inspect` prints the environment of a container; only named, harmless fields are allowed. */
const INSPECT_FORMAT =
  /^\{\{\s*(json\s+)?\.(Name|Id|Image|Created|State(\.[A-Za-z]+)?|Config\.Image|Config\.Labels|NetworkSettings\.Ports|HostConfig\.PortBindings|Mounts|RepoTags|Size|Os|Architecture)\s*\}\}$/;

function scanDocker(first: string, args: string[], cwd: string, cfg: GuardConfig): GuardVerdict | null {
  // global options before the verb: only the compose file / project name, and only for compose
  let i = 0;
  const composeOpts: string[] = [];
  const isCompose = first === 'docker-compose';
  let words = args;
  if (first === 'docker' && words[0] === 'compose') {
    words = words.slice(1);
    i = 0;
  } else if (first === 'docker') {
    // `docker -H x ps`, `docker --context x ps`, `docker -c x ps`: refused with every other leading option
    if (words[0]?.startsWith('-')) return refuseScan(`\`docker ${words[0]}\` (another host or option)`);
  }
  const compose = isCompose || args[0] === 'compose';
  if (compose) {
    while (i < words.length && words[i]?.startsWith('-')) {
      const a = words[i] as string;
      if (/^(-f|--file|-p|--project-name|--project-directory)$/.test(a) && i + 1 < words.length) {
        composeOpts.push(words[i + 1] as string);
        i += 2;
      } else return refuseScan(`\`${first} compose ${a}\``);
    }
    const sub = words[i];
    if (!sub || !['ls', 'ps', 'version'].includes(sub))
      return refuseScan(`\`${first} compose ${sub ?? ''}\``.trim());
    const p = parseFlags(words.slice(i + 1), {
      shorts: 'aq',
      longs: ['all', 'quiet', 'short', 'services'],
      valueLongs: ['format', 'filter'],
      valueShorts: 'f',
      maxPositionals: 3,
    });
    if (p.bad) return refuseScan(`\`${first} compose ${sub} ${p.bad}\``);
    for (const w of [...composeOpts, ...p.positionals]) {
      const bad = secretPath(w, cwd, cfg, false);
      if (bad) return refuseSecret(bad);
    }
    return null;
  }
  const verb = words[0];
  if (!verb) return refuseScan(`\`${first}\``);
  let group: string | undefined;
  let rest = words.slice(1);
  if (['image', 'volume', 'network', 'container'].includes(verb)) {
    group = rest[0];
    if (!group || !['ls', 'inspect'].includes(group))
      return refuseScan(`\`${first} ${verb} ${group ?? ''}\``.trim());
    rest = rest.slice(1);
  } else if (!['version', 'info', 'ps', 'images', 'inspect'].includes(verb))
    return refuseScan(`\`${first} ${verb}\``);
  const sub = group ?? verb;
  const p = parseFlags(rest, {
    shorts: 'aqs',
    valueShorts: 'f',
    longs: ['all', 'quiet', 'no-trunc', 'size', 'digests'],
    valueLongs: ['format', 'filter', 'last'],
    maxPositionals: 10,
  });
  if (p.bad) return refuseScan(`\`${first} ${verb} ${p.bad}\``);
  if (sub === 'inspect') {
    // `-f`/`--format` is the only way to see a container, and only the harmless fields
    // EVERY format is checked: a second `--format` would otherwise print what the first one left out
    if (p.values.length === 0 || !p.values.every((f) => INSPECT_FORMAT.test(f)))
      return refuseScan(
        `\`${first} inspect\` without a --format naming a harmless field (a container's settings include its secrets)`,
      );
  }
  return null;
}

/** Everything `find` may be asked: names, types, sizes and times. Never an action. */
const FIND_TESTS_WITH_VALUE = new Set([
  '-name',
  '-iname',
  '-path',
  '-ipath',
  '-wholename',
  '-regex',
  '-iregex',
  '-type',
  '-maxdepth',
  '-mindepth',
  '-size',
  '-mtime',
  '-mmin',
  '-atime',
  '-newer',
  '-user',
  '-group',
  '-perm',
]);
const FIND_PLAIN = new Set([
  '-empty',
  '-not',
  '!',
  '-and',
  '-or',
  '-a',
  '-o',
  '-prune',
  '-print',
  '-print0',
  '-true',
  '-false',
  '(',
  ')',
  '-readable',
  '-writable',
  '-executable',
  '-xdev',
  '-depth',
  '-mount',
]);

function scanFind(args: string[], cwd: string, cfg: GuardConfig): GuardVerdict | null {
  let i = 0;
  while (i < args.length && /^-[HLP]$/.test(args[i] as string)) i++;
  const paths: string[] = [];
  while (
    i < args.length &&
    !(args[i] as string).startsWith('-') &&
    !['!', '(', ')'].includes(args[i] as string)
  )
    paths.push(args[i++] as string);
  for (const p of paths.length ? paths : ['.']) {
    if (/[*?[{]/.test(p)) return refuseScan(`A pattern in a path (\`${p}\`)`);
    const bad = secretPath(p, cwd, cfg, true);
    if (bad) return refuseSecret(bad);
  }
  while (i < args.length) {
    const a = args[i] as string;
    if (FIND_PLAIN.has(a)) i++;
    else if (FIND_TESTS_WITH_VALUE.has(a) && i + 1 < args.length) {
      if (a === '-newer') {
        const bad = secretPath(args[i + 1] as string, cwd, cfg, false);
        if (bad) return refuseSecret(bad);
      }
      i += 2;
    } else return refuseScan(`\`find ${a}\``);
  }
  return null;
}

/** The flags `names` of scan command `c`, checked by type against what the CLI reads for it (`SCAN_CLI_FLAGS`). */
const pick = <C extends ScanCliCommand, N extends Extract<ScanCliSwitch<C> | ScanCliValue<C>, string>>(
  _c: C,
  names: readonly N[],
): string[] => [...names];

/**
 * The flags of each `aom` command a scan may run: those the CLI reads (`SCAN_CLI_FLAGS`, which the CLI handlers read
 * too), or a subset of them. Which commands those are is the shared scan list (the scan instructions offer the same
 * list); `repair` has its own parser below.
 */
const SCAN_AOM_FLAGS: Record<Exclude<DevopsScanCommandName, 'repair'>, FlagSpec> = {
  'setup propose': { valueLongs: scanCliFlagNames('setup propose').values, maxPositionals: 0 },
  'deploy probe': {
    longs: scanCliFlagNames('deploy probe').switches,
    // `--target <name>` probes that deploy target's OWN host; an arbitrary `--host` (any alias in ~/.ssh/config) is not offered
    valueLongs: pick('deploy probe', ['target', 'compose-file', 'dir', 'url']),
    maxPositionals: 0,
  },
  'deploy status': { valueLongs: pick('deploy status', ['project', 'run']), maxPositionals: 0 },
  // the CLI takes no loose word after these two (GWP-716): their text goes in a flag
  'devops-done': { valueLongs: scanCliFlagNames('devops-done').values, maxPositionals: 0 },
  'devops-question': { valueLongs: scanCliFlagNames('devops-question').values, maxPositionals: 0 },
};

/** Scan commands that take only flags: a loose word after them gets its own refusal reason. */
const FLAGS_ONLY_SCAN_AOM = new Set(['devops-done', 'devops-question']);

const AOM_SPECS: Array<{ path: string[]; spec: FlagSpec }> = DEVOPS_SCAN_COMMANDS.flatMap((c) =>
  c.command === 'repair' ? [] : [{ path: c.command.split(' '), spec: SCAN_AOM_FLAGS[c.command] }],
);

/** `aom repair <action>` flags; a scan may run `aom repair list` and any action only with `--dry-run` (it plans, never acts). */
const SCAN_REPAIR_SPEC: FlagSpec = {
  longs: pick('repair', ['dry-run']),
  valueLongs: pick('repair', ['to', 'path', 'lock', 'ref', 'id', 'shift', 'check']),
  maxPositionals: 0,
};

/** The flags a scan may pass to each `aom` command, `repair` included (read-only; for the consistency test with the CLI). */
export const SCAN_AOM_SPECS: ReadonlyArray<{
  readonly path: readonly string[];
  readonly spec: Readonly<
    Pick<FlagSpec, 'longs' | 'valueLongs' | 'shorts' | 'valueShorts' | 'optionalValueLongs'>
  >;
}> = [...AOM_SPECS, { path: ['repair'], spec: SCAN_REPAIR_SPEC }];

function scanRepair(args: string[], cwd: string, cfg: GuardConfig): GuardVerdict | null {
  const action = args[0] ?? '';
  if (!(REPAIR_ACTION_NAMES as readonly string[]).includes(action))
    return refuseScan(`\`aom repair ${action}\``.trim());
  const p = parseFlags(args.slice(1), SCAN_REPAIR_SPEC);
  if (p.bad) return refuseScan(`\`aom repair ${action} ${p.bad}\``);
  if (action !== 'list' && !p.flags.includes('dry-run'))
    return refuseScan(`\`aom repair ${action}\` without --dry-run`);
  for (const w of p.values) {
    const bad = secretPath(w, cwd, cfg, false);
    if (bad) return refuseSecret(bad);
  }
  return null;
}

function scanAom(args: string[], cwd: string, cfg: GuardConfig): GuardVerdict | null {
  if (args[0] === 'repair') return scanRepair(args.slice(1), cwd, cfg);
  const m = AOM_SPECS.find((s) => s.path.every((x, i) => args[i] === x));
  if (!m) return refuseScan(`\`aom ${args[0] ?? ''}\``.trim());
  const p = parseFlags(args.slice(m.path.length), m.spec);
  if (p.bad && FLAGS_ONLY_SCAN_AOM.has(m.path.join(' ')) && p.positionals.includes(p.bad))
    return refuseScan(
      `\`aom ${m.path.join(' ')} ${p.bad}\` (a loose word: aom ${m.path.join(' ')} takes only its flags; quote the text of a flag)`,
    );
  if (p.bad) return refuseScan(`\`aom ${m.path.join(' ')} ${p.bad}\``);
  for (const w of p.values) {
    const bad = secretPath(w, cwd, cfg, false);
    if (bad) return refuseSecret(bad);
  }
  if (m.path[0] === 'devops-done') {
    const root = resolve(cfg.scratch ?? cwd);
    for (let i = m.path.length; i < args.length; i++) {
      const a = args[i] as string;
      const mm = /^--(?:summary|commands)-file(?:=(.*))?$/.exec(a);
      if (!mm) continue;
      const v = mm[1] ?? args[i + 1];
      if (v === undefined) continue;
      const abs = resolveArg(v, cwd, cfg.home);
      if (abs === null || !(abs === root || abs.startsWith(`${root.replace(/\/+$/, '')}/`)))
        return refuseScan(`\`aom devops-done ${a.split('=')[0]}\` with a file outside the scratch folder`);
    }
  }
  return null;
}

function scanSegment(seg: Segment, cwd: string, cfg: GuardConfig): GuardVerdict | null {
  const words = seg.words;
  const w0 = words[0];
  if (w0 === undefined) return null;
  if (isAssign(w0)) return refuseScan('Setting a variable in front of a command');
  const first = w0.includes('/') ? `./${baseName(w0)}` : w0;
  const args = words.slice(1);
  if (SHELLS.has(first))
    return refuseScan(
      args.some((a) => /^-[a-z]*c[a-z]*$/.test(a))
        ? `\`${first} -c\` (a shell inside a shell)`
        : `\`${first}\``,
    );
  const spec = SCAN_SPECS[first];
  if (spec) {
    const p = parseFlags(args, spec);
    if (p.bad) return refuseScan(`\`${first} ${p.bad}\``);
    const recursive =
      !!spec.alwaysRecursive ||
      p.flags.some((f) =>
        f.length === 1 ? !!spec.recursiveShorts?.includes(f) : !!spec.recursiveLongs?.includes(f),
      );
    // a shell expands `*`, `?`, `[..]` and `{a,b}` in a path before the command sees it: `cat .e*` would read .env. Refused in
    // every path word (the pattern of grep/rg and the program of jq are not paths).
    if (!['echo', 'tr', 'true', 'pwd', 'basename', 'dirname'].includes(first)) {
      const patternFirst =
        (first === 'grep' || first === 'rg' || first === 'jq') &&
        !(first === 'rg' && p.flags.includes('files')) &&
        !p.flags.some((f) => ['e', 'f', 'regexp', 'file'].includes(f));
      const glob = (patternFirst ? p.positionals.slice(1) : p.positionals).find((w) => /[*?[{]/.test(w));
      if (glob) return refuseScan(`A pattern in a path (\`${glob}\`)`);
    }
    if (first === 'grep' && (recursive || p.values.includes('recurse'))) {
      // a recursive grep reads hidden files too: it has to say that `.env` is not one of them
      if (
        !p.values.some((v) => v.includes('.env') && /^\.env(\*|\.\*)?$|^\*\.env$/.test(v.replace(/^\//, '')))
      )
        return refuseScan('A recursive `grep` that does not exclude settings files (add `--exclude=.env*`)');
    }
    if (
      first === 'rg' &&
      p.flags.some((f) => f === 'g' || f === 'glob') &&
      p.values.some((v) => !v.startsWith('!') && /env/i.test(v))
    )
      return refuseScan('An `rg --glob` that names settings files');
    // the first positional of grep/rg/jq is the pattern or program, not a path; checking it too only costs false alarms
    const checked = [...p.positionals, ...p.values];
    for (const w of checked) {
      const bad = secretPath(w, cwd, cfg, recursive);
      if (bad) return refuseSecret(bad);
    }
    if (
      recursive &&
      checked.length === p.values.length + p.positionals.length &&
      (first === 'rg' || first === 'du')
    ) {
      const bad = secretPath('.', cwd, cfg, true);
      if (bad) return refuseSecret(bad);
    }
    if (
      first === 'jq' &&
      /\benv\b|\$ENV|\bENV\b|input_filename|\$__|get_search_list|\binput\b|\bdebug\b|\bstderr\b|\bhalt_error\b/.test(
        p.positionals[0] ?? '',
      )
    )
      return refuseScan('`jq` reading the environment or other input');
    if (first === 'grep' && p.flags.includes('f')) {
      // a pattern FILE is read: its path was checked above like any other
    }
    return null;
  }
  if (first === 'find') return scanFind(args, cwd, cfg);
  if (first === 'git') return scanGit(args, cwd, cfg);
  if (DOCKER_LIKE.has(first) && first !== 'podman' && first !== 'nerdctl')
    return scanDocker(first, args, cwd, cfg);
  if (first === 'npm' || first === 'pnpm') {
    const sub = args[0];
    if (args.length === 1 && (sub === '--version' || sub === '-v')) return null;
    if ((first === 'npm' && sub === 'ls') || (first === 'pnpm' && (sub === 'ls' || sub === 'why'))) {
      const p = parseFlags(args.slice(1), {
        shorts: 'arlpg',
        longs: ['all', 'json', 'long', 'production', 'prod', 'dev', 'global', 'parseable', 'recursive'],
        valueLongs: ['depth'],
        maxPositionals: 3,
      });
      return p.bad ? refuseScan(`\`${first} ${sub} ${p.bad}\``) : null;
    }
    return refuseScan(`\`${first} ${sub ?? ''}\``.trim());
  }
  if (first === 'aom') return scanAom(args, cwd, cfg);
  return refuseScan(`\`${w0}\``);
}

/**
 * The verdict of a read-only scan on a command line, or null when it is fine. Not a security boundary against an agent that
 * is trying hard to get around it, but it fails closed: only the commands and flags above pass.
 */
export function scanVerdict(command: string, cfg: GuardConfig, cwd: string, _depth = 0): GuardVerdict | null {
  const hidden = hiddenExpansion(command);
  if (hidden) return refuseScan(`${hidden}`);
  const parsed = parseShellLine(command);
  if (parsed.error) return refuseScan(`A line the guard cannot read (${parsed.error})`);
  if (parsed.shellSub) return refuseScan(`A bash 5.3 \`${parsed.shellSub}\` command substitution`);
  if (parsed.compound)
    return refuseScan('A subshell, group or shell keyword (( ), { }, if, for, while, case)');
  for (const seg of parsed.segments) {
    const v = scanSegment(seg, cwd, cfg);
    if (v) return v;
    for (const target of seg.redirects) {
      if (target === '/dev/null' || /^&\d$/.test(target)) continue;
      return refuseScan(`Writing to ${target}`);
    }
    // GWP-641: `cat < file` reads the file
    for (const input of seg.inputs) {
      const bad = secretPath(input, cwd, cfg, false);
      if (bad) return refuseSecret(bad);
    }
  }
  return null;
}

// ---------------------------------------------------------------------------------------------- audit

/** Secrets a command line may carry, masked before the line is stored or sent. */
export function redactCommand(command: string): string {
  return redactSecrets(command).slice(0, 2000);
}

export function auditEntry(
  cfg: Pick<GuardConfig, 'sessionRef' | 'kind' | 'shiftKind'>,
  command: string,
  v: GuardVerdict,
  now: Date,
): DevopsAuditEntry {
  return {
    at: now.toISOString(),
    sessionRef: cfg.sessionRef.slice(0, 100),
    kind: cfg.kind,
    ...(cfg.shiftKind ? { shiftKind: cfg.shiftKind } : {}),
    decision: v.decision,
    rule: v.rule,
    command: redactCommand(command),
    ...(v.target ? { target: v.target.slice(0, 4000) } : {}),
    ...(v.target && v.targetIsDir ? { targetIsDir: true } : {}),
  };
}

/** Appends one entry to the local audit file; false when it could not be written (the hook carries on, the guard shell refuses). */
export function appendAuditFile(file: string, entry: DevopsAuditEntry): boolean {
  try {
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    return true;
  } catch {
    // an audit file that cannot be written must not stop the hook's command: the server copy is the other record
    return false;
  }
}

/** The refusal text of the Claude Code hook (unchanged: the hook does not name the guarantee). */
export const guardRefusalText = (v: GuardVerdict): string =>
  `Refused by the DevOps guard (${v.rule}): ${v.reason ?? 'not allowed'}`;

/**
 * The DevOps guarantee a guard rule protects (the words come from @aom/shared DEVOPS_GUARANTEES). Rules that protect
 * something else (secrets, the delete floor, branches, policy files, scans) are left out on purpose: their text stays the hook's.
 */
export const GUARD_RULE_GUARANTEE: Readonly<Record<string, DevopsGuarantee>> = {
  off_workstation: 'approval',
  install_off: 'approval',
  docker_off: 'approval',
  docker_unavailable: 'approval',
  card_worktree: 'worktrees',
  paths: 'grants',
  path_denied: 'grants',
  path_beyond_limit: 'grants',
  path_unavailable: 'grants',
  path_spelling: 'grants',
  toolchain_fixed: 'grants',
  push_through_runner: 'approval',
};

/** The guard shell's refusal text: the hook's, with the guarantee the rule protects named after the rule. */
export function shellRefusalText(v: GuardVerdict): string {
  const g = GUARD_RULE_GUARANTEE[v.rule];
  return g
    ? `Refused by the DevOps guard (${v.rule}, ${DEVOPS_GUARANTEES[g]}): ${v.reason ?? 'not allowed'}`
    : guardRefusalText(v);
}

/**
 * The guard's decision on one command and its audit record, shared by the Claude Code hook and the guard shell: classify,
 * build the entry, send it to the runner and fall back to the local audit file. `recorded` is false when neither took it.
 * With `catchErrors` a classifier error is a refusal (`guard_error`); without it the error escapes, as the hook has always done.
 */
export async function guardDecision(o: {
  command: string;
  cfg: GuardConfig;
  cwd: string;
  now: () => Date;
  report: (entries: DevopsAuditEntry[]) => Promise<boolean>;
  deps?: GuardDeps;
  catchErrors?: boolean;
}): Promise<{ verdict: GuardVerdict; entry: DevopsAuditEntry; recorded: boolean }> {
  let verdict: GuardVerdict;
  if (o.catchErrors) {
    try {
      verdict = classifyCommand(o.command, o.cfg, o.cwd, o.deps);
    } catch {
      verdict = refuse(
        'guard_error',
        'the DevOps guard could not judge this command. Say the command was not run.',
      );
    }
  } else {
    verdict = classifyCommand(o.command, o.cfg, o.cwd, o.deps);
  }
  const entry = auditEntry(o.cfg, o.command, verdict, o.now());
  let sent = false;
  try {
    sent = await o.report([entry]);
  } catch {
    sent = false;
  }
  const recorded = sent || (!!o.cfg.auditFile && appendAuditFile(o.cfg.auditFile, entry));
  return { verdict, entry, recorded };
}

// ------------------------------------------------------------------------------------------------ hook

/** The branch checked out in `dir` (`git symbolic-ref`): null when detached or not a repository, 'unknown' on any other error. */
/** The normalized origin URL of the repository `dir` is in (read only); null when there is none. */
export function gitOriginUrl(dir: string): string | null {
  try {
    const r = spawnSync('git', ['-C', dir, 'remote', 'get-url', 'origin'], {
      encoding: 'utf8',
      timeout: 3000,
    });
    const url = r.status === 0 ? r.stdout.trim() : '';
    return url ? normalizeRemoteUrl(url) : null;
  } catch {
    return null;
  }
}

export function gitHeadBranch(dir: string): string | null | 'unknown' {
  try {
    const r = spawnSync('git', ['-C', dir, 'symbolic-ref', '-q', '--short', 'HEAD'], {
      encoding: 'utf8',
      timeout: 3000,
    });
    if (r.error || r.signal) return 'unknown';
    if (r.status === 0) return r.stdout.trim() || 'unknown';
    if (r.status === 1) return null;
    return /not a git repository/i.test(r.stderr ?? '') ? null : 'unknown';
  } catch {
    return 'unknown';
  }
}

export function defaultGuardConfig(kind: 'shift' | 'chat' = 'shift'): GuardConfig {
  return {
    sessionRef: 'unknown',
    kind,
    deleteRoots: ['/tmp', tmpdir(), '/var/tmp'],
    home: homedir(),
    protectedBranches: [],
    approvedCommands: [],
    frozenBranches: [],
  };
}

export function loadGuardConfig(file: string | undefined): GuardConfig {
  if (!file) return defaultGuardConfig();
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<GuardConfig>;
    return { ...defaultGuardConfig(raw.kind), ...raw };
  } catch {
    // fail closed: the built-in defaults refuse everything but deleting in the OS temp dir
    return defaultGuardConfig();
  }
}

export interface HookResult {
  stdout: string;
  code: number;
}

/**
 * The PreToolUse hook: reads Claude Code's hook input (JSON on stdin), classifies a Bash command, records it (runner
 * first, the local file when the runner cannot be reached) and answers with Claude Code's permission decision.
 */
export async function runGuardHook(opts: {
  stdin: string;
  cfg: GuardConfig;
  now?: () => Date;
  /** Sends the entry to the runner (which forwards it to the server); false when it could not. */
  report: (entries: DevopsAuditEntry[]) => Promise<boolean>;
  deps?: GuardDeps;
}): Promise<HookResult> {
  let input: { tool_name?: string; tool_input?: { command?: unknown }; cwd?: string };
  try {
    input = JSON.parse(opts.stdin);
  } catch {
    return { stdout: '', code: 0 };
  }
  if (input.tool_name !== undefined && input.tool_name !== 'Bash') return { stdout: '', code: 0 };
  const command = typeof input.tool_input?.command === 'string' ? input.tool_input.command : '';
  if (!command.trim()) return { stdout: '', code: 0 };
  const { verdict } = await guardDecision({
    command,
    cfg: opts.cfg,
    cwd: input.cwd ?? process.cwd(),
    now: opts.now ?? (() => new Date()),
    report: opts.report,
    ...(opts.deps ? { deps: opts.deps } : {}),
  });
  if (verdict.decision === 'allowed') return { stdout: '', code: 0 };
  return {
    stdout: JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: guardRefusalText(verdict),
      },
    }),
    code: 0,
  };
}

/**
 * The guard file of the guard shell, read strictly: null when it is not set, cannot be read, is not JSON or lacks
 * `sessionRef` or `kind`. The shell then refuses every command (the hook's `loadGuardConfig` falls back to defaults instead).
 */
export function loadGuardConfigStrict(file: string | undefined): GuardConfig | null {
  if (!file) return null;
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<GuardConfig> | null;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    if (typeof raw.sessionRef !== 'string' || !raw.sessionRef) return null;
    if (raw.kind !== 'shift' && raw.kind !== 'chat') return null;
    return { ...defaultGuardConfig(raw.kind), ...raw };
  } catch {
    return null;
  }
}

/** What the guard shell prints when its guard file cannot be read. */
export const GUARD_UNAVAILABLE_TEXT = `Refused by the DevOps guard (guard_unavailable, ${DEVOPS_GUARANTEES.approval}, ${DEVOPS_GUARANTEES.worktrees}, ${DEVOPS_GUARANTEES.grants}): its configuration could not be read, so nothing runs in this box. Say the command was not run.`;
/** What the guard shell prints when an allowed command could not be recorded in the DevOps audit. */
export const AUDIT_UNAVAILABLE_TEXT = `Refused by the DevOps guard (audit_unavailable, ${DEVOPS_GUARANTEES.approval}): the command could not be recorded in the DevOps audit, so it was not run.`;

/**
 * The guard shell's check (`aom devops-guard --shell-check`, the command raw on stdin): the same decision and audit as the
 * hook, but it fails closed. Code 0 runs the command; code 2 refuses it with `stderr` for the agent. A guard file that cannot
 * be read, a classifier error and an allowed command that neither the runner nor the audit file recorded are refusals.
 */
/**
 * GWP-509: the Gemini CLI's shell tool wraps the model's command to record background jobs (`wrapCommandForBackgroundPIDs`):
 *
 *     _bgpids_file='<tmp>/gemini-shell-XXXXXX/bgpids.tmp'
 *     (
 *       trap 'jobs -p > "$_bgpids_file"' EXIT
 *     <the command>
 *     )
 *     __code=$?
 *     exit $__code
 *
 * Exactly this form (anchored on the whole string) gives the inner command and the file the wrapper writes; anything else is
 * null and judged as is (a changed wrapper fails closed: an approved command does not match, every part is judged).
 */
const GEMINI_SHELL_WRAPPER =
  /^_bgpids_file='(\/[^'\n]*\/gemini-shell-[A-Za-z0-9]{6}\/bgpids\.tmp)'\n\(\n[ \t]*trap 'jobs -p > "\$_bgpids_file"' EXIT\n([\s\S]*)\n\)\n__code=\$\?\nexit \$__code\n?$/;

export function unwrapCliShellForm(command: string): { command: string; extraWrite: string } | null {
  const m = GEMINI_SHELL_WRAPPER.exec(command);
  if (!m?.[1] || m[2] === undefined) return null;
  const inner = m[2].trim();
  if (!inner) return null;
  return { command: inner, extraWrite: m[1] };
}

export async function runGuardShellCheck(o: {
  command: string;
  cfg: GuardConfig | null;
  cwd: string;
  now?: () => Date;
  report: (entries: DevopsAuditEntry[]) => Promise<boolean>;
  deps?: GuardDeps;
}): Promise<{ code: 0 | 2; stderr: string }> {
  const now = o.now ?? (() => new Date());
  if (!o.cfg) {
    const unknown = { sessionRef: 'unknown', kind: 'shift' as const };
    const v = refuse('guard_unavailable', 'its configuration could not be read');
    try {
      await o.report([auditEntry(unknown, o.command, v, now())]);
    } catch {
      // refused either way
    }
    return { code: 2, stderr: GUARD_UNAVAILABLE_TEXT };
  }
  if (!o.command.trim()) return { code: 0, stderr: '' };
  // GWP-509: a CLI's own wrapper is judged by what it runs (the same decision, audit entry and approved-command match as on
  // every other runtime) and by the file it writes itself; either refusal refuses the whole command
  const unwrapped = unwrapCliShellForm(o.command);
  if (unwrapped) {
    let own: GuardVerdict;
    try {
      own = classifyCommand(`: > '${unwrapped.extraWrite}'`, o.cfg, o.cwd, o.deps);
    } catch {
      own = refuse(
        'guard_error',
        'the DevOps guard could not judge this command. Say the command was not run.',
      );
    }
    if (own.decision === 'refused') {
      try {
        await o.report([auditEntry(o.cfg, o.command, own, now())]);
      } catch {
        // refused either way
      }
      return { code: 2, stderr: shellRefusalText(own) };
    }
  }
  const { verdict, recorded } = await guardDecision({
    command: unwrapped?.command ?? o.command,
    cfg: o.cfg,
    cwd: o.cwd,
    now,
    report: o.report,
    catchErrors: true,
    ...(o.deps ? { deps: o.deps } : {}),
  });
  if (verdict.decision === 'refused') return { code: 2, stderr: shellRefusalText(verdict) };
  if (!recorded) return { code: 2, stderr: AUDIT_UNAVAILABLE_TEXT };
  return { code: 0, stderr: '' };
}
