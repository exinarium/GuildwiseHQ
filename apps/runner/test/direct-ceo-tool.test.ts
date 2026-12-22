import { CEO_AOM_TOOL, chatToolsFor, IPC_RPC_PATH } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { runAom } from '../src/aom/aom-cli.ts';
import { selectChatProfile } from '../src/ceo/profile.ts';
import { directChatTools } from '../src/chat/chat.ts';
import { buildToolSet, NO_FILES_TEXT, runAomTool, ToolRefused } from '../src/direct/tools.ts';

/** A fake runner IPC: records each rpc body and answers with `answer`. */
function fakeIpc(answer: (body: { method: string; params: unknown }) => { status: number; body: unknown }) {
  const bodies: Array<{ method: string; params: unknown }> = [];
  const f = (async (url: string | URL | Request, init?: RequestInit) => {
    expect(String(url)).toBe(`http://ipc${IPC_RPC_PATH}`);
    expect((init?.headers as Record<string, string> | undefined)?.authorization).toBe('Bearer tok');
    const body = JSON.parse(String(init?.body)) as { method: string; params: unknown };
    bodies.push(body);
    const a = answer(body);
    return new Response(JSON.stringify(a.body), { status: a.status });
  }) as typeof fetch;
  return { bodies, fetch: f };
}

const ARGS = ['backlog', 'add', '--project', 'P', '--title', 'T', '--reason', 'R', '--confidence', '0.8'];
const ok = () => ({ status: 200, body: { ok: true, result: { message: 'Added to the backlog.' } } });

describe("GWP-444: the CEO's aom tool on the direct-model runtime", () => {
  it('sends exactly the rpc body `aom ceo ...` sends from a shell, to the same IPC', async () => {
    const shell = fakeIpc(ok);
    let out = '';
    const code = await runAom(['ceo', ...ARGS], {
      env: { AOM_IPC_URL: 'http://ipc', AOM_SHIFT_TOKEN: 'tok' },
      io: {
        out: (s) => {
          out += s;
        },
        err: () => {},
      },
      fetch: shell.fetch,
      readFile: () => '',
    });
    expect(code).toBe(0);
    const tool = fakeIpc(ok);
    const text = await runAomTool(
      { verb: 'ceo', args: ARGS },
      { url: 'http://ipc', token: 'tok', fetch: tool.fetch },
    );
    expect(tool.bodies).toEqual(shell.bodies);
    expect(tool.bodies[0]?.method).toBe('ceo');
    expect(text).toBe(out.replace(/\n*$/, ''));
  });

  it('gives a server refusal back to the model with the same text the shell prints', async () => {
    const refuse = () => ({ status: 200, body: { ok: false, error: 'a reason is required' } });
    let err = '';
    const shell = fakeIpc(refuse);
    const code = await runAom(['ceo', ...ARGS], {
      env: { AOM_IPC_URL: 'http://ipc', AOM_SHIFT_TOKEN: 'tok' },
      io: {
        out: () => {},
        err: (s) => {
          err += s;
        },
      },
      fetch: shell.fetch,
      readFile: () => '',
    });
    expect(code).not.toBe(0);
    const tool = fakeIpc(refuse);
    const p = runAomTool({ verb: 'ceo', args: ARGS }, { url: 'http://ipc', token: 'tok', fetch: tool.fetch });
    await expect(p).rejects.toBeInstanceOf(ToolRefused);
    await expect(
      runAomTool({ verb: 'ceo', args: ARGS }, { url: 'http://ipc', token: 'tok', fetch: tool.fetch }),
    ).rejects.toThrow(err.trim());
    expect(tool.bodies[0]).toEqual(shell.bodies[0]);
  });

  it('has no files, and refuses the hook and DevOps verbs before anything is sent', async () => {
    const ipc = fakeIpc(ok);
    const target = { url: 'http://ipc', token: 'tok', fetch: ipc.fetch };
    await expect(
      runAomTool({ verb: 'ceo', args: ['report', '--summary-file', '/etc/passwd'] }, target),
    ).rejects.toThrow(NO_FILES_TEXT);
    await expect(runAomTool({ verb: 'ceo', args: ['guard'] }, target)).rejects.toThrow(/runner/);
    await expect(runAomTool({ verb: 'deploy', args: ['probe', '--local'] }, target)).rejects.toThrow(
      /DevOps/,
    );
    expect(ipc.bodies).toEqual([]);
  });

  it('runs through buildToolSet for a `via: cli` tool', async () => {
    const ipc = fakeIpc(ok);
    const set = buildToolSet([CEO_AOM_TOOL], { url: 'http://ipc', token: 'tok', fetch: ipc.fetch });
    const run = set.aom?.execute as (i: unknown, o: unknown) => Promise<string>;
    expect(await run({ verb: 'ceo', args: ARGS }, {})).toContain('Added');
    expect(ipc.bodies[0]?.method).toBe('ceo');
  });

  it("lists the same tools in the CEO chat's prompt as the adapter gives", () => {
    const msg = { agent: { roleKey: 'ceo' } };
    expect(directChatTools(msg, false)).toEqual(chatToolsFor({ ceo: true }));
    expect(directChatTools({ agent: { roleKey: 'builder' } }, false).map((t) => t.name)).not.toContain('aom');
  });
});

describe('GWP-444: full power by runtime', () => {
  const local = { fullPower: true, takeLocalTurn: () => true };
  it('runs an owner turn off Claude Code restricted, and refuses an order turn, without taking the local turn', () => {
    let taken = 0;
    const count = { fullPower: true, takeLocalTurn: () => ++taken > 0 };
    for (const runtime of ['opencode', 'gemini', 'codex', 'direct']) {
      expect(selectChatProfile({ ceoMode: 'owner', agent: { roleKey: 'ceo', runtime } }, count)).toEqual({
        kind: 'degraded',
        degraded: 'full_power_runtime',
      });
      expect(selectChatProfile({ ceoMode: 'order', agent: { roleKey: 'ceo', runtime } }, count)).toEqual({
        kind: 'refuse',
        error: 'full_power_runtime',
      });
    }
    expect(taken).toBe(0);
  });

  it('keeps full power on Claude Code with a Claude model; a backend model runs restricted', () => {
    expect(
      selectChatProfile({ ceoMode: 'owner', agent: { roleKey: 'ceo', runtime: 'claude-code' } }, local),
    ).toEqual({ kind: 'full', mode: 'owner' });
    expect(selectChatProfile({ ceoMode: 'owner', agent: { roleKey: 'ceo' } }, local)).toEqual({
      kind: 'full',
      mode: 'owner',
    });
    expect(
      selectChatProfile(
        { ceoMode: 'owner', agent: { roleKey: 'ceo', runtime: 'claude-code', model: 'gateway:qwen3-coder' } },
        local,
      ),
    ).toEqual({ kind: 'degraded', degraded: 'full_power_runtime' });
  });
});
