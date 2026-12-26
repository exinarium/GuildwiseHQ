import type { AppChecks, AppStatus, PairRequest, PairResult } from '@aom/shared';
import { buildDesktopOpenUrl } from '@aom/shared';
import { describe, expect, it, vi } from 'vitest';
import { Controller, type ControllerDeps } from '../src/core/controller.ts';
import type { Elevated } from '../src/core/elevate.ts';
import { linkFailure, linkFromArgv, trustedServers, urlHandlerEntry } from '../src/core/link-pairing.ts';
import type { ServiceState } from '../src/core/service.ts';
import { linkWords } from '../src/core/words.ts';

const TOKEN = `gwpl_${'Tk9_-'.repeat(9)}`;
const SERVER = 'https://hq.example.com';
const LINK = { server: SERVER, token: TOKEN };
const CHECKS: AppChecks = { report: { version: 1, checks: [] }, fixes: {} };

function world(
  o: { paired?: boolean; service?: ServiceState['state']; pair?: PairResult; trusted?: string[] } = {},
) {
  let paired = o.paired ?? false;
  let service: ServiceState['state'] = o.service ?? 'running';
  const status = (): AppStatus => ({
    version: '1.12.0',
    instance: null,
    runnerUser: 'guildwise-runner',
    paired,
    computerName: 'desk',
    organizations: paired ? [{ name: 'Acme', connected: true }] : [],
  });
  const pair = vi.fn(async (_r: PairRequest): Promise<PairResult> => {
    const r = o.pair ?? { ok: true, detail: 'This computer is connected.' };
    if (r.ok) paired = true;
    return r;
  });
  const api = { status: vi.fn(async () => status()), checks: vi.fn(async () => CHECKS), fix: vi.fn(), pair };
  const prepareInstall = vi.fn(async (_o: { server: string; pairingCode?: string }) => ({
    command: { file: '/bin/bash', args: ['/tmp/x/linux.sh', '--app'] },
    progress: '',
  }));
  const elevate = vi.fn(async (): Promise<Elevated> => {
    service = 'running';
    return { ok: true, stdout: '' };
  });
  const deps: ControllerDeps = {
    os: 'linux',
    adminTool: '/usr/local/lib/guildwise/guildwise-admin',
    elevate,
    readService: vi.fn(async () => ({ state: service }) as ServiceState),
    api: () => (service === 'not-installed' ? null : api),
    prepareInstall,
    readProgress: vi.fn(async () => ''),
    trusted: o.trusted ?? [SERVER],
  };
  const c = new Controller(deps);
  const states: string[] = [];
  c.subscribe((s) => states.push(JSON.stringify(s)));
  return { c, pair, prepareInstall, elevate, states };
}

describe('the link in argv and the trusted list', () => {
  it('finds a guildwise:// link among arguments and ignores anything else', () => {
    const url = buildDesktopOpenUrl(LINK);
    expect(linkFromArgv(['/opt/Guildwise', '--hidden', url])).toEqual(LINK);
    expect(linkFromArgv(['/opt/Guildwise', 'https://hq.example.com'])).toBeNull();
    expect(linkFromArgv([url.replace('https%3A', 'http%3A')])).toBeNull();
  });

  it('trusts the default server and the build list, origins only', () => {
    expect(
      trustedServers({
        GUILDWISE_DEFAULT_SERVER: 'https://a.example/',
        GUILDWISE_TRUSTED_SERVERS: ' https://b.example ,nope',
      }),
    ).toEqual(['https://a.example', 'https://b.example']);
    expect(trustedServers({})).toEqual([]);
  });

  it('maps runner answers to failures; an older runner is unknown', () => {
    expect(linkFailure({ ok: false, detail: '', error: 'pairing_link_refused', reason: 'used' })).toBe(
      'used',
    );
    expect(linkFailure({ ok: false, detail: '', error: 'pairing_link_refused', reason: 'expired' })).toBe(
      'expired',
    );
    expect(linkFailure({ ok: false, detail: '', error: 'relink_refused' })).toBe('relink');
    expect(linkFailure({ ok: false, detail: '', error: 'signed_runner_required' })).toBe('signed');
    expect(linkFailure({ ok: false, detail: 'HTTP 400' })).toBe('unknown');
  });

  it('writes a Linux handler entry for the scheme, quoted', () => {
    const e = urlHandlerEntry('/home/a b/Guildwise.AppImage');
    expect(e).toContain('Exec="/home/a b/Guildwise.AppImage" %u');
    expect(e).toContain('MimeType=x-scheme-handler/guildwise;');
  });
});

