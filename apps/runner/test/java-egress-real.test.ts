import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type Server } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { connect, createServer as createTcpServer, type Server as TcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTcpBridge } from '../src/box/macos-launch.ts';
import { type EgressProxy, startEgressProxy } from '../src/sandbox/egress-proxy.ts';
import { jvmProxyArgs, withProxyEnv } from '../src/sandbox/java-proxy.ts';

/**
 * GWP-922: a real JVM with the environment the runner builds for a box reaches an allowed host through the real egress
 * proxy, is refused a host that is not allowed, goes to loopback directly, and answers a Basic proxy challenge for an
 * HTTPS tunnel (JDK 17 and 21). Skipped where no Java is installed.
 */

/** Every distinct Java (17 or newer) found: JAVA_HOME, PATH, /usr/lib/jvm. */
function findJavas(): { bin: string; major: number }[] {
  const candidates: string[] = [];
  if (process.env.JAVA_HOME) candidates.push(join(process.env.JAVA_HOME, 'bin', 'java'));
  for (const d of (process.env.PATH ?? '').split(delimiter)) if (d) candidates.push(join(d, 'java'));
  try {
    for (const d of readdirSync('/usr/lib/jvm')) candidates.push(join('/usr/lib/jvm', d, 'bin', 'java'));
  } catch {
    // no system JVMs
  }
  const byMajor = new Map<number, string>();
  for (const bin of candidates) {
    if (!existsSync(bin)) continue;
    const r = spawnSync(bin, ['-version'], {
      env: { PATH: '/usr/bin:/bin' },
      encoding: 'utf8',
      timeout: 20_000,
    });
    const m = /version "(\d+)/.exec(r.stderr ?? '');
    const major = m ? Number(m[1]) : 0;
    if (major >= 17 && !byMajor.has(major)) byMajor.set(major, bin);
  }
  return [...byMajor].map(([major, bin]) => ({ bin, major }));
}

const JAVAS = findJavas();

// the egress proxy listens on a Unix socket (refused inside some sandboxes)
const canListenUnix = await new Promise<boolean>((resolve) => {
  const s = createTcpServer();
  s.once('error', () => resolve(false));
  s.listen(join(realpathSync(mkdtempSync(join(tmpdir(), 'aom-jvu-'))), 'p.sock'), () =>
    s.close(() => resolve(true)),
  );
});

const PROBE = `
import java.io.InputStream;
import java.net.*;
import java.nio.charset.StandardCharsets;

public class Probe {
  public static void main(String[] args) {
    String user = System.getProperty("https.proxyUser");
    if (user != null) {
      String pass = System.getProperty("https.proxyPassword", "");
      // what Gradle registers from these properties
      Authenticator.setDefault(new Authenticator() {
        protected PasswordAuthentication getPasswordAuthentication() {
          if (getRequestorType() != RequestorType.PROXY) return null;
          return new PasswordAuthentication(user, pass.toCharArray());
        }
      });
    }
    for (String s : args) {
      try {
        HttpURLConnection c = (HttpURLConnection) new URL(s).openConnection();
        c.setConnectTimeout(10000);
        c.setReadTimeout(10000);
        int code = c.getResponseCode();
        InputStream in = code < 400 ? c.getInputStream() : c.getErrorStream();
        String body = in == null ? "" : new String(in.readAllBytes(), StandardCharsets.UTF_8);
        System.out.println("RESULT " + s + " " + code + " " + body.replace('\\n', ' '));
      } catch (Exception e) {
        System.out.println("RESULT " + s + " ERR " + e.toString().replace('\\n', ' '));
      }
    }
  }
}
`;

const USER = 'box-user';
const PASSWORD = 'gate-Secret-7f3a9c';

interface Gate {
  port: number;
  challenged: number;
  passed: number;
  server: TcpServer;
}

/** A test-only proxy front that asks for Basic and then passes the raw stream to the box bridge. */
function startGate(target: number): Promise<Gate> {
  const expected = Buffer.from(`${USER}:${PASSWORD}`).toString('base64');
  const gate: Gate = { port: 0, challenged: 0, passed: 0, server: undefined as unknown as TcpServer };
  gate.server = createTcpServer((c) => {
    let buf = Buffer.alloc(0);
    const onData = (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      c.off('data', onData);
      c.pause();
      const head = buf.subarray(0, end).toString('latin1');
      const given = /^proxy-authorization:\s*basic\s+(\S+)\s*$/im.exec(head)?.[1];
      if (given !== expected) {
        gate.challenged++;
        c.end(
          'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="box"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n',
        );
        return;
      }
      gate.passed++;
      const u = connect(target, '127.0.0.1', () => {
        u.write(buf);
        c.pipe(u).pipe(c);
        c.resume();
      });
      u.on('error', () => c.destroy());
      c.on('error', () => u.destroy());
    };
    c.on('data', onData);
  });
  return new Promise((r) =>
    gate.server.listen(0, '127.0.0.1', () => {
      gate.port = (gate.server.address() as { port: number }).port;
      r(gate);
    }),
  );
}

