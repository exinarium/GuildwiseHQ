import type { AppChecks, AppStatus, PreflightCheck, ResolvedFix } from '@aom/shared';
import { describe, expect, it, vi } from 'vitest';
import { AppApiClient, appLinkPath, parseAppLink, pickAppLink } from '../src/core/app-api-client.ts';
import { Controller, type ControllerDeps } from '../src/core/controller.ts';
import type { Command, Elevated } from '../src/core/elevate.ts';
import {
  autostartEntry,
  installCommand,
  installerUrl,
  installLines,
  parseProgress,
  progressName,
  progressPath,
} from '../src/core/installer.ts';
import { codePairing, codeRoute, normalizePairInput, pickPairing } from '../src/core/pairing.ts';
import { WORDS } from '../src/core/words.ts';

const rec = (id: string, state: PreflightCheck['state'], fixId?: string): PreflightCheck => ({
  id,
  title: id,
  detail: `${id} says ${state}`,
  state,
  ...(fixId ? { fixId } : {}),
});
const FIXES: Record<string, ResolvedFix> = {
  'userns-bwrap': { runAs: 'admin', available: true },
  'set-up-docker': { runAs: 'admin', available: true },
  'install-pdf-renderer': { runAs: 'runner', available: true },
};
const STATUS: AppStatus = {
  version: '1.12.0',
  instance: null,
  runnerUser: 'guildwise-runner',
  paired: true,
  computerName: 'desk',
  organizations: [{ name: 'Acme', connected: true }],
};
const failing = (): AppChecks => ({
  report: {
    version: 1,
    checks: [
      rec('sandbox', 'failed', 'userns-bwrap'),
      rec('docker-daemon', 'failed', 'set-up-docker'),
      rec('pdf-renderer', 'needs_you', 'install-pdf-renderer'),
    ],
  },
  fixes: FIXES,
});
const passing = (): AppChecks => ({
  report: {
    version: 1,
    checks: [rec('sandbox', 'ok'), rec('docker-daemon', 'ok'), rec('pdf-renderer', 'ok')],
  },
  fixes: FIXES,
});

function setup(
  o: {
    elevate?: Elevated;
    after?: AppChecks;
    runnerFix?: () => Promise<{ id: string; ok: boolean; detail: string }[]>;
  } = {},
) {
  let checks = failing();
  const elevate = vi.fn(
    async (_cmd: Command, _prompt: string): Promise<Elevated> => o.elevate ?? { ok: true, stdout: '' },
  );
  const fix = vi.fn(
    o.runnerFix ?? (async (ids: string[]) => ids.map((id) => ({ id, ok: true, detail: 'done' }))),
  );
  const api = {
    status: vi.fn(async () => STATUS),
    checks: vi.fn(async () => checks),
    fix,
    pair: vi.fn(async () => ({ ok: true, detail: '' })),
  };
  const deps: ControllerDeps = {
    os: 'linux',
    adminTool: '/usr/local/lib/guildwise/guildwise-admin',
    elevate,
    readService: vi.fn(async () => ({ state: 'running' as const })),
    api: () => api,
    prepareInstall: vi.fn(async () => ({
      command: { file: '/bin/bash', args: ['/tmp/x/linux.sh', '--app'] },
      progress: 'abcdefghij0123456789abcd',
    })),
    readProgress: vi.fn(async () => ''),
    onInstalled: vi.fn(),
    progressEveryMs: 1,
  };
  const c = new Controller(deps);
  return {
    c,
    deps,
    api,
    elevate,
    afterFix(next: AppChecks) {
      checks = next;
    },
  };
}

