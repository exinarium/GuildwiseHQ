import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { dirname, join } from 'node:path';
import { crc32 } from 'node:zlib';
import { BUILTIN_ROLES } from '@aom/shared';
import { afterAll, describe, expect, it } from 'vitest';
import { ClaudeCodeAdapter } from '../src/adapters/claude-code.ts';
import { probeHarnessSandbox } from '../src/adapters/harness-session.ts';
import { probeBwrap } from '../src/box/bwrap.ts';
import { BEDROCK_BOX_AUTH, type BedrockBoxAuth } from '../src/box/launch.ts';
import { ClaudeRuntimeConfigSchema } from '../src/config.ts';
import type { BackendConfig } from '../src/direct/store.ts';
import { runnerPaths } from '../src/paths.ts';
import { ensureSandbox } from '../src/sandbox/sandbox.ts';
import { boxEmptyFile, refusedCredentialKeys } from './aws-box-files.ts';
import { binHome } from './bin-home.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

/**
 * GWP-521 with the real bubblewrap (skipped without it):
 * - the guard (AC 2, design test 7b): a DevOps box on Bedrock, inner and outer, started by the adapter with a stand-in `claude`
 *   that writes its own environment (`/proc/self/environ`), its arguments and a search of every file the box can read (a
 *   walk of `/` without /proc, /sys and /dev), grepping the ones written since the run started, for this run's credential
 *   values (new in every run, so no older file can hold one). None of them is found; a canary written into a read-only
 *   folder the box shows is found, so a broken search cannot pass;
 * - opt-in (design test 9, `AOM_CLAUDE_REAL_BIN`): the real Claude Code in the inner box on Bedrock, against a fake Bedrock
 *   on this workstation behind the runner's route. It shows which path, headers and body keys Claude Code sends, and that its
 *   bearer reaches the route: the fake sees only the runner's signature.
 * - GWP-560: the route admits the bearer in one header only (`BEDROCK_BOX_AUTH`), so the shipped-mode case passing proves the
 *   binary sent exactly that header; the other mode runs too, for the record. Each case prints a `GWP-560 finding:` line with
 *   the binary's version (read outside the box), the mode, whether a reply came and what the route saw (header names only).
 *   The stand-in guard also checks that the box holds only the placeholder bearer.
 */

const bwrapOk = process.platform === 'linux' && probeBwrap().ok && probeHarnessSandbox().ok;
const REAL = process.env.AOM_CLAUDE_REAL_BIN;
const realOk = bwrapOk && !!REAL && existsSync(REAL);

const servers: Server[] = [];
afterAll(() => {
  for (const s of servers) s.close();
});

const MODEL = 'us.anthropic.claude-haiku-4-5-20251001-v1:0';
// The credential values are new in every run: a file can hold one only if it was written after this point, and any write
// (also a create, rename, link or chmod) sets the file's ctime, which no process can set back. Taken before the values
// exist, minus 2 s for the clock's granularity.
const SINCE = Math.floor(Date.now() / 1000) - 2;
const RUN = randomBytes(4).toString('hex');
const SENTINEL = {
  accessKeyId: `AKIASENT${RUN.toUpperCase()}`,
  secretAccessKey: `SENTINEL-SECRET-${RUN}`,
  sessionToken: `SENTINEL-SESSION-${RUN}`,
  bearerToken: `SENTINEL-BEARER-${RUN}`,
};
const VALUES = Object.values(SENTINEL);
const CRED_KEY = /^AWS_(ACCESS|SECRET|SESSION|BEARER|PROFILE|SHARED|CONFIG|WEB_IDENTITY|CONTAINER)/;
/** The positive control: a file written into a read-only folder the box shows must be found by the same search. */
const CANARY = `CANARY-${RUN}`;

/** A pattern the stand-in's own file (readable in the box) does not contain: split in two shell words. */
const shellPattern = (v: string) => `-e '${v.slice(0, 4)}''${v.slice(4)}'`;

