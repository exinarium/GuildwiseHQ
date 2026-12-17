import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { checkSeal } from '../src/policy/integrity.ts';
import { STANDARD_ACCEPT_PHRASE } from '../src/policy/trust-profile.ts';
import { parseSetupOptions } from '../src/setup/options.ts';
import { runSetup } from '../src/setup/setup.ts';
import { machine, portable, typed } from './safety-presets-machine.ts';

const FIX = join(import.meta.dirname, 'fixtures', 'safety-presets');

/**
 * A6 golden files: what TODAY's terminal setup writes for Standard (the typed sentence) and Strict (Enter). They were
 * captured from the code before the one-choice change. Set UPDATE_SAFETY_FIXTURES=1 to capture them again.
 */
async function today(sentence: string) {
  const m = machine();
  await runSetup(m.deps(typed(sentence)), parseSetupOptions({}, {}));
  return { m, body: portable(m.file, m.home) };
}

describe("today's terminal setup, the golden files", () => {
  beforeEach(() => {
    delete process.env.AOM_SHIFT_TOKEN;
    delete process.env.AOM_SHIFT_ID;
  });
  it.each([
    ['standard', STANDARD_ACCEPT_PHRASE],
    ['strict', ''],
  ])('%s matches the committed file', async (name, sentence) => {
    const { m, body } = await today(sentence);
    const file = join(FIX, `${name}.policy.json`);
    if (process.env.UPDATE_SAFETY_FIXTURES === '1' || !existsSync(file)) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, body);
    }
    // the committed file is formatted by the repository formatter, so compare the parsed content
    expect(JSON.parse(body)).toEqual(JSON.parse(readFileSync(file, 'utf8')));
    expect(checkSeal(dirname(m.file), JSON.parse(readFileSync(m.file, 'utf8'))).check).toBe('ok');
  });
});
