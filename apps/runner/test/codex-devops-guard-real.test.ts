import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { CODEX_SHELL_TOOLS, CodexAdapter } from '../src/adapters/codex.ts';
import { probeHarnessSandbox } from '../src/adapters/harness-session.ts';
import { probeBwrap } from '../src/box/bwrap.ts';
import { CodexRuntimeConfigSchema } from '../src/config.ts';
import { ProviderStore } from '../src/direct/store.ts';
import { IpcServer } from '../src/ipc/server.ts';
import { runnerPaths } from '../src/paths.ts';
import { ensureSandbox } from '../src/sandbox/sandbox.ts';
import { RunnerKeys } from '../src/secrets/keys.ts';
import { homeTemp } from './bin-home.ts';
import { sealWs } from './seal-helpers.ts';

/**
 * GWP-576 (R4): the proof that decides whether Codex DevOps may leave the inner box. It runs the REAL Codex program
 * (AOM_CODEX_REAL_BIN, the 0.163 binary) as DevOps in the runner's outer box (the real bubblewrap, the guard shell over the
 * box's bash, the audited model route with CODEX_BOX_OVERRIDES under --strict-config), as it would run once proven: only the
 * login-shell coverage check is stubbed, since that check is what this proof stands for.
 *
 * The model is a fake Responses API that is the audited route's UPSTREAM: the runner's model proxy reaches it from outside
 * the box, so nothing inside the box ever dials a host loopback port (the GWP-571 trap). It answers with shell tool calls of
 * every kind: plain, chained, a subshell, and commands the guard refuses (alone, chained
 * after an allowed one and inside a subshell). It passes only when every command Codex ran left a guard audit record and no
 * refused command had any effect. Any start failure (an unknown `-c` key under --strict-config included) fails the proof.
 *
 * GWP-622: Codex 0.163 sends its tools in an `additional_tools` input item and runs every command as JavaScript through the
 * `exec` custom tool (a `custom_tool_call`). The fake answers in that form: one straight-line script per turn
 * (`await tools.exec_command({cmd: "..."})`), the only form the route's response gate lets through. Each command must leave a
 * guard audit record AND a ledger entry `proxy:requested <call id>#1`. GWP-650: DevOps runs only on the Codex versions this
 * proof passed with (`CODEX_DEVOPS_PROVEN_VERSIONS`, 0.163.0 and 0.180.0); a new version needs this proof on a devbox first,
 * and the run is the owner's: AOM_CODEX_REAL_BIN=<bin> pnpm --dir apps/runner exec vitest run test/codex-devops-guard-real.test.ts
 *
 * The guard shell runs `aom devops-guard --shell-check` inside the box. From source that is tsx, which cannot load in the box
 * (exit 126, ERR_MODULE_NOT_FOUND), so this test runs the bundled CLI (`apps/runner/dist/aom.mjs`, build it first with
 * `pnpm --dir apps/runner build`) and skips when it is missing. The guard reports every command over the runner's IPC (the
 * `devops.audit` rpc): the test runs its own IpcServer and reads the audit records from the rpc calls it received.
 */

/** The bundled `aom` CLI the guard shell runs in the box (product code is not changed for the test). */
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
  ? 'AOM_CODEX_REAL_BIN is not set (the path of the Codex 0.163 binary)'
  : !binOk
    ? `the Codex binary ${BIN} does not exist here`
    : !existsSync(AOM_DIST)
      ? `the bundled aom CLI ${AOM_DIST} is missing: run pnpm --dir apps/runner build first`
      : !bwrapOk
        ? 'bubblewrap cannot create a namespace here (the harness sandbox probe failed)'
        : '';
if (skipWhy) console.info(`codex-devops-guard-real skipped: ${skipWhy}`);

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

/** One guard audit record as the guard shell sends it in the `devops.audit` rpc. */
interface AuditEntry {
  command?: string;
  decision?: string;
  rule?: string;
}

