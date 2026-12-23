import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { browserMcpServerEntry } from '../src/adapters/claude-code.ts';
import {
  buildCodexCommand,
  buildCodexHarnessCommand,
  CODEX_BROWSER_MCP_ENV_VARS,
  CodexAdapter,
  codexBrowserMcpServer,
  tomlValue,
} from '../src/adapters/codex.ts';
import { BROWSER_MCP_SERVER } from '../src/browser/mcp.ts';
import { BrowserService } from '../src/browser/service.ts';
import { IpcServer } from '../src/ipc/server.ts';
import { runnerPaths } from '../src/paths.ts';
import { SHIFT_ENV_POINTER } from '../src/session/shift-credential.ts';

const dirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];
const tmp = (p: string): string => {
  const d = mkdtempSync(join(tmpdir(), p));
  dirs.push(d);
  return d;
};
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const PROFILE = {
  cwd: '/wt',
  readOnlyCwd: false,
  sandbox: { home: '/h/home', scratch: '/h/scratch', tmp: '/h/tmp' },
  gitDirs: [],
  mayCommit: false,
  readDirs: [],
  addDirs: [],
  toolchainReadPaths: [],
  aomReadPaths: [],
  codexReadPaths: [],
} as never;
const base = {
  prompt: 'p',
  cwd: '/wt',
  model: 'gpt-6-sol',
  shellEnv: { AOM_SHIFT_TOKEN: 'tok-secret-value', AOM_IPC_URL: 'http://127.0.0.1:1' },
  web: false,
  codexHome: '/h',
};
const cfg = { bin: 'codex', authMode: 'login', toolchainPaths: [] } as never;
const configs = (argv: string[]): string[] => argv.flatMap((a, i) => (argv[i - 1] === '-c' ? [a] : []));

describe('codexBrowserMcpServer', () => {
  const e = codexBrowserMcpServer('/own');
  it('starts the runner’s own browser-mcp and forwards the session variables by name', () => {
    expect((e.args as string[]).at(-1)).toBe('browser-mcp');
    expect(e.cwd).toBe('/own');
    expect(e.env_vars).toEqual([...CODEX_BROWSER_MCP_ENV_VARS]);
    expect(e.env_vars).toContain(SHIFT_ENV_POINTER);
    expect(e.enabled_tools).toEqual(['browser']);
    expect(e.tools).toEqual({ browser: { approval_mode: 'approve' } });
  });
  it('never carries a value of the session: no env table, no token', () => {
    expect(e).not.toHaveProperty('env');
    expect(JSON.stringify(e)).not.toMatch(/tok-|shift-token/i);
  });
});

describe.each([
  [
    'native profile',
    (browserMcp?: Record<string, unknown>) =>
      buildCodexCommand({ ...base, profile: PROFILE, ...(browserMcp ? { browserMcp } : {}) }, cfg, {
        PATH: '/bin',
      }),
  ],
  [
    'harness box',
    (browserMcp?: Record<string, unknown>) =>
      buildCodexHarnessCommand(
        { ...base, auth: 'login', bridgePort: 1, ...(browserMcp ? { browserMcp } : {}) },
        { bin: 'codex' },
        { PATH: '/bin' },
      ),
  ],
])('command builder, %s', (_n, build) => {
  it('is byte-identical without the typed tool, and adds exactly one mcp_servers entry with it', () => {
    const off = build();
    const on = build(codexBrowserMcpServer('/own'));
    const a = configs(off.args);
    const b = configs(on.args);
    expect(a.some((c) => c.startsWith('mcp_servers'))).toBe(false);
    expect(b.filter((c) => !a.includes(c))).toEqual([
      `mcp_servers.${BROWSER_MCP_SERVER}=${tomlValue(codexBrowserMcpServer('/own'))}`,
    ]);
    expect(b.filter((c) => a.includes(c))).toEqual(a); // every other override unchanged, in order
    expect(on.args.length).toBe(off.args.length + 2);
    expect(on.env).toEqual(off.env);
  });
  it('loosens nothing and keeps the token value out of argv', () => {
    const on = build(codexBrowserMcpServer('/own'));
    const all = on.args.join('\n');
    expect(all).toContain('approval_policy="never"');
    expect(all).not.toContain('bypass');
    expect(
      configs(on.args)
        .filter((c) => c.startsWith('mcp_servers.'))
        .join(''),
    ).not.toContain('tok-secret-value');
    expect(
      configs(build().args).filter((c) => /^(approval_policy|sandbox_mode|default_permissions)=/.test(c)),
    ).toEqual(configs(on.args).filter((c) => /^(approval_policy|sandbox_mode|default_permissions)=/.test(c)));
    expect(all).not.toMatch(/network\.enabled|--sandbox/);
  });
});

