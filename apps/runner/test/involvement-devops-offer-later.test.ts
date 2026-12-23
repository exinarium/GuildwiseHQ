import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { PolicyStore } from '../src/policy/store.ts';
import {
  chooseFirst,
  DEVOPS_OFFER_FILE,
  devopsOfferOpen,
  FIRST_CHOICE_FILE,
  type FirstChoiceDeps,
  laterDevopsOffer,
} from '../src/setup/first-choice.ts';
import { involvementService } from '../src/setup/involvement-service.ts';
import type { SetupOffer } from '../src/setup/offers.ts';
import { parseSetupOptions } from '../src/setup/options.ts';
import type { Prompter } from '../src/setup/prompt.ts';
import type { SafetyInputs } from '../src/setup/safety-apply.ts';
import { devopsOfferService } from '../src/setup/safety-service.ts';
import { runSetup } from '../src/setup/setup.ts';
import { machine, ORG_A, ORG_B } from './safety-presets-machine.ts';

/**
 * "Start without asking" for DevOps (row 2) on a later computer: one that joins organizations that already chose
 * their involvement level. The server only reports the level and switch 7; the answer is written on this computer.
 */

beforeEach(() => {
  delete process.env.AOM_SHIFT_TOKEN;
  delete process.env.AOM_SHIFT_ID;
});

const ME = process.getuid?.() ?? 0;

type Inv = { level: string; ask: boolean; devopsOutside?: string } | undefined;
const HANDS_OFF: Inv = { level: 'hands_off', ask: false, devopsOutside: 'ada' };
const CHECK_INS: Inv = { level: 'check_ins', ask: false, devopsOutside: 'ada' };

const offer = (orgId: string, involvement?: Inv): SetupOffer =>
  ({
    orgId,
    orgName: orgId === ORG_A ? 'Acme' : 'Beta',
    role: 'Admin',
    ...(involvement ? { involvement } : {}),
  }) as SetupOffer;

/** A later computer with a first-choice ticket; the server reports each organization's stored level. */
/** `null` for the second organization: the server reports no level for it (a Member). */
async function later(a: Inv, other: Inv | null | 'same' = 'same') {
  const b = other === 'same' ? a : (other ?? undefined);
  const m = machine();
  const offersFile = join(m.dataRoot, 'setup-offers.json');
  const offers = JSON.parse(readFileSync(offersFile, 'utf8'));
  if (a) offers.orgs[0].involvement = a;
  if (b) offers.orgs[1].involvement = b;
  writeFileSync(offersFile, JSON.stringify(offers));
  await runSetup(m.deps(null), parseSetupOptions({ yes: true }, {}));
  writeFileSync(
    join(m.dataRoot, FIRST_CHOICE_FILE),
    JSON.stringify({ version: 1, createdAt: new Date().toISOString() }),
    { mode: 0o644 },
  );
  const store = new PolicyStore(dirname(m.file));
  const inputs: SafetyInputs = {
    pairingDirs: [m.dataRoot],
    home: m.home,
    runnerRoot: m.dataRoot,
    policyFile: m.file,
    platform: 'linux',
  };
  const deps: FirstChoiceDeps = {
    root: m.dataRoot,
    store,
    inputs: () => inputs,
    localPasskeys: () => 0,
    ticketOwner: ME,
  };
  const devopsOffer = devopsOfferService({ root: m.dataRoot, store, inputs: () => inputs, ticketOwner: ME });
  const logs: string[] = [];
  const svc = involvementService({
    pairingDirs: () => [m.dataRoot],
    policyDir: () => dirname(m.file),
    devopsOffer,
    log: (l) => logs.push(l),
  });
  return {
    m,
    store,
    deps,
    svc,
    logs,
    offerPath: join(m.dataRoot, DEVOPS_OFFER_FILE),
    ticketPath: join(m.dataRoot, FIRST_CHOICE_FILE),
    recordPath: join(m.dataRoot, 'involvement-choice.json'),
  };
}

