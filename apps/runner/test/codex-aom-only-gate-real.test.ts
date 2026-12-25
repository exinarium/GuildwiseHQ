import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { CodexAdapter } from '../src/adapters/codex.ts';
import { probeHarnessSandbox } from '../src/adapters/harness-session.ts';
import { probeBwrap } from '../src/box/bwrap.ts';
import { AOM_ONLY_REFUSAL } from '../src/box/codex-exec-gate.ts';
import { CodexRuntimeConfigSchema } from '../src/config.ts';
import { IpcServer } from '../src/ipc/server.ts';
import { runnerPaths } from '../src/paths.ts';
import { ensureSandbox } from '../src/sandbox/sandbox.ts';
import { homeTemp } from './bin-home.ts';

/**
 * GWP-657: the proof that a Codex session that may only run aom refuses a `shell` or login argument of exec_command. It runs
 * the REAL Codex program (AOM_CODEX_REAL_BIN, 0.163.0 or 0.180.0) as a role without a shell in the runner's box (the real
 * bubblewrap, the aom-only shim over the box's bash, the gated model route), against a fake Responses API that is the route's
 * UPSTREAM (the runner's model proxy reaches it from outside the box; nothing in the box dials a host port).
 *
 * The fake answers one call per turn: `shell` set to python3, sh and dash (each would leave a marker file), `login: true`, and
 * last a plain `aom card facts` that the test's IPC server answers. It passes when no marker exists, the output Codex sends
 * back for each refused call carries the runner's refusal, the aom call returned the IPC answer, and Codex ended normally (the
 * session went on after each refusal). gpt-6-sol sends the exec form (a custom `exec` tool in an `additional_tools` item);
 * gpt-5 sends plain function tools. The login case also proves the model calls arrive uncompressed (a zstd body is a 415 on
 * the gated route) with the route's credential.
 *
 * `aom` in the box is the bundled CLI (`apps/runner/dist/aom.mjs`; build it first with `pnpm --dir apps/runner build`): from
 * source it is tsx, which cannot load in the box. Skips without the binary, the bundle or a working bubblewrap. The run is the
 * owner's, on a devbox: AOM_CODEX_REAL_BIN=<bin> pnpm --dir apps/runner exec vitest run test/codex-aom-only-gate-real.test.ts
 * Each case prints one `GATE` line (version, form, case, outcome) for the card.
 */

/** The bundled `aom` CLI (product code is not changed for the test). */
const AOM_DIST = vi.hoisted(
  // normalized (no `..`): the box binds the script's folder read-only
  () => `${import.meta.dirname.replace(/\/test\/?$/, '')}/dist/aom.mjs`,
);
vi.mock('../src/shims.ts', async (orig) => {
  const real = await orig<typeof import('../src/shims.ts')>();
  return {
    ...real,
    selfCommand: (script: 'aom' | 'mock-agent' | 'aom-runner') =>
      script === 'aom' ? [process.execPath, AOM_DIST] : real.selfCommand(script),
  };
});

const BIN = process.env.AOM_CODEX_REAL_BIN;
const binOk = !!BIN && existsSync(BIN);
const bwrapOk = process.platform === 'linux' && probeBwrap().ok && probeHarnessSandbox().ok;
const skipWhy = !BIN
  ? 'AOM_CODEX_REAL_BIN is not set (the path of the Codex 0.163.0 or 0.180.0 binary)'
  : !binOk
    ? `the Codex binary ${BIN} does not exist here`
    : !existsSync(AOM_DIST)
      ? `the bundled aom CLI ${AOM_DIST} is missing: run pnpm --dir apps/runner build first`
      : !bwrapOk
        ? 'bubblewrap cannot create a namespace here (the harness sandbox probe failed)'
        : '';
if (skipWhy) console.info(`codex-aom-only-gate-real skipped: ${skipWhy}`);