describe('CodexAdapter: the typed tool is offered only where the real-binary check passed', () => {
  const mk = (sandbox: 'native' | 'harness') =>
    new CodexAdapter(
      { enabled: true, bin: 'codex', authMode: 'login', toolchainPaths: [], sandbox } as never,
      undefined,
      { platform: 'linux' } as never,
    );
  it('reports no capability for a mode that has not passed the check (aom browser only there)', () => {
    expect(mk('native').browserMcp).toBeUndefined();
    expect(mk('harness').browserMcp).toBeUndefined();
  });

  /** A fake codex that records its argv; native mode, so the permission profile path runs. */
  async function runShift(over: { browserMcp?: true; isDevops?: boolean; roleKey?: string }) {
    const root = tmp('cx-mcp-');
    const home = join(root, 'home');
    const loginDir = join(home, '.codex');
    mkdirSync(loginDir, { recursive: true });
    writeFileSync(
      join(loginDir, 'auth.json'),
      '{"tokens":{"access_token":"t"},"last_refresh":"2026-01-01T00:00:00Z"}',
    );
    const out = join(root, 'argv.txt');
    const bin = join(root, 'codex');
    writeFileSync(
      bin,
      `#!/bin/sh\nif [ "$1" = "--version" ]; then echo codex-cli 0.163.0; exit 0; fi\nif [ "$1" = "sandbox" ]; then exit 0; fi\nprintf '%s\\n' "$@" > '${out}'\ncat >/dev/null\nexit 0\n`,
    );
    chmodSync(bin, 0o755);
    const agentDir = join(root, 'agents', 'ag1');
    const sandbox = {
      home: join(agentDir, 'home'),
      configDir: join(agentDir, 'claude'),
      scratch: join(agentDir, 'scratch'),
      tmp: join(agentDir, 'tmp'),
    };
    for (const d of Object.values(sandbox)) mkdirSync(d, { recursive: true });
    const cwd = join(root, 'wt');
    mkdirSync(cwd, { recursive: true });
    const adapter = new CodexAdapter(
      { enabled: true, bin, authMode: 'login', toolchainPaths: [], sandbox: 'native' } as never,
      runnerPaths(root),
      { home, parent: { PATH: '/usr/bin:/bin' }, platform: 'linux' } as never,
    );
    const input = {
      shiftId: 'sh1',
      prompt: 'go',
      instructionsMarkdown: '# role',
      cwd,
      sandbox,
      agent: {
        agentId: 'ag1',
        name: 'Tess',
        roleKey: over.roleKey ?? 'tester',
        seniority: 'senior',
        runtime: 'codex',
        model: 'gpt-6-sol',
        skills: [],
        ...(over.isDevops ? { isDevops: true } : {}),
        permissions: {
          allowedTools: ['read', 'shell'],
          deniedShellPatterns: [],
          writableGlobs: null,
          mayCommit: false,
          browser: true,
          riskTiers: ['small'],
          readOrgRepos: false,
          repoIds: null,
        },
      },
      env: { HOME: sandbox.home, PATH: '/usr/bin', AOM_SHIFT_TOKEN: 'tok-secret-value', AOM_SHIFT_ID: 'sh1' },
      addDirs: [],
      maxShiftMinutes: 1,
      ...(over.browserMcp ? { browserMcp: true } : {}),
    } as never;
    await adapter.writeInstructions(sandbox, '# Instructions\n');
    const session = await adapter.start(input);
    for await (const _ of session.events());
    return readFileSync(out, 'utf8').split('\n');
  }

  it('writes the entry for a shift the runner switched the tool on for, and not otherwise', async () => {
    const on = await runShift({ browserMcp: true });
    expect(on.some((a) => a.startsWith(`mcp_servers.${BROWSER_MCP_SERVER}=`))).toBe(true);
    expect(on.filter((a) => a.startsWith('mcp_servers.')).join('')).not.toContain('tok-secret-value');
    const off = await runShift({});
    expect(off.some((a) => a.startsWith('mcp_servers'))).toBe(false);
  }, 30_000);

  it('refuses a DevOps agent before any session starts, tool or not', async () => {
    await expect(runShift({ browserMcp: true, isDevops: true, roleKey: 'devops' })).rejects.toThrow(
      /codex_role_refused/,
    );
  }, 30_000);
});

