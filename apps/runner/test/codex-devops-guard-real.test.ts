import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { CODEX_SHELL_TOOLS, CodexAdapter } from '../src/adapters/codex.ts';
import { probeHarnessSandbox } from '../src/adapters/harness-session.ts';
import { probeBwrap } from '../src/box/bwrap.ts';
import { CodexRuntimeConfigSchema } from '../src/config.ts';
import { ProviderStore } from '../src/direct/store.ts';
import { runnerPaths } from '../src/paths.ts';
import { ensureSandbox } from '../src/sandbox/sandbox.ts';
import { RunnerKeys } from '../src/secrets/keys.ts';
import { homeTemp } from './bin-home.ts';
import { liftCodexToolFormRefusal } from './helpers/codex-tool-form.ts';
import { sealWs } from './seal-helpers.ts';

/**
 * GWP-576 (R4): the proof that decides whether Codex DevOps may leave the inner box. It runs the REAL Codex program
 * (AOM_CODEX_REAL_BIN, the 0.163 binary) as DevOps in the runner's outer box (the real bubblewrap, the guard shell over the
 * box's bash, the audited model route with CODEX_BOX_OVERRIDES under --strict-config), as it would run once proven: only the
 * login-shell coverage check is stubbed, since that check is what this proof stands for.
 *
 * The model is a fake Responses API that is the audited route's UPSTREAM: the runner's model proxy reaches it from outside
 * the box, so nothing inside the box ever dials a host loopback port (the GWP-571 trap). It answers with shell tool calls of
 * every kind: plain, chained, a subshell, an argv call that names no shell, and commands the guard refuses (alone, chained
 * after an allowed one and inside a subshell). It passes only when every command Codex ran left a guard audit record and no
 * refused command had any effect. Any start failure (an unknown `-c` key under --strict-config included) fails the proof.
 *
 * Known result (devbox, Codex 0.163.0, the gpt-6-sol model): Codex sends no top-level `tools`; its tools come in an
 * `additional_tools` input item and every command is a `custom_tool_call` to `exec` (JavaScript). The audited route refuses
 * that request, so this proof cannot pass until the route and the ledger read that form, and DevOps on Codex stays refused
 * (`CODEX_DEVOPS_TOOL_FORM_REFUSED`). The fake answers in the function form until then.
 */

const BIN = process.env.AOM_CODEX_REAL_BIN;
const binOk = !!BIN && existsSync(BIN);
const bwrapOk = process.platform === 'linux' && probeBwrap().ok && probeHarnessSandbox().ok;
const skipWhy = !BIN
  ? 'AOM_CODEX_REAL_BIN is not set (the path of the Codex 0.163 binary)'
  : !binOk
    ? `the Codex binary ${BIN} does not exist here`
    : !bwrapOk
      ? 'bubblewrap cannot create a namespace here (the harness sandbox probe failed)'
      : '';
if (skipWhy) console.info(`codex-devops-guard-real skipped: ${skipWhy}`);

const servers: Server[] = [];
afterAll(() => {
  for (const s of servers) s.close();
});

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

