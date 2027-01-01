import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import type { AppChecks, AppStatus } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Controller, type ControllerDeps, type ServerCaDriver } from '../src/core/controller.ts';
import type { Command, Elevated } from '../src/core/elevate.ts';
import { installCommand } from '../src/core/installer.ts';
import { prepareInstall } from '../src/core/prepare-install.ts';
import { caStore, readCaFile } from '../src/core/server-ca.ts';
import { probeServer, serverFetch } from '../src/core/server-fetch.ts';
import type { ServiceState } from '../src/core/service.ts';
import { caWords } from '../src/core/words.ts';
import { hasOpenssl, listen, makePki, type TestPki, type TestServer } from './helpers/private-ca.ts';

const CHECKS: AppChecks = { report: { version: 1, checks: [] }, fixes: {} };
const STATUS: AppStatus = {
  version: '1.12.0',
  instance: null,
  runnerUser: 'guildwise-runner',
  paired: false,
  computerName: 'desk',
  organizations: [],
};

describe.skipIf(!hasOpenssl)('choosing a certificate authority for one server', () => {
  let pki: TestPki;
  let a: TestServer;
  let b: TestServer;
  beforeAll(async () => {
    pki = makePki();
    a = await listen(pki.serverA);
    b = await listen(pki.serverB);
  });
  afterAll(async () => {
    await Promise.all([a.close(), b.close()]);
  });

  function world(o: { file?: () => Buffer | 'too-large' | null; now?: () => number } = {}) {
    const store = caStore(join(mkdtempSync(join(tmpdir(), 'guildwise-ca-')), 'server-ca'));
    let file = o.file ?? (() => Buffer.from(pki.caA));
    let service: ServiceState['state'] = 'not-installed';
    const sfetch = serverFetch({
      caFor: (origin) => store.get(origin),
      now: () => new Date(o.now?.() ?? Date.now()),
      fetch: (url, init) => fetch(url, init),
    });
    const serverCa: ServerCaDriver = {
      pick: async () => {
        const f = file();
        return f === null ? null : f === 'too-large' ? 'too-large' : { bytes: f };
      },
      probe: (origin, pem) => probeServer(origin, pem ?? store.get(origin)?.pem),
      list: () => store.list(),
      save: (origin, ca) => store.save(origin, ca),
      remove: (origin) => store.remove(origin),
    };
    const elevate = vi.fn(async (_c: Command, _p: string): Promise<Elevated> => {
      service = 'running';
      return { ok: true, stdout: '' };
    });
    const api = {
      status: vi.fn(async () => STATUS),
      checks: vi.fn(async () => CHECKS),
      fix: vi.fn(),
      pair: vi.fn(),
    };
    const deps: ControllerDeps = {
      os: 'linux',
      adminTool: '/usr/local/lib/guildwise/guildwise-admin',
      elevate,
      readService: async () => ({ state: service }) as ServiceState,
      api: () => (service === 'not-installed' ? null : (api as never)),
      prepareInstall: prepareInstall({
        os: 'linux',
        fetch: sfetch,
        caFileFor: (origin) => store.get(origin)?.file ?? null,
        tmpdir,
        user: () => userInfo().username,
        random: (n) => new Uint8Array(n),
      }),
      readProgress: async () => '',
      serverCa,
      ...(o.now ? { now: o.now } : {}),
    };
    return { c: new Controller(deps), store, elevate, setFile: (f: typeof file) => (file = f) };
  }

  it('refuses without a saved file, names the server, and offers only choose and cancel', async () => {
    const w = world();
    await w.c.install(a.origin);
    const s = w.c.get();
    expect(s.serverCa).toMatchObject({ state: 'untrusted', host: new URL(a.origin).host });
    expect(caWords.untrusted(new URL(a.origin).host)).toContain(`127.0.0.1:${new URL(a.origin).port}`);
    expect(s.phase).not.toBe('installing');
    expect(w.elevate).not.toHaveBeenCalled();
    // no way to skip: no such action on the controller, none in the state
    const methods = Object.getOwnPropertyNames(Object.getPrototypeOf(w.c));
    expect(methods.filter((m) => /skip|ignore|insecure|anyway|unsafe/i.test(m))).toEqual([]);
    expect(JSON.stringify(s)).not.toMatch(/skip|insecure|anyway/i);
  });

  it('shows subject, end date and fingerprint, saves nothing before yes, and cancel leaves it untrusted', async () => {
    const w = world();
    await w.c.install(a.origin);
    await w.c.chooseServerCa();
    const view = w.c.get().serverCa;
    expect(view).toMatchObject({
      state: 'confirm',
      subject: 'Acme Internal Root CA (Acme Ltd)',
      fingerprint256: expect.stringMatching(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/),
    });
    expect(w.store.list()).toEqual([]);
    expect(JSON.stringify(w.c.get())).not.toContain('BEGIN CERTIFICATE');
    w.c.cancelServerCa();
    expect(w.c.get().serverCa).toBeNull();
    expect(w.store.list()).toEqual([]);
    await w.c.install(a.origin);
    expect(w.c.get().serverCa?.state).toBe('untrusted');
  });

  it('after yes: saves, lists it, and the install command carries --ca-file; nothing global changes', async () => {
    const env = process.env.NODE_EXTRA_CA_CERTS;
    const w = world();
    await w.c.install(a.origin);
    await w.c.chooseServerCa();
    await w.c.confirmServerCa();
    const saved = w.store.get(a.origin);
    expect(saved).not.toBeNull();
    expect(w.c.get().savedCas).toEqual([
      expect.objectContaining({ origin: a.origin, subject: 'Acme Internal Root CA (Acme Ltd)' }),
    ]);
    expect(w.c.get().serverCa).toBeNull();
    expect(w.elevate).toHaveBeenCalledTimes(1);
    const cmd = w.elevate.mock.calls[0]?.[0] as Command;
    expect(cmd.args).toEqual(expect.arrayContaining(['--server', a.origin, '--ca-file', saved?.file]));
    expect(readFileSync(saved?.file as string, 'utf8')).toBe(saved?.pem);
    expect(process.env.NODE_EXTRA_CA_CERTS).toBe(env);
  });

  it('a second server is still refused after the first was saved', async () => {
    const w = world();
    await w.c.install(a.origin);
    await w.c.chooseServerCa();
    await w.c.confirmServerCa();
    await w.c.install(b.origin);
    expect(w.c.get().serverCa).toMatchObject({ state: 'untrusted', server: b.origin });
  });

  it('a chosen authority that does not fit the server is refused and nothing is saved', async () => {
    const w = world({ file: () => Buffer.from(pki.caB) });
    await w.c.install(a.origin);
    await w.c.chooseServerCa();
    await w.c.confirmServerCa();
    expect(w.c.get().serverCa).toMatchObject({ state: 'refused', reason: 'no-match' });
    expect(w.store.list()).toEqual([]);
    expect(w.elevate).not.toHaveBeenCalled();
  });

  it('removing the saved choice makes the server untrusted again', async () => {
    const w = world();
    await w.c.install(a.origin);
    await w.c.chooseServerCa();
    await w.c.confirmServerCa();
    const dir = join(w.store.list()[0]?.file as string, '..');
    w.c.removeServerCa(a.origin);
    expect(w.c.get().savedCas).toEqual([]);
    expect(readdirSync(dir).filter((f) => f.endsWith('.pem'))).toEqual([]);
    await w.c.install(a.origin);
    expect(w.c.get().serverCa?.state).toBe('untrusted');
  });

  it('says so when the saved authority expired, and offers the same choice again', async () => {
    const t = { now: Date.now() };
    const w = world({ now: () => t.now });
    await w.c.install(a.origin);
    await w.c.chooseServerCa();
    await w.c.confirmServerCa();
    t.now += 400 * 24 * 3600_000;
    w.c.cancelServerCa();
    // the service is now "running" after the first install, so start again as not installed
    await w.c.install(a.origin);
    const v = w.c.get().serverCa;
    expect(v).toMatchObject({ state: 'expired' });
    expect(v?.state === 'expired' && v.expiredOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    w.setFile(() => Buffer.from(pki.caA));
    await w.c.chooseServerCa();
    // an expired file is refused with its date
    expect(w.c.get().serverCa).toMatchObject({ state: 'refused', reason: 'expired' });
  });

  it('says the certificate changed when the server no longer fits the saved authority', async () => {
    const w = world();
    const r = readCaFile(Buffer.from(pki.caA), new Date());
    if (!r.ok) throw new Error('fixture');
    // authority A saved for a server that is signed by B
    w.store.save(b.origin, r.ca);
    await w.c.install(b.origin);
    expect(w.c.get().serverCa).toMatchObject({ state: 'changed', server: b.origin });
    expect(w.elevate).not.toHaveBeenCalled();
    // the same choice again
    w.setFile(() => Buffer.from(pki.caB));
    await w.c.chooseServerCa();
    expect(w.c.get().serverCa?.state).toBe('confirm');
  });

  it.each([
    ['a text file', () => Buffer.from('hello'), 'not-certificate'],
    ['a private key', () => Buffer.from(pki.keyA), 'private-key'],
    ["a server's certificate", () => Buffer.from(pki.serverA.cert), 'not-ca'],
    ['a large file', () => 'too-large' as const, 'too-large'],
  ])('refuses %s with a reason and saves nothing', async (_n, file, reason) => {
    const w = world({ file });
    await w.c.install(a.origin);
    await w.c.chooseServerCa();
    expect(w.c.get().serverCa).toMatchObject({ state: 'refused', reason });
    await w.c.confirmServerCa();
    expect(w.store.list()).toEqual([]);
    // the choice is offered again
    w.setFile(() => Buffer.from(pki.caA));
    await w.c.chooseServerCa();
    expect(w.c.get().serverCa?.state).toBe('confirm');
  });

  it('a cancelled file dialog changes nothing', async () => {
    const w = world({ file: () => null });
    await w.c.install(a.origin);
    await w.c.chooseServerCa();
    expect(w.c.get().serverCa?.state).toBe('untrusted');
  });
});

describe('the install command', () => {
  const base = { script: '/tmp/x/install.sh', forUser: 'pat', progress: 'abc', server: 'https://hq.example' };
  it('is unchanged without a saved authority and carries --ca-file with one', () => {
    expect(installCommand('linux', base).args).toEqual([
      '/tmp/x/install.sh',
      '--app',
      '--for-user',
      'pat',
      '--progress-file',
      'abc',
      '--server',
      'https://hq.example',
    ]);
    expect(installCommand('darwin', { ...base, caFile: '/data/ca.pem' }).args).toContain('--ca-file');
    expect(installCommand('linux', { ...base, caFile: '/data/ca.pem' }).args).toEqual([
      ...installCommand('linux', base).args,
      '--ca-file',
      '/data/ca.pem',
    ]);
    // windows.ps1 has no such option
    expect(installCommand('win32', { ...base, caFile: '/data/ca.pem' })).toEqual(
      installCommand('win32', base),
    );
  });
});

describe('what the app never does', () => {
  it('has no way to skip the check or to trust the whole computer in its source', () => {
    const src = (f: string) => readFileSync(join(import.meta.dirname, '../src', f), 'utf8');
    const files = [
      'core/server-ca.ts',
      'core/server-fetch.ts',
      'core/prepare-install.ts',
      'core/controller.ts',
      'main/index.ts',
      'main/updates.ts',
      'renderer/App.tsx',
      'preload/index.ts',
    ];
    for (const f of files)
      expect(src(f), f).not.toMatch(
        /NODE_EXTRA_CA_CERTS|rejectUnauthorized|setDefaultCACertificates|globalAgent|NODE_TLS_REJECT_UNAUTHORIZED/,
      );
  });
});
