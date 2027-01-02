import { OFFICE_TEXT, SETUP_STEPS, WIN_SETUP_TEXT } from '@aom/shared';
import { oldWordsPattern } from '@aom/shared/plain-words';
import { describe, expect, it } from 'vitest';
import type { OsKind } from '../src/core/elevate.ts';
import { runPlan } from '../src/core/fix-plan.ts';
import { involvementFailure, involvementWords } from '../src/core/involvement-step.ts';
import { chooseFailure, safetyWords } from '../src/core/safety-step.ts';
import type { RunnerState } from '../src/core/service.ts';
import { STATE_LABELS } from '../src/core/setup-steps.ts';
import { trayModel } from '../src/core/tray-model.ts';
import {
  caWords,
  connectedWords,
  linkWords,
  passkeyWords,
  stepSentence,
  stepTitle,
  updateWords,
  WORDS,
} from '../src/core/words.ts';

/** The words people no longer read: the plain words are computer, the Guildwise app, private space and your team. */
const OLD_WORDS = oldWordsPattern();
/** The whole group of agents is "your team"; a single agent, or several named ones, stay agents. */
const OLD_PHRASES = [
  /\bthe agents\b/i,
  /\bagents work\b/i,
  /\bagents'/i,
  /\bagents cannot\b/i,
  /\bthe CEO\b/i,
];

const SYSTEMS: OsKind[] = ['win32', 'darwin', 'linux'];
const STATES: RunnerState[] = ['not-installed', 'running', 'connecting', 'stopped', 'failed'];

async function visibleTexts(): Promise<string[]> {
  const texts: string[] = [...Object.values(WORDS), ...Object.values(STATE_LABELS)];
  // the shared Windows setup and office-only texts the desktop shows
  texts.push(
    WIN_SETUP_TEXT.olderRunner('Ubuntu'),
    WIN_SETUP_TEXT.itNote,
    WIN_SETUP_TEXT.featureNotFinished,
    OFFICE_TEXT.noAdmin.otherComputerDetail,
    OFFICE_TEXT.virtualization.serverDetail,
  );
  for (const os of SYSTEMS) {
    texts.push(
      passkeyWords.create(os),
      connectedWords(os, 'Office PC').title,
      connectedWords(os, 'Office PC').body,
    );
    texts.push(updateWords.ready(os, '2.1.0'));
    for (const { id } of SETUP_STEPS) {
      texts.push(stepTitle(id, os), stepTitle(id, os, 'Acme'));
      const sentence = stepSentence(id, os);
      if (sentence) texts.push(sentence);
    }
  }
  texts.push(
    passkeyWords.waiting,
    passkeyWords.opened,
    passkeyWords.done('Office PC'),
    passkeyWords.doneNoName,
  );
  for (const r of [
    'cancelled',
    'expired',
    'timed_out',
    'no_authenticator',
    'unsupported',
    'unavailable',
    'other',
  ])
    texts.push(passkeyWords.failed(r));
  texts.push(
    linkWords.waiting('acme.example'),
    linkWords.confirm('acme.example'),
    linkWords.already('Office PC'),
  );
  for (const r of ['used', 'expired', 'unknown', 'relink', 'signed', 'other'] as const)
    texts.push(linkWords.failed(r));
  texts.push(
    caWords.untrusted('hq.example:8443'),
    caWords.untrustedBody,
    caWords.choose,
    caWords.expired('hq.example:8443', '2026-01-01'),
    caWords.changed('hq.example:8443'),
    caWords.confirm('hq.example:8443'),
    caWords.belongsTo,
    caWords.validUntil,
    caWords.fingerprint,
    caWords.compare,
    caWords.trust('hq.example:8443'),
    caWords.checking('hq.example:8443'),
    caWords.savedTitle,
    caWords.remove,
  );
  for (const r of [
    'too-large',
    'private-key',
    'not-certificate',
    'several',
    'not-ca',
    'expired',
    'no-match',
    'hostname',
    'unreachable',
  ] as const)
    texts.push(caWords.refused(r, 'hq.example:8443', '2026-01-01'));
  texts.push(
    updateWords.about('2.1.0'),
    updateWords.applied('2.1.0', '28 December'),
    updateWords.refused('2.0.0'),
    updateWords.failed('The download stopped.', '2.0.0'),
  );
  texts.push(
    safetyWords.waitingPairing,
    safetyWords.saving,
    safetyWords.failedTitle,
    safetyWords.failedBody('x'),
  );
  texts.push(safetyWords.tryAgain, chooseFailure('closed'), chooseFailure('not_paired'));
  texts.push(...Object.values(involvementWords));
  for (const r of ['devops_offer_not_for_level', 'closed', 'release_production_owner_only'])
    texts.push(involvementFailure(r));
  for (const state of STATES)
    for (const updateReady of [false, true]) {
      const tray = trayModel({ state }, updateReady);
      texts.push(tray.tooltip, ...tray.items.map((i) => i.label));
    }
  // the Fix line when the background program does not answer
  const fix = await runPlan(
    { admin: [], runner: ['install-yt-dlp'] },
    {
      elevate: () => Promise.reject(new Error('not used')),
      adminTool: 'guildwise-admin',
      runnerFix: () => Promise.reject(new Error('no answer')),
    },
  );
  texts.push(...fix.results.map((r) => r.detail));
  return texts.filter((t) => t.length > 0);
}

describe('plain words in the desktop app', () => {
  it('no visible text uses an old word', async () => {
    const texts = await visibleTexts();
    expect(texts.length).toBeGreaterThan(80);
    expect(texts.filter((t) => OLD_WORDS.test(t))).toEqual([]);
    expect(texts.filter((t) => OLD_PHRASES.some((p) => p.test(t)))).toEqual([]);
  });

  it('calls the background program Guildwise and the group of agents your team', () => {
    expect(WORDS.runnerNoAnswer).toBe('Guildwise did not answer.');
    expect(WIN_SETUP_TEXT.olderRunner('Ubuntu')).toBe(
      'An older Guildwise app is already set up in Ubuntu. Use the terminal setup to move it.',
    );
    expect(passkeyWords.failed('unavailable')).toBe('Guildwise did not answer. Nothing was saved.');
    expect(WORDS.linkFallback).toBe('Type the code from the Computers page instead.');
    expect(linkWords.failed('signed')).toBe(
      'This server accepts only signed versions of the Guildwise app. Set up this computer again from the Computers page.',
    );
    expect(WORDS.installPromptMac).toBe("Enter your password once, to create your team's separate account.");
    expect(stepTitle('separation', 'win32')).toBe(
      'Turn on the Windows feature that keeps your team separate',
    );
    expect(stepTitle('separation', 'linux')).toBe(
      'Install the tools and the separate account that keep your team apart',
    );
    expect(stepTitle('private-space', 'linux')).toBe("Build your team's private space");
  });

  it('the check itself catches an old word', () => {
    expect(OLD_WORDS.test('The runner did not answer.')).toBe(true);
    expect(OLD_WORDS.test('Type the code from the Workstations page instead.')).toBe(true);
    expect(OLD_WORDS.test('Install the sandbox')).toBe(true);
    expect(OLD_PHRASES.some((p) => p.test("Build the agents' private space"))).toBe(true);
    expect(OLD_WORDS.test('Guildwise is running')).toBe(false);
  });
});