describe('controller: Fix and Fix all', () => {
  it('Fix all with two admin fixes and a runner fix: ONE system prompt, the runner fix through the API, then re-check', async () => {
    const t = setup();
    await t.c.refresh();
    expect(t.c.get().view.fixAll).toBe(true);
    t.elevate.mockImplementationOnce(async (): Promise<Elevated> => {
      t.afterFix(passing());
      return {
        ok: true,
        stdout:
          '{"id":"userns-bwrap","ok":true,"detail":"x"}\n{"id":"set-up-docker","ok":true,"detail":"y"}\n',
      };
    });
    await t.c.fix('all');
    expect(t.elevate).toHaveBeenCalledTimes(1);
    expect(t.elevate.mock.calls[0]?.[0]).toEqual({
      file: '/usr/local/lib/guildwise/guildwise-admin',
      args: ['fix', 'userns-bwrap', 'set-up-docker', '--json'],
    });
    expect(t.api.fix).toHaveBeenCalledWith(['install-pdf-renderer']);
    expect(t.api.checks).toHaveBeenCalledTimes(2);
    const lines = t.c.get().view.more.concat(t.c.get().view.steps.flatMap((s) => s.checks));
    expect(lines.every((l) => l.state === 'ok')).toBe(true);
    expect(t.c.get().busy).toBe(false);
  });

  it('a refused prompt: admin lines show the refused state with retry, runner fixes still ran, no second prompt', async () => {
    const t = setup({ elevate: { ok: false, reason: 'refused', detail: '' } });
    await t.c.refresh();
    await t.c.fix('all');
    expect(t.elevate).toHaveBeenCalledTimes(1);
    expect(t.api.fix).toHaveBeenCalledWith(['install-pdf-renderer']);
    expect(t.c.get().memory.refused).toEqual(['userns-bwrap', 'set-up-docker']);
    const all = [...t.c.get().view.steps.flatMap((s) => s.checks), ...t.c.get().view.more];
    const sandbox = all.find((l) => l.id === 'sandbox');
    expect(sandbox).toMatchObject({ state: 'failed', button: 'try-again-admin' });
    expect(sandbox?.callout?.title).toBe(WORDS.refusedTitle);
  });

  it('a fix that failed shows its own reason and Try again', async () => {
    const t = setup({
      runnerFix: async () => [{ id: 'install-pdf-renderer', ok: false, detail: 'No network.' }],
    });
    await t.c.refresh();
    await t.c.fix('pdf-renderer');
    expect(t.elevate).not.toHaveBeenCalled();
    const all = [...t.c.get().view.steps.flatMap((s) => s.checks), ...t.c.get().view.more];
    const pdf = all.find((l) => l.id === 'pdf-renderer');
    expect(pdf).toMatchObject({ button: 'try-again' });
    expect(pdf?.callout?.title).toBe('No network.');
  });

  it('Fix on one admin line runs only that fix behind one prompt', async () => {
    const t = setup();
    await t.c.refresh();
    await t.c.fix('docker-daemon');
    expect(t.elevate).toHaveBeenCalledTimes(1);
    expect(t.elevate.mock.calls[0]?.[0]?.args).toEqual(['fix', 'set-up-docker', '--json']);
    expect(t.api.fix).not.toHaveBeenCalled();
  });
});

