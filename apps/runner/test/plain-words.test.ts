import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SHIFT_LIMIT_SOURCE_LABEL } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { SETUP_PENDING_NOTE } from '../src/policy/gate.ts';
import { MAINTENANCE_DESCRIPTION } from '../src/policy/maintenance.ts';
import {
  beyondKind,
  depsBeyond,
  SETUP_BEYOND,
  STANDARD_ACCEPT_PHRASE,
  STANDARD_DESCRIPTION,
  waitsOnToolBeyond,
} from '../src/policy/trust-profile.ts';
import { involvementQuestionLines, safetyQuestionLines } from '../src/setup/trust.ts';

/** Old words a person must not read in the Guildwise app's messages. */
export const OLD_WORDS =
  /\b(workstations?|runners?|installers?|sandbox(?:es|ed)?|unsandboxed|dedicated user|distros?|ceo agent|standard profile)\b/gi;
/** "Standard" as the profile's name (case-sensitive, so plain "standard input" is not a hit). */
export const OLD_PROFILE_NAME = /\bStandard\b/g;
/** A hard-coded CEO name: the Guildwise app never knows the configured one, so it writes "your CEO". */
export const HARD_CODED_CEO = /\bAda\b/g;

/** Names that may show an old word: commands, users, files, flags, env vars and system names. Each with its reason. */
const NAMES: RegExp[] = [
  /`[^`]*`/g, // anything in backticks is a name or a command
  /\bguildwise-runner(?:-[a-z0-9<>-]+)?\b/g, // the command, the app's own user, instance users, the WSL distribution
  /\baom-runner\b|\.aom-runner\b/g, // program name and data folder
  /--[a-z][a-z0-9-]*/g, // flags (--runner-user, --wsl-distro)
  /\b[A-Z][A-Z0-9_]{2,}\b/g, // env vars (WSL_DISTRO_NAME, AOM_RUNNER_HOME)
  /(?:~|\.{0,2})?\/[\w.@/-]+/g, // paths (/usr/bin/sandbox-exec, ~/Library/…runner.plist)
  /\b[\w.-]+\.(?:md|json|plist|log|pem|service|sh)\b/g, // file names
  /\binstaller-link\b/g, // a command name (approvals installer-link)
  /Guildwise HQ runner/g, // the Windows task name
];

/** The old words a person would read in `text`, once the names are stripped. */
export function oldWordsIn(text: string): string[] {
  let t = text;
  for (const n of NAMES) t = t.replace(n, ' ');
  return [
    ...(t.match(OLD_WORDS) ?? []),
    ...(t.match(OLD_PROFILE_NAME) ?? []),
    ...(t.match(HARD_CODED_CEO) ?? []),
  ];
}

/**
 * The sentences a person reads in a source file: quoted literals with a space and a letter, outside comments, log
 * lines, imports and object keys. Bounded to the files below, which hold texts for people only.
 */
function sentencesOf(file: string): string[] {
  const src = readFileSync(join(import.meta.dirname, '..', file), 'utf8');
  const out: string[] = [];
  for (const raw of src.split('\n')) {
    const line = raw.trim();
    if (/^(\/\/|\*|\/\*|import |export type |type )/.test(line)) continue;
    if (/\blog\.(info|warn|error|debug)\(|console\.debug\(/.test(line)) continue;
    for (const m of line.matchAll(/'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"|`((?:[^`\\]|\\.)*)`/g)) {
      const s = m[1] ?? m[2] ?? m[3] ?? '';
      if (/\s/.test(s) && /[a-z]{3}/i.test(s)) out.push(s);
    }
  }
  return out;
}

/** Files whose quoted sentences are all for people (setup, holds, the window, doctor, preflight, readiness). */
const PEOPLE_FILES = [
  'src/policy/trust-profile.ts',
  'src/policy/env-plan.ts',
  'src/setup/trust.ts',
  'src/setup/screen.ts',
  'src/window/static/window.js',
  'src/window/api.ts',
  'src/doctor/legacy.ts',
  'src/doctor/checks/disk.ts',
  'src/preflight/fixes.ts',
  'src/health/readiness.ts',
];

/** Literals in those files that are not for people, each with its reason. */
const ALLOWED: Array<{ text: RegExp; reason: string }> = [
  {
    text: /^I accept the Standard profile$/,
    reason: 'the older typed sentence, still accepted and never shown',
  },
];

describe('plain words: the helper', () => {
  it('finds a planted old word, and keeps the names', () => {
    expect(oldWordsIn('Restart the runner')).toEqual(['runner']);
    expect(oldWordsIn('not part of the Standard profile')).toEqual(['Standard profile', 'Standard']);
    expect(oldWordsIn('this workstation, outside the sandbox')).toEqual(['workstation', 'sandbox']);
    expect(oldWordsIn('Change it in Settings > Ada.')).toEqual(['Ada']);
    expect(oldWordsIn('run `guildwise-runner setup` as guildwise-runner-uat')).toEqual([]);
    expect(oldWordsIn('--runner-user dedicated, WSL_DISTRO_NAME, ~/.aom-runner/config.json')).toEqual([]);
    expect(oldWordsIn('the standard input of a tool')).toEqual([]);
  });
});

describe('plain words: what the Guildwise app shows people', () => {
  it('the Balanced profile, its sentence and its hold reasons', () => {
    const texts = [
      ...Object.values(STANDARD_DESCRIPTION),
      STANDARD_ACCEPT_PHRASE,
      ...['deploy.exec', 'recipe.write', 'devops.task', 'env.ensure'].map(
        (k) => beyondKind({ trustProfile: 'standard' }, k) ?? '',
      ),
      depsBeyond('api'),
      waitsOnToolBeyond('pnpm install (api)', ['node']),
      SETUP_BEYOND,
      SETUP_PENDING_NOTE,
      ...Object.values(MAINTENANCE_DESCRIPTION),
    ];
    expect(texts.flatMap(oldWordsIn)).toEqual([]);
  });

  it('the setup questions (the involvement words are shared with the website, which names its CEO itself)', () => {
    const words = [...safetyQuestionLines(), ...involvementQuestionLines('Acme')].flatMap(oldWordsIn);
    expect(words.filter((w) => w !== 'Ada')).toEqual([]);
  });

  it('the busy label of the shift limit', () => {
    expect(Object.values(SHIFT_LIMIT_SOURCE_LABEL).flatMap(oldWordsIn)).toEqual([]);
  });

  it.each(PEOPLE_FILES)('every sentence in %s', (file) => {
    const hits = sentencesOf(file)
      .filter((s) => !ALLOWED.some((a) => a.text.test(s)))
      .map((s) => ({ s, words: oldWordsIn(s) }))
      .filter((h) => h.words.length > 0);
    expect(hits).toEqual([]);
  });
});
