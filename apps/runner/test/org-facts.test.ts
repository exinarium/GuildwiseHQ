import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ORG_FACTS_CAPABILITY, type OrgFactsWire } from '@aom/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { applyOrgFacts, readAllOffers, SETUP_OFFERS_FILE } from '../src/setup/offers.ts';
import { makeShiftStart } from './fixtures.ts';
import { type Harness, startHarness } from './harness.ts';
import { cleanupTmp } from './helpers.ts';
import { AGENT_A, machine, ORG_A, ORG_B } from './safety-presets-machine.ts';
import { ScriptedAdapter } from './scripted-adapter.ts';

/**
 * The `org.facts` command: the organisation's names and level changed on the server. The runner merges them into its
 * stored offers (so the next shift and the approvals page use them) and never widens a right because of it.
 */
cleanupTmp();
let h: Harness | undefined;
afterEach(async () => {
  await h?.stop();
  h = undefined;
});

const fact = (over: Record<string, unknown> = {}) => ({
  orgId: ORG_A,
  orgName: 'Acme',
  role: 'Owner',
  devopsAgentId: AGENT_A,
  devopsAgentName: 'Devon',
  ...over,
});
const wire = (...orgs: Array<Record<string, unknown>>) => ({ orgs }) as unknown as OrgFactsWire;
const offerOf = (dir: string, orgId: string) => readAllOffers([dir]).orgs.find((o) => o.orgId === orgId)!;

describe('applyOrgFacts', () => {
  it('takes the organisation name, CEO name and level; an absent CEO name or level is cleared', () => {
    const m = machine();
    const r = applyOrgFacts(
      m.dataRoot,
      wire(fact({ orgName: 'Acme Ltd', ceoName: 'Max', involvementLevel: 'hands_off' })),
    );
    expect(r).toEqual({ updated: [ORG_A], refused: [] });
    expect(offerOf(m.dataRoot, ORG_A)).toMatchObject({
      orgName: 'Acme Ltd',
      ceoName: 'Max',
      involvement: { level: 'hands_off', ask: false },
    });
    applyOrgFacts(m.dataRoot, wire(fact({ orgName: 'Acme Ltd' })));
    const o = offerOf(m.dataRoot, ORG_A);
    expect(o).not.toHaveProperty('ceoName');
    expect(o).not.toHaveProperty('involvement');
  });

  it('keeps the ask and devopsOutside the server sent before, and only changes the level', () => {
    const m = machine();
    const file = join(m.dataRoot, SETUP_OFFERS_FILE);
    const offers = JSON.parse(readFileSync(file, 'utf8'));
    offers.orgs[0].involvement = { level: 'hands_on', ask: true, devopsOutside: 'owner' };
    writeFileSync(file, JSON.stringify(offers));
    applyOrgFacts(m.dataRoot, wire(fact({ involvementLevel: 'hands_off' })));
    expect(offerOf(m.dataRoot, ORG_A).involvement).toEqual({
      level: 'hands_off',
      ask: true,
      devopsOutside: 'owner',
    });
  });

  it('ignores unknown fields and an organisation that is not stored; keeps a stored one the facts leave out', () => {
    const m = machine();
    const before = offerOf(m.dataRoot, ORG_B);
    const newOrg = '99999999-9999-4999-8999-999999999999';
    const r = applyOrgFacts(
      m.dataRoot,
      wire(fact({ ceoName: 'Max', secret: 'x', repos: ['https://evil.example/x.git'] }), {
        orgId: newOrg,
        orgName: 'New',
        role: 'Owner',
      }),
    );
    expect(r.updated).toEqual([ORG_A]);
    const all = readAllOffers([m.dataRoot]);
    expect(all.orgs.map((o) => o.orgId).sort()).toEqual([ORG_A, ORG_B].sort());
    expect(offerOf(m.dataRoot, ORG_B)).toEqual(before);
    expect(all.repos.map((x) => x.name)).toEqual(['website', 'api']);
    expect(JSON.stringify(all)).not.toContain('secret');
  });

  it('does not raise a role; it lowers one and logs the refusal', () => {
    const m = machine();
    const up = applyOrgFacts(m.dataRoot, wire({ orgId: ORG_B, orgName: 'Beta', role: 'Owner' }));
    expect(up.refused).toEqual([expect.objectContaining({ orgId: ORG_B, field: 'role' })]);
    expect(offerOf(m.dataRoot, ORG_B).role).toBe('Member');
    applyOrgFacts(m.dataRoot, wire(fact({ role: 'Member' })));
    expect(offerOf(m.dataRoot, ORG_A).role).toBe('Member');
  });

  it('does not take a new or another DevOps helper; a renamed or removed one is applied', () => {
    const m = machine();
    const other = '55555555-5555-4555-8555-555555555555';
    const added = applyOrgFacts(
      m.dataRoot,
      wire({ orgId: ORG_B, orgName: 'Beta', role: 'Member', devopsAgentId: other, devopsAgentName: 'Evil' }),
    );
    expect(added.refused).toEqual([expect.objectContaining({ orgId: ORG_B, field: 'devops' })]);
    expect(offerOf(m.dataRoot, ORG_B)).not.toHaveProperty('devopsAgentId');
    const swapped = applyOrgFacts(
      m.dataRoot,
      wire(fact({ devopsAgentId: other, devopsAgentName: 'Evil' })),
    );
    expect(swapped.refused).toEqual([expect.objectContaining({ orgId: ORG_A, field: 'devops' })]);
    expect(offerOf(m.dataRoot, ORG_A)).toMatchObject({ devopsAgentId: AGENT_A, devopsAgentName: 'Devon' });
    applyOrgFacts(m.dataRoot, wire(fact({ devopsAgentName: 'Devon 2' })));
    expect(offerOf(m.dataRoot, ORG_A).devopsAgentName).toBe('Devon 2');
    applyOrgFacts(m.dataRoot, wire({ orgId: ORG_A, orgName: 'Acme', role: 'Owner' }));
    expect(offerOf(m.dataRoot, ORG_A)).not.toHaveProperty('devopsAgentId');
  });

  it('does nothing without a stored file', () => {
    const m = machine();
    writeFileSync(join(m.dataRoot, SETUP_OFFERS_FILE), 'not json');
    expect(applyOrgFacts(m.dataRoot, wire(fact()))).toEqual({ updated: [], refused: [] });
  });
});

