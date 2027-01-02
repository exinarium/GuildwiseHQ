import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { SAFETY_CHOICE_WORDS } from '@aom/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { checkSeal } from '../src/policy/integrity.ts';
import { PolicyStore } from '../src/policy/store.ts';
import { chooseFirst, FIRST_CHOICE_FILE } from '../src/setup/first-choice.ts';
import { parseSetupOptions } from '../src/setup/options.ts';
import type { Prompter } from '../src/setup/prompt.ts';
import { runSetup } from '../src/setup/setup.ts';
import { safetyQuestionLines } from '../src/setup/trust.ts';
import { machine, portable } from './safety-presets-machine.ts';

const FIX = join(import.meta.dirname, 'fixtures', 'safety-presets');
const fixture = (n: string) =>
  `${JSON.stringify(JSON.parse(readFileSync(join(FIX, `${n}.policy.json`), 'utf8')), null, 2)}\n`;

beforeEach(() => {
  delete process.env.AOM_SHIFT_TOKEN;
  delete process.env.AOM_SHIFT_ID;
});

/** Answers the safety question with `answers` in turn and records every question asked. */
function answering(...answers: string[]) {
  const asked: string[] = [];
  const p: Prompter = {
    async confirm(q, def) {
      asked.push(`confirm:${q}`);
      return def;
    },
    async choose(q, _c, def) {
      asked.push(`choose:${q}`);
      return def;
    },
    async text(q, def = '') {
      asked.push(`text:${q}`);
      return answers.shift() ?? def;
    },
    async secret(q) {
      asked.push(`secret:${q}`);
      return '';
    },
  };
  return { p, asked };
}

/** The app's path for the same machine: `setup --yes`, then the first choice on the page. */
async function appPolicy(preset: 'balanced' | 'strict'): Promise<string> {
  const m = machine();
  await runSetup(m.deps(null), parseSetupOptions({ yes: true }, {}));
  writeFileSync(
    join(m.dataRoot, FIRST_CHOICE_FILE),
    JSON.stringify({ version: 1, createdAt: new Date().toISOString() }),
  );
  chooseFirst(
    {
      root: m.dataRoot,
      store: new PolicyStore(dirname(m.file)),
      inputs: () => ({
        pairingDirs: [m.dataRoot],
        home: m.home,
        runnerRoot: m.dataRoot,
        policyFile: m.file,
        platform: 'linux',
      }),
      localPasskeys: () => 0,
      ticketOwner: process.getuid?.() ?? 0,
    },
    { preset },
  );
  return portable(m.file, m.home);
}

describe('setup --guided: the one safety question of the terminal installer', () => {
  it('asks only the safety question, in the shared words, with no default', async () => {
    const m = machine();
    const { p, asked } = answering('1');
    const lines: string[] = [];
    const r = await runSetup(
      { ...m.deps(p), out: (l) => lines.push(l) },
      parseSetupOptions({ guided: true }, {}),
    );
    expect(r.exitCode).toBe(0);
    expect(asked).toEqual(['text:Type 1 or 2:']);
    for (const l of safetyQuestionLines()) expect(lines).toContain(l);
    expect(lines.join('\n')).toContain(SAFETY_CHOICE_WORDS.balanced.text);
    expect(lines.join('\n')).toContain(SAFETY_CHOICE_WORDS.strict.text);
    // no typed sentence, no twelve-line screen, no summary table
    expect(lines.join('\n')).not.toMatch(/Type "|Local policy written|How much may DevOps do/);
  });

  it('Balanced seals the same policy as the app, the offered repositories included (GWP-30)', async () => {
    const m = machine();
    await runSetup(m.deps(answering('1').p), parseSetupOptions({ guided: true }, {}));
    const got = portable(m.file, m.home);
    expect(got).toBe(fixture('standard'));
    expect(got).toBe(await appPolicy('balanced'));
    expect(Object.keys(m.policy().dependencyInstallRepos ?? {})).toHaveLength(2);
    expect(checkSeal(dirname(m.file), JSON.parse(readFileSync(m.file, 'utf8'))).check).toBe('ok');
  });

  it('Strict seals the same policy as the app', async () => {
    const m = machine();
    await runSetup(m.deps(answering('2').p), parseSetupOptions({ guided: true }, {}));
    expect(m.policy().trustProfile ?? 'strict').toBe('strict');
    expect(portable(m.file, m.home)).toBe(await appPolicy('strict'));
  });

  it('an empty or other answer asks again', async () => {
    const m = machine();
    const { p, asked } = answering('', 'maybe', '2');
    await runSetup(m.deps(p), parseSetupOptions({ guided: true }, {}));
    expect(asked).toEqual(['text:Type 1 or 2:', 'text:Type 1 or 2:', 'text:Type 1 or 2:']);
    expect(m.policy().trustProfile ?? 'strict').toBe('strict');
  });

  it('without a keyboard nothing is asked and the profile stays Strict', async () => {
    const m = machine();
    const r = await runSetup(m.deps(null), parseSetupOptions({ guided: true }, {}));
    expect(r.exitCode).toBe(0);
    expect(m.policy().trustProfile ?? 'strict').toBe('strict');
    expect(m.policy().setupDone).toBe(true);
  });

  it('--yes wins over --guided: no question at all', async () => {
    const m = machine();
    const { p, asked } = answering('1');
    await runSetup(m.deps(p), parseSetupOptions({ guided: true, yes: true }, {}));
    expect(asked).toEqual([]);
    expect(m.policy().trustProfile ?? 'strict').toBe('strict');
  });
});
