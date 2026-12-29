import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEFAULT_CEO_NAME,
  INVOLVEMENT_LEVELS,
  INVOLVEMENT_WORDS,
  type InvolvementLevel,
  SAFETY_CHOICE_WORDS,
  type SafetyPreset,
  withCeoName,
} from '@aom/shared';
import { ceilingRootRefusal, type NeverListContext } from '../box/folder-check.ts';
import { isStandardAcceptance, STANDARD_ACCEPT_PHRASE } from '../policy/trust-profile.ts';
import {
  acceptStandard,
  type Choices,
  chooseStrict,
  reposNotAllowed,
  standardPresetRows,
} from './choices.ts';
import type { Prompter } from './prompt.ts';

/**
 * A12.4: the Standard block of `guildwise-runner setup`, asked once before the screen. One typed sentence at this
 * keyboard chooses Standard and everything it names; Enter (or anything else) is Strict and writes nothing. There is no
 * flag, no environment variable and no field in the server's offers for it: without a person at a terminal (`--yes`, a
 * pipe) the profile stays as it is.
 */

/** The lines of the block (pure, for the tests and the screen's edit of item 0). */
export function standardBlock(c: Choices, codeFolderNote: string[] = []): string[] {
  const folders = c.codeFolders.length ? c.codeFolders.join(', ') : "the Guildwise app's code folder";
  const helpers = c.orgs.filter((o) => o.agentId && !o.notOffered);
  const newRepos = c.trustProfile === 'standard' ? reposNotAllowed(c) : c.repos;
  const out = ['How much may DevOps do on this computer without asking you?', ''];
  if (c.trustProfile === 'standard') {
    out.push(' Balanced (accepted before).');
    if (newRepos.length) {
      out.push('   Repositories added since; their dependency installs still ask:');
      for (const r of newRepos) out.push(`       ${r.name} (${r.id})`);
      out.push(
        `   Type "${STANDARD_ACCEPT_PHRASE}" to let these install without asking too, or press Enter to keep it as it is.`,
      );
    } else out.push('   Nothing new to accept. Press Enter to keep it.');
    return out;
  }
  out.push(' Balanced: without asking you each time, DevOps may');
  out.push(
    "   - download the tools your projects need, only with a published checksum, into the Guildwise app's own folder",
  );
  out.push(`   - clone and write in new folders inside ${folders} (the Guildwise app's code folder)`);
  if (newRepos.length) {
    out.push(
      '   - install the dependencies of these repositories, without their install scripts unless line 5 allows them:',
    );
    for (const r of newRepos) out.push(`       ${r.name} (${r.id})`);
  } else
    out.push('   - install dependencies: no project repositories yet (repositories added later still ask)');
  out.push('   - use Docker only through the gatekeeper on this computer');
  if (helpers.length)
    for (const o of helpers)
      out.push(
        `   It also lets the DevOps helper${o.agentName ? ` "${o.agentName}"` : ''} of ${o.orgName} (you are ${o.role}) work on this computer.`,
      );
  else out.push('   No DevOps helper is offered for this computer yet.');
  out.push('   It turns on "Install packages and tools" for this computer.');
  out.push(
    '   Everything else still asks you: deploys, recipe changes, release packaging and signing, secrets, writes outside',
  );
  out.push('   the code folder, tools without a checksum, and repositories added later.');
  for (const n of codeFolderNote) out.push(`   ${n}`);
  out.push('', ' Strict: ask for everything, as before.', '');
  return out;
}

/** Asks the block once. Returns the choices with the acceptance (or unchanged: Strict / keep). */
export async function askTrustProfile(
  c: Choices,
  p: Prompter,
  say: (l: string) => void,
  codeFolderNote: string[] = [],
): Promise<Choices> {
  for (const l of standardBlock(c, codeFolderNote)) say(l);
  if (c.trustProfile === 'standard' && reposNotAllowed(c).length === 0) {
    await p.text('Press Enter to go on:');
    return c;
  }
  const prompt =
    c.trustProfile === 'standard'
      ? `Type "${STANDARD_ACCEPT_PHRASE}" or press Enter:`
      : `Type "${STANDARD_ACCEPT_PHRASE}" to choose Balanced, or press Enter for Strict:`;
  const typed = (await p.text(prompt)).trim();
  if (isStandardAcceptance(typed)) {
    say(
      c.trustProfile === 'standard'
        ? 'Balanced: the new repositories were added.'
        : 'Balanced: accepted at this keyboard.',
    );
    return acceptStandard(c);
  }
  say(c.trustProfile === 'standard' ? 'Balanced: kept as it was.' : 'Strict: everything asks, as before.');
  return c;
}