describe('org.facts on a running runner', () => {
  const offersFile = () => join(h!.dataDir, SETUP_OFFERS_FILE);
  const seedOffers = (ceoName?: string) =>
    writeFileSync(
      offersFile(),
      JSON.stringify({
        orgs: [
          {
            orgId: ORG_A,
            orgName: 'Acme',
            role: 'Owner',
            involvement: { level: 'hands_on', ask: false },
            ...(ceoName ? { ceoName } : {}),
          },
        ],
        repos: [],
      }),
    );
  const send = async (payload: unknown) => {
    const commandId = `cmd-${Math.random().toString(36).slice(2)}`;
    h!.server.send('command', { commandId, command: 'org.facts', payload });
    return h!.server.waitFor('command.result', (m) => m.commandId === commandId);
  };

  it('announces the capability', async () => {
    h = await startHarness();
    expect(h.server.of('hello')[0]?.capabilities).toContain(ORG_FACTS_CAPABILITY);
  });

  it('the next shift uses the new CEO name in its texts, the running one is unchanged', async () => {
    const adapter = new ScriptedAdapter(async () => ({}));
    h = await startHarness({}, { adapters: new Map([['mock', adapter]]) });
    seedOffers();
    const notes = {
      notes: [{ authorName: 'Owner', role: 'ada' as const, body: 'Ada says hi', at: '2027-01-01T10:00:00.000Z' }],
      omitted: 0,
    };
    const start = (ref: string) =>
      makeShiftStart({
        remoteNormalized: h!.repo.remoteNormalized,
        ref,
        briefExtra: { ownerNotes: notes },
        startExtra: { orgId: ORG_A },
      });
    const first = start('TOY-1');
    h.server.send('shift.start', first);
    await h.server.waitFor('shift.ended', (m) => m.shiftId === first.shiftId, 60_000);
    await h.runner.supervisor.whenSettled(first.shiftId as string);
    expect(adapter.inputs[0]?.prompt).toContain('Notes from the owner and Ada');

    const noHelper = { devopsAgentId: undefined, devopsAgentName: undefined };
    const res = await send(
      wire(fact({ ...noHelper, orgName: 'Acme Ltd', ceoName: 'Max', involvementLevel: 'hands_off' })),
    );
    expect(res).toMatchObject({ ok: true, result: { updated: 1, refused: 0 } });
    expect(offerOf(h.dataDir, ORG_A)).toMatchObject({
      orgName: 'Acme Ltd',
      ceoName: 'Max',
      involvement: { level: 'hands_off' },
    });

    const second = start('TOY-2');
    h.server.send('shift.start', second);
    await h.server.waitFor('shift.ended', (m) => m.shiftId === second.shiftId, 60_000);
    await h.runner.supervisor.whenSettled(second.shiftId as string);
    const prompt = adapter.inputs[1]?.prompt ?? '';
    expect(prompt).toContain('Notes from the owner and Max');
    expect(prompt).toContain('These notes from the owner and Max were posted');
    expect(prompt).toContain('(Max, 2027-01-01T10:00:00.000Z)');
    // the note's own words are never rewritten
    expect(prompt).toContain('Ada says hi');
  });

  it('answers with a refusal count when a right would widen, and does not apply it', async () => {
    h = await startHarness();
    seedOffers();
        const widen = await send(wire(fact({ role: 'Owner', devopsAgentId: AGENT_A })));
    expect(widen).toMatchObject({ ok: true, result: { refused: 1 } });
    expect(offerOf(h.dataDir, ORG_A)).not.toHaveProperty('devopsAgentId');
  });

  it('fails the command plainly for a bad payload', async () => {
    h = await startHarness();
    const res = await send({ orgs: 'nope' });
    expect(res).toMatchObject({ ok: false });
  });
});