// ---- the same refusals through both wirings ------------------------------------------------------------------------

const ready = {
  ready: true as const,
  executablePath: '/b/chrome',
  browsersPath: '/b',
  browserVersion: '140',
  tools: { bwrap: '/usr/bin/bwrap', socat: '/usr/bin/socat' },
};

async function ipcWorld() {
  const root = tmp('cx-mcp-w-');
  const e2e = join(root, 'e2e');
  mkdirSync(e2e, { recursive: true });
  const loc = (): never =>
    ({
      click: async () => undefined,
      fill: async () => undefined,
      pressSequentially: async () => undefined,
      waitFor: async () => undefined,
      ariaSnapshot: async () => '- button "Save"',
      innerText: async () => 'Hello',
      first: loc,
    }) as never;
  const page = {
    goto: async () => ({ status: () => 200 }),
    url: () => 'http://127.0.0.1:5173/',
    title: async () => 'App',
    locator: loc,
    getByText: loc,
    keyboard: { press: async () => undefined },
    screenshot: async () => Buffer.from('PNG'),
  };
  const svc = new BrowserService({
    status: () => ready,
    launch: async () => ({
      version: '140',
      alive: () => true,
      page: async () => page as never,
      consoleLines: () => [],
      close: async () => undefined,
    }),
  });
  svc.open('s1', {
    scope: { envPorts: [5173], testServices: [], targetHosts: [] },
    allowedPorts: () => new Set([5173]),
    e2eDir: e2e,
    tmpRoot: root,
    agentDirs: [],
    attach: async () => 'attached',
    redact: (t) => t,
  });
  const ipc = new IpcServer();
  await ipc.start();
  const shift = (id: string) =>
    ipc.registerShift({
      report: async () => ({ accepted: true }) as never,
      rpc: async (r) =>
        r.method === 'browser' ? svc.rpc(id, r.params) : { ok: false, error: `unexpected ${r.method}` },
    });
  cleanups.push(async () => {
    await svc.closeAll();
    await ipc.stop();
  });
  return { root, ipc, opened: shift('s1'), unopened: shift('s-no-browser') };
}