describe('pairing by the download link', () => {
  it('a running, unpaired runner pairs with the link token and the window shows connected', async () => {
    const w = world();
    await w.c.refresh();
    await w.c.acceptLink(LINK);
    expect(w.pair).toHaveBeenCalledWith({ server: SERVER, linkToken: TOKEN });
    expect(w.c.get().link).toBeNull();
    expect(w.c.get().status?.paired).toBe(true);
  });

  it('never puts the token into the state the window gets', async () => {
    const w = world({ pair: { ok: false, detail: '', error: 'pairing_link_refused', reason: 'used' } });
    await w.c.refresh();
    await w.c.acceptLink(LINK);
    expect(w.states.length).toBeGreaterThan(0);
    for (const s of w.states) expect(s).not.toContain('gwpl_');
  });

  it.each(['used', 'expired', 'unknown'] as const)(
    'a %s link shows the failed state; the code stays the way on',
    async (reason) => {
      const w = world({ pair: { ok: false, detail: '', error: 'pairing_link_refused', reason } });
      await w.c.refresh();
      await w.c.acceptLink(LINK);
      expect(w.c.get().link).toMatchObject({ host: 'hq.example.com', state: 'failed', reason });
      expect(linkWords.failed(reason)).toMatch(/download link/);
      // forgotten: a later refresh does not try again
      await w.c.refresh();
      expect(w.pair).toHaveBeenCalledTimes(1);
    },
  );

  it('a relink or signed-runner refusal fails too', async () => {
    const a = world({ pair: { ok: false, detail: '', error: 'relink_refused' } });
    await a.c.refresh();
    await a.c.acceptLink(LINK);
    expect(a.c.get().link?.reason).toBe('relink');
    const b = world({ pair: { ok: false, detail: '', error: 'signed_runner_required' } });
    await b.c.refresh();
    await b.c.acceptLink(LINK);
    expect(b.c.get().link?.reason).toBe('signed');
  });

  it('not installed: the link waits; Set up installs WITHOUT a code, then pairs by link', async () => {
    const w = world({ service: 'not-installed' });
    await w.c.refresh();
    await w.c.acceptLink(LINK);
    expect(w.pair).not.toHaveBeenCalled();
    expect(w.c.get().link).toMatchObject({ state: 'waiting', server: SERVER });
    expect(w.c.linkServer()).toBe(SERVER);
    await w.c.install(SERVER);
    expect(w.prepareInstall).toHaveBeenCalledWith({ server: SERVER });
    expect(JSON.stringify(w.elevate.mock.calls)).not.toContain('gwpl_');
    expect(w.pair).toHaveBeenCalledWith({ server: SERVER, linkToken: TOKEN });
    expect(w.c.get().status?.paired).toBe(true);
  });

  it('a server outside the trusted list is asked about first; Cancel forgets the link', async () => {
    const w = world({ trusted: [] });
    await w.c.refresh();
    await w.c.acceptLink(LINK);
    expect(w.c.get().link?.state).toBe('confirm');
    expect(w.pair).not.toHaveBeenCalled();
    await w.c.linkDecision('cancel');
    expect(w.c.get().link).toBeNull();
    await w.c.refresh();
    expect(w.pair).not.toHaveBeenCalled();
  });

  it('Connect on the question pairs', async () => {
    const w = world({ trusted: [] });
    await w.c.refresh();
    await w.c.acceptLink(LINK);
    await w.c.linkDecision('connect');
    expect(w.pair).toHaveBeenCalledWith({ server: SERVER, linkToken: TOKEN });
  });

  it('an app that is already connected ignores the link', async () => {
    const w = world({ paired: true });
    await w.c.refresh();
    await w.c.acceptLink(LINK);
    expect(w.pair).not.toHaveBeenCalled();
    expect(w.c.get().link?.state).toBe('already');
  });

  it('a runner that does not answer the pair call fails as unknown', async () => {
    const w = world();
    w.pair.mockRejectedValueOnce(new Error('HTTP 400'));
    await w.c.refresh();
    await w.c.acceptLink(LINK);
    expect(w.c.get().link).toMatchObject({ state: 'failed', reason: 'unknown' });
  });
});