const listen = (s: Server | TcpServer, host: string): Promise<number> =>
  new Promise((resolve, reject) => {
    s.once('error', reject);
    s.listen(0, host, () => resolve((s.address() as { port: number }).port));
  });

describe.skipIf(JAVAS.length === 0 || !canListenUnix)('a real JVM with the box environment (GWP-922)', () => {
  const closers: (() => Promise<void> | void)[] = [];
  let dir = '';
  let trustStore = '';
  let httpPort = 0;
  let httpsPort = 0;
  let v6Port = 0;
  let proxy: EgressProxy;
  let bridgePort = 0;
  let gate: Gate;
  const direct: string[] = [];

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'aom-jvm-'));
    writeFileSync(join(dir, 'Probe.java'), PROBE);
    // a self-signed certificate for allowed.test; the trust store goes on the test's own java command line only
    const keytool = join(JAVAS[0]?.bin ?? '', '..', 'keytool');
    const kt = (args: string[]) => {
      const r = spawnSync(keytool, args, {
        encoding: 'utf8',
        env: { PATH: '/usr/bin:/bin' },
        timeout: 60_000,
      });
      if (r.status !== 0) throw new Error(`keytool ${args[0]}: ${r.stderr}`);
    };
    const ks = join(dir, 'origin.p12');
    kt([
      '-genkeypair',
      '-keystore',
      ks,
      '-storetype',
      'PKCS12',
      '-storepass',
      'changeit',
      '-alias',
      'o',
      '-keyalg',
      'RSA',
      '-keysize',
      '2048',
      '-dname',
      'CN=allowed.test',
      '-ext',
      'SAN=dns:allowed.test',
      '-validity',
      '2',
    ]);
    kt([
      '-exportcert',
      '-keystore',
      ks,
      '-storepass',
      'changeit',
      '-alias',
      'o',
      '-file',
      join(dir, 'o.cer'),
    ]);
    trustStore = join(dir, 'trust.p12');
    kt([
      '-importcert',
      '-noprompt',
      '-keystore',
      trustStore,
      '-storetype',
      'PKCS12',
      '-storepass',
      'changeit',
      '-alias',
      'o',
      '-file',
      join(dir, 'o.cer'),
    ]);

    const answer =
      (via: string) => (req: { headers: { host?: string }; url?: string }, res: { end(b: string): void }) => {
        if (via === 'direct') direct.push(req.headers.host ?? '');
        res.end(`origin-ok ${new URL(req.url ?? '/', 'http://origin').pathname}`);
      };
    const http = createHttpServer(answer('direct'));
    httpPort = await listen(http, '127.0.0.1');
    closers.push(() => void http.close());
    const https = createHttpsServer({ pfx: readFileSync(ks), passphrase: 'changeit' }, answer('tls'));
    httpsPort = await listen(https, '127.0.0.1');
    closers.push(() => void https.close());
    const v6 = createHttpServer(answer('direct'));
    v6Port = await listen(v6, '::1').catch(() => 0);
    closers.push(() => void v6.close());

    const socketPath = join(mkdtempSync(join(tmpdir(), 'aom-jvp-')), 'p.sock');
    proxy = await startEgressProxy({
      socketPath,
      allowedHosts: ['allowed.test'],
      allowPrivate: true,
      allowedPorts: [httpPort, httpsPort],
      resolve: async () => '127.0.0.1',
    });
    closers.push(() => proxy.close());
    const bridge = await startTcpBridge(socketPath);
    bridgePort = bridge.port;
    closers.push(() => bridge.close());
    gate = await startGate(bridgePort);
    closers.push(() => void gate.server.close());
  }, 120_000);

  afterAll(async () => {
    for (const c of closers.reverse()) await c();
  });

  /** `java Probe.java <urls>` with nothing but PATH, HOME, JAVA_HOME and the box proxy env. */
  function probe(
    bin: string,
    port: number,
    urls: string[],
    o: { extra?: string[]; jdkOptions?: string } = {},
  ): Promise<{ results: Map<string, string>; out: string }> {
    const env = withProxyEnv({ PATH: '/usr/bin:/bin', HOME: dir, JAVA_HOME: join(bin, '..', '..') }, port);
    if (o.jdkOptions !== undefined) env.JDK_JAVA_OPTIONS = o.jdkOptions;
    const args = [
      `-Djavax.net.ssl.trustStore=${trustStore}`,
      '-Djavax.net.ssl.trustStorePassword=changeit',
      '-Djavax.net.ssl.trustStoreType=PKCS12',
      ...(o.extra ?? []),
      join(dir, 'Probe.java'),
      ...urls,
    ];
    return new Promise((resolve) => {
      const p = spawn(bin, args, { env, cwd: dir });
      let out = '';
      p.stdout.on('data', (d) => {
        out += d;
      });
      p.stderr.on('data', (d) => {
        out += d;
      });
      p.on('close', () => {
        const results = new Map<string, string>();
        for (const line of out.split('\n')) {
          const m = /^RESULT (\S+) (.*)$/.exec(line);
          if (m?.[1] && m[2] !== undefined) results.set(m[1], m[2]);
        }
        resolve({ results, out });
      });
    });
  }

  for (const { bin, major } of JAVAS) {
    it(`JDK ${major}: allowed host through the proxy, refused host fails, loopback goes direct`, async () => {
      const allowedTls = `https://allowed.test:${httpsPort}/file`;
      const allowedPlain = `http://allowed.test:${httpPort}/file`;
      const refusedTls = `https://refused.test:${httpsPort}/x`;
      const refusedPlain = `http://refused.test:${httpPort}/x`;
      const loop = [`http://127.0.0.1:${httpPort}/l`, `http://localhost:${httpPort}/l`];
      if (v6Port) loop.push(`http://[::1]:${v6Port}/l`);
      direct.length = 0;
      const { results, out } = await probe(bin, bridgePort, [
        allowedTls,
        allowedPlain,
        refusedTls,
        refusedPlain,
        ...loop,
      ]);
      // (a) through CONNECT and as a plain proxied request
      expect(results.get(allowedTls), out).toBe('200 origin-ok /file');
      expect(results.get(allowedPlain), out).toBe('200 origin-ok /file');
      // (b) the proxy refuses a host that is not allowed
      expect(results.get(refusedTls), out).toMatch(/ERR .*Unable to tunnel through proxy.*403/);
      expect(results.get(refusedPlain), out).toMatch(/^403 /);
      expect(proxy.denied()).toContain('refused.test');
      // (c) loopback answered, and never through the proxy
      for (const u of loop) expect(results.get(u), `${u}\n${out}`).toBe('200 origin-ok /l');
      expect(direct.filter((h) => !h.startsWith('allowed.test'))).toHaveLength(loop.length);
      for (const h of proxy.asked()) expect(['127.0.0.1', 'localhost', '::1', '[::1]']).not.toContain(h);
      // (e) the launcher names what it picked up: host, port and switches, no credential
      expect(out).toContain(`NOTE: Picked up JDK_JAVA_OPTIONS: ${jvmProxyArgs(bridgePort).join(' ')}`);
      expect(out).not.toMatch(/proxyPassword|proxyUser/);
    }, 120_000);

    it(`JDK ${major}: Basic sign-in to the proxy works for an HTTPS tunnel; without the runner's switch it does not`, async () => {
      const allowedTls = `https://allowed.test:${httpsPort}/file`;
      const allowedPlain = `http://allowed.test:${httpPort}/file`;
      const creds = [`-Dhttps.proxyUser=${USER}`, `-Dhttps.proxyPassword=${PASSWORD}`];
      const before = { ...gate };
      const ok = await probe(bin, gate.port, [allowedTls, allowedPlain], { extra: creds });
      expect(ok.results.get(allowedTls), ok.out).toBe('200 origin-ok /file');
      expect(ok.results.get(allowedPlain), ok.out).toBe('200 origin-ok /file');
      expect(gate.challenged).toBeGreaterThan(before.challenged);
      expect(gate.passed).toBeGreaterThan(before.passed);
      // (e) the password is on the command line only, never in the JVM's output
      expect(ok.out).not.toContain(PASSWORD);
      // negative control: the JDK default (Basic off for tunnels) fails the same request
      const withoutSwitch = jvmProxyArgs(gate.port)
        .filter((a) => !a.includes('disabledSchemes'))
        .join(' ');
      const off = await probe(bin, gate.port, [allowedTls], { extra: creds, jdkOptions: withoutSwitch });
      // (the JDK either throws "Unable to tunnel ... 407" or hands back the 407 itself)
      expect(off.results.get(allowedTls), off.out).toMatch(/^407 |^ERR .*407/);
      expect(off.out).not.toContain(PASSWORD);
    }, 120_000);
  }
});
