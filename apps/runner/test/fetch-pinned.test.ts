import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:https';
import {
  type AddressInfo,
  connect as netConnect,
  createServer as netCreateServer,
  type Socket,
} from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgpTool } from '../src/toolchain/pgp-verify.ts';
import {
  type FetchBody,
  type FetchDeps,
  type FetchRequest,
  fetchNote,
  fetchPinned,
  strictChecksum,
  sweepQuarantine,
} from '../src/toolchain/pinned-fetch.ts';
import { type PinnedLoad, parsePinnedList } from '../src/toolchain/pinned-keys.ts';

/**
 * `aom fetch-pinned` against a local HTTPS server with a throwaway CA, through the runner's real egress proxy (the test hooks
 * map every name to 127.0.0.1). No network is needed. OpenPGP cases run when gpg and gpgv are installed.
 */
const FIX = join(import.meta.dirname, 'fixtures', 'fetch-pinned');
const fix = (name: string): Buffer => readFileSync(join(FIX, name));
const fixText = (name: string): string => fix(name).toString('utf8');
const sha256 = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

const hasOpenssl = spawnSync('openssl', ['version']).status === 0;
const pgp = PgpTool.discover({ boxed: false });
const pgpDescribe = describe.skipIf(!hasOpenssl || !pgp);
const baseDescribe = describe.skipIf(!hasOpenssl);

type Route = { status?: number; body?: Buffer | string; headers?: Record<string, string>; hang?: boolean };
const routes = new Map<string, Route>();
const seen: { host: string; url: string }[] = [];
let server: Server;
let port = 0;
let ca = '';
let work = '';
let quarantineRoot = '';
let outDir = '';
let n = 0;

