import type { IntegrationStatus } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  type AccessStore,
  type HostAccess,
  memoryAccessStore,
  recordSignIn,
} from '../src/forge/github-access.ts';
import type { LoginProcess, LoginSpawner } from '../src/integrations/pty.ts';
import type { LoginSpec, ParseResult, Transcript } from '../src/integrations/session.ts';
import { resetCliHint } from '../src/policy/local-command.ts';
import {
  aiSignInMethod,
  CONNECT_EXIT,
  humanLimit,
  runTerminalLogin,
  type TerminalLoginDeps,
  terminalOwnsSignIn,
} from '../src/setup/connect-terminal.ts';
import { askGitHubAccess } from '../src/setup/github-choice.ts';
import type { SkipWatch } from '../src/setup/skip-key.ts';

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
      'Waiting for GitHub to give a sign-in code (at most 30 seconds). Press S to skip and connect your code later.',
      'Connect your code … open https://github.com/login/device on any phone or computer and enter WDJB-MJHT',
      'Waiting for your approval in the browser (at most 5 minutes). Press S to skip and connect your code later.',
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

  it('code shown, no approval within the limit: exit 3, skipped with how to connect later, no retry asked', async () => {
    const f = fakeProcess();
    const confirm = vi.fn(async () => true);
    const d = deps({
      begin: async () => deviceSpec(async () => signedIn('x')),
      spawn: () => f.proc,
      limitMs: 30,
      confirm,
    });
    const run = runTerminalLogin(d);
    await tick();
    f.print('code: AAAA-BBBB\n');
    expect(await run).toBe(CONNECT_EXIT.timeout);
    expect(confirm).not.toHaveBeenCalled();
    expect(d.lines.at(-1)).toBe(
      'Connect your code … no approval within 1 second; skipped. Connect it later: guildwise-runner-uat connect github --terminal, or in the app under Settings > Code hosting.',
    );
  });

  it('GitHub gives no code within the code limit: exit 6, says GitHub did not answer, no retry, the process is stopped', async () => {
    const f = fakeProcess();
    let killed = false;
    f.proc.kill = () => {
      killed = true;
      f.exit(130);
    };
    const confirm = vi.fn(async () => true);
    const d = deps({
      begin: async () => deviceSpec(async () => signedIn('x')),
      spawn: () => f.proc,
      codeLimitMs: 20,
      confirm,
    });
    expect(await runTerminalLogin(d)).toBe(CONNECT_EXIT.noAnswer);
    expect(killed).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
    expect(d.lines[1]).toBe(
      'Waiting for GitHub to give a sign-in code (at most 1 second). Press S to skip and connect your code later.',
    );
    expect(d.lines.at(-1)).toBe(
      'Connect your code … GitHub did not answer within 1 second. Connect it later: guildwise-runner-uat connect github --terminal, or in the app under Settings > Code hosting.',
    );
  });

  it('the default limits: GitHub 30 seconds for the code, 5 minutes for the approval; AI 1 and 10 minutes', async () => {
    vi.useFakeTimers();
    try {
      const f = fakeProcess();
      const d = deps({ begin: async () => deviceSpec(async () => signedIn('x')), spawn: () => f.proc });
      const run = runTerminalLogin(d);
      await vi.advanceTimersByTimeAsync(29_000);
      expect(d.lines.some((l) => l.includes('did not answer'))).toBe(false);
      await vi.advanceTimersByTimeAsync(1_500);
      expect(await run).toBe(CONNECT_EXIT.noAnswer);
      expect(d.lines.at(-1)).toContain('GitHub did not answer within 30 seconds');
    } finally {
      vi.useRealTimers();
    }
    expect(humanLimit(60_000)).toBe('1 minute');
    expect(humanLimit(600_000)).toBe('10 minutes');
  });

  /** A skip watch the test presses. */
  const fakeWatch = () => {
    let press!: () => void;
    const stops: number[] = [];
    let started = 0;
    const make = (): SkipWatch => {
      started += 1;
      const pressed = new Promise<void>((r) => {
        press = r;
      });
      return { pressed, stop: () => stops.push(started) };
    };
    return { make, press: () => press(), stops, started: () => started };
  };

  it('S while waiting for the code: exit 5, skipped, no retry, the watch is stopped', async () => {
    const f = fakeProcess();
    const w = fakeWatch();
    const confirm = vi.fn(async () => true);
    const d = deps({
      begin: async () => deviceSpec(async () => signedIn('x')),
      spawn: () => f.proc,
      watchSkip: w.make,
      confirm,
    });
    const run = runTerminalLogin(d);
    await vi.waitFor(() => expect(w.started()).toBe(1));
    w.press();
    expect(await run).toBe(CONNECT_EXIT.skipped);
    expect(confirm).not.toHaveBeenCalled();
    expect(w.stops.length).toBeGreaterThan(0);
    expect(d.lines.at(-1)).toBe(
      'Connect your code … skipped (you pressed S). Connect it later: guildwise-runner-uat connect github --terminal, or in the app under Settings > Code hosting.',
    );
  });

  it('S while waiting for the approval: exit 5', async () => {
    const f = fakeProcess();
    const w = fakeWatch();
    const d = deps({
      begin: async () => deviceSpec(async () => signedIn('x')),
      spawn: () => f.proc,
      watchSkip: w.make,
    });
    const run = runTerminalLogin(d);
    await tick();
    f.print('code: AAAA-BBBB\n');
    await vi.waitFor(() => expect(d.lines.some((l) => l.startsWith('Waiting for your approval'))).toBe(true));
    w.press();
    expect(await run).toBe(CONNECT_EXIT.skipped);
  });

  it('after an approved sign-in the S watch is stopped before the GitHub questions are asked', async () => {
    const f = fakeProcess();
    const w = fakeWatch();
    let stopsWhenAsked = -1;
    const afterSignIn = vi.fn(async () => {
      stopsWhenAsked = w.stops.length;
    });
    const d = deps({
      begin: async () => deviceSpec(async () => signedIn('sam-k')),
      spawn: () => f.proc,
      watchSkip: w.make,
      afterSignIn,
    });
    const run = runTerminalLogin(d);
    await vi.waitFor(() => expect(w.started()).toBe(1));
    f.print('code: AAAA-BBBB\n');
    await tick();
    f.exit(0);
    expect(await run).toBe(CONNECT_EXIT.ok);
    expect(afterSignIn).toHaveBeenCalledWith(true);
    expect(stopsWhenAsked).toBeGreaterThan(0);
  });

  it('a skip or a time limit never asks the GitHub questions', async () => {
    const f = fakeProcess();
    const w = fakeWatch();
    const afterSignIn = vi.fn(async () => undefined);
    const d = deps({
      begin: async () => deviceSpec(async () => signedIn('x')),
      spawn: () => f.proc,
      watchSkip: w.make,
      afterSignIn,
    });
    const run = runTerminalLogin(d);
    await vi.waitFor(() => expect(w.started()).toBe(1));
    w.press();
    expect(await run).toBe(CONNECT_EXIT.skipped);
    expect(afterSignIn).not.toHaveBeenCalled();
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
      'Waiting for the sign-in link (at most 1 minute). Press S to skip and sign in later.',
    );
    expect(d.lines[2]).toBe(
      'Sign in to your AI … open this link on any phone or computer and sign in:\n    https://claude.ai/oauth/authorize?x=1',
    );
    expect(d.lines.at(-1)).toBe('Sign in to your AI … done (signed in for this computer)');
    expect(d.lines.join('\n')).not.toContain('PASTED-SECRET-123');
  });

  const aiSpec = (): LoginSpec => ({
    cmd: 'claude',
    args: ['setup-token'],
    pty: true,
    terminalHint: 'claude setup-token',
    parse(t) {
      if (/Paste code here/.test(t.text))
        return {
          prompt: { url: 'https://claude.ai/oauth/authorize?x=1', inputKind: 'code' },
          awaiting: 'code',
        };
      return {};
    },
    finish: async () => ({ kind: 'claude-code', instance: '', state: 'connected' }) as never,
  });

  it('AI: s at the paste prompt skips (exit 5); nothing is typed into the sign-in', async () => {
    const f = fakeProcess();
    let question = '';
    const d = deps({
      target: 'ai',
      begin: async () => aiSpec(),
      spawn: () => f.proc,
      secret: async (q) => {
        question = q;
        return 's';
      },
    });
    const run = runTerminalLogin(d);
    await tick();
    f.print('Open https://claude.ai/oauth/authorize?x=1\nPaste code here: ');
    expect(await run).toBe(CONNECT_EXIT.skipped);
    expect(question).toBe(
      'Paste the code the page shows, or type s and press Enter to skip (at most 10 minutes):',
    );
    expect(f.written).toEqual([]);
    expect(d.lines[1]).toBe(
      'Waiting for the sign-in link (at most 1 minute). Press S to skip and sign in later.',
    );
    expect(d.lines.at(-1)).toBe(
      'Sign in to your AI … skipped (you typed s). Sign in later: guildwise-runner-uat connect ai --terminal, or on the Computers page.',
    );
  });

  it('AI: the time limit during the paste closes the prompt (signal) and ends with exit 3', async () => {
    const f = fakeProcess();
    let aborted = false;
    const d = deps({
      target: 'ai',
      begin: async () => aiSpec(),
      spawn: () => f.proc,
      limitMs: 30,
      secret: (_q, signal) =>
        new Promise<string>((resolve) => {
          signal?.addEventListener('abort', () => {
            aborted = true;
            resolve('');
          });
        }),
    });
    const run = runTerminalLogin(d);
    await tick();
    f.print('Open https://claude.ai/oauth/authorize?x=1\nPaste code here: ');
    expect(await run).toBe(CONNECT_EXIT.timeout);
    expect(aborted).toBe(true);
    expect(f.written).toEqual([]);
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

  it('AI on a Mac terminal: the wait names its limit, never watches for S, and a time-out goes on like a skip', async () => {
    const f = fakeProcess();
    let killed = false;
    f.proc.kill = () => {
      killed = true;
      f.exit(130);
    };
    const w = fakeWatch();
    const confirm = vi.fn(async () => true);
    const d = deps({
      target: 'ai',
      begin: async () => ({
        cmd: 'claude',
        args: ['setup-token'],
        pty: true,
        terminalHint: 'claude setup-token',
        parse: () => ({}),
        finish: async () => ({ kind: 'claude-code', instance: '', state: 'connected' }) as never,
      }),
      spawn: () => f.proc,
      terminalOwnsInput: true,
      watchSkip: w.make,
      codeLimitMs: 10,
      limitMs: 20,
      confirm,
    });
    expect(await runTerminalLogin(d)).toBe(CONNECT_EXIT.timeout);
    expect(killed).toBe(true);
    expect(w.started()).toBe(0);
    expect(confirm).not.toHaveBeenCalled();
    expect(d.lines[2]).toBe(
      'Waiting for you to sign in to Claude (at most 1 second). S cannot skip while Claude reads this terminal; after that the install goes on and you can sign in later.',
    );
    expect(d.lines.join('\n')).not.toContain('Press S');
    expect(d.lines.at(-1)).toBe(
      'Sign in to your AI … not signed in within 1 second; skipped. Sign in later: guildwise-runner-uat connect ai --terminal, or on the Computers page.',
    );
  });

  it('AI on a Mac terminal: the default limit is the code and approval limits together (11 minutes)', async () => {
    vi.useFakeTimers();
    try {
      const f = fakeProcess();
      const d = deps({
        target: 'ai',
        begin: async () => ({
          cmd: 'claude',
          args: ['setup-token'],
          pty: true,
          terminalHint: 'claude setup-token',
          parse: () => ({}),
          finish: async () => ({ kind: 'claude-code', instance: '', state: 'connected' }) as never,
        }),
        spawn: () => f.proc,
        terminalOwnsInput: true,
      });
      const run = runTerminalLogin(d);
      // the 1-minute link limit does not apply: Claude shows the link itself
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(d.lines.some((l) => l.includes('skipped'))).toBe(false);
      await vi.advanceTimersByTimeAsync(61_000);
      expect(await run).toBe(CONNECT_EXIT.timeout);
      expect(d.lines[2]).toContain('(at most 11 minutes)');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('connect github --terminal (and so the installer): where the team may work', () => {
  /** The questions wired as `connectCommand` wires them, on a memory record, with scripted answers. */
  function wired(store: AccessStore, answers: string[], interactive = true) {
    const p = {
      text: vi.fn(async () => answers.shift() ?? ''),
    };
    const touch = vi.fn();
    const afterSignIn = vi.fn((fresh: boolean) =>
      askGitHubAccess(
        {
          host: 'github.com',
          store,
          prompter: p,
          out: (l) => lines.push(l),
          interactive,
          listRepos: async () => ['sam-k/site'],
          touch,
        },
        fresh,
      ),
    );
    const lines: string[] = [];
    return { p, touch, afterSignIn, lines };
  }

  const hostOf = (store: AccessStore): HostAccess => {
    const r = store.read();
    if (r.kind !== 'ok') throw new Error('no record');
    return r.access.hosts['github.com'] as HostAccess;
  };

  it('installer route: a fresh sign-in asks both questions; answers 1 and 2 give a confirmed record', async () => {
    const store = memoryAccessStore();
    const w = wired(store, ['1', '2']);
    const f = fakeProcess();
    const d = deps({
      begin: async () =>
        deviceSpec(async () => {
          recordSignIn(store, 'github.com', { login: 'sam-k', id: 7 }, ['sam-k', 'pawsome-studio']);
          return signedIn('sam-k');
        }),
      spawn: () => f.proc,
      afterSignIn: w.afterSignIn,
      out: (l) => w.lines.push(l),
    });
    const run = runTerminalLogin(d);
    await tick();
    f.print('! First copy your one-time code: WDJB-MJHT\n');
    await tick();
    f.exit(0);
    expect(await run).toBe(CONNECT_EXIT.ok);
    expect(w.afterSignIn).toHaveBeenCalledWith(true);
    expect(w.p.text).toHaveBeenCalledTimes(2);
    const h = hostOf(store);
    expect(h.limit.mode).toBe('created');
    expect(h.defaultOwner).toBe('pawsome-studio');
    expect(h.confirmed).toBe(true);
    expect(w.touch).toHaveBeenCalledTimes(1);
    const done = w.lines.indexOf('Connect your code … done (signed in as sam-k)');
    expect(done).toBeGreaterThan(-1);
    expect(w.lines.indexOf('Where may the team work?')).toBeGreaterThan(done);
    expect(w.lines).toContain('Create new repositories in');
  });

  it('installer re-run: already signed in but not confirmed asks both questions', async () => {
    const store = memoryAccessStore();
    recordSignIn(store, 'github.com', { login: 'sam-k', id: 7 }, ['sam-k']);
    const w = wired(store, ['3', '1']);
    const begin = vi.fn();
    const d = deps({
      status: async () => signedIn('sam-k'),
      begin,
      afterSignIn: w.afterSignIn,
      out: (l) => w.lines.push(l),
    });
    expect(await runTerminalLogin(d)).toBe(CONNECT_EXIT.ok);
    expect(begin).not.toHaveBeenCalled();
    expect(w.afterSignIn).toHaveBeenCalledWith(false);
    expect(hostOf(store).limit.mode).toBe('all');
    expect(hostOf(store).confirmed).toBe(true);
  });

  it('already signed in and confirmed: one line, nothing asked', async () => {
    const store = memoryAccessStore();
    recordSignIn(store, 'github.com', { login: 'sam-k', id: 7 }, ['sam-k']);
    await wired(store, ['1', '1']).afterSignIn(false);
    const w = wired(store, ['3', '1']);
    const d = deps({
      status: async () => signedIn('sam-k'),
      afterSignIn: w.afterSignIn,
      out: (l) => w.lines.push(l),
    });
    expect(await runTerminalLogin(d)).toBe(CONNECT_EXIT.ok);
    expect(w.p.text).not.toHaveBeenCalled();
    expect(w.lines).toEqual(['Connect your code … done (already signed in)']);
  });

  it('skip after a fresh sign-in: the safe default stays unconfirmed and one line says where to choose', async () => {
    const store = memoryAccessStore();
    const w = wired(store, ['']);
    const f = fakeProcess();
    const d = deps({
      begin: async () =>
        deviceSpec(async () => {
          recordSignIn(store, 'github.com', { login: 'sam-k', id: 7 }, ['sam-k']);
          return signedIn('sam-k');
        }),
      spawn: () => f.proc,
      afterSignIn: w.afterSignIn,
      out: (l) => w.lines.push(l),
    });
    const run = runTerminalLogin(d);
    await tick();
    f.print('code: AAAA-BBBB\n');
    await tick();
    f.exit(0);
    expect(await run).toBe(CONNECT_EXIT.ok);
    expect(hostOf(store).limit).toEqual({ mode: 'created', repos: [] });
    expect(hostOf(store).confirmed).toBe(false);
    expect(w.lines.at(-1)).toBe(
      'Connect your code … Choose where the team may work later in Settings > Code hosting (for now: only repositories Guildwise creates; new repositories go to sam-k)',
    );
  });

  it('no keyboard while already signed in: nothing asked, the later line, exit 0', async () => {
    const store = memoryAccessStore();
    recordSignIn(store, 'github.com', { login: 'sam-k', id: 7 }, ['sam-k']);
    const w = wired(store, ['3', '1'], false);
    const d = deps({
      status: async () => signedIn('sam-k'),
      interactive: false,
      afterSignIn: w.afterSignIn,
      out: (l) => w.lines.push(l),
    });
    expect(await runTerminalLogin(d)).toBe(CONNECT_EXIT.ok);
    expect(w.p.text).not.toHaveBeenCalled();
    expect(hostOf(store).confirmed).toBe(false);
    expect(w.lines).toEqual([
      'Connect your code … done (already signed in)',
      'Connect your code … Choose where the team may work later in Settings > Code hosting (for now: only repositories Guildwise creates; new repositories go to sam-k)',
    ]);
  });

  it('a failure of the questions is one line and never changes the exit code', async () => {
    const d = deps({
      status: async () => signedIn('sam-k'),
      afterSignIn: async () => {
        throw new Error('the GitHub limit could not be read: bad json.');
      },
    });
    expect(await runTerminalLogin(d)).toBe(CONNECT_EXIT.ok);
    expect(d.lines).toEqual([
      'Connect your code … done (already signed in)',
      'Connect your code … where the team may work is not saved: the GitHub limit could not be read: bad json. Choose it in Settings > Code hosting.',
    ]);
  });

  it('a failed sign-in never asks the questions', async () => {
    const afterSignIn = vi.fn(async () => undefined);
    const d = deps({ begin: async () => ({ error: 'gh is missing.', code: 'unavailable' }), afterSignIn });
    expect(await runTerminalLogin(d)).toBe(CONNECT_EXIT.failed);
    expect(afterSignIn).not.toHaveBeenCalled();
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
