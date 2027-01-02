import { proxyEnv } from './harness-sandbox.ts';

/**
 * The JVM form of the box proxy. Java ignores HTTP(S)_PROXY, so every `java` launcher start in a box (the Gradle wrapper,
 * daemon and workers, Maven, `java -jar`) gets these through JDK_JAVA_OPTIONS. Proxy settings only: no credential (the
 * box proxy asks for none) and no folder property (Claude Code's subprocess scrub removes JVM options naming
 * `user.home`, `gradle.user.home` or `maven.repo.local`, and would take the proxy with them).
 */
export function jvmProxyArgs(port: number): string[] {
  const p = String(port);
  return [
    '-Dhttp.proxyHost=127.0.0.1',
    `-Dhttp.proxyPort=${p}`,
    '-Dhttps.proxyHost=127.0.0.1',
    `-Dhttps.proxyPort=${p}`,
    // the JDK default, stated explicitly: setting the property replaces the default, and loopback is never proxied
    '-Dhttp.nonProxyHosts=localhost|127.*|[::1]|0.0.0.0|[::0]',
    // Basic sign-in to a proxy, for this session's JVMs only (the JDK switches it off for tunnels by default)
    '-Djdk.http.auth.tunneling.disabledSchemes=',
    '-Djdk.http.auth.proxying.disabledSchemes=',
    // Maven's resolver takes the proxy from the properties above only when told to (Resolver 1.9 and 2.x)
    '-Daether.connector.http.useSystemProperties=true',
    '-Daether.transport.apache.useSystemProperties=true',
  ];
}

/** `{ ...env, ...proxyEnv(port) }` plus the JVM proxy in front of any JDK_JAVA_OPTIONS the env already has. */
export function withProxyEnv(env: Record<string, string>, port: number): Record<string, string> {
  const own = env.JDK_JAVA_OPTIONS?.trim();
  return {
    ...env,
    ...proxyEnv(port),
    JDK_JAVA_OPTIONS: [...jvmProxyArgs(port), ...(own ? [own] : [])].join(' '),
  };
}
