import { describe, expect, it } from 'vitest';
import * as ceoNameModule from '../src/ceo/ceo-name.ts';
import {
  DEFAULT_CEO_NAME,
  INVOLVEMENT_WORDS,
  PROTOCOL_VERSION,
  SetupOffersWireSchema,
  WelcomeSchema,
  withCeoName,
} from '../src/index.ts';

/** The CEO's chosen name rides in the setup offers to the computer; an older or newer peer keeps working and says Ada. */
const ORG = '11111111-1111-4111-8111-111111111111';
const offer = (extra: Record<string, unknown> = {}) => ({
  orgs: [{ orgId: ORG, orgName: 'Acme', role: 'Owner', ...extra }],
  repos: [],
});

describe('SetupOffersWireSchema ceoName', () => {
  it('carries the name when the server sends one', () => {
    expect(SetupOffersWireSchema.parse(offer({ ceoName: 'Max' })).orgs[0]?.ceoName).toBe('Max');
  });

  it('parses an offer from an older server without the field (no name: Ada)', () => {
    const o = SetupOffersWireSchema.parse(offer()).orgs[0];
    expect(o).toBeDefined();
    expect(o?.ceoName).toBeUndefined();
  });

  it('reads null or a bad name as no name and keeps the offer', () => {
    expect(SetupOffersWireSchema.parse(offer({ ceoName: null })).orgs[0]?.ceoName).toBeUndefined();
    const bad = SetupOffersWireSchema.parse(offer({ ceoName: 'Max\u001b[31m' })).orgs[0];
    expect(bad?.orgName).toBe('Acme');
    expect(bad?.ceoName).toBeUndefined();
    expect(SetupOffersWireSchema.parse(offer({ ceoName: 'x'.repeat(201) })).orgs[0]?.ceoName).toBeUndefined();
  });

  it('a welcome with a bad name keeps its setup offers', () => {
    const now = new Date(0).toISOString();
    const w = WelcomeSchema.parse({
      v: PROTOCOL_VERSION,
      id: 'm1',
      type: 'welcome',
      ts: now,
      workstationId: ORG,
      serverTime: now,
      limits: { maxConcurrentShifts: 1 },
      setupOffers: offer({ ceoName: '' }),
    });
    expect(w.setupOffers?.orgs).toHaveLength(1);
    expect(w.setupOffers?.orgs[0]?.orgName).toBe('Acme');
    expect(w.setupOffers?.orgs[0]?.ceoName).toBeUndefined();
  });

  it('an older reader (the schema without ceoName) strips the new field and keeps working', () => {
    const older = SetupOffersWireSchema.shape.orgs.element.omit({ ceoName: true });
    const r = older.safeParse({ orgId: ORG, orgName: 'Acme', role: 'Owner', ceoName: 'Max' });
    expect(r.success).toBe(true);
    expect(r.success && 'ceoName' in r.data).toBe(false);
  });
});

describe("the CEO's name in the involvement words", () => {
  it('withCeoName and the default live in one dependency-free module, re-exported unchanged', () => {
    expect(ceoNameModule.withCeoName).toBe(withCeoName);
    expect(ceoNameModule.DEFAULT_CEO_NAME).toBe(DEFAULT_CEO_NAME);
    expect(withCeoName('Settings > Ada', 'Max')).toBe('Settings > Max');
    expect(withCeoName('Settings > Ada', DEFAULT_CEO_NAME)).toBe('Settings > Ada');
  });

  it('setLine names the CEO when given, Ada otherwise', () => {
    expect(INVOLVEMENT_WORDS.setLine('hands_off', 'Acme', 'Max')).toBe(
      'Involvement: Hands-off (set for Acme). Change in Settings > Max.',
    );
    expect(INVOLVEMENT_WORDS.setLine('hands_off', 'Acme')).toBe(
      'Involvement: Hands-off (set for Acme). Change in Settings > Ada.',
    );
  });

  it('setLine never renames an organization whose name holds the word Ada', () => {
    expect(INVOLVEMENT_WORDS.setLine('check_ins', 'Ada Labs', 'Max')).toBe(
      'Involvement: Check-ins (set for Ada Labs). Change in Settings > Max.',
    );
  });
});