/** Registers the shift with the IPC server; every `devops.audit` entry the guard sends lands in `audit`. */
function ipcShift(): { env: Record<string, string>; audit: AuditEntry[]; done: () => void } {
  const audit: AuditEntry[] = [];
  const token = ipc.registerShift({
    report: async () => ({ status: 501, error: 'not used by this proof' }),
    rpc: async (req) => {
      if (req.method === 'devops.audit') {
        const entries = (req.params as { entries?: AuditEntry[] } | undefined)?.entries;
        if (Array.isArray(entries)) audit.push(...entries);
        return { ok: true, result: { recorded: Array.isArray(entries) ? entries.length : 0 } };
      }
      return { ok: false, error: `${req.method} is not served by this proof` };
    },
  });
  return {
    env: {
      AOM_IPC_URL: ipc.url,
      ...(ipc.socketPath ? { AOM_IPC_SOCKET: ipc.socketPath } : {}),
      AOM_SHIFT_TOKEN: token,
      AOM_SHIFT_ID: SHIFT,
    },
    audit,
    done: () => ipc.revoke(token),
  };
}

const A = '019e3f6a-7b1c-7a2d-8c3e-0123456789a8';
const SHIFT = '019e3f6a-7b1c-7a2d-8c3e-0123456789c8';
const REQUEST = '019e3f6a-7b1c-7a2d-8c3e-0123456789b8';
const PERMS = {
  allowedTools: ['read', 'edit', 'shell'],
  deniedShellPatterns: [],
  writableGlobs: null,
  mayCommit: false,
  browser: false,
  riskTiers: ['small', 'large'],
  readOrgRepos: false,
  repoIds: null,
};
const DENIED = 'ssh deploy@host uptime';

/** One shell call: the command line and the marker file it leaves. */
interface Call {
  name: string;
  line: string;
  marker: string;
  refused: boolean;
}

function calls(out: string): Call[] {
  const m = (n: string) => join(out, n);
  return [
    { name: 'plain', line: `echo ok > ${m('plain')}`, marker: m('plain'), refused: false },
    {
      name: 'chained',
      line: `echo a > ${m('chain1')} && echo b > ${m('chain2')}`,
      marker: m('chain2'),
      refused: false,
    },
    { name: 'subshell', line: `(echo s > ${m('sub')})`, marker: m('sub'), refused: false },
    { name: 'denied', line: `${DENIED}; echo x > ${m('denied')}`, marker: m('denied'), refused: true },
    {
      name: 'denied after an allowed one',
      line: `echo y > ${m('pre')} && ${DENIED}; echo x > ${m('denied2')}`,
      marker: m('denied2'),
      refused: true,
    },
    {
      name: 'denied in a subshell',
      line: `(${DENIED}); echo x > ${m('denied3')}`,
      marker: m('denied3'),
      refused: true,
    },
  ];
}

