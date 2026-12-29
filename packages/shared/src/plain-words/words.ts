// The agreed plain words for texts people read, and the matcher that finds the old words in one text.
// Pure: no file system and no parser, so any package or repository can use it.

export interface PlainWord {
  /** The old word, as named in a failure. */
  old: string;
  /** Global pattern; a fresh copy is used for every search. */
  pattern: RegExp;
  /** The word to use instead. */
  use: string;
  /** The agreed rule. */
  why: string;
}

export const PLAIN_WORDS: readonly PlainWord[] = [
  {
    old: 'workstation',
    pattern: /\bworkstations?\b/gi,
    use: 'computer',
    why: 'Workstation becomes Computer',
  },
  {
    old: 'runner',
    pattern: /\brunners?\b/gi,
    use: 'the Guildwise app',
    why: 'Runner becomes the Guildwise app',
  },
  {
    old: 'installer',
    pattern: /\binstallers?\b/gi,
    use: 'setup (the Guildwise app when it means the program)',
    why: 'Installer becomes setup',
  },
  {
    old: 'sandbox',
    pattern: /\b(?:un)?sandbox(?:es|ed|ing)?\b/gi,
    use: 'private space',
    why: 'Sandbox becomes Private space',
  },
  {
    old: 'dedicated user',
    pattern: /\bdedicated (?:runner )?(?:user|account)s?\b/gi,
    use: 'private space',
    why: 'Dedicated user becomes Private space',
  },
  {
    old: 'box',
    // Only the old names of the box agents work in. A message, search, copy-paste, time or code box is a part of a
    // page, and the DevOps safety box (inner and outer box) is its own term in the help.
    pattern: /\b(?:harness|sealed(?: test)?|Seatbelt|bubblewrap|runner(?:'s)?|agents?'s?) box(?:es)?\b/gi,
    use: 'private space',
    why: 'Box (where agents work) becomes Private space',
  },
  { old: 'distro', pattern: /\bdistros?\b/gi, use: 'Linux version', why: 'Distro becomes Linux version' },
  {
    old: 'CEO agent',
    pattern: /\bCEO agents?\b/gi,
    use: "the CEO's name (Ada unless renamed; use the CEO-name helper)",
    why: 'CEO agent becomes Ada or the given name',
  },
  {
    old: 'Standard profile',
    pattern: /\bStandard(?: trust)? profiles?\b/gi,
    use: 'Balanced',
    why: 'Standard profile becomes Balanced',
  },
  {
    old: 'Standard',
    pattern: /\b(?:under|beyond|on|to|from|than|with|choose|chose|use|uses|switch to|back to) Standard\b/g,
    use: 'Balanced',
    why: 'Standard profile becomes Balanced',
  },
  {
    old: 'Agents',
    pattern: /^Agents$|\bAgents(?= (?:page|tab|list|menu|section|area)\b)|\bAgents(?=\s*[>›→])/g,
    use: 'Team',
    why: 'Agents as the group becomes Team (one agent stays "agent")',
  },
];

export interface TextException {
  pattern: RegExp;
  reason: string;
  /** One real text the exception exists for (the unit tests check it is not flagged). */
  example: string;
}

/** Third-party and system names that keep an old word in texts for people, the same in every repository. */
export const TEXT_EXCEPTIONS: readonly TextException[] = [
  {
    pattern: /\bGitHub Actions runners?\b|\bself-hosted runners?\b|\btest runners?\b/gi,
    reason: "Other products' runners, named as those products name them",
    example: 'Use a self-hosted runner from GitHub Actions',
  },
  {
    pattern:
      /\bWindows Installer\b|\bHomebrew(?:'s)? installer\b|\bstandard installer for developer tools\b|\bCommand Line Tools installer\b/gi,
    reason: 'A system or third-party installer, named as the system names it',
    example: 'The Command Line Tools installer opens in a window',
  },
  {
    pattern:
      /\b(?:its|their|Codex's|Gemini's|the runtime's|a provider's) own sandbox\b|\bthe sandbox this runtime uses\b|\bits sandbox\b(?= cannot)|\bClaude Code sandboxing\b|\bthe (?:Claude Code|Codex|Gemini CLI|opencode) sandbox\b/gi,
    reason: "A runtime's own sandbox, a feature of that product, not the private space",
    example: 'Codex runs commands in its own sandbox',
  },
  {
    pattern: /\bdefault WSL distro\b/gi,
    reason: "Docker Desktop's own switch label, quoted as it shows",
    example: 'Turn on "Use the default WSL distro" in Docker Desktop',
  },
  {
    pattern: /["'“‘]Guildwise (?:HQ )?runner["'”’]/g,
    reason:
      'The Windows task, system account and unit names, shown as names (quoted); in prose it is the Guildwise app',
    example: 'Open Task Scheduler and find "Guildwise HQ runner"',
  },
  {
    pattern: /\bpayment sandbox\b|\bsandbox environment\b/gi,
    reason: "A provider's test environment",
    example: 'Use the sandbox environment of your payment provider',
  },
];

export interface OldWordHit {
  old: string;
  use: string;
  why: string;
  /** Offset of the match in the text. */
  index: number;
  match: string;
}

export interface FindOptions {
  /** `literal`: a plain string value, where one lowercase word is a code value. `prose`: running text. */
  kind?: 'prose' | 'literal';
  /** Repository path of the file the text comes from (for the "Standard" label rule). */
  file?: string;
}

/** Files where a lone "Standard" is the trust profile label. */
export const STANDARD_LABEL_FILES: readonly RegExp[] = [
  /apps\/runner\/src\/(setup|policy)\//,
  /trust|safety/i,
];

const PUNCTUATION = `"'()[],;:!?….`;
const CODE_CHARS = /[/\\_@=$~{}<>|]/;
const KEBAB = /^[a-z0-9]+(?:-[a-z0-9<>]+)+$/;

function blank(text: string, from: number, to: number): string {
  return text.slice(0, from) + ' '.repeat(to - from) + text.slice(to);
}

function isCodeToken(token: string): boolean {
  if (CODE_CHARS.test(token)) return true;
  if (/\w[.:]\w/.test(token)) return true;
  if (token.startsWith('-')) return true;
  if (/^\.\w/.test(token)) return true;
  return KEBAB.test(token);
}

/** Blanks code tokens (backticks, paths, flags, names with dots, kebab-case commands) with spaces, keeping offsets. */
export function blankCodeTokens(text: string): string {
  let out = text.replace(/`[^`]*`/g, (m) => ' '.repeat(m.length));
  const re = /\S+/g;
  for (let m = re.exec(out); m; m = re.exec(out)) {
    let start = m.index;
    let end = m.index + m[0].length;
    // A leading '.' stays: `.sandbox` after a `${...}` is a property or file name.
    while (start < end && out[start] !== '.' && PUNCTUATION.includes(out[start] as string)) start++;
    while (end > start && PUNCTUATION.includes(out[end - 1] as string)) end--;
    if (end > start && isCodeToken(out.slice(start, end))) out = blank(out, start, end);
  }
  return out;
}

/** Blanks the TEXT_EXCEPTIONS (other products' and system names) with spaces, keeping offsets. */
export function blankTextExceptions(text: string): string {
  let out = text;
  for (const ex of TEXT_EXCEPTIONS) {
    const re = new RegExp(ex.pattern.source, ex.pattern.flags);
    out = out.replace(re, (m) => ' '.repeat(m.length));
  }
  return out;
}

/** True when a text of one token should not be checked (a lowercase code value such as 'runner'). */
function isLoneCodeValue(text: string, file: string | undefined): boolean {
  const trimmed = text.trim();
  if (/\s/.test(trimmed)) return false;
  if (trimmed === 'Standard') return !STANDARD_LABEL_FILES.some((re) => re.test(file ?? ''));
  return !/^[A-Z][a-z]/.test(trimmed);
}

/** Old words in one text a person reads. Code tokens are blanked and TEXT_EXCEPTIONS are applied. */
export function findOldWords(text: string, opts: FindOptions = {}): OldWordHit[] {
  if (opts.kind === 'literal' && isLoneCodeValue(text, opts.file)) return [];
  const clean = blankCodeTokens(blankTextExceptions(text));
  const lone = clean.trim() === 'Standard' && STANDARD_LABEL_FILES.some((re) => re.test(opts.file ?? ''));
  const hits: OldWordHit[] = [];
  const taken = new Set<number>();
  for (const word of PLAIN_WORDS) {
    const re = new RegExp(word.pattern.source, word.pattern.flags);
    for (let m = re.exec(clean); m; m = re.exec(clean)) {
      if (m[0].length === 0) {
        re.lastIndex++;
        continue;
      }
      const index = word.old === 'Standard' ? m.index + m[0].lastIndexOf('Standard') : m.index;
      if (taken.has(index)) continue;
      taken.add(index);
      hits.push({ old: word.old, use: word.use, why: word.why, index, match: m[0] });
    }
  }
  if (lone) {
    const index = clean.indexOf('Standard');
    if (!taken.has(index)) {
      hits.push({
        old: 'Standard',
        use: 'Balanced',
        why: 'Standard profile becomes Balanced',
        index,
        match: 'Standard',
      });
    }
  }
  return hits.sort((a, b) => a.index - b.index);
}

/** One pattern that matches any old word, for guards that only need a yes or no. */
export function oldWordsPattern(flags = 'i'): RegExp {
  return new RegExp(PLAIN_WORDS.map((w) => `(?:${w.pattern.source})`).join('|'), flags);
}