describe('laterDevopsOffer', () => {
  it.each([
    ['hands_off', HANDS_OFF],
    ['check_ins', CHECK_INS],
  ])('%s with switch 7 at Ada decides on every organization offers it', (level, inv) => {
    expect(laterDevopsOffer([offer(ORG_A, inv), offer(ORG_B, inv)])).toEqual({
      orgId: ORG_A,
      orgName: 'Acme',
      level,
    });
  });

  it('is closed for Hands-on, switch 7 at Ask me, or a missing switch 7', () => {
    for (const inv of [
      { level: 'hands_on', ask: false, devopsOutside: 'ada' },
      { level: 'hands_on', ask: false, devopsOutside: 'owner' },
      { level: 'check_ins', ask: false, devopsOutside: 'owner' },
      { level: 'hands_off', ask: false, devopsOutside: 'owner' },
      { level: 'hands_off', ask: false },
    ] as Inv[])
      expect(laterDevopsOffer([offer(ORG_A, inv)]), JSON.stringify(inv)).toBeNull();
  });

  it('is closed when any organization does not allow it or reports no level (a Member)', () => {
    expect(
      laterDevopsOffer([
        offer(ORG_A, HANDS_OFF),
        offer(ORG_B, { level: 'hands_on', ask: false, devopsOutside: 'owner' }),
      ]),
    ).toBeNull();
    expect(laterDevopsOffer([offer(ORG_A, HANDS_OFF), offer(ORG_B)])).toBeNull();
    expect(laterDevopsOffer([offer(ORG_A)])).toBeNull();
    expect(laterDevopsOffer([])).toBeNull();
  });

  it('is closed while an organization still asks the question (the first computer path)', () => {
    expect(
      laterDevopsOffer([
        offer(ORG_A, { level: 'check_ins', ask: true, devopsOutside: 'ada' }),
        offer(ORG_B, HANDS_OFF),
      ]),
    ).toBeNull();
  });
});

describe('the ticket on a later computer', () => {
  it.each([
    ['Hands-off', HANDS_OFF],
    ['Check-ins', CHECK_INS],
  ])('%s: Balanced keeps the ticket as the row-2 offer; row 2 is untouched', async (_n, inv) => {
    const f = await later(inv);
    expect(chooseFirst(f.deps, { preset: 'balanced' })).toEqual({ ok: true, preset: 'balanced' });
    expect(existsSync(f.ticketPath)).toBe(false);
    expect(existsSync(f.offerPath)).toBe(true);
    expect(devopsOfferOpen(f.deps, f.store.get())).toBe(true);
    expect(f.store.get().devopsRequests).toBe('ask');
  });

  it('other levels, a Member organization, and Strict remove both files', async () => {
    for (const [a, b] of [
      [{ level: 'hands_on', ask: false, devopsOutside: 'owner' }, null],
      [{ level: 'check_ins', ask: false, devopsOutside: 'owner' }, null],
      [HANDS_OFF, null],
    ] as [Inv, null][]) {
      const f = await later(a, b);
      chooseFirst(f.deps, { preset: 'balanced' });
      expect(existsSync(f.offerPath)).toBe(false);
      expect(existsSync(f.ticketPath)).toBe(false);
    }
    const strict = await later(HANDS_OFF);
    chooseFirst(strict.deps, { preset: 'strict' });
    expect(existsSync(strict.offerPath)).toBe(false);
    expect(existsSync(strict.ticketPath)).toBe(false);
  });
});

