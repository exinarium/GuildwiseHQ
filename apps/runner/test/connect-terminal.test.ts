import type { IntegrationStatus } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { LoginProcess, LoginSpawner } from '../src/integrations/pty.ts';
import type { LoginSpec, ParseResult, Transcript } from '../src/integrations/session.ts';
import { resetCliHint } from '../src/policy/local-command.ts';
import {
  aiSignInMethod,
  CONNECT_EXIT,
  runTerminalLogin,
  type TerminalLoginDeps,
  terminalOwnsSignIn,
} from '../src/setup/connect-terminal.ts';

/** A sign-in CLI the test drives: what it prints, when it ends, what was typed into it. */
function fakeProcess() {
  let out = '';
  const listeners: Array<() => void> = [];
  let end!: (code: number) => void;
  const written: string[] = [];
  const proc: LoginProcess = {
    output: () => out,
    onOutput: (cb) => listeners.push(cb),
    write: (t) => written.push(t),
    done: new Promise<number>((r) => {
      end = r;
    }),
    kill: () => end(130),
  };
  return {
    proc,
    written,
    print(s: string) {
      out += s;
      for (const l of listeners) l();
    },
    exit: (code: number) => end(code),
  };
}

const notSignedIn: IntegrationStatus = {
  kind: 'github',
  instance: 'github.com',
  state: 'not_connected',
} as never;
const signedIn = (account: string): IntegrationStatus =>
  ({ kind: 'github', instance: 'github.com', state: 'connected', account }) as never;

/** gh-like: a device code, then exit 0 approved / 1 denied. */
const deviceSpec = (finish: LoginSpec['finish']): LoginSpec => ({
  cmd: 'gh',
  args: [],
  pty: false,
  terminalHint: 'gh auth login',
  parse(t: Transcript): ParseResult {
    const m = /code: ([A-Z0-9]{4}-[A-Z0-9]{4})/.exec(t.text);
    if (!m) return {};
    return {
      prompt: { url: 'https://github.com/login/device', userCode: m[1] as string, inputKind: 'none' },
      awaiting: 'user',
    };
  },
  finish,
});

