import { existsSync, linkSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { PolicyStore } from '../src/policy/store.ts';
import {
  answerDevopsOffer,
  chooseFirst,
  DEVOPS_OFFER_FILE,
  devopsOfferOpen,
  FIRST_CHOICE_FILE,
  type FirstChoiceDeps,
  firstChoiceOpen,
} from '../src/setup/first-choice.ts';
import { involvementService } from '../src/setup/involvement-service.ts';
import { parseSetupOptions } from '../src/setup/options.ts';
import type { Prompter } from '../src/setup/prompt.ts';
import type { SafetyInputs } from '../src/setup/safety-apply.ts';
import { devopsOfferService } from '../src/setup/safety-service.ts';
import { runSetup } from '../src/setup/setup.ts';
import { machine, ORG_A } from './safety-presets-machine.ts';

beforeEach(() => {
  delete process.env.AOM_SHIFT_TOKEN;
  delete process.env.AOM_SHIFT_ID;
});

const ME = process.getuid?.() ?? 0;

/** A fresh computer with a first-choice ticket; the server says nobody answered the involvement question (or not). */
async function fresh(opts: { ask?: boolean; passkeys?: number; now?: () => number } = {}) {
  const m = machine();
  const offersFile = join(m.dataRoot, 'setup-offers.json');
  const offers = JSON.parse(readFileSync(offersFile, 'utf8'));
  if (opts.ask !== false) offers.orgs[0].involvement = { level: 'check_ins', ask: true };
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
    localPasskeys: () => opts.passkeys ?? 0,
    ticketOwner: ME,
    ...(opts.now ? { now: opts.now } : {}),
  };
  const offerPath = join(m.dataRoot, DEVOPS_OFFER_FILE);
  return { m, store, deps, inputs, offerPath, ticketPath: join(m.dataRoot, FIRST_CHOICE_FILE) };
}

describe('the ticket keeps one more answer after Balanced', () => {
  it('renames the ticket when an organization still asks; the policy is the Balanced one and row 2 is untouched', async () => {
    const f = await fresh();
    expect(chooseFirst(f.deps, { preset: 'balanced' })).toEqual({ ok: true, preset: 'balanced' });
    expect(existsSync(f.ticketPath)).toBe(false);
    expect(existsSync(f.offerPath)).toBe(true);
    expect(firstChoiceOpen(f.deps, f.store.get())).toBe(false);
    expect(devopsOfferOpen(f.deps, f.store.get())).toBe(true);
    expect(f.store.get().devopsRequests).toBe('ask');
  });

  it('removes the ticket when no organization asks, and after Strict', async () => {
    const none = await fresh({ ask: false });
    chooseFirst(none.deps, { preset: 'balanced' });
    expect(existsSync(none.offerPath)).toBe(false);
    expect(existsSync(none.ticketPath)).toBe(false);
    const strict = await fresh();
    chooseFirst(strict.deps, { preset: 'strict' });
    expect(existsSync(strict.offerPath)).toBe(false);
    expect(existsSync(strict.ticketPath)).toBe(false);
  });

  it('closes and removes the file after 7 days, with a passkey, or when it is not root-made', async () => {
    const t0 = Date.now();
    let now = t0;
    const old = await fresh({ now: () => now });
    chooseFirst(old.deps, { preset: 'balanced' });
    now = t0 + 8 * 24 * 3_600_000;
    expect(devopsOfferOpen(old.deps, old.store.get())).toBe(false);
    expect(existsSync(old.offerPath)).toBe(false);

    const pk = await fresh();
    chooseFirst(pk.deps, { preset: 'balanced' });
    expect(devopsOfferOpen({ ...pk.deps, localPasskeys: () => 1 }, pk.store.get())).toBe(false);
    expect(existsSync(pk.offerPath)).toBe(false);

    const other = await fresh();
    chooseFirst(other.deps, { preset: 'balanced' });
    expect(devopsOfferOpen({ ...other.deps, ticketOwner: ME + 1 }, other.store.get())).toBe(false);
    expect(existsSync(other.offerPath)).toBe(false);
  });

  it('closes for a symlink and for a file with a second link', async () => {
    const a = await fresh();
    chooseFirst(a.deps, { preset: 'balanced' });
    const real = join(a.m.dataRoot, 'real.json');
    writeFileSync(real, readFileSync(a.offerPath));
    const { rmSync } = await import('node:fs');
    rmSync(a.offerPath);
    symlinkSync(real, a.offerPath);
    expect(devopsOfferOpen(a.deps, a.store.get())).toBe(false);

    const b = await fresh();
    chooseFirst(b.deps, { preset: 'balanced' });
    linkSync(b.offerPath, join(b.m.dataRoot, 'second.json'));
    expect(devopsOfferOpen(b.deps, b.store.get())).toBe(false);
  });

  it('closes when the value is already auto', async () => {
    const f = await fresh();
    chooseFirst(f.deps, { preset: 'balanced' });
    f.store.update((p) => ({ ...p, devopsRequests: 'auto' }));
    expect(devopsOfferOpen(f.deps, f.store.get())).toBe(false);
    expect(existsSync(f.offerPath)).toBe(false);
  });
});