describe('the involvement app API on a later computer', () => {
  it('GET reports the offer with its rows in the set state only while the window is open', async () => {
    const f = await later(CHECK_INS);
    expect(f.svc.involvement()).toEqual({ state: 'set', orgId: ORG_A, orgName: 'Acme', level: 'check_ins' });
    chooseFirst(f.deps, { preset: 'balanced' });
    const v = f.svc.involvement() as { devopsOffer?: string; rows?: unknown[] };
    expect(v).toMatchObject({ state: 'set', level: 'check_ins', devopsOffer: 'offer' });
    expect(v.rows?.length).toBeGreaterThan(0);
    expect(v.rows?.length).toBeLessThanOrEqual(12);
  });

  it('GET never reports the strict note in the set state', async () => {
    const f = await later(HANDS_OFF);
    chooseFirst(f.deps, { preset: 'strict' });
    expect(f.svc.involvement()).toEqual({ state: 'set', orgId: ORG_A, orgName: 'Acme', level: 'hands_off' });
  });

  it('GET reports nothing for a level that does not allow it', async () => {
    const f = await later({ level: 'hands_on', ask: false, devopsOutside: 'owner' });
    chooseFirst(f.deps, { preset: 'balanced' });
    expect(f.svc.involvement()).not.toHaveProperty('devopsOffer');
  });

  it.each([
    ['Hands-off', HANDS_OFF],
    ['Check-ins', CHECK_INS],
  ])('%s: auto changes only row 2, closes the window, relays nothing, and is single use', async (_n, inv) => {
    const f = await later(inv);
    chooseFirst(f.deps, { preset: 'balanced' });
    const before = JSON.parse(JSON.stringify(f.store.get()));
    expect(f.svc.devopsOfferChoose({ devopsRequests: 'auto' })).toEqual({
      status: 200,
      body: { devopsOffer: 'auto' },
    });
    const after = JSON.parse(JSON.stringify(f.store.get()));
    expect({ ...after, devopsRequests: 'ask' }).toEqual({ ...before, devopsRequests: 'ask' });
    expect(after.devopsRequests).toBe('auto');
    expect(existsSync(f.offerPath)).toBe(false);
    expect(existsSync(f.recordPath)).toBe(false);
    expect(f.logs.some((l) => l.includes('involvement.devops_offer') && l.includes('"later":true'))).toBe(
      true,
    );
    expect(f.svc.devopsOfferChoose({ devopsRequests: 'auto' })).toEqual({
      status: 200,
      body: { devopsOffer: 'closed' },
    });
    expect(f.svc.involvement()).not.toHaveProperty('devopsOffer');
  });

  it('ask leaves the policy byte-identical and closes the window', async () => {
    const f = await later(HANDS_OFF);
    chooseFirst(f.deps, { preset: 'balanced' });
    const before = readFileSync(f.m.file, 'utf8');
    expect(f.svc.devopsOfferChoose({ devopsRequests: 'ask' })).toEqual({
      status: 200,
      body: { devopsOffer: 'ask' },
    });
    expect(readFileSync(f.m.file, 'utf8')).toBe(before);
    expect(existsSync(f.offerPath)).toBe(false);
    expect(existsSync(f.recordPath)).toBe(false);
  });

  it('auto when the organizations no longer allow it is a 400 and writes nothing', async () => {
    const f = await later(HANDS_OFF);
    chooseFirst(f.deps, { preset: 'balanced' });
    // the next welcome reports switch 7 at Ask me
    const offersFile = join(f.m.dataRoot, 'setup-offers.json');
    const offers = JSON.parse(readFileSync(offersFile, 'utf8'));
    offers.orgs[1].involvement = { level: 'hands_off', ask: false, devopsOutside: 'owner' };
    writeFileSync(offersFile, JSON.stringify(offers));
    const before = readFileSync(f.m.file, 'utf8');
    expect(f.svc.devopsOfferChoose({ devopsRequests: 'auto' })).toEqual({
      status: 400,
      body: { reason: 'devops_offer_not_for_level' },
    });
    expect(readFileSync(f.m.file, 'utf8')).toBe(before);
    expect(existsSync(f.recordPath)).toBe(false);
    // a decline still closes the window
    expect(f.svc.devopsOfferChoose({ devopsRequests: 'ask' }).status).toBe(200);
    expect(existsSync(f.offerPath)).toBe(false);
  });

  it('while an organization still asks the question the route is closed (409); the first computer uses involvement/choose', async () => {
    const f = await later({ level: 'check_ins', ask: true, devopsOutside: 'ada' }, null);
    chooseFirst(f.deps, { preset: 'balanced' });
    expect(f.svc.devopsOfferChoose({ devopsRequests: 'auto' })).toEqual({
      status: 409,
      body: { reason: 'closed' },
    });
    expect(f.store.get().devopsRequests).toBe('ask');
    expect(existsSync(f.offerPath)).toBe(true);
  });

  it('a window closed by a passkey answers closed and writes nothing', async () => {
    const f = await later(HANDS_OFF);
    chooseFirst(f.deps, { preset: 'balanced' });
    const svc = involvementService({
      pairingDirs: () => [f.m.dataRoot],
      policyDir: () => dirname(f.m.file),
      devopsOffer: {
        state: () => (devopsOfferOpen({ ...f.deps, localPasskeys: () => 1 }, f.store.get()) ? 'offer' : null),
        rows: () => [],
        answer: () => ({ ok: false, status: 409, reason: 'closed' }),
      },
    });
    expect(svc.devopsOfferChoose({ devopsRequests: 'auto' })).toEqual({
      status: 200,
      body: { devopsOffer: 'closed' },
    });
    expect(f.store.get().devopsRequests).toBe('ask');
  });

  it('refuses a body with anything else in it', async () => {
    const f = await later(HANDS_OFF);
    chooseFirst(f.deps, { preset: 'balanced' });
    for (const b of [{}, { devopsRequests: 'yes' }, { devopsRequests: 'auto', orgId: ORG_A }, null])
      expect(f.svc.devopsOfferChoose(b)).toEqual({ status: 400, body: { reason: 'bad_request' } });
    expect(f.store.get().devopsRequests).toBe('ask');
  });
});