/** Starts a wiring's own child (`command` + `args`, with the env it would get) and runs the MCP calls through it. */
async function viaChild(
  entry: { command: string; args: string[] },
  env: Record<string, string>,
  calls: Array<Record<string, unknown>>,
): Promise<string[]> {
  const child = spawn(entry.command, entry.args, { env: { PATH: process.env.PATH ?? '', ...env } });
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += String(d);
  });
  const lines = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    ...calls.map((arguments_, i) => ({
      jsonrpc: '2.0',
      id: i + 2,
      method: 'tools/call',
      params: { name: 'browser', arguments: arguments_ },
    })),
  ];
  for (const l of lines) child.stdin.write(`${JSON.stringify(l)}\n`);
  const want = lines.length;
  const deadline = Date.now() + 40_000;
  while (buf.split('\n').filter(Boolean).length < want && Date.now() < deadline)
    await new Promise((r) => setTimeout(r, 50));
  child.kill();
  const byId = new Map(
    buf
      .split('\n')
      .filter(Boolean)
      .map(
        (l) =>
          JSON.parse(l) as { id: number; result?: { content: Array<{ text: string }>; isError?: boolean } },
      ),
  ).size;
  void byId;
  return buf
    .split('\n')
    .filter(Boolean)
    .map(
      (l) =>
        JSON.parse(l) as { id: number; result?: { content: Array<{ text: string }>; isError?: boolean } },
    )
    .filter((m) => m.id > 1)
    .sort((a, b) => a.id - b.id)
    .map((m) => `${m.result?.isError ? 'ERR' : 'OK'}: ${m.result?.content[0]?.text ?? ''}`);
}

describe('typed browser tool: the same refusals on Codex as on Claude Code', () => {
  const CASES: Array<[string, Record<string, unknown>]> = [
    ['an allowed URL', { op: 'open', url: 'http://127.0.0.1:5173/' }],
    ['a refused URL', { op: 'open', url: 'http://evil.example/' }],
    ['a refused target (other port)', { op: 'open', url: 'http://127.0.0.1:9/' }],
    ['a refused action', { op: 'teleport' }],
    ['a missing field', { op: 'click' }],
  ];

  it('gives identical results for both wirings, for every case, and refuses a role without the browser', async () => {
    const w = await ipcWorld();
    const mask = (s: string): string => s.replaceAll(w.root, '<root>');
    // Codex: the entry's command, with the session variables by name (the env_vars list) in the process environment
    const sessionEnv = {
      AOM_IPC_URL: w.ipc.url,
      AOM_IPC_SOCKET: w.ipc.socketPath,
      AOM_SHIFT_ID: 's1',
    };
    const entry = codexBrowserMcpServer(w.root) as { command: string; args: string[] };
    const codexEnv = (token: string) =>
      Object.fromEntries(
        CODEX_BROWSER_MCP_ENV_VARS.flatMap((k) =>
          k === 'AOM_SHIFT_TOKEN'
            ? [[k, token]]
            : k in sessionEnv
              ? [[k, sessionEnv[k as keyof typeof sessionEnv]]]
              : [],
        ),
      ) as Record<string, string>;
    // Claude Code: the mcp.json entry (/bin/sh, the session env file)
    const claudeEnvFile = (token: string): string => {
      const f = join(w.root, `env-${token.slice(0, 6)}.json`);
      writeFileSync(f, JSON.stringify({ AOM_IPC_URL: w.ipc.url, AOM_SHIFT_TOKEN: token }), { mode: 0o600 });
      return f;
    };
    const claudeEntry = (token: string) => {
      const e = browserMcpServerEntry(w.root, { [SHIFT_ENV_POINTER]: claudeEnvFile(token) })[
        BROWSER_MCP_SERVER
      ];
      return e as { command: string; args: string[] };
    };
    const calls = CASES.map(([, a]) => a);

    const codexOpen = (await viaChild(entry, codexEnv(w.opened), calls)).map(mask);
    const claudeOpen = (await viaChild(claudeEntry(w.opened), {}, calls)).map(mask);
    expect(codexOpen).toEqual(claudeOpen);
    expect(codexOpen[0]).toMatch(/^OK/);
    for (const r of codexOpen.slice(1)) expect(r).toMatch(/^ERR/);

    // a role without the browser: the shift has no browser session on the runner
    const codexNo = (await viaChild(entry, codexEnv(w.unopened), calls.slice(0, 1))).map(mask);
    const claudeNo = (await viaChild(claudeEntry(w.unopened), {}, calls.slice(0, 1))).map(mask);
    expect(codexNo).toEqual(claudeNo);
    expect(codexNo[0]).toMatch(/^ERR/);
  }, 120_000);
});
