import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { INVOLVEMENT_WORDS, SetupOffersWireSchema } from '@aom/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { checkSeal } from '../src/policy/integrity.ts';
import {
  INVOLVEMENT_CHOICE_FILE,
  INVOLVEMENT_CHOICE_TTL_MS,
  involvementStateOf,
  readInvolvementChoice,
  recordInvolvementResult,
  writeInvolvementChoice,
} from '../src/setup/involvement-choice.ts';
import { involvementService } from '../src/setup/involvement-service.ts';
import { readAllOffers, writeOffers } from '../src/setup/offers.ts';
import { parseSetupOptions } from '../src/setup/options.ts';
import type { Prompter } from '../src/setup/prompt.ts';
import { runSetup } from '../src/setup/setup.ts';
import { askInvolvementLevel, involvementQuestionLines } from '../src/setup/trust.ts';
import { machine, ORG_A } from './safety-presets-machine.ts';

beforeEach(() => {
  delete process.env.AOM_SHIFT_TOKEN;
  delete process.env.AOM_SHIFT_ID;
});

/** The machine of the golden files, with the server saying nobody has answered the question for Acme. */
function asking(ask = true, level: 'check_ins' | 'hands_on' = 'check_ins') {
  const m = machine();
  const file = join(m.dataRoot, 'setup-offers.json');
  const offers = JSON.parse(readFileSync(file, 'utf8'));
  offers.orgs[0].involvement = { level, ask };
  writeFileSync(file, JSON.stringify(offers));
  return { ...m, policyDir: dirname(m.file), recordFile: join(m.dataRoot, INVOLVEMENT_CHOICE_FILE) };
}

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

describe('the terminal question', () => {
  it('uses the shared words: the question, the three levels, Check-ins as the preselected one, always yours', () => {
    const lines = involvementQuestionLines('Acme').join('\n');
    expect(lines).toContain(INVOLVEMENT_WORDS.question);
    for (const l of ['hands_off', 'check_ins', 'hands_on'] as const)
      expect(lines).toContain(INVOLVEMENT_WORDS.levels[l].line);
    expect(lines).toContain(INVOLVEMENT_WORDS.mostStartHere);
    expect(lines).toContain(INVOLVEMENT_WORDS.alwaysYours);
  });

  it.each([
    ['1', 'hands_off'],
    ['2', 'check_ins'],
    ['3', 'hands_on'],
    ['', 'check_ins'],
    ['Hands-off', 'hands_off'],
  ])('the answer %j gives %s', async (typed, level) => {
    const { p } = answering(typed);
    expect(await askInvolvementLevel(p, () => {}, 'Acme')).toBe(level);
  });

  it('asks again on anything else', async () => {
    const { p, asked } = answering('9', 'x', '3');
    expect(await askInvolvementLevel(p, () => {}, 'Acme')).toBe('hands_on');
    expect(asked).toHaveLength(3);
  });
});