function deps(over: Partial<TerminalLoginDeps>): TerminalLoginDeps & { lines: string[] } {
  const lines: string[] = [];
  return {
    target: 'github',
    status: async () => notSignedIn,
    begin: async () => ({ error: 'unused', code: 'failed' }),
    spawn: () => {
      throw new Error('no spawn');
    },
    out: (l) => lines.push(l),
    interactive: true,
    confirm: async () => false,
    secret: async () => '',
    lines,
    ...over,
  };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

// the hints come from the one builder (cliHint): here a runner whose short command is in place
beforeAll(() => resetCliHint('guildwise-runner-uat'));
afterAll(() => resetCliHint());

describe('connect --terminal', () => {
  it('GitHub: shows the code and link, waits for the approval, then says done', async () => {
    const f = fakeProcess();
    const spawn: LoginSpawner = () => f.proc;
    const d = deps({ begin: async () => deviceSpec(async () => signedIn('sam-k')), spawn });
    const run = runTerminalLogin(d);
    await tick();
    f.print('! First copy your one-time code: WDJB-MJHT\n');
    await tick();
    f.exit(0);
    expect(await run).toBe(CONNECT_EXIT.ok);
    expect(d.lines).toEqual([
      'Connect your code … starting',
      'Connect your code … open https://github.com/login/device on any phone or computer and enter WDJB-MJHT',
      'Connect your code … waiting for your approval',
      'Connect your code … done (signed in as sam-k)',
    ]);
  });

  it('a denied approval shows failed, offers a retry and works the second time', async () => {
    const procs = [fakeProcess(), fakeProcess()];
    let n = 0;
    const spawn: LoginSpawner = () => (procs[n++] as ReturnType<typeof fakeProcess>).proc;
    const confirm = vi.fn(async () => true);
    const d = deps({
      begin: async () =>
        deviceSpec(async ({ exitCode }) =>
          exitCode === 0 ? signedIn('sam-k') : { error: 'the approval was denied' },
        ),
      spawn,
      confirm,
    });
    const run = runTerminalLogin(d);
    await tick();
    procs[0]?.print('code: AAAA-BBBB\n');
    procs[0]?.exit(1);
    await vi.waitFor(() => expect(n).toBe(2));
    procs[1]?.print('code: CCCC-DDDD\n');
    await tick();
    procs[1]?.exit(0);
    expect(await run).toBe(CONNECT_EXIT.ok);
    expect(confirm).toHaveBeenCalledWith('Try again?', true);
    expect(d.lines).toContain('Connect your code … failed: the approval was denied');
    expect(d.lines.at(-1)).toBe('Connect your code … done (signed in as sam-k)');
  });

  it('timeout: failed with a retry, and after no retry it says how to sign in later', async () => {
    const f = fakeProcess();
    const d = deps({
      begin: async () => deviceSpec(async () => signedIn('x')),
      spawn: () => f.proc,
      limitMs: 20,
      confirm: async () => false,
    });
    const code = await runTerminalLogin(d);
    expect(code).toBe(CONNECT_EXIT.timeout);
    expect(d.lines.some((l) => l.startsWith('Connect your code … failed: '))).toBe(true);
    expect(d.lines.at(-1)).toBe(
      'Connect your code … waiting: sign in later with guildwise-runner-uat connect github --terminal',
    );
  });

  it('already signed in: done, nothing asked, nothing started', async () => {
    const begin = vi.fn();
    const d = deps({ status: async () => signedIn('sam-k'), begin });
    expect(await runTerminalLogin(d)).toBe(CONNECT_EXIT.ok);
    expect(begin).not.toHaveBeenCalled();
    expect(d.lines).toEqual(['Connect your code … done (already signed in)']);
  });

  it('no keyboard: waits for a later sign-in with exit 4', async () => {
    const begin = vi.fn();
    const d = deps({ target: 'ai', interactive: false, begin });
    expect(await runTerminalLogin(d)).toBe(CONNECT_EXIT.noTty);
    expect(begin).not.toHaveBeenCalled();
    expect(d.lines).toEqual([
      'Sign in to your AI … waiting: sign in later with guildwise-runner-uat connect ai --terminal',
    ]);
  });

  it('AI: shows the link, reads the pasted code into the sign-in only, never prints it', async () => {
    const f = fakeProcess();
    const spec: LoginSpec = {
      cmd: 'claude',
      args: ['setup-token'],
      pty: true,
      terminalHint: 'claude setup-token',
      parse(t) {
        if (t.inputs > 0 && /sk-ant-oat01-\w+/.test(t.sinceInput)) return { done: true };
        if (/Paste code here/.test(t.text))
          return {
            prompt: { url: 'https://claude.ai/oauth/authorize?x=1', inputKind: 'code' },
            awaiting: 'code',
          };
        return {};
      },
      finish: async () => ({ kind: 'claude-code', instance: '', state: 'connected' }) as never,
    };
    const d = deps({
      target: 'ai',
      begin: async () => spec,
      spawn: () => f.proc,
      secret: async () => 'PASTED-SECRET-123',
    });
    const run = runTerminalLogin(d);
    await tick();
    f.print('Open https://claude.ai/oauth/authorize?x=1\nPaste code here: ');
    await vi.waitFor(() => expect(f.written).toContain('PASTED-SECRET-123'));
    f.print('\nsk-ant-oat01-abc\n');
    f.exit(0);
    expect(await run).toBe(CONNECT_EXIT.ok);
    expect(d.lines[1]).toBe(
      'Sign in to your AI … open this link on any phone or computer and sign in:\n    https://claude.ai/oauth/authorize?x=1',
    );
    expect(d.lines.at(-1)).toBe('Sign in to your AI … done (signed in for this computer)');
    expect(d.lines.join('\n')).not.toContain('PASTED-SECRET-123');
  });

  it('a sign-in that cannot start is a failed line with the reason', async () => {
    const d = deps({ begin: async () => ({ error: 'gh is missing.', code: 'unavailable' }) });
    expect(await runTerminalLogin(d)).toBe(CONNECT_EXIT.failed);
    expect(d.lines).toContain('Connect your code … failed: gh is missing.');
  });

  it('AI on a Mac terminal: Claude reads the code itself, nothing is asked or printed here, ends done', async () => {
    const f = fakeProcess();
    const secret = vi.fn(async () => 'never');
    const spec: LoginSpec = {
      cmd: 'claude',
      args: ['setup-token'],
      pty: true,
      terminalHint: 'claude setup-token',
      parse(t) {
        if (/sk-ant-oat01-\w+/.test(t.text)) return { done: true };
        if (/Paste code here/.test(t.text))
          return {
            prompt: { url: 'https://claude.ai/oauth/authorize?x=1', inputKind: 'code' },
            awaiting: 'code',
          };
        return {};
      },
      finish: async () => ({ kind: 'claude-code', instance: '', state: 'connected' }) as never,
    };
    const d = deps({
      target: 'ai',
      begin: async () => spec,
      spawn: () => f.proc,
      secret,
      terminalOwnsInput: true,
    });
    const run = runTerminalLogin(d);
    await tick();
    f.print('Open https://claude.ai/oauth/authorize?x=1\nPaste code here: ');
    await tick();
    f.print('\nsk-ant-oat01-abc\n');
    f.exit(0);
    expect(await run).toBe(CONNECT_EXIT.ok);
    expect(secret).not.toHaveBeenCalled();
    expect(d.lines.join('\n')).not.toContain('https://claude.ai');
    expect(d.lines[1]).toMatch(/Claude opens in this terminal/);
    expect(d.lines.at(-1)).toBe('Sign in to your AI … done (signed in for this computer)');
  });
});

describe('connect ai --terminal: one method, the one that can work', () => {
  it('a Mac always uses the token sign-in; Linux and Windows keep the mode rule', () => {
    expect(aiSignInMethod('dedicated', 'darwin')).toBe('setup_token');
    expect(aiSignInMethod('current', 'darwin')).toBe('setup_token');
    expect(aiSignInMethod('dedicated', 'linux')).toBe('claude_login');
    expect(aiSignInMethod('current', 'linux')).toBe('setup_token');
    expect(aiSignInMethod('current', 'win32')).toBe('setup_token');
  });

  it('only a Mac with a terminal on both input and output runs Claude on the terminal itself', () => {
    expect(terminalOwnsSignIn('darwin', true, true)).toBe(true);
    expect(terminalOwnsSignIn('darwin', true, false)).toBe(false);
    expect(terminalOwnsSignIn('darwin', false, true)).toBe(false);
    expect(terminalOwnsSignIn('linux', true, true)).toBe(false);
    expect(terminalOwnsSignIn('win32', true, true)).toBe(false);
  });
});
