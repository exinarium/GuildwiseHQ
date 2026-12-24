import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  CARD_BRANCH_PREFIXES,
  DEVOPS_GUARANTEES,
  type DevopsAuditEntry,
  type DevopsGuarantee,
  isSafeGitRef,
  normalizeRemoteUrl,
  REPAIR_ACTION_NAMES,
  SWITCH_PLACES,
} from '@aom/shared';
import { type AccessRead, type GuardGitHubLimit, readGuardLimit } from '../forge/github-access.ts';
import { boundAccess, checkGitHubRepo, type RepoOp, type RepoTarget } from '../forge/repo-limit.ts';
import { redactSecrets } from '../redact.ts';
import { homeSecretPaths, isHomeSecretPath } from './home-secrets.ts';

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
 * This is a guardrail for an agent that follows instructions, not a security boundary against one that is trying to get
 * around it (`python -c`, a script it wrote itself). The classifier reads the shell command line: pipes, `&&`, `;`,
 * `$( )`, backticks, `bash -c`, `eval` and common wrappers (`env`, `nohup`, `timeout`, `xargs`) are looked through.
 */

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
  /** Heredoc bodies fed to this segment. */
  heredocs: Array<{ body: string; quoted: boolean }>;
}

export interface ParsedShellLine {
  segments: ShellSegment[];
  /** Set when the line cannot be read with confidence: what is wrong with it (for the refusal). */
  error: string | null;
  /** The line has a subshell, a group, a shell keyword, a function definition or a case. */
  compound: boolean;
}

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

interface PendingHeredoc {
  delim: string;
  strip: boolean;
  quoted: boolean;
  into: ShellSegment['heredocs'];
}

/**
 * The guard's shell lexer. Reads `text` from `start`; `nested` reads the inside of a `$( )` / `<( )` and stops at its
 * closing `)` (`end` is its index). Strict mode reports the first thing it cannot read in `error`; lenient mode never does.
 */