describe('setup --guided on the terminal of a later computer', () => {
  function answering(...answers: string[]) {
    const asked: string[] = [];
    const chosen: string[] = [];
    const p: Prompter = {
      async confirm(_q, def) {
        return def;
      },
      async choose(q, _c, def) {
        asked.push(q);
        return (chosen.shift() ?? def) as typeof def;
      },
      async text(_q, def = '') {
        return answers.shift() ?? def;
      },
      async secret() {
        return '';
      },
    };
    return { p, asked, chosen };
  }
  async function guided(a: Inv, b: Inv, safety: '1' | '2', choose?: string, firstRun?: 'yes-first') {
    const m = machine();
    const offersFile = join(m.dataRoot, 'setup-offers.json');
    const offers = JSON.parse(readFileSync(offersFile, 'utf8'));
    if (a) offers.orgs[0].involvement = a;
    if (b) offers.orgs[1].involvement = b;
    writeFileSync(offersFile, JSON.stringify(offers));
    if (firstRun) await runSetup(m.deps(null), parseSetupOptions({ yes: true }, {}));
    const { p, asked, chosen } = answering(safety);
    if (choose) chosen.push(choose);
    const lines: string[] = [];
    await runSetup({ ...m.deps(p), out: (l) => lines.push(l) }, parseSetupOptions({ guided: true }, {}));
    const policy = JSON.parse(readFileSync(m.file, 'utf8')) as { devopsRequests?: string };
    const offered = asked.some((q) => q.includes('Start without asking'));
    return { offered, lines: lines.join('\n'), devopsRequests: policy.devopsRequests };
  }

  it.each([
    ['Hands-off', HANDS_OFF, 'Hands-off'],
    ['Check-ins', CHECK_INS, 'Check-ins'],
  ])('%s + Balanced: the same question, Enter starts without asking', async (_n, inv, title) => {
    const r = await guided(inv, inv, '1');
    expect(r.offered).toBe(true);
    expect(r.lines).toContain('starts what the website asks without asking you');
    expect(r.lines).toContain(title);
    expect(r.devopsRequests).toBe('auto');
  });

  it('answer 2 keeps Ask me first', async () => {
    const r = await guided(HANDS_OFF, HANDS_OFF, '1', '2');
    expect(r.offered).toBe(true);
    expect(r.devopsRequests).toBe('ask');
  });

  it('other levels, a Member organization, and Strict ask nothing', async () => {
    for (const [a, b, s] of [
      [{ level: 'hands_on', ask: false, devopsOutside: 'owner' }, undefined, '1'],
      [{ level: 'check_ins', ask: false, devopsOutside: 'owner' }, undefined, '1'],
      [HANDS_OFF, undefined, '1'],
      [HANDS_OFF, HANDS_OFF, '2'],
    ] as [Inv, Inv, '1' | '2'][]) {
      const r = await guided(a, b, s);
      expect(r.offered, JSON.stringify([a, b, s])).toBe(false);
      expect(r.devopsRequests).not.toBe('auto');
      expect(r.lines).not.toContain('This computer is set to Strict');
    }
  });
});