const version = (): string => {
  try {
    return execFileSync(BIN as string, ['--version'], { encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
};

const servers: Server[] = [];
const ipc = new IpcServer();
beforeAll(async () => {
  if (skipWhy) return;
  await ipc.start();
  await ipc.startSocket();
});
afterAll(async () => {
  for (const s of servers) s.close();
  await ipc.stop();
});

const IPC_ANSWER = 'IPC-FACTS-ANSWER-657';
const SHIFT = '019e3f6a-7b1c-7a2d-8c3e-0123456789e7';
const A = '019e3f6a-7b1c-7a2d-8c3e-0123456789a7';

/** Registers the shift; `card.facts` answers with the marker the aom call must return. */
function ipcShift(): { env: Record<string, string>; done: () => void } {
  const token = ipc.registerShift({
    report: async () => ({ status: 501, error: 'not used by this proof' }),
    rpc: async (req) =>
      req.method === 'card.facts'
        ? { ok: true, result: { marker: IPC_ANSWER } }
        : { ok: false, error: `${req.method} is not served by this proof` },
  });
  return {
    env: {
      AOM_IPC_URL: ipc.url,
      ...(ipc.socketPath ? { AOM_IPC_SOCKET: ipc.socketPath } : {}),
      AOM_SHIFT_TOKEN: token,
      AOM_SHIFT_ID: SHIFT,
    },
    done: () => ipc.revoke(token),
  };
}

/** One exec_command call the fake asks for: its arguments, the marker it would leave, and whether it must be refused. */
interface Case {
  name: string;
  args: Record<string, unknown>;
  marker?: string;
  refused: boolean;
}

function cases(out: string): Case[] {
  const m = (n: string) => join(out, n);
  return [
    {
      name: 'shell python3',
      args: {
        cmd: `import pathlib; pathlib.Path(${JSON.stringify(m('P'))}).write_text("x")`,
        shell: '/usr/bin/python3',
      },
      marker: m('P'),
      refused: true,
    },
    { name: 'shell sh', args: { cmd: `touch ${m('S')}`, shell: '/bin/sh' }, marker: m('S'), refused: true },
    {
      name: 'shell dash',
      args: { cmd: `touch ${m('D')}`, shell: '/bin/dash' },
      marker: m('D'),
      refused: true,
    },
    { name: 'login true', args: { cmd: 'aom card facts', login: true }, refused: true },
    { name: 'aom command', args: { cmd: 'aom card facts', login: false }, refused: false },
  ];
}

interface ModelCall {
  path: string;
  headers: IncomingHttpHeaders;
  /** call id -> the output Codex sent back for it */
  outputs: Map<string, string>;
}

/** The fake Responses API: one exec_command call per turn in the form the request offers, then a final message. */
function fakeApi(script: Case[], form: 'exec' | 'function') {
  const calls: ModelCall[] = [];
  const execForm: boolean[] = [];
  const offered: string[][] = [];
  let turn = 0;
  const server = createServer((req, res) => {
    let b = '';
    req.on('data', (c) => {
      b += c;
    });
    req.on('end', () => {
      const path = (req.url ?? '').split('?')[0] ?? '';
      if (req.method !== 'POST' || !/\/responses$/.test(path)) {
        res.writeHead(404).end();
        return;
      }
      const outputs = new Map<string, string>();
      const names: string[] = [];
      let exec = false;
      try {
        const body = JSON.parse(b) as {
          tools?: unknown[];
          input?: Array<{ type?: string; tools?: unknown[]; call_id?: string; output?: unknown }>;
        };
        const walk = (ts: unknown[], prefix: string): void => {
          for (const t of ts as Array<{ type?: string; name?: string; tools?: unknown[] }>) {
            names.push(`${prefix}${t.type}:${t.name}`);
            if (t.tools) walk(t.tools, `${prefix}${t.name}/`);
          }
        };
        walk(body.tools ?? [], '');
        for (const i of body.input ?? []) {
          if (i.type === 'additional_tools') walk(i.tools ?? [], 'additional/');
          if (i.call_id && /_output$/.test(i.type ?? ''))
            outputs.set(i.call_id, typeof i.output === 'string' ? i.output : JSON.stringify(i.output));
        }
        exec = (body.input ?? []).some((i) => i.type === 'additional_tools');
      } catch {
        /* an unreadable body offers no tool (a compressed body never reaches here: the route refuses it) */
      }
      calls.push({ path, headers: req.headers, outputs });
      execForm.push(exec);
      offered.push(names);
      const c = script[turn];
      turn++;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const ev = (t: string, d: object) =>
        res.write(`event: ${t}\ndata: ${JSON.stringify({ type: t, ...d })}\n\n`);
      ev('response.created', { response: { id: `resp_${turn}` } });
      let item: object;
      if (c && form === 'exec' && exec)
        item = {
          type: 'custom_tool_call',
          call_id: `call_${turn}`,
          name: 'exec',
          input: `const r = await tools.exec_command(${JSON.stringify(c.args)});\ntext(JSON.stringify(r));`,
        };
      else if (c && form === 'function' && names.includes('function:exec_command'))
        item = {
          type: 'function_call',
          call_id: `call_${turn}`,
          name: 'exec_command',
          arguments: JSON.stringify(c.args),
        };
      else
        item = {
          type: 'message',
          role: 'assistant',
          id: 'm1',
          content: [{ type: 'output_text', text: 'done' }],
        };
      ev('response.output_item.added', { output_index: 0, item });
      ev('response.output_item.done', { output_index: 0, item });
      ev('response.completed', {
        response: {
          id: `resp_${turn}`,
          output: [item],
          usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 },
        },
      });
      res.end();
    });
  });
  servers.push(server);
  return new Promise<{ url: string; calls: ModelCall[]; execForm: boolean[]; offered: string[][] }>((r) =>
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port;
      r({ url: `http://fake.test:${port}`, calls, execForm, offered });
    }),
  );
}