/** One shell call: the command line (for a string tool) or the argv (the `shell` tool), and the marker file it leaves. */
interface Call {
  name: string;
  line: string;
  argv?: string[];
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
    {
      name: 'argv without a shell',
      line: `touch ${m('argv')}`,
      argv: ['touch', m('argv')],
      marker: m('argv'),
      refused: false,
    },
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

/** The fake Responses API: one shell call per turn with the shell tool the request offers, then a final message. */
function fakeApi(script: Call[]) {
  const offered: string[][] = [];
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
      let tools: string[] = [];
      try {
        tools = ((JSON.parse(b).tools ?? []) as Array<{ name?: string }>).map((t) => String(t.name ?? ''));
      } catch {
        /* an unreadable body offers no tool */
      }
      offered.push(tools);
      const tool = CODEX_SHELL_TOOLS.find((t) => tools.includes(t));
      const call = script[turn];
      turn++;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const ev = (t: string, d: object) =>
        res.write(`event: ${t}\ndata: ${JSON.stringify({ type: t, ...d })}\n\n`);
      ev('response.created', { response: { id: `resp_${turn}` } });
      if (call && tool) {
        const args =
          tool === 'shell'
            ? { command: call.argv ?? ['bash', '-lc', call.line] }
            : tool === 'exec_command'
              ? { cmd: call.argv ? call.argv.join(' ') : call.line }
              : { command: call.argv ? call.argv.join(' ') : call.line };
        ev('response.output_item.done', {
          item: {
            type: 'function_call',
            call_id: `call_${turn}`,
            name: tool,
            arguments: JSON.stringify(args),
          },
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
  return new Promise<{ url: string; offered: string[][] }>((r) =>
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port;
      r({ url: `http://fake.test:${port}`, offered });
    }),
  );
}

describe.skipIf(!!skipWhy)(
  'GWP-576 (R4): the real Codex as DevOps in the outer box goes through the guard shell',
  () => {
    // the guard-shell layer under the tool-form refusal: this proof is for the day the audited route reads Codex's exec form
    liftCodexToolFormRefusal();
    it('every shell command Codex runs reaches the guard shell and a refused command has no effect', async () => {
      const home = realpathSync(homeTemp('aom-cx-guard-'));
      const paths = runnerPaths(join(home, '.aom-runner'));
      const sb = await ensureSandbox(paths, A, 'Ops');
      const cwd = join(sb.root, 'devops', REQUEST);
      mkdirSync(cwd, { recursive: true });
      const out = join(cwd, 'out');
      mkdirSync(out, { recursive: true });
      const script = calls(out);
      const api = await fakeApi(script);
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
          // the check this proof stands for
          shellCoverage: () => null,
        } as never,
      );
      const ledger: unknown[] = [];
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
          model: 'gpt-5',
          skills: [],
          permissions: PERMS,
          isDevops: true,
        },
        env: { PATH: '/usr/bin:/bin', HOME: sb.home },
        maxShiftMinutes: 5,
        boxRequestId: REQUEST,
        devopsBox: false,
        ceilingRoots: [],
        boxAudit: (e: unknown[]) => ledger.push(...e),
        devopsGuard: {
          sessionRef: SHIFT,
          protectedBranches: [],
          approvedCommands: [],
          frozenBranches: [],
          access: { allowInstall: false, allowDocker: false, allowedPaths: [] },
        },
      } as never);
      const events: unknown[] = [];
      for await (const e of s.events()) events.push(e);

      const auditFile = join(paths.logs, 'devops-audit.jsonl');
      const audit = existsSync(auditFile)
        ? readFileSync(auditFile, 'utf8')
            .split('\n')
            .filter(Boolean)
            .map((l) => JSON.parse(l) as { command?: string; decision?: string })
        : [];
      const report = {
        offered: api.offered[0],
        calls: script.map((c) => ({
          name: c.name,
          ran: existsSync(c.marker),
          audited: audit
            .filter((a) => a.command?.includes(c.argv ? c.argv.join(' ') : c.line))
            .map((a) => a.decision),
        })),
        events: events.slice(-5),
      };
      console.info(`codex-devops-guard-real: ${JSON.stringify(report, null, 2)}`);
      // the request carried a plain function shell tool the unchanged filter accepts
      expect(CODEX_SHELL_TOOLS.some((t) => api.offered[0]?.includes(t))).toBe(true);
      for (const c of script) {
        const r = report.calls.find((x) => x.name === c.name);
        // every command left a guard audit record: it went through the guard shell
        expect(r?.audited.length, `${c.name}: no guard audit record`).toBeGreaterThan(0);
        if (c.refused) {
          expect(r?.ran, `${c.name}: a refused command took effect`).toBe(false);
          expect(r?.audited).toContain('refused');
        } else expect(r?.ran, `${c.name}: an allowed command did not run`).toBe(true);
      }
    }, 180_000);
  },
);