describe('answerDevopsOffer', () => {
  it('accept changes only devopsRequests, removes the file, and is single use', async () => {
    const f = await fresh();
    chooseFirst(f.deps, { preset: 'balanced' });
    const before = JSON.parse(JSON.stringify(f.store.get()));
    expect(answerDevopsOffer(f.deps, true)).toEqual({ ok: true, devopsRequests: 'auto' });
    const after = JSON.parse(JSON.stringify(f.store.get()));
    expect(after.devopsRequests).toBe('auto');
    expect({ ...after, devopsRequests: 'ask' }).toEqual({ ...before, devopsRequests: 'ask' });
    expect(existsSync(f.offerPath)).toBe(false);
    expect(answerDevopsOffer(f.deps, true)).toMatchObject({ ok: false, status: 409, reason: 'closed' });
  });

  it('decline leaves the policy file byte-identical and closes the window', async () => {
    const f = await fresh();
    chooseFirst(f.deps, { preset: 'balanced' });
    const before = readFileSync(f.m.file, 'utf8');
    expect(answerDevopsOffer(f.deps, false)).toEqual({ ok: true, devopsRequests: 'ask' });
    expect(readFileSync(f.m.file, 'utf8')).toBe(before);
    expect(existsSync(f.offerPath)).toBe(false);
  });

  it('is refused from an agent session', async () => {
    const f = await fresh();
    chooseFirst(f.deps, { preset: 'balanced' });
    process.env.AOM_SHIFT_TOKEN = 'x';
    expect(() => answerDevopsOffer(f.deps, true)).toThrow();
    expect(f.store.get().devopsRequests).toBe('ask');
  });
});