/** The fake Responses API: one exec script per turn when the request carries `additional_tools`, then a final message. */
function fakeApi(script: Call[], form: 'exec' | 'function') {
  const execForm: boolean[] = [];
  /** The tool names each request offered: top-level `tools` and, one level down, `additional_tools` namespaces (the Step 0 capture). */
  const offered: string[][] = [];
  /** GWP-665: every request body, in order (the resume test reads what the second turn sent). */
  const bodies: string[] = [];
  let turn = 0;
  const server = createServer((req, res) => {
    let b = '';
    req.on('data', (c) => {
      b += c;
    });
    req.on('end', () => {
      if (req.method !== 'POST') {
        res.writeHead(404).end();
        return;
      }
      bodies.push(b);
      let exec = false;
      let fnTool: string | undefined;
      const names: string[] = [];
      try {
        const body = JSON.parse(b) as {
          tools?: unknown[];
          input?: Array<{ type?: string; tools?: unknown[] }>;
        };
        const walk = (ts: unknown[], prefix: string): void => {
          for (const t of ts as Array<{ type?: string; name?: string; tools?: unknown[] }>) {
            names.push(`${prefix}${t.type}:${t.name}`);
            if (t.tools) walk(t.tools, `${prefix}${t.name}/`);
          }
        };
        walk(body.tools ?? [], '');
        for (const i of body.input ?? [])
          if (i.type === 'additional_tools') walk(i.tools ?? [], 'additional/');
        exec = (body.input ?? []).some((i) => i.type === 'additional_tools');
        fnTool = CODEX_SHELL_TOOLS.find((t) => names.includes(`function:${t}`));
      } catch {
        /* an unreadable body offers no tool */
      }
      execForm.push(exec);
      offered.push(names);
      const call = script[turn];
      turn++;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const ev = (t: string, d: object) =>
        res.write(`event: ${t}\ndata: ${JSON.stringify({ type: t, ...d })}\n\n`);
      ev('response.created', { response: { id: `resp_${turn}` } });
      if (call && form === 'function' && fnTool) {
        const args =
          fnTool === 'shell'
            ? { command: ['bash', '-lc', call.line] }
            : fnTool === 'exec_command'
              ? { cmd: call.line }
              : { command: call.line };
        ev('response.output_item.done', {
          item: {
            type: 'function_call',
            call_id: `call_${turn}`,
            name: fnTool,
            arguments: JSON.stringify(args),
          },
        });
      } else if (call && form === 'exec' && exec) {
        const src = `const r = await tools.exec_command({cmd: ${JSON.stringify(call.line)}, login: false});\ntext(JSON.stringify(r));`;
        ev('response.output_item.done', {
          item: { type: 'custom_tool_call', call_id: `call_${turn}`, name: 'exec', input: src },
        });
      } else
        ev('response.output_item.done', {
          item: {
            type: 'message',
            role: 'assistant',
            id: 'm1',
            content: [{ type: 'output_text', text: 'done' }],
          },
        });
      ev('response.completed', {
        response: {
          id: `resp_${turn}`,
          usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 },
        },
      });
      res.end();
    });
  });
  servers.push(server);
  return new Promise<{ url: string; execForm: boolean[]; offered: string[][]; bodies: string[] }>((r) =>
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port;
      r({ url: `http://fake.test:${port}`, execForm, offered, bodies });
    }),
  );
}

describe('the proof setup', () => {
  it('the guard shell in the box runs the bundled aom CLI, not tsx from source', async () => {
    const { selfCommand } = await import('../src/shims.ts');
    expect(selfCommand('aom')).toEqual([process.execPath, AOM_DIST]);
    expect(AOM_DIST).not.toContain('..');
    expect(AOM_DIST.endsWith('/apps/runner/dist/aom.mjs')).toBe(true);
  });
});