function pki(dir: string): { ca: string; key: string; cert: string } {
  const run = (args: string[]) => {
    const r = spawnSync('openssl', args, { cwd: dir, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(r.stderr);
  };
  run([
    'req',
    '-x509',
    '-newkey',
    'ec',
    '-pkeyopt',
    'ec_paramgen_curve:P-256',
    '-nodes',
    '-keyout',
    'ca.key',
    '-out',
    'ca.pem',
    '-days',
    '2',
    '-subj',
    '/CN=Fetch Test CA',
  ]);
  run([
    'req',
    '-newkey',
    'ec',
    '-pkeyopt',
    'ec_paramgen_curve:P-256',
    '-nodes',
    '-keyout',
    'srv.key',
    '-out',
    'srv.csr',
    '-subj',
    '/CN=files.test',
  ]);
  writeFileSync(
    join(dir, 'ext.cnf'),
    'subjectAltName=DNS:files.test,DNS:evil.test,DNS:keys.test,DNS:github.com,DNS:objects.githubusercontent.com,DNS:mirror.test\n',
  );
  run([
    'x509',
    '-req',
    '-in',
    'srv.csr',
    '-CA',
    'ca.pem',
    '-CAkey',
    'ca.key',
    '-CAcreateserial',
    '-out',
    'srv.pem',
    '-days',
    '2',
    '-extfile',
    'ext.cnf',
  ]);
  return { ca: join(dir, 'ca.pem'), key: join(dir, 'srv.key'), cert: join(dir, 'srv.pem') };
}

/**
 * Where a process may not listen on a Unix socket (an agent's own sandbox), the real egress proxy cannot start: a small TCP
 * CONNECT proxy with the same allow-list behaviour (403 for a host that is not listed) stands in for it. Everywhere else
 * (CI, a developer's computer) the real `startEgressProxy` runs.
 */
let unixSockets = true;
const standIn: NonNullable<FetchDeps['startProxy']> = async (o) => {
  const sockets = new Set<Socket>();
  const proxy = netCreateServer((c) => {
    sockets.add(c);
    c.on('close', () => sockets.delete(c));
    c.once('data', (buf) => {
      const m = /^CONNECT ([^ :]+):(\d+) HTTP/.exec(buf.toString('latin1'));
      if (
        !m ||
        !o.allowedHosts.includes(m[1] as string) ||
        !(o.allowedPorts ?? [443]).includes(Number(m[2]))
      ) {
        c.end('HTTP/1.1 403 Forbidden\r\n\r\n');
        return;
      }
      const up = netConnect(Number(m[2]), '127.0.0.1', () => {
        c.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        up.pipe(c);
        c.pipe(up);
      });
      sockets.add(up);
      up.on('error', () => c.destroy());
      c.on('error', () => up.destroy());
    });
  });
  await new Promise<void>((ok) => proxy.listen(0, '127.0.0.1', ok));
  return {
    endpoint: { host: '127.0.0.1', port: (proxy.address() as AddressInfo).port },
    close: async () => {
      for (const s of sockets) s.destroy();
      proxy.close();
    },
    denied: () => [],
    asked: () => [],
  } as never;
};

beforeAll(async () => {
  if (!hasOpenssl) return;
  const probe = netCreateServer();
  unixSockets = await new Promise<boolean>((ok) => {
    probe.once('error', () => ok(false));
    probe.listen(join(mkdtempSync(join(tmpdir(), 'aom-fp-')), 'p.sock'), () => probe.close(() => ok(true)));
  });
  work = mkdtempSync(join(tmpdir(), 'fetch-pinned-'));
  quarantineRoot = join(work, 'fetch-quarantine');
  outDir = join(work, 'scratch');
  mkdirSync(outDir);
  const p = pki(work);
  ca = readFileSync(p.ca, 'utf8');
  server = createServer({ key: readFileSync(p.key), cert: readFileSync(p.cert) }, (req, res) => {
    seen.push({ host: String(req.headers.host ?? ''), url: req.url ?? '' });
    const r = routes.get(req.url ?? '');
    if (!r) {
      res.statusCode = 404;
      return res.end('no');
    }
    if (r.hang) return; // never answers
    res.writeHead(r.status ?? 200, r.headers ?? {});
    res.end(r.body ?? '');
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => {
  server?.close();
  server?.closeAllConnections();
});

const base = () => `https://files.test:${port}`;
const route = (path: string, body: Buffer | string, extra: Partial<Route> = {}) =>
  routes.set(path, { body, ...extra });

const MINISIGN_LINE = fixText('minisign-m.pub').trim().split('\n').pop() as string;

function keyEntries(over: { keyUrl?: string; fingerprint?: string } = {}) {
  const fpr = existsSync(join(FIX, 'pgp-a.fpr')) ? fixText('pgp-a.fpr').trim() : '';
  return [
    {
      name: 'fixture-a',
      type: 'openpgp',
      fingerprint: over.fingerprint ?? fpr,
      ...(over.keyUrl
        ? { keyUrl: over.keyUrl }
        : { keyArmored: existsSync(join(FIX, 'pgp-a.pub.asc')) ? fixText('pgp-a.pub.asc') : 'x' }),
      prefixes: [`${base()}/releases/`],
    },
    {
      name: 'fixture-mini',
      type: 'minisign',
      keyId: 'C13A269B72146859',
      publicKey: MINISIGN_LINE,
      prefixes: [`${base()}/mini/`],
    },
  ];
}

function listOf(keys: unknown[] = keyEntries(), extra: Record<string, unknown> = {}): PinnedLoad {
  const r = parsePinnedList(
    JSON.stringify({
      version: 1,
      keys,
      checksumSources: [{ name: 'plain', prefixes: [`${base()}/plain/`] }],
      ...extra,
    }),
    { allowPorts: true },
  );
  if (!r.ok) throw new Error(r.reason);
  return r;
}

async function run(
  req: FetchRequest,
  o: {
    list?: PinnedLoad;
    maxBytes?: number;
    timeoutMs?: number;
    deps?: Partial<FetchDeps>;
    outDirs?: string[];
  } = {},
): Promise<FetchBody> {
  return fetchPinned(req, {
    list: o.list ?? listOf(),
    quarantineRoot,
    limits: { maxBytes: o.maxBytes ?? 1024 * 1024, timeoutMs: o.timeoutMs ?? 20_000 },
    outDirs: o.outDirs ?? [outDir],
    shiftKey: `shift-${++n}`,
    deps: {
      proxyHooks: { resolve: async () => '127.0.0.1', allowPrivate: true, allowedPorts: [port] },
      ca,
      pinned: { allowPorts: true },
      pgp,
      ...(unixSockets ? {} : { startProxy: standIn }),
      ...o.deps,
    },
  });
}

const failed = (b: FetchBody) => {
  expect(b.ok).toBe(false);
  if (b.ok) throw new Error('expected a failure');
  // no hash on any failure
  expect(JSON.stringify(b)).not.toMatch(/[0-9a-f]{64}/);
  expect(b).not.toHaveProperty('file.sha256');
  return b;
};

pgpDescribe('OpenPGP signatures', () => {
  const file = fix('file.txt');
  beforeAll(() => {
    route('/releases/file.txt', file);
    route('/releases/file.txt.asc', fix('file.txt.asc'));
    route('/releases/file.txt.b.asc', fix('file.txt.b.asc'));
    route('/releases/tampered.txt', Buffer.concat([file, Buffer.from('x')]));
    route('/releases/tampered.txt.asc', fix('file.txt.asc'));
    route('/keys/pgp-a.pub.asc', fix('pgp-a.pub.asc'));
    route('/keys/pgp-b.pub.asc', fix('pgp-b.pub.asc'));
  });

  it('returns the SHA-256 and "signature verified" with the key name and fingerprint', async () => {
    const b = await run({ url: `${base()}/releases/file.txt`, sig: `${base()}/releases/file.txt.asc` });
    expect(b).toMatchObject({
      ok: true,
      status: 'verified',
      exitCode: 0,
      file: { name: 'file.txt', size: file.length, sha256: sha256(file) },
      verification: {
        mode: 'signature',
        format: 'openpgp',
        result: 'signature verified',
        key: { name: 'fixture-a', fingerprint: fixText('pgp-a.fpr').trim() },
      },
    });
    expect(sha256(file)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('fetches the key material from its URL and accepts it when the fingerprint matches', async () => {
    const list = listOf(keyEntries({ keyUrl: `${base()}/keys/pgp-a.pub.asc` }));
    const b = await run(
      { url: `${base()}/releases/file.txt`, sig: `${base()}/releases/file.txt.asc` },
      { list },
    );
    expect(b).toMatchObject({ ok: true, exitCode: 0 });
  });

  it('a tampered file fails with the verification exit code and no hash', async () => {
    const b = failed(
      await run({ url: `${base()}/releases/tampered.txt`, sig: `${base()}/releases/tampered.txt.asc` }),
    );
    expect(b).toMatchObject({ status: 'verification_failed', exitCode: 3 });
    expect(b.reason).toMatch(/tampered|does not match/);
  });

  it('a signature by another key fails', async () => {
    const b = failed(
      await run({ url: `${base()}/releases/file.txt`, sig: `${base()}/releases/file.txt.b.asc` }),
    );
    expect(b).toMatchObject({ status: 'verification_failed', exitCode: 3 });
    expect(b.reason).toMatch(/not by the pinned key/);
  });

  it('key material whose fingerprint is not the pinned one fails', async () => {
    const list = listOf(keyEntries({ keyUrl: `${base()}/keys/pgp-b.pub.asc` }));
    const b = failed(
      await run({ url: `${base()}/releases/file.txt`, sig: `${base()}/releases/file.txt.asc` }, { list }),
    );
    expect(b).toMatchObject({ status: 'verification_failed', exitCode: 3 });
    expect(b.reason).toMatch(/has the fingerprint .* not the pinned/);
  });

  it('an unknown key is refused with a Desk hint naming the fingerprint', async () => {
    const want = fixText('pgp-b.fpr').trim();
    const b = failed(
      await run({ url: `${base()}/releases/file.txt`, sig: `${base()}/releases/file.txt.b.asc`, key: want }),
    );
    expect(b).toMatchObject({ status: 'refused', exitCode: 5 });
    expect(b.ok === false && b.deskHint).toContain(want);
    expect(b.ok === false && b.deskHint).toMatch(/Desk question/);
  });

  it('a URL no key covers is refused', async () => {
    route('/other/file.txt', file);
    route('/other/file.txt.asc', fix('file.txt.asc'));
    const b = failed(await run({ url: `${base()}/other/file.txt`, sig: `${base()}/other/file.txt.asc` }));
    expect(b).toMatchObject({ status: 'refused', exitCode: 5 });
    expect(b.ok === false && b.deskHint).toMatch(/Desk question/);
  });

  it('a signed checksum file: the signature and the entry must both hold', async () => {
    route('/releases/SHA256SUMS', fix('SHA256SUMS'));
    route('/releases/SHA256SUMS.asc', fix('SHA256SUMS.asc'));
    const ok = await run({
      url: `${base()}/releases/file.txt`,
      checksums: `${base()}/releases/SHA256SUMS`,
      checksumsSig: `${base()}/releases/SHA256SUMS.asc`,
    });
    expect(ok).toMatchObject({
      ok: true,
      verification: {
        mode: 'checksum',
        result: 'signature verified',
        checksumUrl: `${base()}/releases/SHA256SUMS`,
      },
    });
    // the same list, tampered after signing
    route('/releases/SHA256SUMS.bad', fixText('SHA256SUMS').replace('a', 'b'));
    route('/releases/SHA256SUMS.bad.asc', fix('SHA256SUMS.asc'));
    const bad = failed(
      await run({
        url: `${base()}/releases/file.txt`,
        checksums: `${base()}/releases/SHA256SUMS.bad`,
        checksumsSig: `${base()}/releases/SHA256SUMS.bad.asc`,
      }),
    );
    expect(bad).toMatchObject({ status: 'verification_failed', exitCode: 3 });
  });

  it('refuses OpenPGP when gpg is not installed', async () => {
    const b = failed(
      await run(
        { url: `${base()}/releases/file.txt`, sig: `${base()}/releases/file.txt.asc` },
        { deps: { pgp: null } },
      ),
    );
    expect(b).toMatchObject({ status: 'refused', exitCode: 5 });
    expect(b.reason).toMatch(/gpg and gpgv/);
  });
});

baseDescribe('minisign signatures', () => {
  const file = fix('file.txt');
  beforeAll(() => {
    route('/mini/file.txt', file);
    route('/mini/file.txt.minisig', fix('file.txt.minisig'));
    route('/mini/file.txt.n.minisig', fix('file.txt.n.minisig'));
    route('/mini/file.txt.legacy.minisig', fix('file.txt.legacy.minisig'));
    route('/mini/tampered.txt', Buffer.concat([file, Buffer.from('x')]));
    route('/mini/tampered.txt.minisig', fix('file.txt.minisig'));
  });

  it('returns the SHA-256 and "signature verified" (prehashed signature)', async () => {
    const b = await run({ url: `${base()}/mini/file.txt`, sig: `${base()}/mini/file.txt.minisig` });
    expect(b).toMatchObject({
      ok: true,
      file: { sha256: sha256(file) },
      verification: {
        format: 'minisign',
        result: 'signature verified',
        key: { name: 'fixture-mini', keyId: 'C13A269B72146859' },
      },
    });
  });

  it('accepts a legacy (non-prehashed) signature of a small file', async () => {
    const b = await run({ url: `${base()}/mini/file.txt`, sig: `${base()}/mini/file.txt.legacy.minisig` });
    expect(b).toMatchObject({ ok: true, exitCode: 0 });
  });

  it('a tampered file fails', async () => {
    const b = failed(
      await run({ url: `${base()}/mini/tampered.txt`, sig: `${base()}/mini/tampered.txt.minisig` }),
    );
    expect(b).toMatchObject({ status: 'verification_failed', exitCode: 3 });
  });

  it('a signature by a different minisign key fails', async () => {
    const b = failed(await run({ url: `${base()}/mini/file.txt`, sig: `${base()}/mini/file.txt.n.minisig` }));
    expect(b).toMatchObject({ status: 'verification_failed', exitCode: 3 });
    expect(b.reason).toMatch(/not by the pinned key/);
  });

  it('a key id that is not pinned is refused with a Desk hint', async () => {
    const b = failed(
      await run({
        url: `${base()}/mini/file.txt`,
        sig: `${base()}/mini/file.txt.n.minisig`,
        key: 'AAAAAAAAAAAAAAAA',
      }),
    );
    expect(b).toMatchObject({ status: 'refused', exitCode: 5 });
    expect(b.ok === false && b.deskHint).toContain('AAAAAAAAAAAAAAAA');
  });
});

baseDescribe('checksum files', () => {
  const file = fix('file.txt');
  const hash = sha256(file);
  beforeAll(() => {
    route('/plain/file.txt', file);
    route('/plain/SHA256SUMS', `${hash}  file.txt\n${'0'.repeat(64)}  other.txt\n`);
    route('/plain/SHA256SUMS.other', `${hash}  other.txt\n`);
    route('/plain/SHA256SUMS.wrong', `${'1'.repeat(64)}  file.txt\n`);
    route('/plain/file.txt.sha256', `${hash}\n`);
    route('/plain/other.txt.sha256', `${hash}\n`);
    route('/plain/SHA256SUMS.bsd', `SHA256 (file.txt) = ${hash}\n`);
    route('/plain/SHA256SUMS.dup', `${hash}  file.txt\n${'2'.repeat(64)}  file.txt\n`);
    route('/elsewhere/SHA256SUMS', `${hash}  file.txt\n`);
  });

  it('a matching entry returns "checksum matched"', async () => {
    const b = await run({ url: `${base()}/plain/file.txt`, checksums: `${base()}/plain/SHA256SUMS` });
    expect(b).toMatchObject({
      ok: true,
      file: { sha256: hash },
      verification: {
        mode: 'checksum',
        format: null,
        result: 'checksum matched',
        checksumUrl: `${base()}/plain/SHA256SUMS`,
      },
    });
  });

  it('reads the BSD form and a bare .sha256 file named after the file', async () => {
    expect(
      await run({ url: `${base()}/plain/file.txt`, checksums: `${base()}/plain/SHA256SUMS.bsd` }),
    ).toMatchObject({ ok: true });
    expect(
      await run({ url: `${base()}/plain/file.txt`, checksums: `${base()}/plain/file.txt.sha256` }),
    ).toMatchObject({ ok: true });
  });

  it('a missing entry, a different hash, a duplicate or a one-line list of another file fails', async () => {
    for (const sums of ['SHA256SUMS.other', 'SHA256SUMS.wrong', 'SHA256SUMS.dup', 'other.txt.sha256']) {
      const b = failed(await run({ url: `${base()}/plain/file.txt`, checksums: `${base()}/plain/${sums}` }));
      expect(b).toMatchObject({ status: 'verification_failed', exitCode: 3 });
    }
  });

  it('--name picks the entry; a checksum file outside a trusted source is refused', async () => {
    const b = await run({
      url: `${base()}/plain/file.txt`,
      checksums: `${base()}/plain/SHA256SUMS.other`,
      name: 'other.txt',
    });
    // the list names other.txt, whose entry holds the same hash: the entry is looked up by --name, not by the URL
    expect(b).toMatchObject({ ok: true, status: 'verified', file: { name: 'other.txt', sha256: hash } });
    const refused = failed(
      await run({ url: `${base()}/plain/file.txt`, checksums: `${base()}/elsewhere/SHA256SUMS` }),
    );
    expect(refused).toMatchObject({ status: 'refused', exitCode: 5 });
  });

  it('strictChecksum needs the exact name', () => {
    const t = `${hash}  ./file.txt\n${hash}  file.txt.bak\n`;
    expect(strictChecksum(t, 'file.txt', 'https://x.test/SHA256SUMS')).toMatchObject({ ok: false });
    expect(
      strictChecksum(`${'a'.repeat(128)} *file.txt\n`, 'file.txt', 'https://x.test/SHA512SUMS'),
    ).toMatchObject({
      ok: true,
      algo: 'sha512',
    });
  });
});

baseDescribe('what is refused or stopped', () => {
  const file = fix('file.txt');
  beforeAll(() => {
    route('/mini/file.txt', file);
    route('/mini/file.txt.minisig', fix('file.txt.minisig'));
    route('/mini/to-http', '', { status: 302, headers: { location: 'http://files.test/mini/file.txt' } });
    route('/mini/to-evil', '', {
      status: 302,
      headers: { location: `https://evil.test:${port}/mini/file.txt` },
    });
    route('/mini/loop', '', { status: 302, headers: { location: `${base()}/mini/loop` } });
    route('/mini/to-ok', '', { status: 302, headers: { location: `${base()}/mini/file.txt` } });
    route('/mini/big', Buffer.alloc(5000, 1));
    route('/mini/hang', '', { hang: true });
    route('/mini/zip', 'x', { headers: { 'content-encoding': 'gzip' } });
    route('/mini/missing.minisig', 'x', { status: 404 });
  });
  const sig = () => `${base()}/mini/file.txt.minisig`;

  it('refuses a non-https URL and URLs the rules do not allow', async () => {
    for (const url of [
      'http://files.test/mini/file.txt',
      `${base()}/mini/../x`,
      `${base()}/mini/file.txt?x=1`,
      'https://u@files.test/mini/x',
    ]) {
      const b = failed(await run({ url, sig: sig() }));
      expect(b).toMatchObject({ status: 'refused', exitCode: 5 });
    }
  });

  it('refuses a redirect to http, and a redirect to a host the list does not allow', async () => {
    expect(failed(await run({ url: `${base()}/mini/to-http`, sig: sig() }))).toMatchObject({
      status: 'refused',
      exitCode: 5,
    });
    const evil = failed(await run({ url: `${base()}/mini/to-evil`, sig: sig() }));
    expect(evil).toMatchObject({ status: 'refused', exitCode: 5 });
    expect(evil.reason).toMatch(/not allowed/);
  });

  it('follows a redirect to an allowed https URL, but not forever', async () => {
    expect(await run({ url: `${base()}/mini/to-ok`, sig: sig() })).toMatchObject({ ok: true });
    const loop = failed(await run({ url: `${base()}/mini/loop`, sig: sig() }));
    expect(loop).toMatchObject({ status: 'download_failed', exitCode: 4 });
    expect(loop.reason).toMatch(/redirects/);
  });

  it('stops a download over the size limit', async () => {
    const b = failed(await run({ url: `${base()}/mini/big`, sig: sig() }, { maxBytes: 1000 }));
    expect(b).toMatchObject({ status: 'download_failed', exitCode: 4 });
    expect(b.reason).toMatch(/size limit/);
  });

  it('stops a download that takes too long', async () => {
    const b = failed(await run({ url: `${base()}/mini/hang`, sig: sig() }, { timeoutMs: 1200 }));
    expect(b).toMatchObject({ status: 'download_failed', exitCode: 4 });
    expect(b.reason).toMatch(/timed out/);
  });

  it('a failed download, an HTTP error and an encoded body are download failures, not verification failures', async () => {
    for (const [url, sigUrl] of [
      [`${base()}/mini/nothing`, sig()],
      [`${base()}/mini/zip`, sig()],
      [`${base()}/mini/file.txt`, `${base()}/mini/missing.minisig`],
    ] as const) {
      expect(failed(await run({ url, sig: sigUrl }))).toMatchObject({
        status: 'download_failed',
        exitCode: 4,
      });
    }
  });

  it('refuses when the list is missing or invalid, or the request is malformed', async () => {
    const none: PinnedLoad = { ok: false, reason: 'the project has no pinned-key list' };
    const b = failed(await run({ url: `${base()}/mini/file.txt`, sig: sig() }, { list: none }));
    expect(b).toMatchObject({ status: 'refused', exitCode: 5 });
    expect(b.reason).toMatch(/no pinned-key list/);
    expect(failed(await run({ url: `${base()}/mini/file.txt` }))).toMatchObject({ exitCode: 5 });
    expect(failed(await run({ url: `${base()}/mini/file.txt`, sig: sig(), checksums: sig() }))).toMatchObject(
      { exitCode: 5 },
    );
    expect(
      failed(await run({ url: `${base()}/mini/file.txt`, sig: `${base()}/mini/file.txt.txt` })),
    ).toMatchObject({ exitCode: 5 });
  });
});

baseDescribe('redirects keep their query', () => {
  const file = fix('file.txt');
  const hash = sha256(file);
  const gh = () => `https://github.com:${port}/o/r/releases/download/v1`;
  const cdn = () => `https://objects.githubusercontent.com:${port}`;
  const list = () => listOf(keyEntries(), { checksumSources: [{ name: 'gh', prefixes: [`${gh()}/`] }] });
  const sums = (h: string) => `${h}  asset.bin\n`;
  const SIGNED = '/blob/asset.bin?X-Amz-Signature=SECRET123&X-Amz-Expires=300';
  beforeAll(() => {
    route('/o/r/releases/download/v1/SHA256SUMS', sums(hash));
    route('/o/r/releases/download/v1/SHA256SUMS.bad', sums('3'.repeat(64)));
    route('/o/r/releases/download/v1/asset.bin', '', {
      status: 302,
      headers: { location: `${cdn()}${SIGNED}` },
    });
    route(SIGNED, file);
    route('/o/r/releases/download/v1/rel.bin', '', {
      status: 302,
      headers: { location: '/rel/data.bin?sig=SECRET456' },
    });
    route('/rel/data.bin?sig=SECRET456', file);
    route('/o/r/releases/download/v1/query-less.bin', '', {
      status: 302,
      headers: { location: `${cdn()}/blob/query-less.bin` },
    });
    route('/blob/query-less.bin', file);
    route('/o/r/releases/download/v1/foreign.bin', '', {
      status: 302,
      headers: { location: `https://evil.test:${port}/steal.bin?sig=SECRET789` },
    });
    route('/steal.bin?sig=SECRET789', file);
    route('/o/r/releases/download/v1/wrong.bin', '', {
      status: 302,
      headers: { location: `${cdn()}${SIGNED}` },
    });
  });

  it('sends the signed query to the redirect target and verifies the digest', async () => {
    seen.length = 0;
    const b = await run(
      { url: `${gh()}/asset.bin`, checksums: `${gh()}/SHA256SUMS`, name: 'asset.bin' },
      { list: list() },
    );
    expect(b).toMatchObject({ ok: true, file: { sha256: hash } });
    expect(seen).toContainEqual({ host: `objects.githubusercontent.com:${port}`, url: SIGNED });
    expect(JSON.stringify(b)).not.toMatch(/SECRET|\?/);
  });

  it('resolves a relative Location with a query against the previous URL', async () => {
    seen.length = 0;
    const b = await run(
      { url: `${gh()}/rel.bin`, checksums: `${gh()}/SHA256SUMS`, name: 'asset.bin' },
      { list: list() },
    );
    expect(b).toMatchObject({ ok: true, file: { sha256: hash } });
    expect(seen).toContainEqual({ host: `github.com:${port}`, url: '/rel/data.bin?sig=SECRET456' });
  });

  it('still refuses an initial URL, or a checksum URL, that has a query', async () => {
    for (const r of [
      { url: `${gh()}/asset.bin?x=1`, checksums: `${gh()}/SHA256SUMS` },
      { url: `${gh()}/asset.bin`, checksums: `${gh()}/SHA256SUMS?x=1` },
    ]) {
      seen.length = 0;
      expect(failed(await run(r, { list: list() }))).toMatchObject({ status: 'refused', exitCode: 5 });
      expect(seen).toHaveLength(0);
    }
  });

  it('refuses a redirect to a host outside the allow-list without contacting it', async () => {
    seen.length = 0;
    const b = failed(
      await run(
        { url: `${gh()}/foreign.bin`, checksums: `${gh()}/SHA256SUMS`, name: 'asset.bin' },
        { list: list() },
      ),
    );
    expect(b).toMatchObject({ status: 'refused', exitCode: 5 });
    expect(b.reason).toMatch(/evil\.test is not allowed/);
    expect(seen.some((s) => s.host.startsWith('evil.test'))).toBe(false);
    expect(JSON.stringify(b)).not.toMatch(/SECRET|\?/);
  });

  it('a wrong digest after a query redirect fails and leaves no file', async () => {
    const out = join(outDir, `wrong-${++n}.bin`);
    const b = failed(
      await run(
        { url: `${gh()}/wrong.bin`, checksums: `${gh()}/SHA256SUMS.bad`, name: 'asset.bin', out },
        { list: list() },
      ),
    );
    expect(b).toMatchObject({ status: 'verification_failed', exitCode: 3 });
    expect(existsSync(out)).toBe(false);
    expect(readdirSync(quarantineRoot)).toEqual([]);
    expect(JSON.stringify(b)).not.toMatch(/SECRET|\?/);
  });

  it('a redirect without a query still works', async () => {
    const b = await run(
      { url: `${gh()}/query-less.bin`, checksums: `${gh()}/SHA256SUMS`, name: 'asset.bin' },
      { list: list() },
    );
    expect(b).toMatchObject({ ok: true });
  });
});

baseDescribe('the file is only stored, never run', () => {
  const file = fix('file.txt');
  beforeAll(() => {
    route('/mini/file.txt', file);
    route('/mini/file.txt.minisig', fix('file.txt.minisig'));
  });
  const req = () => ({ url: `${base()}/mini/file.txt`, sig: `${base()}/mini/file.txt.minisig` });

  it('leaves no quarantine folder behind, on success and on failure', async () => {
    await run(req());
    await run({ ...req(), sig: `${base()}/mini/nothing.minisig` });
    expect(existsSync(quarantineRoot) ? readdirSync(quarantineRoot) : []).toEqual([]);
  });

  it("--out writes a copy without an execute bit, only in the shift's own folders, and never over a file", async () => {
    const target = join(outDir, 'copy.txt');
    const b = await run({ ...req(), out: target });
    expect(b).toMatchObject({ ok: true, out: target });
    expect(readFileSync(target)).toEqual(file);
    expect(statSync(target).mode & 0o111).toBe(0);
    expect(failed(await run({ ...req(), out: target }))).toMatchObject({ status: 'refused' });
    expect(failed(await run({ ...req(), out: join(work, 'elsewhere.txt') }))).toMatchObject({
      status: 'refused',
    });
    expect(failed(await run({ ...req(), out: 'relative.txt' }))).toMatchObject({ status: 'refused' });
    expect(failed(await run({ ...req(), out: join(outDir, '..', 'up.txt') }))).toMatchObject({
      status: 'refused',
    });
    expect(existsSync(join(work, 'up.txt'))).toBe(false);
  });

  it('runs one fetch per shift at a time', async () => {
    const key = 'one-shift';
    const go = () =>
      fetchPinned(req(), {
        list: listOf(),
        quarantineRoot,
        limits: { maxBytes: 1e6, timeoutMs: 20_000 },
        outDirs: [outDir],
        shiftKey: key,
        deps: {
          proxyHooks: { resolve: async () => '127.0.0.1', allowPrivate: true, allowedPorts: [port] },
          ca,
          pinned: { allowPorts: true },
          ...(unixSockets ? {} : { startProxy: standIn }),
        },
      });
    const [a, b] = await Promise.all([go(), go()]);
    const results = [a, b];
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    const other = results.find((r) => !r.ok);
    expect(other && !other.ok && other.reason).toMatch(/another fetch is running/);
  });

  it('sweeps quarantine folders a crashed call left behind', () => {
    mkdirSync(quarantineRoot, { recursive: true });
    const old = join(quarantineRoot, 'q-old');
    const fresh = join(quarantineRoot, 'q-fresh');
    mkdirSync(old);
    mkdirSync(fresh);
    sweepQuarantine(quarantineRoot, Date.now() + 2 * 3600_000);
    expect(readdirSync(quarantineRoot)).toEqual([]);
  });
});

baseDescribe('two-source (--mirror)', () => {
  const same = Buffer.from('the same bytes on both hosts\n');
  const other = Buffer.from('different bytes on the mirror\n');
  const mirror = () => `https://mirror.test:${port}`;
  const evil = () => `https://evil.test:${port}`;
  const list = () =>
    listOf(keyEntries(), {
      mirrorSources: [{ name: 'mirror', prefixes: [`${base()}/two/`, `${mirror()}/two/`] }],
    });
  const two = (r: FetchRequest, o: Parameters<typeof run>[1] = {}) => run(r, { list: list(), ...o });

  const mismatch = (b: FetchBody) => {
    expect(b.ok).toBe(false);
    if (b.ok) throw new Error('expected a failure');
    expect(b).toMatchObject({ status: 'verification_failed', exitCode: 3 });
    expect(b).not.toHaveProperty('file.sha256');
    expect(b.twoSource?.outcome).toBe('mismatch');
    return b;
  };

  beforeAll(() => {
    route('/two/same/x.zip', same);
    route('/two/a/y.zip', same);
    route('/two/b/y.zip', other);
    route('/two/big/x.zip', Buffer.alloc(5000, 1));
    route('/two/hang/x.zip', '', { hang: true });
    route('/two/redir/x.zip', '', { status: 302, headers: { location: `${mirror()}/two/same/x.zip` } });
    route('/plain/to-mirror.bin', '', {
      status: 302,
      headers: { location: `${mirror()}/two/same/to-mirror.bin` },
    });
    route('/two/same/to-mirror.bin', same);
    route('/plain/SUMS', `${sha256(same)}  to-mirror.bin\n`);
  });

  it('prints the SHA-256 and both URLs when the two hosts serve the same bytes, and notes both on the card', async () => {
    const a = `${base()}/two/same/x.zip`;
    const b = `${mirror()}/two/same/x.zip`;
    const body = await two({ url: a, mirror: b });
    expect(body).toMatchObject({
      ok: true,
      status: 'sources_agree',
      exitCode: 0,
      file: { name: 'x.zip', url: a, size: same.length, sha256: sha256(same) },
      twoSource: {
        outcome: 'match',
        sources: [
          { url: a, finalUrl: a, size: same.length, sha256: sha256(same) },
          { url: b, finalUrl: b, size: same.length, sha256: sha256(same) },
        ],
      },
    });
    expect(body).not.toHaveProperty('verification');
    const note = fetchNote(body);
    expect(note).toContain(a);
    expect(note).toContain(b);
    expect(note).toContain(sha256(same));
    expect(note).toMatch(/agree/);
    expect(note).toMatch(/Nothing was pinned/);
  });

  it('refuses with both digests and no result digest when the hosts serve different bytes', async () => {
    const a = `${base()}/two/a/y.zip`;
    const b = `${mirror()}/two/b/y.zip`;
    const out = join(outDir, `mismatch-${++n}.zip`);
    const body = mismatch(await two({ url: a, mirror: b, out }));
    expect(body.reason).toContain(sha256(same));
    expect(body.reason).toContain(sha256(other));
    expect(body.reason).toMatch(/neither digest is usable/);
    expect(body.twoSource?.sources).toEqual([
      { url: a, finalUrl: a, size: same.length, sha256: sha256(same) },
      { url: b, finalUrl: b, size: other.length, sha256: sha256(other) },
    ]);
    expect(existsSync(out)).toBe(false);
    const note = fetchNote(body);
    expect(note).toMatch(/differ/);
    for (const s of [a, b, sha256(same), sha256(other)]) expect(note).toContain(s);
  });

  it('refuses before any download when either host is outside the list', async () => {
    for (const r of [
      { url: `${evil()}/two/same/x.zip`, mirror: `${mirror()}/two/same/x.zip` },
      { url: `${base()}/two/same/x.zip`, mirror: `${evil()}/two/same/x.zip` },
      { url: `${base()}/elsewhere/x.zip`, mirror: `${mirror()}/two/same/x.zip` },
    ]) {
      seen.length = 0;
      const b = failed(await two(r));
      expect(b).toMatchObject({ status: 'refused', exitCode: 5, twoSource: { outcome: 'refused' } });
      expect(b.reason).toMatch(/not under a prefix/);
      expect(b.deskHint).toMatch(/mirrorSources/);
      expect(seen).toHaveLength(0);
      expect(fetchNote(b)).toContain(r.url);
      expect(fetchNote(b)).toContain(r.mirror);
    }
  });

  it('refuses two URLs on the same host', async () => {
    seen.length = 0;
    const b = failed(await two({ url: `${base()}/two/same/x.zip`, mirror: `${base()}/two/a/x.zip` }));
    expect(b).toMatchObject({ status: 'refused', exitCode: 5 });
    expect(b.reason).toMatch(/same host/);
    expect(seen).toHaveLength(0);
  });

  it('refuses two different file names, and --mirror together with another mode or --key', async () => {
    const a = `${base()}/two/same/x.zip`;
    const b = `${mirror()}/two/a/y.zip`;
    seen.length = 0;
    expect(failed(await two({ url: a, mirror: b })).reason).toMatch(/same file/);
    const m = `${mirror()}/two/same/x.zip`;
    for (const r of [
      { url: a, mirror: m, sig: `${base()}/two/same/x.zip.minisig` },
      { url: a, mirror: m, checksums: `${base()}/plain/SUMS` },
      { url: a, mirror: m, key: 'fixture-mini' },
      { url: a, mirror: m, checksumsSig: `${base()}/plain/SUMS.asc` },
    ]) {
      expect(failed(await two(r))).toMatchObject({ status: 'refused', exitCode: 5 });
    }
    expect(seen).toHaveLength(0);
  });

  it('a 404, an over-size file or a timeout on one source fails the call with no digest', async () => {
    const a = `${base()}/two/same/x.zip`;
    const nf = failed(await two({ url: a, mirror: `${mirror()}/two/none/x.zip` }));
    expect(nf).toMatchObject({ status: 'download_failed', exitCode: 4, twoSource: { outcome: 'failed' } });
    expect(nf.reason).toMatch(/404/);
    const big = failed(await two({ url: a, mirror: `${mirror()}/two/big/x.zip` }, { maxBytes: 1000 }));
    expect(big).toMatchObject({ status: 'download_failed', exitCode: 4 });
    expect(big.reason).toMatch(/size limit/);
    const slow = failed(await two({ url: a, mirror: `${mirror()}/two/hang/x.zip` }, { timeoutMs: 1200 }));
    expect(slow).toMatchObject({ status: 'download_failed', exitCode: 4 });
    expect(slow.reason).toMatch(/timed out/);
    for (const b of [nf, big, slow]) expect(b.twoSource?.sources.every((s) => !s.sha256)).toBe(true);
  });

  it('an over-size chunked file leaves no quarantine folder behind, however fast the call returns', async () => {
    // the mirror answers without a length, so the size limit is hit while the file is being written: the call must not
    // return (and remove its folder) before that file stream has closed
    const a = `${base()}/two/same/x.zip`;
    for (let i = 0; i < 25; i++) {
      const big = failed(await two({ url: a, mirror: `${mirror()}/two/big/x.zip` }, { maxBytes: 1000 }));
      expect(big.reason).toMatch(/size limit/);
      expect(existsSync(quarantineRoot) ? readdirSync(quarantineRoot) : []).toEqual([]);
    }
  });

  it('refuses when a redirect makes both downloads end on one host', async () => {
    const b = failed(await two({ url: `${base()}/two/redir/x.zip`, mirror: `${mirror()}/two/same/x.zip` }));
    expect(b).toMatchObject({ status: 'refused', exitCode: 5 });
    expect(b.reason).toMatch(/one source, not two/);
  });

  it('changes no pin, lockfile or registry state, and copies only a match to --out', async () => {
    const state = join(work, `state-${++n}`);
    mkdirSync(state);
    writeFileSync(join(state, 'toolchains.json'), '{"tools":[]}\n');
    writeFileSync(join(state, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
    const snap = () => ({
      state: readdirSync(state).map((f) => [f, readFileSync(join(state, f), 'utf8')]),
      quarantine: existsSync(quarantineRoot) ? readdirSync(quarantineRoot) : [],
      out: readdirSync(outDir).sort(),
    });
    const before = snap();
    const copy = `agree-${n}.zip`;
    const target = join(outDir, copy);
    const b = await two({
      url: `${base()}/two/same/x.zip`,
      mirror: `${mirror()}/two/same/x.zip`,
      out: target,
    });
    expect(b).toMatchObject({ ok: true, status: 'sources_agree', out: target });
    expect(readFileSync(target)).toEqual(same);
    expect(statSync(target).mode & 0o777).toBe(0o644 & ~process.umask());
    const after = snap();
    expect(after.state).toEqual(before.state);
    expect(after.quarantine).toEqual([]);
    expect(after.out.filter((f) => f !== copy)).toEqual(before.out);
  });

  it('keeps the existing modes as they were: the old allow-list, and a bare request is still refused', async () => {
    seen.length = 0;
    const b = failed(await two({ url: `${base()}/plain/to-mirror.bin`, checksums: `${base()}/plain/SUMS` }));
    expect(b).toMatchObject({ status: 'refused', exitCode: 5 });
    expect(b.reason).toMatch(/mirror\.test is not allowed/);
    expect(b).not.toHaveProperty('twoSource');
    expect(seen.some((s) => s.host.startsWith('mirror.test'))).toBe(false);
    const bare = failed(await two({ url: `${base()}/two/same/x.zip` }));
    expect(bare).toMatchObject({ status: 'refused', exitCode: 5 });
    expect(bare.reason).toBe(
      'give exactly one of --sig (a detached signature) or --checksums (a publisher checksum file)',
    );
    expect(bare).not.toHaveProperty('twoSource');
  });
});
