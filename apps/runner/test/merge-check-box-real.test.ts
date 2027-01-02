import { spawn as nodeSpawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { capture } from '../src/checks/run.ts';
import { HOME_SECRET_ENTRIES } from '../src/devops/home-secrets.ts';
import { type BoxSpec, boxEnv, boxLaunch, prepareBoxDir } from '../src/merge-check/box.ts';
import { approvedPrograms } from '../src/merge-check/programs.ts';
import { envOutputNames, forbiddenBoxEnvNames } from './helpers/box-env-rule.ts';

/**
 * The sealed box on the real host: nested bubblewrap and Unix-socket listen do not work inside an agent sandbox, so this
 * file runs only with AOM_BOX_REAL=1, outside any sandbox:
 *   AOM_BOX_REAL=1 pnpm --filter @aom/runner exec vitest run test/merge-check-box-real.test.ts
 * Programs that are not installed on the host (Postgres, nginx, an assistant CLI) are skipped with the reason printed.
 */
const REAL = process.env.AOM_BOX_REAL === '1' && process.platform === 'linux';

describe.skipIf(!REAL)('merge-check box on the real host', () => {
  let work: string;
  let checkout: string;
  let boxDir: string;
  let declared: Server;
  let declaredPort = 0;
  const programs = REAL ? approvedPrograms({ pathVar: process.env.PATH ?? '', home: homedir() }) : [];

  beforeAll(async () => {
    work = mkdtempSync(join(tmpdir(), 'mc-real-'));
    checkout = join(work, 'checkout');
    boxDir = join(work, 'box');
    mkdirSync(checkout, { recursive: true });
    spawnSync('git', ['init', '-q', checkout]);
    spawnSync('git', ['-C', checkout, 'remote', 'add', 'origin', 'https://example.com/x.git']);
    writeFileSync(join(checkout, 'a.txt'), 'a\n');
    spawnSync('git', ['-C', checkout, 'add', '.']);
    spawnSync('git', ['-C', checkout, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'a']);
    prepareBoxDir(boxDir, programs);
    declared = createServer((s) => s.end('declared-ok\n'));
    await new Promise<void>((r) => declared.listen(0, '127.0.0.1', r));
    declaredPort = (declared.address() as { port: number }).port;
  });

  afterAll(() => {
    declared?.close();
    rmSync(work, { recursive: true, force: true });
  });

  const run = async (script: string, services: Array<{ name: string; host: string; port: number }> = []) => {
    const spec: BoxSpec = {
      boxDir,
      checkout,
      gitEntries: [],
      toolchainDirs: [],
      cacheRoot: null,
      mode: 'suite',
      programs,
      tmpfsMb: 256,
      cwd: '.',
    };
    const l = await boxLaunch({
      spec,
      forbidden: {
        realHome: homedir(),
        dataDir: join(homedir(), '.aom-runner'),
        allowedInData: [],
        extra: [],
      },
      env: boxEnv({ pathDirs: [], cacheEnv: {}, offline: {}, host: {} }),
      argv: ['bash', '-c', script],
      services,
      wrap: (a) => a,
    });
    const r = await capture(l, checkout, 120_000, undefined, nodeSpawn);
    l.forwards?.close();
    return { code: r.exitCode, out: r.output };
  };

  it('cannot read the owner home, sign-ins, SSH keys or runner secrets', async () => {
    const paths = [
      join(homedir(), '.bashrc'),
      ...HOME_SECRET_ENTRIES.map((e) => join(homedir(), e)),
      join(homedir(), '.codex'),
      join(homedir(), '.gemini'),
      join(homedir(), '.config/opencode'),
      join(homedir(), '.local/share/opencode'),
      join(homedir(), '.aom-runner/secrets'),
      join(homedir(), '.aom-runner/config.json'),
    ];
    for (const p of paths) {
      const r = await run(`ls -la ${JSON.stringify(p)} || cat ${JSON.stringify(p)}`);
      expect(r.code, `${p} must not be readable: ${r.out}`).not.toBe(0);
    }
    const env = await run('env');
    expect(env.code, env.out).toBe(0);
    const names = envOutputNames(env.out);
    expect(names).toContain('PATH'); // the env output was parsed: an empty output must not pass
    expect(forbiddenBoxEnvNames(names)).toEqual([]);
  });

  it('cannot push and cannot reach an undeclared host', async () => {
    expect((await run('git push origin HEAD:refs/heads/x')).code).not.toBe(0);
    expect((await run('exec 3<>/dev/tcp/1.1.1.1/443')).code).not.toBe(0);
  });

  it('reaches a declared test service', async () => {
    const r = await run(`exec 3<>/dev/tcp/127.0.0.1/${declaredPort}; cat <&3`, [
      { name: 'probe', host: '127.0.0.1', port: declaredPort },
    ]);
    expect(r.out).toContain('declared-ok');
  });

  it('can start a nested bubblewrap and listen on a Unix socket', async () => {
    expect((await run('bwrap --ro-bind / / --unshare-net true')).code).toBe(0);
    const sock = await run(
      'python3 -c \'import socket;s=socket.socket(socket.AF_UNIX);s.bind("/tmp/x.sock");s.listen(1);c=socket.socket(socket.AF_UNIX);c.connect("/tmp/x.sock");print("unix-ok")\'',
    );
    expect(sock.out).toContain('unix-ok');
  });

  it('can start a throw-away Postgres and nginx (when installed)', async (ctx) => {
    const pg = programs.find((p) => p.id === 'postgres');
    const ng = programs.find((p) => p.id === 'nginx');
    if (pg?.state !== 'found' && ng?.state !== 'found') {
      console.log('skipped: neither postgres nor nginx is installed on this host');
      ctx.skip();
    }
    if (pg?.state === 'found') {
      const r = await run(
        'initdb -D /tmp/pg -A trust >/dev/null && pg_ctl -D /tmp/pg -o "-k /tmp -c listen_addresses=127.0.0.1 -p 55432" -w start >/dev/null && psql -h /tmp -p 55432 -d postgres -tAc "select 1"; pg_ctl -D /tmp/pg stop >/dev/null',
      );
      expect(r.out).toContain('1');
    } else console.log('skipped postgres: not installed');
    if (ng?.state === 'found') {
      const conf =
        'mkdir -p /tmp/ng/logs && printf "pid /tmp/ng/pid;events{}http{access_log off;client_body_temp_path /tmp/ng;server{listen 127.0.0.1:58080;return 200 nginx-ok;}}" > /tmp/ng/conf';
      const r = await run(
        `${conf} && nginx -p /tmp/ng -c /tmp/ng/conf -e stderr && sleep 0.5 && exec 3<>/dev/tcp/127.0.0.1/58080 && printf 'GET / HTTP/1.0\\r\\n\\r\\n' >&3 && cat <&3; nginx -p /tmp/ng -c /tmp/ng/conf -e stderr -s stop`,
      );
      expect(r.out).toContain('nginx-ok');
    } else console.log('skipped nginx: not installed');
  });

  it('runs each approved assistant CLI that is installed, without a sign-in', async () => {
    for (const id of ['claude', 'codex', 'gemini', 'opencode'] as const) {
      const p = programs.find((x) => x.id === id);
      if (p?.state !== 'found') {
        console.log(`skipped ${id}: not installed`);
        continue;
      }
      const name = p.links[0]?.name ?? id;
      const r = await run(`${name} --version`);
      expect(r.code, `${id}: ${r.out}`).toBe(0);
    }
  });

  it('the box folder holds only the throw-away HOME and test root', async () => {
    const r = await run('echo "$HOME"; ls /home 2>&1; ls /root 2>&1');
    expect(r.out).toContain('/tmp/home');
    expect(r.out).not.toContain(homedir().split('/').pop() as string);
  });
});