describe('setup --guided', () => {
  it.each([
    ['1', 'hands_off'],
    ['2', 'check_ins'],
    ['3', 'hands_on'],
    ['', 'check_ins'],
  ])('asks after the safety question and stores %j as %s in a sealed record', async (typed, level) => {
    const m = asking();
    const { p, asked } = answering('1', typed);
    const lines: string[] = [];
    const r = await runSetup(
      { ...m.deps(p), out: (l) => lines.push(l) },
      parseSetupOptions({ guided: true }, {}),
    );
    expect(r.exitCode).toBe(0);
    // Hands-off and Check-ins also get the row-2 offer for this computer (GW2-07 8.1); Hands-on does not
    expect(asked).toEqual([
      'text:Type 1 or 2:',
      'text:Type 1, 2 or 3 (Enter: Check-ins):',
      ...(level === 'hands_on' ? [] : [`choose:${INVOLVEMENT_WORDS.devopsOffer.terminalChoice}`]),
    ]);
    const rec = JSON.parse(readFileSync(m.recordFile, 'utf8'));
    expect(rec).toMatchObject({ orgId: ORG_A, level, version: 1 });
    expect(checkSeal(m.policyDir, rec).check).toBe('ok');
    expect(lines.join('\n')).toContain(
      `Involvement: ${INVOLVEMENT_WORDS.levels[level as 'hands_off'].title} for Acme`,
    );
  });

  it('says where to change the answer in the form Settings > <CEO name>', async () => {
    const m = asking();
    const file = join(m.dataRoot, 'setup-offers.json');
    const offers = JSON.parse(readFileSync(file, 'utf8'));
    offers.orgs[0].ceoName = 'Cora';
    writeFileSync(file, JSON.stringify(offers));
    const { p } = answering('1', '3');
    const lines: string[] = [];
    await runSetup({ ...m.deps(p), out: (l) => lines.push(l) }, parseSetupOptions({ guided: true }, {}));
    const out = lines.join('\n');
    expect(out).toContain(
      `Involvement: ${INVOLVEMENT_WORDS.levels.hands_on.title} for Acme. You can change what comes to you later in Settings > Cora.`,
    );
    expect(out).not.toContain('Settings for your CEO');
  });

  it('says Settings > Ada when the server sends no CEO name', async () => {
    const m = asking();
    const { p } = answering('1', '3');
    const lines: string[] = [];
    await runSetup({ ...m.deps(p), out: (l) => lines.push(l) }, parseSetupOptions({ guided: true }, {}));
    expect(lines.join('\n')).toContain('You can change what comes to you later in Settings > Ada.');
  });

  it('asks nothing and writes nothing without a keyboard or with --yes', async () => {
    for (const opts of [{ guided: true }, { yes: true }, { guided: true, yes: true }]) {
      const m = asking();
      const { p, asked } = answering();
      const prompter = opts.yes || !opts.guided ? p : null;
      const r = await runSetup(
        m.deps(opts.guided && !opts.yes ? null : prompter),
        parseSetupOptions(opts, {}),
      );
      expect(r.exitCode).toBe(0);
      expect(asked.filter((a) => /Enter: Check-ins/.test(a))).toEqual([]);
      expect(existsSync(m.recordFile)).toBe(false);
    }
  });

  it('does not ask an organization the server says already has a level', async () => {
    const m = asking(false, 'hands_on');
    const { p, asked } = answering('1');
    await runSetup(m.deps(p), parseSetupOptions({ guided: true }, {}));
    expect(asked).toEqual(['text:Type 1 or 2:']);
    expect(existsSync(m.recordFile)).toBe(false);
  });
});

describe('the sealed record', () => {
  it('is written only while the stored offer asks, and survives a read', () => {
    const closed = asking(false);
    expect(
      writeInvolvementChoice(closed.dataRoot, closed.policyDir, { orgId: ORG_A, level: 'hands_off' }),
    ).toBeNull();
    const m = asking();
    const rec = writeInvolvementChoice(m.dataRoot, m.policyDir, { orgId: ORG_A, level: 'hands_off' });
    expect(rec?.level).toBe('hands_off');
    expect(readInvolvementChoice(m.dataRoot, m.policyDir)?.choiceId).toBe(rec?.choiceId);
  });

  it('a record changed by hand or older than 7 days is deleted and ignored', () => {
    const m = asking();
    writeInvolvementChoice(m.dataRoot, m.policyDir, { orgId: ORG_A, level: 'check_ins' });
    const body = JSON.parse(readFileSync(m.recordFile, 'utf8'));
    writeFileSync(m.recordFile, JSON.stringify({ ...body, level: 'hands_off' }));
    expect(readInvolvementChoice(m.dataRoot, m.policyDir)).toBeNull();
    expect(existsSync(m.recordFile)).toBe(false);
    const rec = writeInvolvementChoice(m.dataRoot, m.policyDir, { orgId: ORG_A, level: 'check_ins' }, 1000);
    expect(rec).not.toBeNull();
    expect(readInvolvementChoice(m.dataRoot, m.policyDir, 1000 + INVOLVEMENT_CHOICE_TTL_MS + 1)).toBeNull();
    expect(existsSync(m.recordFile)).toBe(false);
  });

  it('is never written from an agent session', () => {
    const m = asking();
    process.env.AOM_SHIFT_ID = 'x';
    expect(() =>
      writeInvolvementChoice(m.dataRoot, m.policyDir, { orgId: ORG_A, level: 'hands_off' }),
    ).toThrow();
    expect(existsSync(m.recordFile)).toBe(false);
  });

  it('the server answer clears it and the offer stops asking', () => {
    const m = asking();
    const rec = writeInvolvementChoice(m.dataRoot, m.policyDir, { orgId: ORG_A, level: 'hands_off' });
    recordInvolvementResult(m.dataRoot, { choiceId: 'other', level: 'hands_on' });
    expect(existsSync(m.recordFile)).toBe(true);
    recordInvolvementResult(m.dataRoot, { choiceId: rec?.choiceId ?? '', level: 'hands_off' });
    expect(existsSync(m.recordFile)).toBe(false);
    expect(readAllOffers([m.dataRoot]).orgs[0]?.involvement).toEqual({ level: 'hands_off', ask: false });
  });
});

