import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { caStore, httpsOrigin, MAX_CA_FILE_BYTES, readCaFile, tlsFailure } from '../src/core/server-ca.ts';
import { hasOpenssl, makePki, opensslFacts, type TestPki } from './helpers/private-ca.ts';

const NOW = new Date();
// Windows has no POSIX modes; there the profile's ACL keeps the store private to the user.
const posixModes = process.platform !== 'win32';

describe.skipIf(!hasOpenssl)('reading a certificate authority file', () => {
  let pki: TestPki;
  beforeAll(() => {
    pki = makePki();
  });
  const read = (b: string | Buffer, now = NOW) => readCaFile(Buffer.from(b), now);

  it('shows who it belongs to, until when, and the SHA-256 fingerprint openssl gives', () => {
    const r = read(pki.caA);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const facts = opensslFacts(pki.dir, join(pki.dir, 'ca-a.pem'));
    expect(r.ca.fingerprint256).toBe(facts.fingerprint);
    expect(r.ca.subject).toBe('Acme Internal Root CA (Acme Ltd)');
    expect(new Date(r.ca.validTo).getTime()).toBe(new Date(facts.endDate).getTime());
  });

  it('accepts a DER file and keeps it as PEM; only the certificate is kept', () => {
    const r = read(pki.caADer);
    expect(r.ok && r.ca.pem.startsWith('-----BEGIN CERTIFICATE-----')).toBe(true);
    const padded = read(`# my authority\n${pki.caA}\ntrailing notes`);
    expect(padded.ok && padded.ca.pem.includes('trailing')).toBe(false);
  });

  it('refuses a text file that is not a certificate', () => {
    expect(read('hello, this is not a certificate')).toEqual({ ok: false, reason: 'not-certificate' });
    expect(read('-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n')).toEqual({
      ok: false,
      reason: 'not-certificate',
    });
    expect(read(Buffer.from([1, 2, 3, 4]))).toEqual({ ok: false, reason: 'not-certificate' });
  });

  it('refuses a file with a private key, alone or with the certificate, PEM or DER', () => {
    expect(read(pki.keyA)).toEqual({ ok: false, reason: 'private-key' });
    expect(read(`${pki.caA}\n${pki.keyA}`)).toEqual({ ok: false, reason: 'private-key' });
    expect(read(pki.serverA.key)).toEqual({ ok: false, reason: 'private-key' });
    expect(read(pki.keyADer)).toEqual({ ok: false, reason: 'private-key' });
  });

  it('refuses a server certificate that is not an authority', () => {
    expect(read(pki.serverA.cert)).toEqual({ ok: false, reason: 'not-ca' });
  });

  it('refuses a file over the size limit before anything else', () => {
    expect(read(Buffer.alloc(MAX_CA_FILE_BYTES + 1, 'a'))).toEqual({ ok: false, reason: 'too-large' });
    expect(read(Buffer.concat([Buffer.from(pki.keyA), Buffer.alloc(MAX_CA_FILE_BYTES)]))).toEqual({
      ok: false,
      reason: 'too-large',
    });
  });

  it('refuses a file with several certificates', () => {
    expect(read(pki.caA + pki.caB)).toEqual({ ok: false, reason: 'several' });
  });

  it('refuses an expired authority and names its end date', () => {
    const later = new Date(NOW.getTime() + 400 * 24 * 3600_000);
    const r = read(pki.caA, later);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe('expired');
      expect(r.validTo).toBeTruthy();
    }
  });
});

describe.skipIf(!hasOpenssl)('the saved authorities', () => {
  it('saves per server, lists, reads back, and removes one without touching another', () => {
    const pki = makePki();
    const dir = join(mkdtempSync(join(tmpdir(), 'guildwise-store-')), 'server-ca');
    const store = caStore(dir);
    expect(store.list()).toEqual([]);
    const a = readCaFile(Buffer.from(pki.caA), NOW);
    const b = readCaFile(Buffer.from(pki.caB), NOW);
    if (!a.ok || !b.ok) throw new Error('fixture');
    const one = store.save('https://one.example:8443', a.ca);
    store.save('https://two.example', b.ca);
    expect(store.list().map((c) => c.origin)).toEqual(['https://one.example:8443', 'https://two.example']);
    expect(store.get('https://one.example:8443')?.pem).toBe(a.ca.pem);
    expect(store.get('https://other.example')).toBeNull();
    // folder 0700, files 0600: user only
    if (posixModes) {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(one.file).mode & 0o777).toBe(0o600);
      expect(statSync(join(dir, 'servers.json')).mode & 0o777).toBe(0o600);
    }
    expect(readFileSync(one.file, 'utf8')).not.toContain('PRIVATE');
    store.remove('https://one.example:8443');
    expect(store.get('https://one.example:8443')).toBeNull();
    expect(store.list().map((c) => c.origin)).toEqual(['https://two.example']);
    expect(store.get('https://two.example')?.pem).toBe(b.ca.pem);
  });

  it('counts a damaged index or a changed certificate file as nothing saved', () => {
    const pki = makePki();
    const dir = mkdtempSync(join(tmpdir(), 'guildwise-store-'));
    const store = caStore(dir);
    const a = readCaFile(Buffer.from(pki.caA), NOW);
    if (!a.ok) throw new Error('fixture');
    const saved = store.save('https://one.example', a.ca);
    writeFileSync(saved.file, pki.caB);
    expect(store.get('https://one.example')).toBeNull();
    writeFileSync(join(dir, 'servers.json'), 'not json');
    expect(store.list()).toEqual([]);
  });
});

describe('addresses and TLS errors', () => {
  it('keys a server by its https origin only', () => {
    expect(httpsOrigin('https://hq.example.lan:8443/path')).toBe('https://hq.example.lan:8443');
    expect(httpsOrigin('https://hq.example.lan:443')).toBe('https://hq.example.lan');
    expect(httpsOrigin('http://hq.example.lan')).toBeNull();
    expect(httpsOrigin('not an address')).toBeNull();
  });

  it('sorts TLS failures, also inside the cause of a fetch error', () => {
    const wrapped = (code: string) => Object.assign(new TypeError('fetch failed'), { cause: { code } });
    expect(tlsFailure(wrapped('UNABLE_TO_VERIFY_LEAF_SIGNATURE'))).toBe('untrusted');
    expect(tlsFailure(wrapped('SELF_SIGNED_CERT_IN_CHAIN'))).toBe('untrusted');
    expect(tlsFailure(wrapped('DEPTH_ZERO_SELF_SIGNED_CERT'))).toBe('untrusted');
    expect(tlsFailure(wrapped('ERR_TLS_CERT_ALTNAME_INVALID'))).toBe('hostname');
    expect(tlsFailure(wrapped('CERT_HAS_EXPIRED'))).toBe('expired-cert');
    expect(tlsFailure(wrapped('ECONNREFUSED'))).toBeNull();
    expect(tlsFailure(new Error('x'))).toBeNull();
    expect(tlsFailure(null)).toBeNull();
  });
});