// Every regular file the box can read (a walk of `/` without /proc, /sys and /dev; find, like grep -r, follows no
// symlink and crosses the box's bind mounts), its content searched when it changed since SINCE. Reading the content of
// the whole box (the host's /usr is bound in) took longer than the case's limit on a CI image with a large /usr.
const STANDIN = `#!/bin/sh
out="$PWD/out.txt"
changed="$PWD/changed.lst"
{ echo ENV-BEGIN
  tr '\\0' '\\n' < /proc/self/environ
  echo ENV-END
  # GWP-665: the size of each AWS file the box sees (the runner removes its empty file when the session ends)
  for p in "$AWS_CONFIG_FILE" "$AWS_SHARED_CREDENTIALS_FILE"; do
    if [ -n "$p" ] && [ -f "$p" ]; then echo "SIZE $p $(wc -c < "$p" | tr -d ' ')"; else echo "SIZE $p none"; fi
  done
  for a in "$@"; do echo "ARG=$a"; done
  t0=$(date +%s%N)
  find / \\( -path /proc -o -path /sys -o -path /dev \\) -prune -o -type f -newerct @${SINCE} -print0 > "$changed" 2>/dev/null
  t1=$(date +%s%N)
  echo "WALK-MS=$(( (t1 - t0) / 1000000 ))"
  xargs -0 -r grep -IlF ${VALUES.map(shellPattern).join(' ')} -- < "$changed" 2>/dev/null | sed 's/^/HIT=/'
  xargs -0 -r grep -IlF ${shellPattern(CANARY)} -- < "$changed" 2>/dev/null | sed 's/^/CANARY=/'
  echo DONE
} > "$out" 2>&1
exit 0
`;

async function setup() {
  const home = realpathSync(tmp('aom-bbgr-home-'));
  const policy = join(home, '.config', 'aom-runner');
  mkdirSync(policy, { recursive: true });
  const paths = runnerPaths(join(home, '.aom-runner'));
  const sb = await ensureSandbox(paths, '019e3f6a-7b1c-7a2d-8c3e-0123456789a1', 'Forge');
  const requestId = '019e3f6a-7b1c-7a2d-8c3e-0123456789b2';
  const cwd = join(sb.root, 'devops', requestId);
  mkdirSync(cwd, { recursive: true });
  return { home, policy, paths, sb, requestId, cwd };
}

async function startBox(o: {
  level: 'inner' | 'outer';
  bin: string;
  fields: Record<string, string>;
  pathVar?: string;
  bedrockAuth?: BedrockBoxAuth;
  /** Each refusal of the box's proxy as it happens (host, or host and path). */
  onDeny?: (host: string) => void;
  /** The session once started (the caller may stop it early). */
  onSession?: (session: { stop(reason: string): Promise<void> }) => void;
}) {
  const s = await setup();
  const config = {
    id: 'bedrock',
    source: 'workstation',
    fields: o.fields,
    models: [],
  } as unknown as BackendConfig;
  const adapter = new ClaudeCodeAdapter(
    ClaudeRuntimeConfigSchema.parse({ bin: o.bin, sandbox: 'required', authMode: 'default' }),
    s.paths,
    {
      home: s.home,
      ...(o.pathVar ? { pathVar: o.pathVar } : {}),
      providers: { getBackend: (id: string) => (id === 'bedrock' ? config : undefined), endpoints: () => [] },
      proxyTest: { allowPrivate: true, ...(o.onDeny ? { onDeny: o.onDeny } : {}) },
      ...(o.bedrockAuth ? { bedrockAuth: o.bedrockAuth } : {}),
    } as never,
  );
  const saved = { policy: process.env.AOM_RUNNER_POLICY_DIR, env: { ...process.env } };
  process.env.AOM_RUNNER_POLICY_DIR = s.policy;
  process.env.AOM_CLAUDE_SMOKE = '1';
  // the runner's own environment holds them too: nothing is inherited into the box
  process.env.AWS_ACCESS_KEY_ID = SENTINEL.accessKeyId;
  process.env.AWS_SECRET_ACCESS_KEY = SENTINEL.secretAccessKey;
  process.env.AWS_SESSION_TOKEN = SENTINEL.sessionToken;
  process.env.AWS_BEARER_TOKEN_BEDROCK = SENTINEL.bearerToken;
  try {
    const session = await adapter.start({
      shiftId: '019e3f6a-7b1c-7a2d-8c3e-0123456789c3',
      prompt: 'Say hello.',
      instructionsMarkdown: '',
      kind: 'devops',
      cwd: s.cwd,
      sandbox: s.sb,
      agent: {
        agentId: 'a',
        name: 'Forge',
        roleKey: 'devops',
        seniority: 'senior',
        runtime: 'claude-code',
        model: `bedrock:${MODEL}`,
        skills: [],
        permissions: BUILTIN_ROLES.find((r) => r.key === 'devops')?.permissions,
        isDevops: true,
      },
      env: {
        PATH: '/usr/bin:/bin',
        AWS_ACCESS_KEY_ID: SENTINEL.accessKeyId,
        AWS_SECRET_ACCESS_KEY: SENTINEL.secretAccessKey,
        AWS_SESSION_TOKEN: SENTINEL.sessionToken,
      },
      addDirs: [],
      readDirs: [],
      maxShiftMinutes: 5,
      boxRequestId: s.requestId,
      ceilingRoots: [],
      ...(o.level === 'inner'
        ? { devopsBox: true }
        : {
            devopsGuard: {
              sessionRef: 's',
              shiftKind: 'devops',
              protectedBranches: [],
              approvedCommands: [],
              access: { allowInstall: false, allowDocker: false, allowedPaths: [] },
            },
          }),
    } as never);
    o.onSession?.(session);
    let out = '';
    for await (const e of session.events()) out += `${JSON.stringify(e)}\n`;
    return { ...s, events: out };
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved.env)) delete process.env[k];
    Object.assign(process.env, saved.env);
  }
}