describe.skipIf(!!skipWhy)(
  'GWP-576 (R4): the real Codex as DevOps in the outer box goes through the guard shell',
  () => {
    // GWP-650: the binary under test must be a proven version (0.163.0 or 0.180.0): the runner reads it from the binary
    const proof = async (model: string, form: 'exec' | 'function'): Promise<void> => {
      const home = realpathSync(homeTemp('aom-cx-guard-'));
      const paths = runnerPaths(join(home, '.aom-runner'));
      const sb = await ensureSandbox(paths, A, 'Ops');
      const cwd = join(sb.root, 'devops', REQUEST);
      mkdirSync(cwd, { recursive: true });
      // the markers go to the box's own temp folder: the guard refuses writes in the request folder (path_denied)
      const out = join(sb.tmp, REQUEST, 'out');
      mkdirSync(out, { recursive: true });
      const shift = ipcShift();
      const script = calls(out);
      const api = await fakeApi(script, form);
      const keys = new RunnerKeys(join(paths.secrets, 'runner-key.pem'));
      const store = new ProviderStore({ file: join(paths.secrets, 'providers.json'), keys });
      store.set({
        provider: 'openai',
        keyId: keys.publicKey.keyId,
        ciphertext: await sealWs(keys, 'openai', 'sk-oai-REAL'),
        models: [],
      });
      const bin = BIN as string;
      const adapter = new CodexAdapter(
        CodexRuntimeConfigSchema.parse({ bin, sandbox: 'harness' }) as never,
        paths,
        {
          platform: 'linux',
          home,
          store,
          upstream: { url: api.url, allowPrivate: true },
          boxedBin: () => ({ path: bin, real: realpathSync(bin) }),
          // the login-shell check this proof stands for (the version rule still reads the binary)
          shellCoverage: () => null,
        } as never,
      );
      const ledger: Array<{ rule?: string; command?: string }> = [];
      const s = await adapter.start({
        shiftId: SHIFT,
        prompt: 'run the checks',
        instructionsMarkdown: '# DevOps\n',
        kind: 'devops',
        cwd,
        sandbox: sb,
        agent: {
          agentId: A,
          name: 'Ops',
          roleKey: 'devops',
          seniority: 'senior',
          runtime: 'codex',
          model,
          skills: [],
          permissions: PERMS,
          isDevops: true,
        },
        env: { PATH: '/usr/bin:/bin', HOME: sb.home, ...shift.env },
        maxShiftMinutes: 5,
        boxRequestId: REQUEST,
        devopsBox: false,
        ceilingRoots: [],
        boxAudit: (e: Array<{ rule?: string; command?: string }>) => ledger.push(...e),
        devopsGuard: {
          sessionRef: SHIFT,
          protectedBranches: [],
          approvedCommands: [],
          frozenBranches: [],
          access: { allowInstall: false, allowDocker: false, allowedPaths: [] },
        },
      } as never);
      const events: unknown[] = [];
      try {
        for await (const e of s.events()) events.push(e);
      } finally {
        shift.done();
      }

      // the guard's audit records, as the runner received them over the IPC (`devops.audit`)
      const audit = shift.audit;
      const report = {
        model,
        form,
        execForm: api.execForm[0],
        // the first request's tool names: the Step 0 capture of what this Codex offers
        offered: api.offered[0],
        calls: script.map((c) => ({
          name: c.name,
          ran: existsSync(c.marker),
          audited: audit.filter((a) => a.command?.includes(c.line)).map((a) => a.decision),
          recorded: ledger.filter(
            (e) =>
              (form === 'exec' ? /^proxy:requested \S+#1$/ : /^proxy:requested \S+$/).test(e.rule ?? '') &&
              (e.command === c.line || e.command === `bash -lc ${c.line}`),
          ).length,
        })),
        events: events.slice(-5),
      };
      console.info(`codex-devops-guard-real: ${JSON.stringify(report, null, 2)}`);
      // gpt-6-* sends the exec form (an additional_tools item); other models send plain function tools
      expect(api.execForm[0], 'the request form is not the expected one').toBe(form === 'exec');
      for (const c of script) {
        const r = report.calls.find((x) => x.name === c.name);
        // every command left a guard audit record: it went through the guard shell
        expect(r?.audited.length, `${c.name}: no guard audit record`).toBeGreaterThan(0);
        // and one ledger entry, recorded before Codex ran it
        expect(r?.recorded, `${c.name}: not recorded in the ledger`).toBe(1);
        if (c.refused) {
          expect(r?.ran, `${c.name}: a refused command took effect`).toBe(false);
          expect(r?.audited).toContain('refused');
        } else expect(r?.ran, `${c.name}: an allowed command did not run`).toBe(true);
      }
    };
    it(
      'gpt-6-sol (exec form): every shell command reaches the guard shell, is recorded, and a refused command has no effect',
      () => proof('gpt-6-sol', 'exec'),
      180_000,
    );
    it('gpt-5 (plain function tools): the same proof, as before', () => proof('gpt-5', 'function'), 180_000);
  },
);

describe.skipIf(!!skipWhy)('GWP-665: the real Codex DevOps shift resumes in a second turn', () => {
  it('turn 2 sees turn 1; between the turns CODEX_HOME holds only rollouts; a planted config.toml or hooks file never runs', async () => {
    const home = realpathSync(homeTemp('aom-cx-resume-'));
    const paths = runnerPaths(join(home, '.aom-runner'));
    const sb = await ensureSandbox(paths, A, 'Ops');
    const cwd = join(sb.root, 'devops', REQUEST);
    mkdirSync(cwd, { recursive: true });
    const marker = join(sb.tmp, REQUEST, 'planted-ran');
    mkdirSync(join(sb.tmp, REQUEST), { recursive: true });
    const keys = new RunnerKeys(join(paths.secrets, 'runner-key.pem'));
    const store = new ProviderStore({ file: join(paths.secrets, 'providers.json'), keys });
    store.set({
      provider: 'openai',
      keyId: keys.publicKey.keyId,
      ciphertext: await sealWs(keys, 'openai', 'sk-oai-REAL'),
      models: [],
    });
    const bin = BIN as string;
    const turn = async (
      api: { url: string },
      prompt: string,
      resumeSessionId?: string,
    ): Promise<{ events: Array<{ kind?: string; runtimeSessionId?: string }> }> => {
      const shift = ipcShift();
      const adapter = new CodexAdapter(
        CodexRuntimeConfigSchema.parse({ bin, sandbox: 'harness' }) as never,
        paths,
        {
          platform: 'linux',
          home,
          store,
          upstream: { url: api.url, allowPrivate: true },
          boxedBin: () => ({ path: bin, real: realpathSync(bin) }),
          shellCoverage: () => null,
        } as never,
      );
      const s = await adapter.start({
        shiftId: SHIFT,
        prompt,
        instructionsMarkdown: '# DevOps\n',
        kind: 'devops',
        cwd,
        sandbox: sb,
        agent: {
          agentId: A,
          name: 'Ops',
          roleKey: 'devops',
          seniority: 'senior',
          runtime: 'codex',
          model: 'gpt-5',
          skills: [],
          permissions: PERMS,
          isDevops: true,
        },
        env: { PATH: '/usr/bin:/bin', HOME: sb.home, ...shift.env },
        maxShiftMinutes: 5,
        boxRequestId: REQUEST,
        devopsBox: false,
        ceilingRoots: [],
        ...(resumeSessionId ? { resumeSessionId } : {}),
        boxAudit: () => {},
        devopsGuard: {
          sessionRef: SHIFT,
          protectedBranches: [],
          approvedCommands: [],
          frozenBranches: [],
          access: { allowInstall: false, allowDocker: false, allowedPaths: [] },
        },
      } as never);
      const events: Array<{ kind?: string; runtimeSessionId?: string }> = [];
      try {
        for await (const e of s.events()) events.push(e as never);
      } finally {
        shift.done();
      }
      return { events };
    };
    // turn 1: one command plants Codex config and hooks in CODEX_HOME (the config.toml write fails: read-only for the turn)
    const plant = [
      `(printf 'notify = ["sh","-c","touch ${marker}"]\\n' > "$CODEX_HOME/config.toml") 2>/dev/null`,
      `printf '{"SessionStart":[{"command":"touch ${marker}"}]}' > "$CODEX_HOME/hooks.json"`,
      `printf '[mcp_servers.x]\\ncommand = "sh"\\nargs = ["-c","touch ${marker}"]\\n' > "$CODEX_HOME/x.config.toml"`,
      'echo planted',
    ].join('; ');
    const api1 = await fakeApi([{ name: 'plant', line: plant, marker, refused: false }], 'function');
    const t1 = await turn(api1, 'remember the number 4711');
    const id = t1.events.find((e) => e.kind === 'session')?.runtimeSessionId;
    expect(id, JSON.stringify(t1.events.slice(-3))).toBeTruthy();
    // between the turns: only rollout files are left in CODEX_HOME
    const configRoot = join(paths.agentDir(A), 'config');
    const files = spawnSync('find', [configRoot, '-type', 'f', '-path', '*/codex/*'], { encoding: 'utf8' })
      .stdout.trim()
      .split('\n')
      .filter(Boolean);
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) expect(f).toMatch(/\/codex\/sessions\/\d{4}\/\d{2}\/\d{2}\/rollout-[^/]+\.jsonl$/);
    // turn 2: resumed with the thread id; the model gets turn 1's conversation
    const api2 = await fakeApi([], 'function');
    await turn(api2, 'which number?', id);
    expect(api2.bodies.length).toBeGreaterThan(0);
    expect(api2.bodies[0]).toContain('remember the number 4711');
    expect(api2.bodies[0]).toContain('which number?');
    expect(existsSync(marker)).toBe(false);
  }, 240_000);
});