describe('controller: runner, install and pairing', () => {
  it('not installed: shows the install phase; install is ONE prompt with the code passed along', async () => {
    const t = setup();
    (t.deps.readService as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ state: 'not-installed' });
    await t.c.refresh();
    expect(t.c.get().phase).toBe('not-installed');
    await t.c.pair('https://gw.example', ' abc123 ');
    expect(t.deps.prepareInstall).toHaveBeenCalledWith({
      server: 'https://gw.example',
      pairingCode: 'ABC123',
    });
    expect(t.elevate).toHaveBeenCalledTimes(1);
    expect(t.elevate.mock.calls[0]?.[1]).toBe(WORDS.installPromptMac);
    expect(t.c.get().phase).toBe('ready');
  });

  it('a refused install prompt goes back to not installed with the refused callout and a retry', async () => {
    const t = setup({ elevate: { ok: false, reason: 'refused', detail: '' } });
    (t.deps.readService as ReturnType<typeof vi.fn>).mockResolvedValue({ state: 'not-installed' });
    await t.c.install('https://gw.example');
    expect(t.c.get()).toMatchObject({
      phase: 'not-installed',
      banner: { title: WORDS.refusedTitle, retry: 'install' },
    });
  });

  it('a refused or failed install does not set up the login item; a finished one does', async () => {
    const t = setup({ elevate: { ok: false, reason: 'failed', detail: 'exit 1' } });
    (t.deps.readService as ReturnType<typeof vi.fn>).mockResolvedValue({ state: 'not-installed' });
    await t.c.install('https://gw.example');
    expect(t.deps.onInstalled).not.toHaveBeenCalled();
    const ok = setup();
    await ok.c.install('https://gw.example');
    expect(ok.deps.onInstalled).toHaveBeenCalledTimes(1);
  });

  it('an installer that cannot be fetched shows the install-failed callout with a retry, and no prompt', async () => {
    const t = setup();
    (t.deps.readService as ReturnType<typeof vi.fn>).mockResolvedValue({ state: 'not-installed' });
    (t.deps.prepareInstall as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new TypeError('fetch failed'));
    await t.c.install('https://gw.example');
    expect(t.elevate).not.toHaveBeenCalled();
    expect(t.c.get()).toMatchObject({
      phase: 'not-installed',
      busy: false,
      install: null,
      banner: { title: WORDS.installFailed, body: WORDS.installNoServer, retry: 'install' },
    });
    // the button works again: the next press runs the install
    await t.c.install('https://gw.example');
    expect(t.elevate).toHaveBeenCalledTimes(1);
  });

  it('the six lines move as the installer writes its progress, and a refresh during the install changes nothing', async () => {
    const t = setup();
    let text = '';
    (t.deps.readProgress as ReturnType<typeof vi.fn>).mockImplementation(async () => text);
    const seen: string[] = [];
    t.c.subscribe((s) => {
      if (s.phase === 'installing') seen.push(s.view.steps.map((l) => l.state).join(','));
    });
    let finish: (e: Elevated) => void = () => {};
    t.elevate.mockImplementationOnce(() => new Promise<Elevated>((r) => (finish = r)));
    const done = t.c.install('https://gw.example');
    await vi.waitFor(() => expect(t.elevate).toHaveBeenCalled());
    expect(t.c.get().view.steps.every((s) => s.state === 'waiting')).toBe(true);
    text = `${JSON.stringify({ step: 'system', status: 'ok', detail: '' })}\n${JSON.stringify({ step: 'user', status: 'running', detail: '' })}\n`;
    await vi.waitFor(() => expect(t.c.get().view.steps[1]?.state).toBe('running'));
    expect(t.c.get().view.steps[0]?.state).toBe('ok');
    expect(t.deps.readProgress).toHaveBeenCalledWith('abcdefghij0123456789abcd');
    await t.c.refresh();
    expect(t.deps.readService).not.toHaveBeenCalled();
    expect(t.c.get().phase).toBe('installing');
    text += `${JSON.stringify({ step: 'pair', status: 'failed', detail: 'The code ran out.' })}\n`;
    finish({ ok: true, stdout: '' });
    await done;
    expect(seen.some((s) => s.startsWith('ok,running'))).toBe(true);
    expect(t.c.get()).toMatchObject({ phase: 'ready', install: null });
  });

  it('a failed install step shows the installer detail on its line', async () => {
    const t = setup();
    (t.deps.readProgress as ReturnType<typeof vi.fn>).mockResolvedValue(
      `${JSON.stringify({ step: 'pair', status: 'failed', detail: 'The code ran out.' })}\n`,
    );
    let finish: (e: Elevated) => void = () => {};
    t.elevate.mockImplementationOnce(() => new Promise<Elevated>((r) => (finish = r)));
    const done = t.c.install('https://gw.example');
    await vi.waitFor(() => expect(t.c.get().view.steps[5]?.state).toBe('failed'));
    expect(t.c.get().view.steps[5]).toMatchObject({ detail: 'The code ran out.', stateLabel: 'failed' });
    // the other lines keep their drawn sentence while the installer runs
    expect(t.c.get().view.steps[2]).toMatchObject({
      state: 'waiting',
      detail: 'A locked room on this computer for code and tools.',
    });
    expect(t.c.get().view.fixAll).toBe(false);
    finish({ ok: true, stdout: '' });
    await done;
  });

  it('Start/Stop/Restart: one elevated guildwise-admin service <verb> each; a failure shows the failed callout', async () => {
    const t = setup({ elevate: { ok: false, reason: 'failed', detail: 'Job failed.' } });
    await t.c.service('restart');
    expect(t.elevate.mock.calls[0]?.[0]?.args).toEqual(['service', 'restart']);
    expect(t.c.get().banner).toEqual({ title: WORDS.failed, body: 'Job failed.', retry: 'service' });
  });

  it('pairs a running runner through the app API; a stopped one through an elevated guildwise-admin pair', async () => {
    const t = setup();
    await t.c.refresh();
    expect(await t.c.pair('https://gw.example/', 'abc123')).toEqual({ ok: true, detail: '' });
    expect(t.api.pair).toHaveBeenCalledWith({ server: 'https://gw.example', code: 'ABC123' });
    const s = setup();
    (s.deps.readService as ReturnType<typeof vi.fn>).mockResolvedValue({ state: 'stopped' });
    await s.c.refresh();
    await s.c.pair('https://gw.example', 'abc123');
    expect(s.elevate.mock.calls[0]?.[0]?.args).toEqual([
      'pair',
      '--server',
      'https://gw.example',
      '--code',
      'ABC123',
    ]);
  });

  it('a code that cannot be one is refused before anything runs', async () => {
    const t = setup();
    expect((await t.c.pair('https://gw.example', 'a;b')).ok).toBe(false);
    expect(t.elevate).not.toHaveBeenCalled();
  });

  it('the organization name replaces "your organization" in the last step', async () => {
    const t = setup();
    await t.c.refresh();
    expect(t.c.get().view.steps.at(-1)?.title).toBe('Connect to Acme');
  });
});