function lexShell(
  text: string,
  start: number,
  nested: boolean,
  lenient: boolean,
  depth: number,
): ParsedShellLine & { end: number } {
  if (depth > MAX_SHELL_NESTING)
    return {
      segments: [],
      error: lenient ? null : 'too many nested substitutions',
      compound: true,
      end: text.length,
    };
  const segs: ShellSegment[] = [];
  let error: string | null = null;
  let compound = false;
  const fail = (what: string) => {
    if (!lenient && error === null) error = what;
  };
  let words: string[] = [];
  let redirects: string[] = [];
  let subs: string[] = [];
  let heredocs: ShellSegment['heredocs'] = [];
  let cur = '';
  let curQuoted = false;
  let inWord = false;
  let wordRawStart = 0;
  let raw = '';
  let redirectNext = false;
  let expectFuncName = false;
  /** After the `time` keyword (`time`) or `time -p` (`p`): bash also takes `-p` and then `--`, both dropped. */
  let afterTime: 'time' | 'p' | false = false;
  /** After the `coproc` keyword: a NAME in front of `{` or `(` is the coprocess name, not the command. */
  let afterCoproc = false;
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
  const atCommand = () => words.length === 0 && !inWord && !redirectNext;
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
      if (FUNC_NAME.test(w) && groupFollows(pos)) return true;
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
      return true;
    }
    if (w === 'function') {
      compound = true;
      expectFuncName = true;
      return true;
    }
    if (CLOSING_WORDS.has(w)) {
      compound = true;
      if (w === 'esac') cases.pop();
      closeAfter = true;
      return true;
    }
    if (w === 'case') {
      compound = true;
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
      pending.some((p) => p.into === heredocs)
    )
      segs.push({ words, raw: raw.trim(), redirects, scopes: [...scopes], subs, heredocs });
    words = [];
    redirects = [];
    subs = [];
    heredocs = [];
    raw = '';
  };
  const endWord = () => {
    if (inWord && (cur !== '' || curQuoted)) {
      if (redirectNext) {
        redirects.push(cur);
        redirectNext = false;
      } else if (!curQuoted && words.length === 0 && reserved(cur)) {
        raw = raw.slice(0, wordRawStart);
      } else if (!curQuoted && cur === '()' && words.length === 1 && FUNC_NAME.test(words[0] as string)) {
        // `f () { ...; }`: a function header, the body follows at command position
        compound = true;
        words = [];
        raw = '';
      } else {
        words.push(cur);
        if (!curQuoted && cur === 'in' && words[0] === 'case' && cases[cases.length - 1] === 'header') {
          cases[cases.length - 1] = 'pattern';
          closeAfter = true;
        }
      }
    }
    cur = '';
    curQuoted = false;
    inWord = false;
    if (closeAfter) {
      closeAfter = false;
      pushSeg();
    }
  };
  const endSeg = () => {
    endWord();
    pushSeg();
  };
  /** `$(`, `<(` or `>(` with `(` at `open`: records the inner command line, returns the index of its `)`. */
  const readSub = (open: number): number => {
    const inner = lexShell(text, open + 1, true, lenient, depth + 1);
    if (inner.error) fail(inner.error);
    subs.push(text.slice(open + 1, inner.end));
    return inner.end;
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
      if (ch === '$' && text[j + 1] === '(') {
        j = readSub(j + 1);
        continue;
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
        }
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
          if (ch === q2) q2 = null;
          else if (q2 === '"' && ch === '\\') j++;
          continue;
        }
        if (ch === '\\') j++;
        else if (ch === "'" || ch === '"') q2 = ch;
        else if ((ch === '$' && text[j + 1] === '(') || ch === '`')
          fail('a command substitution in a case pattern');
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
      }
      i++;
      continue;
    }
    if (c === '#' && !inWord) {
      // a comment never runs
      const nl = text.indexOf('\n', i);
      i = (nl < 0 ? text.length : nl) - 1;
      continue;
    }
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
      take(i, e);
      i = e;
      // `)` ends the word: `f ()(ssh h)` opens a new subshell after the header
      endWord();
      continue;
    }
    if (c === ')') {
      if (scopes.length > 0) {
        endSeg();
        scopes.pop();
        continue;
      }
      if (nested) {
        endSeg();
        if (cases.length > 0) fail('an unterminated case');
        return { segments: segs, error, compound, end: i };
      }
      fail('an unbalanced )');
      endSeg();
      continue;
    }
    if (c === '\n') {
      endSeg();
      if (pending.length > 0) i = readBodies(i);
      continue;
    }
    if (c === ';') {
      // `;;`, `;&` and `;;&` end a case branch
      if (cases[cases.length - 1] === 'body' && (text[i + 1] === ';' || text[i + 1] === '&')) {
        i += text[i + 1] === ';' && text[i + 2] === '&' ? 2 : 1;
        endSeg();
        cases[cases.length - 1] = 'pattern';
        continue;
      }
      endSeg();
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
      if (next === c || (c === '|' && next === '&')) i++;
      endSeg();
      continue;
    }
    if (c === '<' && text[i + 1] === '<' && text[i + 2] !== '<') {
      // a heredoc: its body starts after the next newline and is not part of the line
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
      if (c === '>') {
        // `2>`, `>>`: the digit before belongs to the redirect, not to a word
        if (/^\d+$/.test(cur)) {
          cur = '';
          inWord = false;
        }
        endWord();
        if (text[i + 1] === '>') i++;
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
      endWord();
      raw += c;
      continue;
    }
    if (/\s/.test(c)) {
      endWord();
      raw += c;
      continue;
    }
    begin();
    cur += c;
    raw += c;
  }
  if (q) fail('an unterminated quote');
  pos = text.length;
  endSeg();
  if (nested) fail('an unterminated $(');
  if (scopes.length > 0) fail('an unbalanced (');
  if (cases.length > 0) fail('an unterminated case');
  return { segments: segs, error, compound, end: text.length };
}

/**
 * Parses a command line into its simple commands the way the shell runs them: subshells `( )`, groups `{ }`, shell
 * keywords, function bodies and case branches are opened up, substitutions and heredoc bodies are kept with the segment
 * that runs them. `error` says what the guard cannot read (an unbalanced `(`, an unterminated quote or `$(`); with
 * `lenient` it is never set and the line is read as well as it goes.
 */
export function parseShellLine(line: string, opts: { lenient?: boolean } = {}): ParsedShellLine {
  const { segments, error, compound } = lexShell(line, 0, false, opts.lenient === true, 0);
  return { segments, error, compound };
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
]);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);

const normWs = (s: string): string => s.trim().replace(/\s+/g, ' ');
const baseName = (w: string): string => w.slice(w.lastIndexOf('/') + 1);
/** `X=v`, `X+=v`, `X[i]=v` in front of a command (or on their own). */
const isAssign = (w: string): boolean => /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/.test(w);

