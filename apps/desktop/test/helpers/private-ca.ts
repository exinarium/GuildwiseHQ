import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const hasOpenssl = spawnSync('openssl', ['version']).status === 0;

export interface TestPki {
  dir: string;
  /** Authority A and B (PEM), and a server certificate for 127.0.0.1 signed by each. */
  caA: string;
  caB: string;
  serverA: { key: string; cert: string };
  serverB: { key: string; cert: string };
  /** A's certificate as DER, and A's private key as PKCS#8 PEM and DER. */
  caADer: Buffer;
  keyA: string;
  keyADer: Buffer;
}

/** Two private authorities and certificates for 127.0.0.1, made with openssl at test time. */
export function makePki(): TestPki {
  const dir = mkdtempSync(join(tmpdir(), 'guildwise-pki-'));
  const run = (args: string[]) => {
    const r = spawnSync('openssl', args, { cwd: dir, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(r.stderr);
  };
  const ec = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes'];
  writeFileSync(join(dir, 'ext.cnf'), 'subjectAltName=IP:127.0.0.1\n');
  for (const [n, name] of [
    ['a', 'Acme Internal Root CA'],
    ['b', 'Other Root CA'],
  ] as const) {
    run([
      'req',
      '-x509',
      ...ec,
      '-keyout',
      `ca-${n}.key`,
      '-out',
      `ca-${n}.pem`,
      '-days',
      '30',
      '-subj',
      `/CN=${name}/O=Acme Ltd`,
    ]);
    run(['req', ...ec, '-keyout', `srv-${n}.key`, '-out', `srv-${n}.csr`, '-subj', '/CN=127.0.0.1']);
    run([
      'x509',
      '-req',
      '-in',
      `srv-${n}.csr`,
      '-CA',
      `ca-${n}.pem`,
      '-CAkey',
      `ca-${n}.key`,
      '-CAcreateserial',
      '-out',
      `srv-${n}.pem`,
      '-days',
      '30',
      '-extfile',
      'ext.cnf',
    ]);
  }
  run(['x509', '-in', 'ca-a.pem', '-outform', 'DER', '-out', 'ca-a.der']);
  run(['pkcs8', '-topk8', '-nocrypt', '-in', 'ca-a.key', '-out', 'ca-a.p8.pem']);
  run(['pkcs8', '-topk8', '-nocrypt', '-in', 'ca-a.key', '-outform', 'DER', '-out', 'ca-a.p8.der']);
  const read = (f: string) => readFileSync(join(dir, f), 'utf8');
  return {
    dir,
    caA: read('ca-a.pem'),
    caB: read('ca-b.pem'),
    serverA: { key: read('srv-a.key'), cert: read('srv-a.pem') },
    serverB: { key: read('srv-b.key'), cert: read('srv-b.pem') },
    caADer: readFileSync(join(dir, 'ca-a.der')),
    keyA: read('ca-a.p8.pem'),
    keyADer: readFileSync(join(dir, 'ca-a.p8.der')),
  };
}

/** What openssl itself says about a certificate file, to compare with what the app shows. */
export function opensslFacts(dir: string, file: string): { fingerprint: string; endDate: string } {
  const out = (...args: string[]) =>
    spawnSync('openssl', ['x509', '-noout', ...args, '-in', file], {
      cwd: dir,
      encoding: 'utf8',
    }).stdout.trim();
  return {
    fingerprint: out('-fingerprint', '-sha256').replace(/^.*Fingerprint=/, ''),
    endDate: out('-enddate').replace('notAfter=', ''),
  };
}

export interface TestServer {
  origin: string;
  server: Server;
  close(): Promise<void>;
}

/** An https server on 127.0.0.1 with these routes: the installer script, a progress POST and a downloadable file. */
export function listen(
  tls: { key: string; cert: string },
  body: Buffer = Buffer.from('payload'),
): Promise<TestServer> {
  const server = createServer(tls, (req, res) => {
    if (req.url?.startsWith('/install/app/')) return void res.end('#!/bin/bash\necho installer\n');
    if (req.url === '/desktop/progress') return void res.end(JSON.stringify({ guideSent: true }));
    if (req.url === '/redirect') {
      res.writeHead(302, { location: '/install/app/linux.sh' });
      return void res.end();
    }
    res.end(body);
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      resolve({
        origin: `https://127.0.0.1:${port}`,
        server,
        close: () => new Promise((r) => server.close(() => r())),
      });
    }),
  );
}