describe('controller: Windows app link', () => {
  it('an installed runner with no link gets one (no prompt), then the checks load; at most one try a minute', async () => {
    const s = setup();
    let linked = false;
    let t = 0;
    s.deps.os = 'win32';
    s.deps.now = () => t;
    s.deps.api = () => (linked ? s.api : null);
    s.deps.link = vi.fn(async () => {
      linked = true;
      return true;
    });
    const c = new Controller(s.deps);
    await c.refresh();
    expect(s.deps.link).toHaveBeenCalledTimes(1);
    expect(c.get().checks).not.toBeNull();
    expect(s.elevate).not.toHaveBeenCalled();

    // a link that cannot be made is not retried on every poll (it restarts the runner)
    const f = setup();
    f.deps.os = 'win32';
    f.deps.now = () => t;
    f.deps.api = () => null;
    f.deps.link = vi.fn(async () => false);
    const d = new Controller(f.deps);
    await d.refresh();
    t = 5_000;
    await d.refresh();
    expect(f.deps.link).toHaveBeenCalledTimes(1);
    t = 61_000;
    await d.refresh();
    expect(f.deps.link).toHaveBeenCalledTimes(2);
  });

  it('a stale link the runner refuses (401) is made again once, then the checks load', async () => {
    const s = setup();
    let t = 0;
    let fresh = false;
    const refused = Object.assign(new Error('the runner answered 401'), { status: 401 });
    const stale = {
      ...s.api,
      status: vi.fn(async () => {
        throw refused;
      }),
      checks: vi.fn(async () => {
        throw refused;
      }),
    };
    s.deps.os = 'win32';
    s.deps.now = () => t;
    s.deps.api = () => (fresh ? s.api : stale);
    s.deps.link = vi.fn(async () => {
      fresh = true;
      return true;
    });
    const c = new Controller(s.deps);
    await c.refresh();
    expect(s.deps.link).toHaveBeenCalledTimes(1);
    expect(c.get().checks).not.toBeNull();

    // another refusal within the minute does not restart the runner again
    fresh = false;
    t = 5_000;
    await c.refresh();
    expect(s.deps.link).toHaveBeenCalledTimes(1);

    // any other error is not a stale link
    const o = setup();
    o.deps.os = 'win32';
    o.deps.api = () => ({
      ...o.api,
      status: vi.fn(async () => {
        throw Object.assign(new Error('down'), { status: 500 });
      }),
    });
    o.deps.link = vi.fn(async () => true);
    await new Controller(o.deps).refresh();
    expect(o.deps.link).not.toHaveBeenCalled();
  });

  it('not installed: no link is tried', async () => {
    const s = setup();
    s.deps.readService = vi.fn(async () => ({ state: 'not-installed' as const }));
    s.deps.api = () => null;
    s.deps.link = vi.fn(async () => true);
    await new Controller(s.deps).refresh();
    expect(s.deps.link).not.toHaveBeenCalled();
  });
});