/** What a refused root step says since 1.10.0 (no `aom sudo`, no sudo grant). */
const OWNER_TEXT = 'this runner has no root (1.10.0): tell the machine owner the exact command to run';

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
  const norm = normWs(seg.raw);
  if (c.lift || c.cfg.approvedCommands.some((a) => normWs(a) === norm)) {
    c.usedApproval = true;
    return true;
  }
  return false;
}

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
  const cmd = normWs(seg.raw).replace(/"/g, '\\"');
  const ask =
    c.cfg.kind === 'chat'
      ? `In a chat, tell the owner the exact command (\`${normWs(seg.raw)}\`): they file it as a DevOps request to allow it once, or turn the switch on to always allow it.`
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
  const line = normWs(seg.raw).replace(/"/g, '\\"');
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
  if (!what) return null;
  return approvedHere(c, seg) ? ok('install_approved') : switchRefusal(c, seg, 'install_off', what);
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
  for (const w of words.slice(1)) {
    const v = w.includes('=') ? w.slice(w.indexOf('=') + 1) : w;
    if (v && !v.startsWith('-') && inPolicy(resolveArg(v, c.cwd, c.cfg.home)))
      return refuse('policy_fence', `\`${cmd}\` on ${v} (the local approval settings). ${POLICY_FENCE_TEXT}`);
  }
  return null;
}

/** The verdict for one simple command. */
function judgeSegment(seg: Segment, c: Ctx): GuardVerdict {
  const words = [...seg.words];
  // writing to a block device or a system account file by redirect
  for (const t of seg.redirects) {
    if (BLOCK_DEVICE.test(t))
      return refuse('disk_tools', `Writing to the block device ${t} is never allowed.`);
    if (SYSTEM_FILES.test(t))
      return refuse('user_admin', `${t} holds accounts or sudo rules; ${OWNER_TEXT}.`);
  }
  // variable assignments in front of the command (DOCKER_HOST=tcp://remote docker ps)
  while (words.length > 0 && isAssign(words[0] as string)) {
    const w = words.shift() as string;
    const m = /^(DOCKER_HOST|DOCKER_CONTEXT|KUBECONFIG)\+?=(.*)$/.exec(w);
    if (
      m &&
      !(m[1] === 'DOCKER_HOST' && m[2]?.startsWith('unix://')) &&
      m[2] !== '' &&
      !/^(default|desktop-linux)$/.test(m[2] ?? '')
    )
      return offWorkstation(c, seg, `Pointing ${m[1]} elsewhere`);
  }
  if (words.length === 0) {
    if (seg.redirects.length === 0) return ok();
    // GWP-636: `(echo x) > f`, `} > f`, `> f`: the redirects are judged like those of the no-op command `:`
    words.push(':');
  }
  let cmd = baseName(words[0] as string);

  // `export DOCKER_HOST=tcp://...`
  if (cmd === 'export' || cmd === 'declare' || cmd === 'set') {
    for (const w of words.slice(1)) {
      const m = /^(DOCKER_HOST|DOCKER_CONTEXT)\+?=(.*)$/.exec(w);
      if (
        m &&
        !(m[1] === 'DOCKER_HOST' && m[2]?.startsWith('unix://')) &&
        !/^(default|desktop-linux|)$/.test(m[2] ?? '')
      )
        return offWorkstation(c, seg, `Pointing ${m[1]} elsewhere`);
    }
    return ok();
  }

  // look through wrappers
  let guard = 0;
  while (WRAPPERS.has(cmd) && guard++ < 6) {
    const wrapper = cmd;
    let rest = words.slice(1);
    // `env -i VAR=x cmd`, `timeout 30 cmd`, `nice -n 5 cmd`, `xargs -n1 cmd`
    while (
      rest.length > 0 &&
      (rest[0]?.startsWith('-') ||
        isAssign(rest[0] as string) ||
        (wrapper === 'timeout' && /^\d/.test(rest[0] as string)))
    ) {
      if (
        (wrapper === 'nice' && rest[0] === '-n') ||
        (wrapper === 'xargs' && ['-n', '-I', '-P', '-d', '-L', '-s'].includes(rest[0] as string))
      )
        rest = rest.slice(2);
      else rest = rest.slice(1);
    }
    if (rest.length === 0) return ok();
    if (wrapper === 'xargs') {
      // the arguments come from a pipe: a delete or a remote command cannot be checked
      const inner = judgeSegment({ words: rest, raw: rest.join(' '), redirects: [] }, { ...c, cwd: c.cwd });
      if (inner.decision === 'refused') return inner;
      if (['rm', 'rmdir', 'unlink', 'shred'].includes(baseName(rest[0] as string)))
        return refuse(
          'delete_outside',
          'Deleting paths that come from a pipe (xargs rm) cannot be checked; delete named paths inside a worktree or data folder.',
        );
      return inner;
    }
    words.splice(0, words.length, ...rest);
    cmd = baseName(words[0] as string);
  }

  // GWP-636: a command word that is a lone brace or holds a ( ) or backtick means the line was not read the way the
  // shell reads it (a group, a subshell or a substitution would hide the command): refused, never guessed
  const head = words[0] as string;
  if (head === '{' || head === '}' || /[()`]/.test(head))
    return refuse('shell_syntax', shellSyntaxText(`the command word ${head}`));
  // GWP-636: a command word that looks like an option (`--`, `-p`) means a keyword or a wrapper was not read: refused
  if (head.startsWith('-')) return refuse('shell_syntax', shellSyntaxText(`the command word ${head}`));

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

  // a shell or eval: judge what it runs
  if (SHELLS.has(cmd)) {
    const ci = words.indexOf('-c');
    const cflag = words.findIndex((w) => /^-[a-z]*c[a-z]*$/.test(w));
    const at = ci >= 0 ? ci : cflag;
    if (at >= 0 && words[at + 1] !== undefined) return judgeLine(words[at + 1] as string, c);
  }
  if (cmd === 'eval') return judgeLine(words.slice(1).join(' '), c);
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
}

const saveCwd = (c: Ctx): CwdState => ({
  cwd: c.cwd,
  tildeCwd: c.tildeCwd,
  unknownCwd: c.unknownCwd,
  homeVars: new Set(c.homeVars ?? []),
});

function restoreCwd(c: Ctx, s: CwdState): void {
  c.cwd = s.cwd;
  c.tildeCwd = s.tildeCwd;
  c.unknownCwd = s.unknownCwd;
  c.homeVars = new Set(s.homeVars);
}

function judgeLine(line: string, c: Ctx, lenient = false): GuardVerdict {
  const parsed = parseShellLine(line, { lenient });
  if (parsed.error) return refuse('shell_syntax', shellSyntaxText(parsed.error));
  let verdict: GuardVerdict = ok();
  // `cd x && rm -rf y`: the following commands run where the `cd` went (unknown places count as outside)
  const here: Ctx = { ...c, homeVars: new Set(c.homeVars ?? []) };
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
    // substitutions and heredoc bodies run where this segment runs
    for (const inner of seg.subs) {
      const v = judgeLine(inner, here, lenient);
      if (v.decision === 'refused') return v;
    }
    for (const h of seg.heredocs) {
      const v = judgeLine(h.body, here, true);
      if (v.decision === 'refused') return v;
    }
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
    if (!cfg.approvedCommands.some((a) => normWs(a) === whole))
      return switchRefusal(
        { cfg, cwd, usedApproval: false, deps },
        { words: [], raw: command, redirects: [] },
        'install_off',
        'Running a downloaded installer (`curl | sh`)',
      );
  }
  // a whole-command approval matches however the line is built: the line is judged again with only the lift-able rules
  // lifted, and passes only when nothing else refuses it
  const c: Ctx = { cfg, cwd, usedApproval: false, deps };
  const whole = normWs(command);
  const v = judgeLine(command, c);
  if (
    v.decision === 'refused' &&
    APPROVAL_LIFTS.has(v.rule) &&
    cfg.approvedCommands.some((a) => normWs(a) === whole)
  ) {
    const again = judgeLine(command, { cfg, cwd, usedApproval: false, deps, lift: true });
    return again.decision === 'allowed' ? ok(`${v.rule}_approved`) : again;
  }
  return v;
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

const AOM_SPECS: Array<{ path: string[]; spec: FlagSpec }> = [
  { path: ['setup', 'propose'], spec: { valueLongs: ['area', 'file'], maxPositionals: 0 } },
  {
    path: ['deploy', 'probe'],
    spec: {
      longs: ['local', 'ssh-hosts'],
      // `--target <name>` probes that deploy target's OWN host; an arbitrary `--host` (any alias in ~/.ssh/config) is not offered
      valueLongs: ['target', 'compose-file', 'dir', 'url'],
      maxPositionals: 0,
    },
  },
  { path: ['deploy', 'status'], spec: { valueLongs: ['project', 'run'], maxPositionals: 0 } },
  {
    path: ['devops-done'],
    spec: {
      valueLongs: ['summary', 'message', 'note', 'summary-file', 'commands-file', 'command'],
      maxPositionals: 6,
    },
  },
  { path: ['devops-question'], spec: { valueLongs: ['question', 'message'], maxPositionals: 6 } },
];

/** `aom repair <action>` flags; a scan may run `aom repair list` and any action only with `--dry-run` (it plans, never acts). */
const SCAN_REPAIR_SPEC: FlagSpec = {
  longs: ['dry-run'],
  valueLongs: ['to', 'path', 'lock', 'ref', 'id', 'shift', 'check'],
  maxPositionals: 0,
};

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
  if (parsed.compound)
    return refuseScan('A subshell, group or shell keyword (( ), { }, if, for, while, case)');
  for (const seg of parsed.segments) {
    const v = scanSegment(seg, cwd, cfg);
    if (v) return v;
    for (const target of seg.redirects) {
      if (target === '/dev/null' || /^&\d$/.test(target)) continue;
      return refuseScan(`Writing to ${target}`);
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
