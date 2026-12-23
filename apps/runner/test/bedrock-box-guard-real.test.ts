import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { BUILTIN_ROLES } from '@aom/shared';
import { afterAll, describe, expect, it } from 'vitest';
import { ClaudeCodeAdapter } from '../src/adapters/claude-code.ts';
import { probeHarnessSandbox } from '../src/adapters/harness-session.ts';
import { probeBwrap } from '../src/box/bwrap.ts';
import { ClaudeRuntimeConfigSchema } from '../src/config.ts';
import type { BackendConfig } from '../src/direct/store.ts';
import { runnerPaths } from '../src/paths.ts';
import { ensureSandbox } from '../src/sandbox/sandbox.ts';
import { binHome } from './bin-home.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

/**
 * GWP-521 with the real bubblewrap (skipped without it):
 * - the guard (AC 2, design test 7b): a DevOps box on Bedrock, inner and outer, started by the adapter with a stand-in `claude`
 *   that writes its own environment (`/proc/self/environ`), its arguments and a search of everything the box can read (`/`,
 *   without /proc, /sys and /dev) for the runner's credential values. None of them is found;
 * - opt-in (design test 9, `AOM_CLAUDE_REAL_BIN`): the real Claude Code in the inner box on Bedrock, against a fake Bedrock
 *   on this workstation behind the runner's route. It shows which path, headers and body keys Claude Code sends, and that its
 *   bearer reaches the route (the x-api-key header of ANTHROPIC_CUSTOM_HEADERS): the fake sees only the runner's signature.
 */

const bwrapOk = process.platform === 'linux' && probeBwrap().ok && probeHarnessSandbox().ok;
const REAL = process.env.AOM_CLAUDE_REAL_BIN;
const realOk = bwrapOk && !!REAL && existsSync(REAL);

const servers: Server[] = [];
afterAll(() => {
  for (const s of servers) s.close();
});

const MODEL = 'us.anthropic.claude-haiku-4-5-20251001-v1:0';
const SENTINEL = {
  accessKeyId: 'AKIASENTINEL0000',
  secretAccessKey: 'SENTINEL-SECRET-6f1d',
  sessionToken: 'SENTINEL-SESSION-93ab',
  bearerToken: 'SENTINEL-BEARER-27ce',
};
const VALUES = Object.values(SENTINEL);
const CRED_KEY = /^AWS_(ACCESS|SECRET|SESSION|BEARER|PROFILE|SHARED|CONFIG|WEB_IDENTITY|CONTAINER)/;

/** A pattern the stand-in's own file (readable in the box) does not contain: split in two shell words. */
const shellPattern = (v: string) => `-e '${v.slice(0, 4)}''${v.slice(4)}'`;

const STANDIN = `#!/bin/sh
out="$PWD/out.txt"
{ echo ENV-BEGIN
  tr '\\0' '\\n' < /proc/self/environ
  echo ENV-END
  for a in "$@"; do echo "ARG=$a"; done
  grep -rIlF --exclude-dir=proc --exclude-dir=sys --exclude-dir=dev ${VALUES.map(shellPattern).join(' ')} / 2>/dev/null | sed 's/^/HIT=/'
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
      proxyTest: { allowPrivate: true },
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
      const env = out.slice(out.indexOf('ENV-BEGIN'), out.indexOf('ENV-END'));
      expect(env).toContain('CLAUDE_CODE_USE_BEDROCK=1');
      expect(env).toContain('AWS_REGION=us-east-1');
      expect(
        env
          .split('\n')
          .map((l) => l.split('=')[0] ?? '')
          .filter((k) => CRED_KEY.test(k)),
      ).toEqual([]);
      for (const v of VALUES) expect(out, `the box saw ${v}`).not.toContain(v);
      expect(out.split('\n').filter((l) => l.startsWith('HIT='))).toEqual([]);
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

describe.skipIf(!realOk)('opt-in: the real Claude Code in the inner box on Bedrock (design test 9)', () => {
  it('reaches the fake Bedrock only through the route, signed outside the box', async () => {
    const seen: Array<{ url: string; headers: IncomingHttpHeaders; keys: string[] }> = [];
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
    const r = await startBox({
      level: 'inner',
      bin: REAL as string,
      fields: {
        region: 'us-east-1',
        baseUrl,
        accessKeyId: SENTINEL.accessKeyId,
        secretAccessKey: SENTINEL.secretAccessKey,
      },
    });
    // what Claude Code sent, for the record (the tester reads it when the bearer fallback is decided)
    process.stdout.write(
      `GWP-521 real binary: ${JSON.stringify(seen.map((s) => ({ url: s.url, keys: s.keys, headers: Object.keys(s.headers) })))}\n`,
    );
    // the route accepted the box's bearer (a missing x-api-key would be a 401 and the fake would see nothing)
    expect(seen.length, r.events).toBeGreaterThan(0);
    for (const s of seen) {
      expect(s.url).toMatch(
        /^\/model\/us\.anthropic\.claude-haiku-4-5-20251001-v1%3A0\/invoke(-with-response-stream)?$/,
      );
      expect(String(s.headers.authorization)).toMatch(
        new RegExp(`^AWS4-HMAC-SHA256 Credential=${SENTINEL.accessKeyId}/`),
      );
      expect(s.headers['x-api-key']).toBeUndefined();
      expect(s.keys).toContain('anthropic_version');
      expect(s.keys).not.toContain('model');
    }
    expect(r.events).toContain('BEDROCK-BOX-OK');
  }, 180_000);
});
