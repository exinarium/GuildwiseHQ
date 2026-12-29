import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { INVOLVEMENT_WORDS, SetupOffersWireSchema } from '@aom/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_POLICY } from '../src/policy/schema.ts';
import { INVOLVEMENT_CHOICE_FILE, involvementStateOf } from '../src/setup/involvement-choice.ts';
import { involvementService } from '../src/setup/involvement-service.ts';
import {
  readAllOffers,
  readOffers,
  readSetupOffers,
  SETUP_OFFERS_FILE,
  SetupOfferSchema,
  writeOffers,
} from '../src/setup/offers.ts';
import { parseSetupOptions } from '../src/setup/options.ts';
import type { Prompter } from '../src/setup/prompt.ts';
import { maintenanceView } from '../src/setup/safety-service.ts';
import { runSetup } from '../src/setup/setup.ts';
import { askInvolvementLevel, involvementQuestionLines } from '../src/setup/trust.ts';
import { machine, ORG_A, ORG_B } from './safety-presets-machine.ts';

/**
 * The name the organization gave its CEO, carried in the setup offers: stored per organization in setup-offers.json,
 * reported by the app API and used in the terminal installer's words. No name (an older server or file): Ada.
 */
beforeEach(() => {
  delete process.env.AOM_SHIFT_TOKEN;
  delete process.env.AOM_SHIFT_ID;
});

type OrgPatch = { involvement?: { level: string; ask: boolean }; ceoName?: string };

/** The golden machine (Acme and Beta in one pairing) with the offers changed per organization. */
function withOffers(a: OrgPatch, b: OrgPatch = {}) {
  const m = machine();
  const file = join(m.dataRoot, SETUP_OFFERS_FILE);
  const offers = JSON.parse(readFileSync(file, 'utf8'));
  Object.assign(offers.orgs[0], a);
  Object.assign(offers.orgs[1], b);
  writeFileSync(file, JSON.stringify(offers));
  return { ...m, policyDir: dirname(m.file), recordFile: join(m.dataRoot, INVOLVEMENT_CHOICE_FILE) };
}

function answering(...answers: string[]): Prompter {
  return {
    confirm: async (_q, def) => def,
    choose: async (_q, _c, def) => def,
    text: async (_q, def = '') => answers.shift() ?? def,
    secret: async () => '',
  };
}

const wire = (orgs: Array<Record<string, unknown>>) => SetupOffersWireSchema.parse({ orgs, repos: [] });

describe('setup-offers.json', () => {
  it('stores the name per organization', () => {
    const m = machine();
    writeOffers(
      m.dataRoot,
      wire([
        { orgId: ORG_A, orgName: 'Acme', role: 'Owner', ceoName: 'Max' },
        { orgId: ORG_B, orgName: 'Beta', role: 'Member' },
      ]),
    );
    const stored = JSON.parse(readFileSync(join(m.dataRoot, SETUP_OFFERS_FILE), 'utf8'));
    expect(stored.orgs[0].ceoName).toBe('Max');
    expect(stored.orgs[1]).not.toHaveProperty('ceoName');
    expect(readOffers([m.dataRoot]).map((o) => o.ceoName)).toEqual(['Max', undefined]);
  });

  it('a later offer replaces the name, and an offer without it clears it (rename, then cleared)', () => {
    const m = machine();
    const at = (ceoName?: string) =>
      writeOffers(
        m.dataRoot,
        wire([{ orgId: ORG_A, orgName: 'Acme', role: 'Owner', ...(ceoName ? { ceoName } : {}) }]),
      );
    at('Max');
    expect(readSetupOffers(m.dataRoot)[0]?.ceoName).toBe('Max');
    at('Rex');
    expect(readSetupOffers(m.dataRoot)[0]?.ceoName).toBe('Rex');
    at();
    expect(readSetupOffers(m.dataRoot)[0]).toBeDefined();
    expect(readSetupOffers(m.dataRoot)[0]?.ceoName).toBeUndefined();
  });

  it('a file written by an older runner (no name) reads without error and has no name', () => {
    const m = machine();
    const orgs = readAllOffers([m.dataRoot]).orgs;
    expect(orgs.map((o) => o.orgName)).toEqual(['Acme', 'Beta']);
    expect(orgs.every((o) => o.ceoName === undefined)).toBe(true);
  });

  it('a bad stored name drops only the name, not the organization', () => {
    const m = withOffers({ ceoName: 'Max\u001b[31m' });
    const o = readSetupOffers(m.dataRoot)[0];
    expect(o?.orgName).toBe('Acme');
    expect(o?.ceoName).toBeUndefined();
  });

  it('an older runner (the stored schema without the name) reads an offer from a new server', () => {
    const older = SetupOfferSchema.omit({ ceoName: true });
    const r = older.safeParse({ orgId: ORG_A, orgName: 'Acme', role: 'Owner', ceoName: 'Max' });
    expect(r.success).toBe(true);
    expect(r.success && 'ceoName' in r.data).toBe(false);
  });
});

