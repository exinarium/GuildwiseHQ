import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CodexAdapter } from '../src/adapters/codex.ts';
import { probeHarnessSandbox } from '../src/adapters/harness-session.ts';
import type { RuntimeEvent } from '../src/adapters/types.ts';
import type { BrowserLocator, BrowserPage } from '../src/browser/rpc.ts';
import { BrowserService } from '../src/browser/service.ts';
import { IpcServer } from '../src/ipc/server.ts';
import { runnerPaths } from '../src/paths.ts';
import { ensureSandbox } from '../src/sandbox/sandbox.ts';
import { homeTemp } from './bin-home.ts';

/**
 * Opt-in GATE of the typed browser tool on Codex (GWP-571): runs the REAL `codex` binary (AOM_CODEX_REAL_BIN=/path/to/codex)
 * against a fake Responses API on localhost and the runner's real IPC server, and checks that the agent can call the tool
 * `mcp__aom_browser__browser` under the approval policy and sandbox the runner already uses for that mode, with nothing loosened.
 *
 * Mode: AOM_CODEX_GATE_MODE=harness (Linux, needs bubblewrap) or native (the permission profile; Linux or a real Mac).
 * Config A: no `approval_mode` key (the key the adapter writes is put back to the default `auto` by a later `-c`).
 * Config B: the adapter's own config, `tools.browser.approval_mode = "approve"`.
 * Each run prints one line `GATE mode=... config=... argv=... outcome=...`: record version, config and outcome on the card.
 * It spends no tokens and needs no login. Skipped otherwise.
 */
const BIN = process.env.AOM_CODEX_REAL_BIN;
const MODE = (process.env.AOM_CODEX_GATE_MODE ?? 'native') as 'harness' | 'native';
const bwrapOk = MODE !== 'harness' || probeHarnessSandbox().ok;
const servers: Server[] = [];
const cleanups: Array<() => Promise<void>> = [];
let root = '';
afterAll(async () => {
  for (const s of servers) s.close();
  for (const c of cleanups) await c();
});

/**
 * What the fake model asks Codex to run. This Codex lists no top-level tools: nested tools, MCP tools included, are deferred
 * and reached from JavaScript through the custom tool `exec` (`tools.mcp__<server>__<tool>`), so the call is made blind and the
 * script reports which `aom_browser` tools the session lists and what the call returned or threw.
 */
const EXEC_SCRIPT = `
const listed = ALL_TOOLS.filter((t) => t.name.includes('aom_browser')).map((t) => t.name);
text('LISTED ' + JSON.stringify(listed));
try {
  const r = await tools.mcp__aom_browser__browser({ op: 'open', url: 'http://127.0.0.1:5173/' });
  text('RESULT ' + JSON.stringify(r));
} catch (e) {
  text('ERROR ' + String((e && e.message) || e));
}
`;

/** The text of the `exec` call's output in the request that follows it. */
function execOutput(body: string): string {
  try {
    const input = (JSON.parse(body) as { input?: Array<{ type?: string; output?: unknown }> }).input ?? [];
    const out = input.find((i) => i.type === 'custom_tool_call_output')?.output;
    if (typeof out === 'string') return out;
    return Array.isArray(out) ? out.map((o: { text?: string }) => o.text ?? '').join('\n') : '';
  } catch {
    return '';
  }
}

function fakeApi(bodies: string[]): Promise<{ url: string; port: number }> {
  let calls = 0;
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
      calls++;
      bodies.push(b);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const ev = (t: string, d: object) =>
        res.write(`event: ${t}\ndata: ${JSON.stringify({ type: t, ...d })}\n\n`);
      ev('response.created', { response: { id: `resp_${calls}` } });
      if (calls === 1)
        ev('response.output_item.done', {
          item: { type: 'custom_tool_call', call_id: 'call_1', name: 'exec', input: EXEC_SCRIPT },
        });
      else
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
          id: `resp_${calls}`,
          usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        },
      });
      res.end();
    });
  });
  servers.push(server);
  // Loopback in both modes: the harness box reaches it through the runner's proxy as a declared local test service
  // (set up in `gate` for this test only), so no product setting is touched.
  return new Promise((r) =>
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port;
      r({ url: `http://127.0.0.1:${port}`, port });
    }),
  );
}

function fakePage(): BrowserPage {
  const loc = (): BrowserLocator => ({
    click: async () => undefined,
    fill: async () => undefined,
    pressSequentially: async () => undefined,
    waitFor: async () => undefined,
    ariaSnapshot: async () => '- heading "Gate page"',
    innerText: async () => 'Gate page',
    first: loc,
  });
  return {
    goto: async () => ({ status: () => 200 }),
    url: () => 'http://127.0.0.1:5173/',
    title: async () => 'GATE-PAGE-TITLE',
    locator: loc,
    getByText: loc,
    keyboard: { press: async () => undefined },
    screenshot: async () => Buffer.from('PNG'),
  };
}

const PERMS = {
  allowedTools: ['read', 'shell'],
  deniedShellPatterns: [],
  writableGlobs: null,
  mayCommit: false,
  browser: true,
  riskTiers: ['small'],
  readOrgRepos: false,
  repoIds: null,
};