describe('pairing', () => {
  it('normalizes the code and the server address', () => {
    expect(normalizePairInput(' https://gw.example/ ', ' ab12cd ')).toEqual({
      server: 'https://gw.example',
      code: 'AB12CD',
    });
    expect(normalizePairInput('ftp://x', 'AB12CD')).toBeNull();
    expect(normalizePairInput('https://x', 'AB')).toBeNull();
  });

  it('routes the code by runner situation and prefers link pairing when one is registered', async () => {
    expect(codeRoute('not-installed')).toBe('install');
    expect(codeRoute('running')).toBe('app-api');
    expect(codeRoute('other')).toBe('admin');
    const code = codePairing(async () => ({ ok: true, detail: '' }));
    expect((await pickPairing([code]))?.kind).toBe('code');
    const link = {
      kind: 'link' as const,
      available: async () => true,
      pair: async () => ({ ok: true, detail: '' }),
    };
    expect((await pickPairing([code, link]))?.kind).toBe('link');
  });
});

describe('installer', () => {
  it('builds the app-mode command and URL per system', () => {
    expect(installerUrl('https://gw.example/', 'darwin')).toBe('https://gw.example/install/app/macos.sh');
    expect(
      installCommand('linux', {
        script: '/tmp/a/linux.sh',
        forUser: 'alice',
        progress: 'p'.repeat(24),
        pairingCode: 'ABC123',
      }),
    ).toEqual({
      file: '/bin/bash',
      args: [
        '/tmp/a/linux.sh',
        '--app',
        '--for-user',
        'alice',
        '--progress-file',
        'p'.repeat(24),
        '--pairing-code',
        'ABC123',
      ],
    });
    expect(installCommand('win32', { script: 'C:\\t\\windows.ps1', forUser: 'a', progress: 'x' }).file).toBe(
      'powershell.exe',
    );
  });

  it('reads progress from the root-owned folder and writes a quoted Linux login item that opens hidden', () => {
    expect(progressPath('abcdefghij0123456789')).toBe('/var/run/guildwise-app/abcdefghij0123456789.jsonl');
    const entry = autostartEntry('/home/a b/Guild"wise$.AppImage');
    expect(entry).toContain('Exec="/home/a b/Guild\\"wise\\$.AppImage" --hidden\n');
    expect(entry.startsWith('[Desktop Entry]\nType=Application\n')).toBe(true);
  });

  it('progress names use only a-z0-9 and are 24 long', () => {
    const n = progressName((k) => Uint8Array.from({ length: k }, (_, i) => i * 37));
    expect(n).toMatch(/^[a-z0-9]{24}$/);
  });

  it('moves the six lines as the installer reports; partial lines are skipped', () => {
    const recs = parseProgress(
      '{"step":"user","status":"ok","detail":""}\n{"step":"docker","status":"running"}\n{"step":"pa',
    );
    expect(recs).toHaveLength(2);
    expect(installLines(recs)).toMatchObject({
      computer: 'waiting',
      separation: 'ok',
      'private-space': 'running',
    });
    expect(
      installLines(
        parseProgress('{"step":"sandbox","status":"failed","detail":"x"}\n{"step":"sandbox","status":"ok"}'),
      ),
    ).toMatchObject({ 'private-space': 'failed' });
  });
});