describe('GET /app/v1/involvement', () => {
  it("reports the organization's own name", () => {
    const m = withOffers({ involvement: { level: 'check_ins', ask: true }, ceoName: 'Max' });
    const s = involvementService({ pairingDirs: () => [m.dataRoot], policyDir: () => m.policyDir });
    expect(s.involvement()).toMatchObject({ state: 'ask', orgId: ORG_A, ceoName: 'Max' });
    // still named while the answer waits for the server
    expect(s.involvementChoose({ orgId: ORG_A, level: 'hands_off' }).status).toBe(202);
    expect(s.involvement()).toMatchObject({ state: 'saving', ceoName: 'Max' });
  });

  it('reports no name for an organization without one (an older server)', () => {
    const m = withOffers({ involvement: { level: 'hands_on', ask: false } });
    const st = involvementStateOf([m.dataRoot], m.policyDir);
    expect(st).toEqual({ state: 'set', orgId: ORG_A, orgName: 'Acme', level: 'hands_on' });
  });

  it('two organizations: each reports its own name, never the other one', () => {
    // Acme (Max) has a stored level; Beta (no name) is the one asked
    const m = withOffers(
      { involvement: { level: 'hands_on', ask: false }, ceoName: 'Max' },
      { involvement: { level: 'check_ins', ask: true } },
    );
    const asked = involvementStateOf([m.dataRoot], m.policyDir);
    expect(asked).toMatchObject({ state: 'ask', orgId: ORG_B });
    expect(asked).not.toHaveProperty('ceoName');
    const n = withOffers(
      { involvement: { level: 'hands_on', ask: false }, ceoName: 'Max' },
      { involvement: { level: 'check_ins', ask: true }, ceoName: 'Cora' },
    );
    expect(involvementStateOf([n.dataRoot], n.policyDir)).toMatchObject({ orgId: ORG_B, ceoName: 'Cora' });
    const o = withOffers(
      { involvement: { level: 'hands_on', ask: false }, ceoName: 'Max' },
      { involvement: { level: 'check_ins', ask: false }, ceoName: 'Cora' },
    );
    expect(involvementStateOf([o.dataRoot], o.policyDir)).toMatchObject({
      state: 'set',
      orgId: ORG_A,
      ceoName: 'Max',
    });
  });
});

describe('the safety maintenance entries', () => {
  it("carry each organization's own name, and keep their shape without one", () => {
    const m = withOffers({ ceoName: 'Max' });
    expect(maintenanceView(DEFAULT_POLICY, { pairingDirs: [m.dataRoot] })).toEqual([
      { orgId: ORG_A, orgName: 'Acme', on: expect.any(Boolean), ceoName: 'Max' },
      { orgId: ORG_B, orgName: 'Beta', on: expect.any(Boolean) },
    ]);
  });
});

describe('the terminal installer words', () => {
  it('name the CEO the organization chose', () => {
    const lines = involvementQuestionLines('Acme', 'Max').join('\n');
    expect(lines).toContain('Settings > Max');
    expect(lines).toContain('Max and the team');
    expect(lines).toContain('Max asks you first');
    expect(lines).toContain('hand them to Max');
    expect(lines).not.toMatch(/\bAda\b/);
  });

  it('say Ada exactly as before without a name', () => {
    expect(involvementQuestionLines('Acme', 'Ada')).toEqual(involvementQuestionLines('Acme'));
    const lines = involvementQuestionLines('Acme').join('\n');
    expect(lines).toContain(INVOLVEMENT_WORDS.subline);
    expect(lines).toContain(INVOLVEMENT_WORDS.levels.hands_off.line);
  });

  it("never rename the organization's name", () => {
    expect(involvementQuestionLines('Ada Labs', 'Max')[0]).toBe(`${INVOLVEMENT_WORDS.question} (Ada Labs)`);
  });

  it('askInvolvementLevel prints the named lines', async () => {
    const said: string[] = [];
    await askInvolvementLevel(answering('2'), (l) => said.push(l), 'Acme', 'Max');
    expect(said).toEqual(involvementQuestionLines('Acme', 'Max'));
    const plain: string[] = [];
    await askInvolvementLevel(answering('2'), (l) => plain.push(l), 'Acme');
    expect(plain).toEqual(involvementQuestionLines('Acme'));
  });
});

describe('setup --guided', () => {
  const run = async (a: OrgPatch, b: OrgPatch = {}) => {
    const m = withOffers(a, b);
    const lines: string[] = [];
    // 2: Strict, then Enter (Check-ins) for each organization asked
    const r = await runSetup(
      { ...m.deps(answering('2', '', '')), out: (l) => lines.push(l) },
      parseSetupOptions({ guided: true }, {}),
    );
    expect(r.exitCode).toBe(0);
    return lines.join('\n');
  };

  it('names the CEO in the question and the Strict note', async () => {
    const out = await run({ involvement: { level: 'check_ins', ask: true }, ceoName: 'Max' });
    expect(out).toContain('Settings > Max');
    expect(out).toContain(INVOLVEMENT_WORDS.devopsOffer.strictNote.replace('Ada', 'Max'));
    expect(out).not.toContain(INVOLVEMENT_WORDS.devopsOffer.strictNote);
  });

  it('says Ada when the organization gave no name', async () => {
    const out = await run({ involvement: { level: 'check_ins', ask: true } });
    expect(out).toContain(INVOLVEMENT_WORDS.subline);
    expect(out).toContain(INVOLVEMENT_WORDS.devopsOffer.strictNote);
  });

  it("two organizations: each question names that organization's own CEO", async () => {
    const out = await run(
      { involvement: { level: 'check_ins', ask: true }, ceoName: 'Max' },
      { involvement: { level: 'check_ins', ask: true } },
    );
    const acme = out.indexOf(`${INVOLVEMENT_WORDS.question} (Acme)`);
    const beta = out.indexOf(`${INVOLVEMENT_WORDS.question} (Beta)`);
    expect(acme).toBeGreaterThanOrEqual(0);
    expect(beta).toBeGreaterThan(acme);
    expect(out.slice(acme, beta)).toContain('Settings > Max');
    expect(out.slice(beta)).toContain('Settings > Ada');
    expect(out.slice(beta)).not.toContain('Max');
  });
});