describe('the offers from the server', () => {
  it('carry the involvement field, and a bad value does not drop the organization', () => {
    const m = asking(false);
    const wire = SetupOffersWireSchema.parse({
      orgs: [
        { orgId: ORG_A, orgName: 'Acme', role: 'Owner', involvement: { level: 'hands_off', ask: true } },
        {
          orgId: '22222222-2222-4222-8222-222222222222',
          orgName: 'Beta',
          role: 'Owner',
          involvement: { level: 'x' },
        },
      ],
      repos: [],
    });
    writeOffers(m.dataRoot, wire);
    const orgs = readAllOffers([m.dataRoot]).orgs;
    expect(orgs).toHaveLength(2);
    expect(orgs[0]?.involvement).toEqual({ level: 'hands_off', ask: true });
    expect(orgs[1]?.involvement).toBeUndefined();
  });
});

describe('the app API service', () => {
  it('reports ask, then saving, and answers 409 once the question is closed', () => {
    const m = asking();
    let nudged = 0;
    const s = involvementService({
      pairingDirs: () => [m.dataRoot],
      policyDir: () => m.policyDir,
      nudge: () => {
        nudged++;
      },
    });
    expect(s.involvement()).toMatchObject({
      state: 'ask',
      orgId: ORG_A,
      orgName: 'Acme',
      level: 'check_ins',
    });
    const r = s.involvementChoose({ orgId: ORG_A, level: 'hands_off' });
    expect(r.status).toBe(202);
    expect(nudged).toBe(1);
    expect(s.involvement()).toMatchObject({ state: 'saving', level: 'hands_off' });
    recordInvolvementResult(m.dataRoot, {
      choiceId: readInvolvementChoice(m.dataRoot, m.policyDir)?.choiceId ?? '',
      level: 'hands_off',
    });
    expect(s.involvement()).toMatchObject({ state: 'set', level: 'hands_off' });
    expect(s.involvementChoose({ orgId: ORG_A, level: 'hands_on' }).status).toBe(409);
  });

  it('refuses a bad body and release to production for Ada', () => {
    const m = asking();
    const s = involvementService({ pairingDirs: () => [m.dataRoot], policyDir: () => m.policyDir });
    expect(s.involvementChoose({ level: 'hands_off' }).status).toBe(400);
    expect(s.involvementChoose({ orgId: ORG_A, level: 'nope' }).status).toBe(400);
    expect(
      s.involvementChoose({ orgId: ORG_A, level: 'check_ins', kinds: { release_production: 'ada' } }).status,
    ).toBe(400);
    expect(existsSync(m.recordFile)).toBe(false);
  });

  it('shows none when no organization carries the field (an older server)', () => {
    const m = machine();
    expect(involvementStateOf([m.dataRoot], dirname(m.file))).toEqual({ state: 'none' });
  });
});
