import { RUNTIME_GUARANTEES } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { browserBoxArgs, chromeLauncherScript, insideAny, launcherPath } from '../src/browser/box.ts';
import { browserNote, noBrowserProgress, shellBrowserReason } from '../src/browser/note.ts';
import { type BrowserScope, describeScope, scopePorts, urlProblem } from '../src/browser/scope.ts';

const scope: BrowserScope = {
  envPorts: [5173],
  testServices: ['127.0.0.1:5433', '127.0.0.1:8025'],
  targetHosts: ['devbox.example.com'],
};

describe('browser scope: what the runner browser may open', () => {
  it('opens loopback ports in scope and target hosts', () => {
    expect(urlProblem('http://127.0.0.1:5173/', scope)).toBeNull();
    expect(urlProblem('http://localhost:8025/messages', scope)).toBeNull();
    expect(urlProblem('https://devbox.example.com/login', scope)).toBeNull();
    expect(urlProblem('https://DEVBOX.example.com/', scope)).toBeNull();
    expect(urlProblem('about:blank', scope)).toBeNull();
    expect(scopePorts(scope)).toEqual([5173, 5433, 8025]);
  });

  it('refuses other ports, loopback addresses, hosts and schemes, and says what is reachable', () => {
    expect(urlProblem('http://127.0.0.1:9999/', scope)).toMatch(
      /port 9999.*Reachable: http:\/\/127\.0\.0\.1:5173\//,
    );
    expect(urlProblem('http://127.0.0.1/', scope)).toMatch(/port 80/);
    expect(urlProblem('http://127.0.0.2:5173/', scope)).toMatch(/not a host/);
    expect(urlProblem('http://[::ffff:127.0.0.1]:5173/', scope)).toMatch(/not a host/);
    expect(urlProblem('http://[::1]:5173/', scope)).toMatch(/not a host/);
    expect(urlProblem('https://example.org/', scope)).toMatch(/example\.org is not a host/);
    expect(urlProblem('file:///etc/passwd', scope)).toMatch(/only http and https/);
    expect(urlProblem('chrome://settings', scope)).toMatch(/only http and https/);
    expect(urlProblem('javascript:alert(1)', scope)).toMatch(/only http and https/);
    expect(urlProblem('http://u:p@127.0.0.1:5173/', scope)).toMatch(/user name/);
    expect(urlProblem('not a url', scope)).toMatch(/not a URL/);
  });

  it('describes an empty scope', () => {
    expect(describeScope({ envPorts: [], testServices: [], targetHosts: [] })).toMatch(/^nothing/);
  });
});

describe('browser box: confined like the harness box, narrower than the agent', () => {
  const input = {
    sessionDir: '/tmp/aom-br-x1',
    browserDir: '/tc/playwright-browsers/chromium_headless_shell-1254',
    executable: '/tc/playwright-browsers/chromium_headless_shell-1254/chrome-linux/headless_shell',
    proxySocket: '/tmp/aom-br-x1/proxy.sock',
    ports: [5173, 5433],
  };
  const args = browserBoxArgs(input, () => true);

  it('has no network of its own and binds only the browser (read-only) and the private session folder', () => {
    expect(args).toContain('--unshare-net');
    expect(args).toContain('--die-with-parent');
    const i = args.indexOf(input.browserDir);
    expect(args[i - 1]).toBe('--ro-bind');
    const writable = args.flatMap((a, n) => (a === '--bind' ? [args[n + 1]] : []));
    expect(writable).toEqual([input.sessionDir]);
    for (const p of ['/home', '/work', '/root']) expect(args.some((a) => a.startsWith(p))).toBe(false);
    for (const p of ['.aom-runner', '/ipc', 'secrets', '.ssh', 'toolchains/bin'])
      expect(args.some((a) => a.includes(p))).toBe(false);
  });

  it('refuses an executable outside the browser folder or a proxy socket outside the session folder', () => {
    expect(() => browserBoxArgs({ ...input, executable: '/usr/bin/sh' }, () => true)).toThrow(/outside/);
    expect(() => browserBoxArgs({ ...input, proxySocket: '/agent/tmp/p.sock' }, () => true)).toThrow(
      /outside/,
    );
  });

  it('the launcher bridges the proxy and each port, closes fds 3 and 4 for socat and execs Chromium', () => {
    const script = chromeLauncherScript(input, args, { bwrap: '/usr/bin/bwrap', socat: '/usr/bin/socat' });
    expect(script.startsWith("#!/bin/sh\nexec '/usr/bin/bwrap'")).toBe(true);
    expect(script.split('TCP-LISTEN:')).toHaveLength(4);
    expect(script.split('3>&- 4>&- &')).toHaveLength(4);
    expect(script).toContain('TCP-LISTEN:3128');
    expect(script).toContain('5173.sock');
    expect(script).toContain(`exec '\\''${input.executable}'\\'' "$@"`);
  });

  it('never puts the launcher in a folder the agent can write', () => {
    expect(launcherPath('/tmp/aom-br-x1', ['/work/tree', '/agents/a1/tmp'])).toBe(
      '/tmp/aom-br-x1/chrome-launcher.sh',
    );
    expect(() => launcherPath('/agents/a1/tmp/br', ['/agents/a1/tmp'])).toThrow(/must not/);
    expect(insideAny('/agents', ['/agents/a1/tmp'])).toBe(true);
  });
});

describe('browser note: always said at shift start', () => {
  it('names the tool, what it reaches and the shell cache', () => {
    const t = browserNote({
      tool: { available: true, reach: describeScope(scope) },
      shell: { available: true, browsersPath: '/tc/playwright-browsers' },
    });
    expect(t).toMatch(/`aom browser <action>`.*`open <url>`/);
    expect(t).toContain('http://127.0.0.1:5173/');
    expect(t).toContain('$PLAYWRIGHT_BROWSERS_PATH');
  });

  it('says why there is no browser, for the tool and for the shell', () => {
    const t = browserNote({
      tool: { available: false, reason: "the runner's browser needs Linux with bubblewrap and socat" },
      shell: { available: false, reason: 'no cache' },
    });
    expect(t).toMatch(/not available in this shift: the runner's browser needs Linux/);
    expect(t).toMatch(/cannot run from your shell in this shift: no cache.*do not run `playwright install`/);
    expect(noBrowserProgress('x')).toBe('No runner browser for this shift: x.');
  });

  it('knows which runtime shells can launch Chromium', () => {
    expect(shellBrowserReason(undefined, false)).toBeNull();
    expect(shellBrowserReason(RUNTIME_GUARANTEES.opencode, false)).toBeNull();
    expect(shellBrowserReason(RUNTIME_GUARANTEES.gemini, true)).toBeNull();
    expect(shellBrowserReason(RUNTIME_GUARANTEES.codex, true)).toBeNull();
    expect(shellBrowserReason(RUNTIME_GUARANTEES.codex, false)).toMatch(
      /Codex shell .* cannot launch Chromium/,
    );
  });
});