async function gate(config: 'A' | 'B') {
  const dir = join(root, `${MODE}-${config}`);
  mkdirSync(dir, { recursive: true });
  const paths = runnerPaths(join(dir, 'data'));
  const sandbox = await ensureSandbox(paths, 'gate-agent', 'Gate');
  const repo = join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  const git = (...a: string[]) =>
    spawnSync('git', a, {
      cwd: repo,
      encoding: 'utf8',
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' },
    });
  git('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'README.md'), 'hi');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');
  const wt = join(dir, 'wt');
  git('worktree', 'add', '-q', '-b', 'card', wt);

  // the runner's real IPC and a browser service with a fake page: the tool's child reaches them as the real one does
  const svc = new BrowserService({
    status: () => ({
      ready: true as const,
      executablePath: '/b/chrome',
      browsersPath: '/b',
      browserVersion: '140',
      tools: { bwrap: '/usr/bin/bwrap', socat: '/usr/bin/socat' },
    }),
    launch: async () => ({
      version: '140',
      alive: () => true,
      page: async () => fakePage(),
      consoleLines: () => [],
      close: async () => undefined,
    }),
  });
  const e2e = join(dir, 'e2e');
  mkdirSync(e2e, { recursive: true });
  svc.open('s1', {
    scope: { envPorts: [5173], testServices: [], targetHosts: [] },
    allowedPorts: () => new Set([5173]),
    e2eDir: e2e,
    tmpRoot: dir,
    agentDirs: [],
    attach: async () => 'attached',
    redact: (t) => t,
  });
  const ipc = new IpcServer();
  await ipc.start();
  const token = ipc.registerShift({
    report: async () => ({ accepted: true }) as never,
    rpc: async (r) =>
      r.method === 'browser' ? svc.rpc('s1', r.params) : { ok: false, error: `unexpected ${r.method}` },
  });
  cleanups.push(async () => {
    await svc.closeAll();
    await ipc.stop();
  });

  const bodies: string[] = [];
  const api = await fakeApi(bodies);
  const loginDir = join(dir, 'owner-codex');
  mkdirSync(loginDir, { recursive: true });
  writeFileSync(
    join(loginDir, 'auth.json'),
    JSON.stringify({ OPENAI_API_KEY: 'sk-gate', last_refresh: '2026-01-01T00:00:00Z' }),
  );
  const extraArgs = ['-c', `openai_base_url="${api.url}/v1"`];
  // config A: the key goes back to the default; the rest of the entry is the adapter's
  if (config === 'A') extraArgs.push('-c', 'mcp_servers.aom_browser.tools.browser.approval_mode="auto"');
  const adapter = new CodexAdapter(
    { enabled: true, bin: BIN as string, authMode: 'login', loginDir, toolchainPaths: [], sandbox: MODE },
    paths,
    {
      home: join(dir, 'owner-home'),
      parent: { PATH: process.env.PATH ?? '' },
      extraArgs,
    },
  );
  const nodeBin = dirname(realpathSync(process.execPath));
  mkdirSync(paths.bin, { recursive: true });
  writeFileSync(join(paths.bin, 'aom'), '#!/bin/sh\necho "AOM-RAN $*"\n');
  chmodSync(join(paths.bin, 'aom'), 0o755);
  await adapter.writeInstructions(sandbox, '# Instructions\nUse the browser.\n');
  const session = await adapter.start({
    shiftId: 's1',
    prompt: 'open the page',
    instructionsMarkdown: '',
    cwd: wt,
    sandbox,
    agent: {
      agentId: 'gate-agent',
      name: 'Gate',
      roleKey: 'tester',
      seniority: 'senior',
      runtime: 'codex',
      model: 'gpt-6-sol',
      skills: [],
      permissions: PERMS,
      isDevops: false,
    },
    env: {
      PATH: `${paths.bin}:${nodeBin}:/usr/bin:/bin`,
      HOME: sandbox.home,
      AOM_IPC_URL: ipc.url,
      AOM_IPC_SOCKET: ipc.socketPath,
      AOM_SHIFT_TOKEN: token,
      AOM_SHIFT_ID: 's1',
    },
    addDirs: [],
    maxShiftMinutes: 3,
    logFile: join(dir, 'shift.jsonl'),
    browserMcp: true,
    ...(MODE === 'harness' ? { testServiceDomains: [`127.0.0.1:${api.port}`] } : {}),
  } as never);
  const events: RuntimeEvent[] = [];
  for await (const e of session.events()) events.push(e);
  const log = readFileSync(join(dir, 'shift.jsonl'), 'utf8');
  const second = bodies[1] ?? '';
  const out = execOutput(second);
  const ran = out.includes('GATE-PAGE-TITLE');
  const listed = /LISTED \[[^\]]*aom_browser/.test(out);
  const detail = out.replace(/\s+/g, ' ').slice(0, 300);
  const version = spawnSync(BIN as string, ['--version'], { encoding: 'utf8' }).stdout.trim();
  const argv = log.includes('mcp_servers') ? 'see shift.jsonl' : 'n/a';
  console.log(
    `GATE version=${version} mode=${MODE} config=${config} argv=${argv} listed=${listed} outcome=${ran ? 'tool ran' : `tool did not run (${detail || 'no exec output; no request after the call'})`}`,
  );
  return { ran, listed, bodies, events, ipc };
}

describe.skipIf(!BIN || !bwrapOk)('typed browser tool on the real codex binary (gate)', () => {
  beforeAll(() => {
    root = realpathSync(homeTemp('cx-mcp-'));
  });
  for (const config of ['A', 'B'] as const)
    it(`config ${config}: the call outcome is recorded (B must list the tool and open the page)`, async () => {
      const r = await gate(config);
      expect(r.bodies.length).toBeGreaterThan(1);
      // config A (no approval key) is recorded, not required: under approval_policy=never Codex may refuse the call
      // (the GATE line says which). Config B is the one that must run the tool.
      if (config === 'B') {
        expect(r.listed).toBe(true);
        expect(r.ran).toBe(true);
      }
      expect(r.events.at(-1)).toMatchObject({ kind: 'exit', code: 0 });
    }, 180_000);
});