describe.skipIf(!bwrapOk)('the guard with the real bubblewrap: a DevOps box on Bedrock (AC 2)', () => {
  for (const level of ['inner', 'outer'] as const)
    it(`${level} box: no credential in its environment, its arguments or anything it can read`, async () => {
      const dir = binHome();
      const bin = join(dir, 'claude');
      writeFileSync(bin, STANDIN);
      chmodSync(bin, 0o755);
      // bound read-only into the box as the CLI's folder
      writeFileSync(join(dir, 'canary.txt'), `${CANARY}\n`);
      const r = await startBox({
        level,
        bin,
        fields: {
          region: 'us-east-1',
          accessKeyId: SENTINEL.accessKeyId,
          secretAccessKey: SENTINEL.secretAccessKey,
          sessionToken: SENTINEL.sessionToken,
        },
      });
      const outFile = join(r.cwd, 'out.txt');
      expect(existsSync(outFile), r.events).toBe(true);
      const out = readFileSync(outFile, 'utf8');
      expect(out).toContain('DONE');
      process.stdout.write(`bedrock-box-guard-real BEFORE ${level}: walk ${/^WALK-MS=(\d+)$/m.exec(out)?.[1]} ms\n`);
      const env = out.slice(out.indexOf('ENV-BEGIN'), out.indexOf('ENV-END'));
      expect(env).toContain('CLAUDE_CODE_USE_BEDROCK=1');
      expect(env).toContain('AWS_REGION=us-east-1');
      // GWP-665: the two AWS file pins must be the runner's own empty file, as the box saw it (path and size)
      const envMap = new Map(
        env
          .split('\n')
          .filter((l) => l.includes('='))
          .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)] as const),
      );
      const emptyFile = boxEmptyFile(dirname(r.sb.home), level, r.requestId);
      expect(envMap.get('AWS_CONFIG_FILE')).toBe(emptyFile);
      expect(envMap.get('AWS_SHARED_CREDENTIALS_FILE')).toBe(emptyFile);
      const sizes = new Map<string, number>();
      for (const l of out.split('\n')) {
        const m = /^SIZE (.+) (\d+|none)$/.exec(l);
        if (m?.[2] !== undefined && m[2] !== 'none') sizes.set(m[1] ?? '', Number(m[2]));
      }
      expect(sizes.get(emptyFile), out).toBe(0);
      expect(
        refusedCredentialKeys(Object.fromEntries(envMap), CRED_KEY, emptyFile, (p) => sizes.get(p)),
        out,
      ).toEqual([]);
      for (const v of VALUES) expect(out, `the box saw ${v}`).not.toContain(v);
      expect(out.split('\n').filter((l) => l.startsWith('HIT='))).toEqual([]);
      // the search works: it found the canary, and only it
      const canary = out.split('\n').filter((l) => l.startsWith('CANARY='));
      expect(canary, out).toHaveLength(1);
      expect(canary[0]).toMatch(/\/canary\.txt$/);
      // GWP-560 (AC 5): only the placeholder is visible, in the shipped mode's variable, and it is the only sk-ant- value
      expect(BEDROCK_BOX_AUTH).toBe('x-api-key');
      const placeholder = /^ANTHROPIC_CUSTOM_HEADERS=x-api-key: (sk-ant-br-box-[A-Za-z0-9_-]+)$/m.exec(
        env,
      )?.[1];
      expect(placeholder, env).toBeTruthy();
      expect(env).not.toMatch(/^ANTHROPIC_AUTH_TOKEN=/m);
      expect(new Set(env.match(/sk-ant-[A-Za-z0-9_-]+/g))).toEqual(new Set([placeholder]));
    }, 180_000);
});