describe('app API client', () => {
  const link = { version: 1 as const, port: 47710, token: 'a'.repeat(43), instance: null };

  it('reads the link file and knows where it lives', () => {
    expect(parseAppLink(JSON.stringify(link))).toEqual(link);
    expect(parseAppLink('{"version":1}')).toBeNull();
    expect(appLinkPath('linux', '/home/a')).toBe('/home/a/.config/guildwise/app-link.json');
    expect(appLinkPath('darwin', '/Users/a', 'two')).toBe(
      '/Users/a/Library/Application Support/Guildwise/app-link-two.json',
    );
  });

  it('sends the bearer token to 127.0.0.1 only and polls a fix job until done', async () => {
    const calls: { url: string; auth: string | undefined }[] = [];
    let polls = 0;
    const fetch = vi.fn(async (url: string, init: { headers: Record<string, string> }) => {
      calls.push({ url, auth: init.headers.authorization });
      if (url.endsWith('/fix'))
        return { status: 202, json: async () => ({ jobId: '11111111-1111-1111-1111-111111111111' }) };
      polls++;
      return {
        status: 200,
        json: async () => ({
          jobId: '11111111-1111-1111-1111-111111111111',
          state: polls < 2 ? 'running' : 'done',
          results: polls < 2 ? [] : [{ id: 'install-yt-dlp', ok: true, detail: 'ok' }],
        }),
      };
    });
    const client = new AppApiClient(link, fetch);
    const r = await client.fix(['install-yt-dlp'], 0, async () => {});
    expect(r).toEqual([{ id: 'install-yt-dlp', ok: true, detail: 'ok' }]);
    expect(calls.every((c) => c.url.startsWith('http://127.0.0.1:47710/app/v1/'))).toBe(true);
    expect(calls.every((c) => c.auth === `Bearer ${link.token}`)).toBe(true);
  });

  it('asks the runner for the optional and warning states', async () => {
    const urls: string[] = [];
    const client = new AppApiClient(link, async (url: string) => {
      urls.push(url);
      return {
        status: 200,
        json: async () => ({
          report: {
            version: 1,
            checks: [{ id: 'repos', title: 'R', detail: 'No projects yet', state: 'optional' }],
          },
          fixes: {},
        }),
      };
    });
    const r = await client.checks();
    expect(urls).toEqual(['http://127.0.0.1:47710/app/v1/checks?states=2']);
    expect(r.report.checks[0]?.state).toBe('optional');
  });

  it('picks the link from the last JSON line of app-link --stdout', () => {
    const out = `Linked the Guildwise app of windows to the runner (port 47710).\nRunner service: restart done.\n${JSON.stringify(link)}\n`;
    expect(pickAppLink(out)).toEqual(link);
    expect(pickAppLink('no link here\n{"version":2}')).toBeNull();
  });

  it('a non-2xx answer is an error', async () => {
    const client = new AppApiClient(link, async () => ({ status: 401, json: async () => ({}) }));
    await expect(client.status()).rejects.toThrow('401');
  });
});