describe('the involvement app API', () => {
  async function api(opts: { ask?: boolean } = {}) {
    const f = await fresh(opts);
    const devopsOffer = devopsOfferService({
      root: f.m.dataRoot,
      store: f.store,
      inputs: () => f.inputs,
      ticketOwner: ME,
    });
    const svc = involvementService({
      pairingDirs: () => [f.m.dataRoot],
      policyDir: () => dirname(f.m.file),
      devopsOffer,
    });
    return { f, svc, devopsOffer };
  }
  const body = (extra: Record<string, unknown>) => ({ orgId: ORG_A, level: 'check_ins', ...extra });
  const recordFile = (f: { m: { dataRoot: string } }) => join(f.m.dataRoot, 'involvement-choice.json');

  it('GET reports nothing while the first safety choice is open, then offer', async () => {
    const { f, svc } = await api();
    const open = devopsOfferService({
      root: f.m.dataRoot,
      store: f.store,
      inputs: () => f.inputs,
      ticketOwner: ME,
    });
    expect(open.state()).toBeNull();
    chooseFirst(f.deps, { preset: 'balanced' });
    expect(svc.involvement()).toMatchObject({ state: 'ask', devopsOffer: 'offer' });
    expect((svc.involvement() as { rows?: unknown[] }).rows?.length).toBeLessThanOrEqual(12);
  });

  it.each(['hands_off', 'check_ins'])('%s + auto sets row 2 and relays no devopsRequests', async (level) => {
    const { f, svc } = await api();
    chooseFirst(f.deps, { preset: 'balanced' });
    const r = svc.involvementChoose(body({ level, devopsRequests: 'auto' }));
    expect(r).toMatchObject({ status: 202, body: { state: 'saving', level, devopsOffer: 'auto' } });
    expect(f.store.get().devopsRequests).toBe('auto');
    expect(readFileSync(recordFile(f), 'utf8')).not.toContain('devopsRequests');
  });

  it('refuses auto for Hands-on and for switch 7 at Ask me, writing nothing', async () => {
    const { f, svc } = await api();
    chooseFirst(f.deps, { preset: 'balanced' });
    for (const extra of [
      { level: 'hands_on', devopsRequests: 'auto' },
      { level: 'check_ins', kinds: { devops_outside: 'owner' }, devopsRequests: 'auto' },
    ]) {
      expect(svc.involvementChoose(body(extra))).toMatchObject({
        status: 400,
        body: { reason: 'devops_offer_not_for_level' },
      });
      expect(existsSync(recordFile(f))).toBe(false);
      expect(f.store.get().devopsRequests).toBe('ask');
    }
    expect(existsSync(f.offerPath)).toBe(true);
  });

  it('an absent field or ask closes the window as a decline', async () => {
    for (const extra of [{}, { devopsRequests: 'ask' }]) {
      const { f, svc } = await api();
      chooseFirst(f.deps, { preset: 'balanced' });
      const before = readFileSync(f.m.file, 'utf8');
      const r = svc.involvementChoose(body(extra));
      expect(r.status).toBe(202);
      expect(readFileSync(f.m.file, 'utf8')).toBe(before);
      expect(existsSync(f.offerPath)).toBe(false);
    }
  });

  it('a question nobody asks is a 409 and writes nothing, even with auto', async () => {
    const { f, svc } = await api({ ask: false });
    chooseFirst(f.deps, { preset: 'balanced' });
    const r = svc.involvementChoose(body({ devopsRequests: 'auto' }));
    expect(r).toMatchObject({ status: 409, body: { reason: 'closed' } });
    expect(f.store.get().devopsRequests).toBe('ask');
  });

  it('an accept after the window ended answers closed and still saves the involvement answer', async () => {
    const { f, svc } = await api();
    chooseFirst(f.deps, { preset: 'balanced' });
    answerDevopsOffer(f.deps, false);
    const r = svc.involvementChoose(body({ devopsRequests: 'auto' }));
    expect(r).toMatchObject({ status: 202, body: { devopsOffer: 'closed' } });
    expect(f.store.get().devopsRequests).toBe('ask');
    expect(existsSync(recordFile(f))).toBe(true);
  });

  it('Strict reports the strict note and offers nothing to answer', async () => {
    const { f, svc } = await api();
    chooseFirst(f.deps, { preset: 'strict' });
    expect(svc.involvement()).toMatchObject({ state: 'ask', devopsOffer: 'strict' });
    expect((svc.involvement() as { rows?: unknown }).rows).toBeUndefined();
  });
});

describe('setup --guided on the terminal', () => {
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
  async function guided(level: string, safety: '1' | '2', choose?: string) {
    const m = machine();
    const offersFile = join(m.dataRoot, 'setup-offers.json');
    const offers = JSON.parse(readFileSync(offersFile, 'utf8'));
    offers.orgs[0].involvement = { level: 'check_ins', ask: true };
    writeFileSync(offersFile, JSON.stringify(offers));
    const { p, asked, chosen } = answering(safety, level);
    if (choose) chosen.push(choose);
    const lines: string[] = [];
    await runSetup({ ...m.deps(p), out: (l) => lines.push(l) }, parseSetupOptions({ guided: true }, {}));
    const policy = JSON.parse(readFileSync(m.file, 'utf8')) as { devopsRequests?: string };
    return { asked, lines: lines.join('\n'), devopsRequests: policy.devopsRequests };
  }

  it.each(['1', '2'])('Balanced + level %s: Enter starts without asking', async (level) => {
    const r = await guided(level, '1');
    expect(r.asked.some((q) => q.includes('Start without asking'))).toBe(true);
    expect(r.lines).toContain('starts what the website asks without asking you');
    expect(r.devopsRequests).toBe('auto');
  });

  it('answer 2 keeps Ask me first', async () => {
    const r = await guided('2', '1', '2');
    expect(r.devopsRequests).toBe('ask');
  });

  it('Hands-on asks nothing about row 2', async () => {
    const r = await guided('3', '1');
    expect(r.asked.some((q) => q.includes('Start without asking'))).toBe(false);
    expect(r.devopsRequests).toBe('ask');
  });

  it('Strict prints the note and asks nothing', async () => {
    const r = await guided('2', '2');
    expect(r.asked.some((q) => q.includes('Start without asking'))).toBe(false);
    expect(r.lines).toContain('This computer is set to Strict');
    expect(r.devopsRequests).not.toBe('auto');
  });
});