/** One AWS event-stream frame with string headers. */
function frame(headers: Record<string, string>, payload: Buffer): Buffer {
  const hs = Buffer.concat(
    Object.entries(headers).map(([k, v]) => {
      const name = Buffer.from(k);
      const val = Buffer.from(v);
      const len = Buffer.alloc(2);
      len.writeUInt16BE(val.length);
      return Buffer.concat([Buffer.from([name.length]), name, Buffer.from([7]), len, val]);
    }),
  );
  const total = 12 + hs.length + payload.length + 4;
  const prelude = Buffer.alloc(8);
  prelude.writeUInt32BE(total, 0);
  prelude.writeUInt32BE(hs.length, 4);
  const pcrc = Buffer.alloc(4);
  pcrc.writeUInt32BE(crc32(prelude));
  const head = Buffer.concat([prelude, pcrc, hs, payload]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(head));
  return Buffer.concat([head, crc]);
}

const chunk = (event: unknown): Buffer =>
  frame(
    { ':message-type': 'event', ':event-type': 'chunk', ':content-type': 'application/json' },
    Buffer.from(JSON.stringify({ bytes: Buffer.from(JSON.stringify(event)).toString('base64') })),
  );

const ANSWER = (text: string) =>
  Buffer.concat([
    chunk({
      type: 'message_start',
      message: {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: MODEL,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 3, output_tokens: 1 },
      },
    }),
    chunk({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    chunk({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }),
    chunk({ type: 'content_block_stop', index: 0 }),
    chunk({
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: 2 },
    }),
    chunk({ type: 'message_stop' }),
  ]);

type Seen = Array<{ url: string; headers: IncomingHttpHeaders; keys: string[] }>;

type RealRun = { seen: Seen; events: string; deny: string[]; refused: string[]; stopped: string | undefined };

/**
 * A refusal that ends the run: a model call refused at the route (its path), never a startup lookup such as
 * `/inference-profiles` (refused on purpose; Claude Code does without it) or another host.
 */
const modelPathRefused = (host: string) => /\/model\//.test(host);

/**
 * GWP-560: one run of the real binary in the inner box with the route in the given mode. The proxy's deny line (header names
 * and the auth scheme only) is collected from stderr, so a refused bearer says which header did arrive. A refused bearer or
 * model path stops the session at once (Claude Code would retry until the test's time limit otherwise).
 */
async function realRun(mode: BedrockBoxAuth): Promise<RealRun> {
  const seen: Seen = [];
  const up = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (c: Buffer) => parts.push(c));
    req.on('end', () => {
      let keys: string[] = [];
      try {
        keys = Object.keys(JSON.parse(Buffer.concat(parts).toString('utf8')));
      } catch {}
      seen.push({ url: req.url ?? '', headers: req.headers, keys });
      if (req.url?.endsWith('/invoke-with-response-stream')) {
        res.writeHead(200, { 'content-type': 'application/vnd.amazon.eventstream' });
        res.end(ANSWER('BEDROCK-BOX-OK'));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          model: MODEL,
          content: [{ type: 'text', text: 'BEDROCK-BOX-OK' }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 3, output_tokens: 2 },
        }),
      );
    });
  });
  servers.push(up);
  await new Promise<void>((r) => up.listen(0, '127.0.0.1', () => r()));
  const baseUrl = `http://127.0.0.1:${(up.address() as { port: number }).port}`;
  const deny: string[] = [];
  const refused: string[] = [];
  let stopped: string | undefined;
  let stopSession: (() => void) | undefined;
  const stop = (why: string) => {
    stopped ??= why;
    stopSession?.();
  };
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((c: string | Uint8Array, ...rest: never[]) => {
    const text = String(c);
    for (const l of text.split('\n'))
      if (l.includes('bearer expected in')) {
        deny.push(l);
        stop('bearer refused');
      }
    return write(c, ...rest);
  }) as typeof process.stderr.write;
  try {
    const r = await startBox({
      level: 'inner',
      bin: REAL as string,
      bedrockAuth: mode,
      fields: {
        region: 'us-east-1',
        baseUrl,
        accessKeyId: SENTINEL.accessKeyId,
        secretAccessKey: SENTINEL.secretAccessKey,
      },
      onDeny: (host) => {
        refused.push(host);
        if (modelPathRefused(host)) stop(`model path refused: ${host}`);
      },
      onSession: (session) => {
        stopSession = () => void session.stop(stopped ?? 'refused');
        if (stopped) stopSession();
      },
    });
    return { seen, events: r.events, deny, refused, stopped };
  } finally {
    process.stderr.write = write;
  }
}