/** The lines of the one safety choice in the terminal, in the shared screen words (the same as the app). */
export function safetyQuestionLines(): string[] {
  const w = SAFETY_CHOICE_WORDS;
  return [
    `${w.title}. ${w.line}`,
    `  1) ${w.balanced.name}  ${w.balanced.chip}. ${w.balanced.text}`,
    `  2) ${w.strict.name}  ${w.strict.text}`,
  ];
}

/**
 * The installer's single question (A6): Balanced or Strict, with no default. An empty or other answer asks again,
 * so the choice is always made at this keyboard.
 */
export async function askSafetyLevel(p: Prompter, say: (l: string) => void): Promise<SafetyPreset> {
  for (const l of safetyQuestionLines()) say(l);
  for (;;) {
    const a = (await p.text('Type 1 or 2:')).trim().toLowerCase();
    if (a === '1' || a === 'balanced') return 'balanced';
    if (a === '2' || a === 'strict') return 'strict';
  }
}

/**
 * The lines of the involvement question in the terminal, in the shared words (the same as the app). The CEO is named
 * `ceoName` (Ada when the organization gave none); only the shared words are renamed, never the organization's name.
 */
export function involvementQuestionLines(orgName: string, ceoName: string = DEFAULT_CEO_NAME): string[] {
  const w = INVOLVEMENT_WORDS;
  const t = (s: string) => withCeoName(s, ceoName);
  return [
    `${t(w.question)} (${orgName})`,
    t(w.subline),
    ...INVOLVEMENT_LEVELS.map(
      (l, i) =>
        `  ${i + 1}) ${t(w.levels[l].title)}${l === 'check_ins' ? `  (${t(w.mostStartHere)})` : ''}. ${t(w.levels[l].line)}`,
    ),
    `${t(w.alwaysYours)} (${t(w.alwaysYoursNote)}): ${w.alwaysYoursLines.map(t).join('; ')}.`,
  ];
}

/**
 * The installer's involvement question (GW2-07 1.1), asked once for an organization the server says nobody has answered
 * yet. Enter takes Check-ins (preselected); anything else that is not 1, 2 or 3 asks again.
 */
export async function askInvolvementLevel(
  p: Prompter,
  say: (l: string) => void,
  orgName: string,
  ceoName?: string,
): Promise<InvolvementLevel> {
  for (const l of involvementQuestionLines(orgName, ceoName)) say(l);
  for (;;) {
    const a = (await p.text('Type 1, 2 or 3 (Enter: Check-ins):')).trim().toLowerCase();
    if (a === '') return 'check_ins';
    const n = Number(a);
    if (Number.isInteger(n) && n >= 1 && n <= INVOLVEMENT_LEVELS.length)
      return INVOLVEMENT_LEVELS[n - 1] as InvolvementLevel;
    const byName = INVOLVEMENT_LEVELS.find(
      (l) => INVOLVEMENT_WORDS.levels[l].title.toLowerCase() === a || l === a,
    );
    if (byName) return byName;
  }
}

/** Item 0 on the screen: the sentence again under Strict; keep or narrow under Standard. */
export async function editTrustProfile(c: Choices, p: Prompter, say: (l: string) => void): Promise<Choices> {
  if (c.trustProfile === 'strict') return askTrustProfile(c, p, say);
  const a = await p.choose('1) keep Balanced  2) Strict: ask for everything', ['1', '2'] as const, '1');
  if (a !== '2') return c;
  const reset = standardPresetRows(c);
  const next = chooseStrict(c);
  if (reset.length === 1) say(`Strict: row ${reset[0]} was set back to its default.`);
  else if (reset.length > 1) say(`Strict: rows ${reset.join(', ')} were set back to their defaults.`);
  return next;
}

/**
 * The runner's code folders (`repoRoots` of each pairing's config, else the clones folder), each checked as the
 * Approvals page checks a ceiling folder. Refused folders are left out with a note.
 */
export function codeFoldersOf(
  pairingDirs: readonly string[],
  fallback: string,
  nl: NeverListContext,
): { folders: string[]; notes: string[] } {
  const given = new Set<string>();
  for (const d of pairingDirs) {
    try {
      const cfg = JSON.parse(readFileSync(join(d, 'config.json'), 'utf8')) as { repoRoots?: unknown };
      if (Array.isArray(cfg.repoRoots))
        for (const r of cfg.repoRoots) if (typeof r === 'string' && r.startsWith('/')) given.add(r);
    } catch {
      // no config yet: the fallback below
    }
  }
  if (given.size === 0) given.add(fallback);
  const folders: string[] = [];
  const notes: string[] = [];
  for (const f of given) {
    const why = ceilingRootRefusal(f, nl);
    if (why) {
      notes.push(`(${f} is not added to the folders DevOps may be given: ${why})`);
      continue;
    }
    const real = realpathSync(f);
    if (!folders.includes(real)) folders.push(real);
  }
  return { folders, notes };
}
