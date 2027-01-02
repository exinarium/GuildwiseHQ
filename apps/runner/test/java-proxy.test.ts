import { describe, expect, it } from 'vitest';
import { BRIDGE_PORT, type HarnessLaunch, harnessCliEnv } from '../src/adapters/harness-session.ts';
import { macBoxCommand } from '../src/box/macos-launch.ts';
import { proxyEnv } from '../src/sandbox/harness-sandbox.ts';
import { jvmProxyArgs, withProxyEnv } from '../src/sandbox/java-proxy.ts';

/** GWP-922: Java ignores HTTP(S)_PROXY; every box gets the JVM form of its proxy in JDK_JAVA_OPTIONS. */

const JAVA_KEYS = ['JDK_JAVA_OPTIONS'];

function launch(env: Record<string, string>, over: Partial<HarnessLaunch> = {}): HarnessLaunch {
  return {
    cliHosts: [],
    sandbox: {
      cwd: '/w',
      readOnlyCwd: false,
      home: '/h',
      scratch: '/s',
      tmp: '/t',
      writable: [],
      readonly: [],
      readDirs: [],
      gitDirs: [],
      mayCommit: true,
    },
    cmd: { bin: 'cli', args: [], env: { PATH: '/usr/bin:/bin', HOME: '/h', ...env } },
    ...over,
  };
}

/** No credential, no folder property (Claude Code's scrub removes JVM options naming those) and nothing to quote. */
function expectClean(value: string): void {
  expect(value).not.toMatch(
    /proxyUser|proxyPassword|user\.home|gradle\.user\.home|maven\.repo\.local|@|["']/,
  );
}

describe('jvmProxyArgs', () => {
  it('names the loopback bridge for http and https, never proxies loopback and allows Basic to the proxy', () => {
    expect(jvmProxyArgs(43128)).toEqual([
      '-Dhttp.proxyHost=127.0.0.1',
      '-Dhttp.proxyPort=43128',
      '-Dhttps.proxyHost=127.0.0.1',
      '-Dhttps.proxyPort=43128',
      '-Dhttp.nonProxyHosts=localhost|127.*|[::1]|0.0.0.0|[::0]',
      '-Djdk.http.auth.tunneling.disabledSchemes=',
      '-Djdk.http.auth.proxying.disabledSchemes=',
      '-Daether.connector.http.useSystemProperties=true',
      '-Daether.transport.apache.useSystemProperties=true',
    ]);
  });

  it('holds no white space, quote, credential or folder property', () => {
    for (const a of jvmProxyArgs(3128)) {
      expect(a).not.toMatch(/\s/);
      expectClean(a);
    }
  });
});

describe('withProxyEnv', () => {
  it('adds the same proxy variables as proxyEnv and the JVM form in JDK_JAVA_OPTIONS', () => {
    const env = withProxyEnv({ PATH: '/usr/bin' }, 3128);
    expect(env).toMatchObject({ PATH: '/usr/bin', ...proxyEnv(3128) });
    expect(env.JDK_JAVA_OPTIONS).toBe(jvmProxyArgs(3128).join(' '));
  });

  it('keeps a JDK_JAVA_OPTIONS the session already has, after the proxy arguments (later -D wins)', () => {
    const env = withProxyEnv({ JDK_JAVA_OPTIONS: '  -Xmx2g -Dhttps.proxyPort=9  ' }, 3128);
    expect(env.JDK_JAVA_OPTIONS).toBe(`${jvmProxyArgs(3128).join(' ')} -Xmx2g -Dhttps.proxyPort=9`);
    expect(withProxyEnv({ JDK_JAVA_OPTIONS: ' ' }, 3128).JDK_JAVA_OPTIONS).toBe(jvmProxyArgs(3128).join(' '));
  });

  it('leaves the agent’s own JAVA_TOOL_OPTIONS, GRADLE_OPTS and MAVEN_OPTS alone', () => {
    const own = {
      JAVA_TOOL_OPTIONS: '-Da=1',
      GRADLE_OPTS: '-Db=2',
      MAVEN_OPTS: '-Dmaven.repo.local=/c/maven',
    };
    expect(withProxyEnv(own, 3128)).toMatchObject(own);
  });

  it('never replaces the box proxy with one from the session env', () => {
    const env = withProxyEnv({ HTTPS_PROXY: 'http://u:secret@10.0.0.1:8080' }, 3128);
    expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:3128');
    expect(env.JDK_JAVA_OPTIONS).not.toContain('10.0.0.1');
    expect(env.JDK_JAVA_OPTIONS).not.toContain('secret');
  });
});

describe('every box gets the same JVM proxy', () => {
  const expected = withProxyEnv({}, BRIDGE_PORT);

  it('harnessCliEnv: Gemini CLI, opencode and boxed Claude Code sessions', () => {
    const shapes: Record<string, string>[] = [
      { GEMINI_CLI_HOME: '/h/gemini' },
      { OPENCODE_CONFIG_DIR: '/h/opencode' },
      { CLAUDE_CONFIG_DIR: '/h/claude', CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1' },
    ];
    for (const env of [
      ...shapes.map((s) => harnessCliEnv(launch(s))),
      // an aom-only session and a guard-shell session keep it (it is no shell startup variable)
      harnessCliEnv(launch({}, { aomOnlyShell: true }), '/shim'),
      harnessCliEnv(
        launch({}, { sandbox: { ...launch({}).sandbox, guardShell: { shim: '/g/shim', real: '/g/bash' } } }),
      ),
    ]) {
      for (const k of [...JAVA_KEYS, 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY'])
        expect(env[k], k).toBe(expected[k]);
      expectClean(env.JDK_JAVA_OPTIONS ?? '');
      expect(env.HTTPS_PROXY).not.toContain('@');
    }
  });

  it('macBoxCommand: the macOS boxes (DevOps, path-limited sessions)', () => {
    const c = macBoxCommand('/p.sb', { bin: 'cli', args: [], env: { PATH: '/usr/bin' } }, 51234);
    expect(c.env.JDK_JAVA_OPTIONS).toBe(jvmProxyArgs(51234).join(' '));
    expect(c.env.HTTPS_PROXY).toBe('http://127.0.0.1:51234');
    expectClean(c.env.JDK_JAVA_OPTIONS ?? '');
  });
});