/** Every request that reached the fake Bedrock was signed by the runner, never carrying the box's header. */
function expectSignedOnly(seen: Seen): void {
  for (const s of seen) {
    expect(s.url).toMatch(
      // the model id as Claude Code sends it: the colon as is (2.1.332) or %-encoded
      /^\/model\/us\.anthropic\.claude-haiku-4-5-20251001-v1(:|%3A)0\/invoke(-with-response-stream)?$/,
    );
    expect(String(s.headers.authorization)).toMatch(
      new RegExp(`^AWS4-HMAC-SHA256 Credential=${SENTINEL.accessKeyId}/`),
    );
    expect(s.headers['x-api-key']).toBeUndefined();
  }
}

const finding = (version: string, mode: BedrockBoxAuth, r: RealRun) =>
  `GWP-560 finding: claude ${version}; mode ${mode}; reply ${r.events.includes('BEDROCK-BOX-OK') ? 'yes' : 'no'}; route saw ${
    r.deny.length ? r.deny.map((l) => l.slice(l.indexOf('present:'))).join(' | ') : 'admitted'
  }; refused ${r.refused.length ? r.refused.join(', ') : 'nothing'}${r.stopped ? `; stopped early (${r.stopped})` : ''}\n`;

describe.skipIf(!realOk)(
  'opt-in: the real Claude Code in the inner box on Bedrock (design test 9, GWP-560)',
  () => {
    // read outside the box, before anything starts
    const version = realOk
      ? execFileSync(REAL as string, ['--version'], { encoding: 'utf8', timeout: 30_000 }).trim()
      : '';

    it(`the shipped mode (${BEDROCK_BOX_AUTH}): the binary sends exactly that header; the fake sees only the runner's signature`, async () => {
      const r = await realRun(BEDROCK_BOX_AUTH);
      process.stdout.write(finding(version, BEDROCK_BOX_AUTH, r));
      // what Claude Code sent, for the record
      process.stdout.write(
        `GWP-560 real binary: ${JSON.stringify(r.seen.map((s) => ({ url: s.url, keys: s.keys, headers: Object.keys(s.headers) })))}\n`,
      );
      // the strict route admitted the box's bearer: any other header (or both) would be a 401 and the fake would see nothing
      expect(r.deny, r.events).toEqual([]);
      // every model call took an allowed path (the --model is the Bedrock id); a startup lookup may be refused, nothing more
      expect(r.refused.filter(modelPathRefused), r.events).toEqual([]);
      expect(r.seen.length, r.events).toBeGreaterThan(0);
      expectSignedOnly(r.seen);
      for (const s of r.seen) {
        expect(s.keys).toContain('anthropic_version');
        expect(s.keys).not.toContain('model');
      }
      expect(r.events).toContain('BEDROCK-BOX-OK');
    }, 180_000);

    const other: BedrockBoxAuth = BEDROCK_BOX_AUTH === 'x-api-key' ? 'bearer' : 'x-api-key';
    it(`the other mode (${other}), informational: whatever comes back, nothing unsigned reaches Bedrock`, async () => {
      const r = await realRun(other);
      process.stdout.write(finding(version, other, r));
      expectSignedOnly(r.seen);
    }, 180_000);
  },
);