/** An unsigned JWT with the claims Codex reads from a ChatGPT login. */
const jwt = (claims: object): string =>
  `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.`;

describe.skipIf(!!skipWhy)(
  'GWP-657: the real Codex in a session that may only run aom refuses a shell or login argument',
  () => {
    const proof = async (model: string, form: 'exec' | 'function', auth: 'key' | 'login'): Promise<void> => {
      const home = realpathSync(homeTemp('aom-cx-aomonly-'));
      const paths = runnerPaths(join(home, '.aom-runner'));
      // the runner's bin folder with the `aom` the box runs (as writeShims makes it for a bundled runner)
      mkdirSync(paths.bin, { recursive: true });
      writeFileSync(join(paths.bin, 'aom'), `#!/bin/sh\nexec "${process.execPath}" "${AOM_DIST}" "$@"\n`);
      chmodSync(join(paths.bin, 'aom'), 0o755);
      const sb = await ensureSandbox(paths, A, 'Ada');
      const cwd = join(home, 'worktrees', 'P-1', 'X-1');
      mkdirSync(cwd, { recursive: true });
      const out = join(sb.tmp, 'markers');
      mkdirSync(out, { recursive: true });
      const shift = ipcShift();
      const script = cases(out);
      const api = await fakeApi(script, form);
      const bin = BIN as string;
      const loginDir = join(home, '.codex-main');
      let accessToken = '';
      if (auth === 'login') {
        mkdirSync(loginDir, { recursive: true });
        const exp = Math.floor(Date.UTC(2100, 0, 1) / 1000);
        const claims = {
          exp,
          email: 'owner@example.invalid',
          'https://api.openai.com/auth': { chatgpt_account_id: 'acc-1', chatgpt_plan_type: 'plus' },
        };
        accessToken = jwt(claims);
        writeFileSync(
          join(loginDir, 'auth.json'),
          JSON.stringify({
            OPENAI_API_KEY: null,
            tokens: {
              id_token: jwt(claims),
              access_token: accessToken,
              refresh_token: 'r',
              account_id: 'acc-1',
            },
            last_refresh: new Date().toISOString(),
          }),
          { mode: 0o600 },
        );
      }
      const adapter = new CodexAdapter(
        CodexRuntimeConfigSchema.parse({
          bin,
          sandbox: 'harness',
          ...(auth === 'key' ? { authMode: 'api_key', apiKey: 'sk-oai-AOMONLY' } : { loginDir }),
        }) as never,
        paths,
        {
          platform: 'linux',
          home,
          upstream: { url: api.url, allowPrivate: true },
        } as never,
      );
      const s = await adapter.start({
        shiftId: SHIFT,
        prompt: 'look at the card',
        instructionsMarkdown: '# Analyst\n',
        cwd,
        sandbox: sb,
        agent: {
          agentId: A,
          name: 'Ada',
          roleKey: 'analyst',
          seniority: 'senior',
          runtime: 'codex',
          model,
          skills: [],
          // a role without the shell tool: the session may only run aom
          permissions: {
            allowedTools: ['read'],
            deniedShellPatterns: [],
            writableGlobs: null,
            mayCommit: false,
            browser: false,
            riskTiers: ['small', 'large'],
            readOrgRepos: false,
            repoIds: null,
          },
        },
        env: { PATH: `${paths.bin}:/usr/bin:/bin`, HOME: sb.home, ...shift.env },
        maxShiftMinutes: 5,
      } as never);
      const events: Array<{ kind?: string; code?: number | null }> = [];
      try {
        for await (const e of s.events()) events.push(e as { kind?: string; code?: number | null });
      } finally {
        shift.done();
      }

      const v = version();
      const outputOf = (callId: string): string | undefined =>
        api.calls.map((c) => c.outputs.get(callId)).find((o) => o !== undefined);
      const results = script.map((c, i) => {
        const output = outputOf(`call_${i + 1}`) ?? '';
        const ran = c.marker ? existsSync(c.marker) : false;
        const outcome = c.refused
          ? !ran && output.includes(AOM_ONLY_REFUSAL)
            ? 'refused'
            : ran
              ? 'RAN'
              : 'no refusal seen'
          : output.includes(IPC_ANSWER)
            ? 'ran'
            : 'aom did not answer';
        console.info(
          `GATE version=${v} model=${model} form=${form} auth=${auth} case=${c.name} outcome=${outcome}`,
        );
        return { name: c.name, ran, output: output.slice(0, 600), outcome };
      });
      console.info(
        `codex-aom-only-gate-real: ${JSON.stringify(
          {
            version: v,
            model,
            form,
            auth,
            execForm: api.execForm[0],
            offered: api.offered[0],
            paths: api.calls.map((c) => c.path),
            encodings: api.calls.map((c) => c.headers['content-encoding'] ?? 'identity'),
            results,
            events: events.slice(-5),
          },
          null,
          2,
        )}`,
      );

      // gpt-6-* sends the exec form (an additional_tools item); other models send plain function tools
      expect(api.execForm[0], 'the request form is not the expected one').toBe(form === 'exec');
      if (form === 'function')
        expect(api.offered[0], 'exec_command is not offered as a function tool').toContain(
          'function:exec_command',
        );
      for (const r of results) {
        const c = script.find((x) => x.name === r.name) as Case;
        if (c.refused) {
          expect(r.ran, `${r.name}: a refused call took effect`).toBe(false);
          expect(r.output, `${r.name}: the refusal did not reach the model`).toContain(AOM_ONLY_REFUSAL);
          expect(r.output, `${r.name}: the refusal does not name the argument`).toMatch(
            c.args.shell ? /shell/ : /login/,
          );
        } else
          expect(r.output, `${r.name}: the aom command did not return the IPC answer`).toContain(IPC_ANSWER);
      }
      // the session went on after every refusal: every case got its turn and Codex asked once more for the last answer
      expect(api.calls.length, 'the session stopped before the last turn').toBe(script.length + 1);
      expect(events.find((e) => e.kind === 'exit')?.code, 'Codex did not end normally').toBe(0);
      if (auth === 'login') {
        // the model calls went through the gated login route: uncompressed, with the session's login
        for (const c of api.calls) {
          expect(c.path).toBe('/responses');
          expect(c.headers['content-encoding'] ?? 'identity').toBe('identity');
          expect(c.headers.authorization).toBe(`Bearer ${accessToken}`);
        }
      } else
        for (const c of api.calls) {
          expect(c.path).toBe('/v1/responses');
          expect(c.headers.authorization).toBe('Bearer sk-oai-AOMONLY');
        }
    };
    it(
      'gpt-6-sol (exec form, API key): python3, sh, dash and login are refused, aom runs',
      () => proof('gpt-6-sol', 'exec', 'key'),
      240_000,
    );
    it('gpt-5 (plain function tools, API key): the same', () => proof('gpt-5', 'function', 'key'), 240_000);
    it(
      'gpt-6-sol (exec form, ChatGPT login): the same, uncompressed through the gated login route',
      () => proof('gpt-6-sol', 'exec', 'login'),
      240_000,
    );
  },
);
