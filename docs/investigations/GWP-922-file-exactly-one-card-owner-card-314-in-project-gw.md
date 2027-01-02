# Java build tools reach the egress proxy by themselves (design)

First written on `release/guildwise2.0` at `4acd13de3`, before the Gradle wrapper card (GWP-919) and the shell write-list
card (GWP-920) landed. **Revised on `33d486cc6`**, where both have landed (see "Revision" below and section 7). Runner app
(`apps/runner`) and `docs/RUNNER.md` only.

## Revision (assumption review on the landed code)

Checked against the landed code and the measurement posted on the card by the owner (real `claude` binary, scrub on):

| # | Assumption | Result on `33d486cc6` |
| --- | --- | --- |
| 1 | Linux Claude Code sessions run in the runner's box with Claude Code's sandbox off | **Holds.** `agentBoxMode` (`claude-code.ts:177`) boxes every Linux session with the OS sandbox enforced that is not DevOps work; `spawnInAgentBox` launches through `launchInHarnessSandbox` → `wrapLaunch` → `harnessCliEnv` (`harness-session.ts:208`, `:273`); `claude-scoped-box.ts` keeps Claude Code's own sandbox off there |
| 2 | The scrub stays on and removes `GRADLE_USER_HOME`, `MAVEN_OPTS`, `GIT_CONFIG_GLOBAL` | **Holds, but the consequence changed.** RUNNER.md ("Claude's scrub", l. ~1000) now records that it also removes `GRADLE_OPTS`, `MAVEN_ARGS`, and `JAVA_OPTS` as soon as it names `gradle.user.home`, `user.home` or `maven.repo.local`. Owner's measurement: `JDK_JAVA_OPTIONS` and `JAVA_TOOL_OPTIONS` with harmless values reach the shell; Claude Code deliberately removes JVM options that point those three properties somewhere. So: (a) **no `-Dmaven.repo.local` (or `-Duser.home`) in `JDK_JAVA_OPTIONS`**, or the whole variable, proxy included, can be removed; (b) **no shell wrapper** that puts removed settings back (old 4.5 fallback dropped): if T3 shows the proxy properties are removed, stop and ask on the card |
| 3 | Real home not bound, `/` read-only in the box | **Holds.** `harnessMounts` binds only the agent's home, tmp, scratch, cache root (`harness-sandbox.ts`); `--remount-ro /` is last (`:277`) |
| 4 | `cacheEnv` adds `GRADLE_OPTS=-Dgradle.user.home` with a quoting rule this card reuses | **Does not hold.** GWP-919 dropped `GRADLE_OPTS`: `sandboxEnv` sets the plain path `AOM_GRADLE_HOME` (`sandbox.ts:431`, in `CACHE_ENV_KEYS`), and the agent's instructions say `export GRADLE_USER_HOME="$AOM_GRADLE_HOME"` (`GRADLE_HOME_NOTE`, `toolchain/registry.ts:630`). Maven now follows the same pattern (new 4.3) |
| 5 | A real-binary Claude Code test harness exists for T3 | **Holds**: `apps/runner/test/claude-agent-box-real.test.ts` (`AOM_REAL_CLAUDE_BIN`, builder/tester/reviewer/pre-reviewer, scrub on and off) |
| 6 | macOS Claude Code roles other than path-limited ones keep Claude Code's own sandbox | **Holds.** `agentBoxMode` returns `null` off Linux unless there is a write scope; path-limited macOS sessions go through `launchMacScopedBox` → `macBoxCommand` (`macos-launch.ts:281`) and are covered |

What changed in the design: 4.3 (Maven repository: `AOM_MAVEN_REPO` plus an instruction line, never a JVM option),
the Maven fallback in 4.3 (ask, no `-Duser.home`), 4.5 (no re-export wrapper: stop and ask), 4.7 (RUNNER.md lines),
5.1/5.2 (files, callers), T1/T2/T3/T5, and section 7. Sections 4.1, 4.2, 4.4 and 4.6 stand.

## 1. Question

An agent's shell reaches the network only through a proxy named in `HTTP(S)_PROXY`. Java does not read those variables,
so Gradle and Maven stop with `UnknownHostException`, even for allowed hosts (Google Maven, Maven Central). Builders
have copied host, port, user and password out of `HTTPS_PROXY` into `JAVA_TOOL_OPTIONS` by hand. What should the runner
give every agent shell so that every JVM uses the proxy with no hand work? It must not leak a credential, must not
proxy loopback, must allow Basic proxy auth on JDK 17/21, and must work for Claude Code, Codex, Gemini CLI and opencode.

## 2. Findings

### 2.1 Where the password in `HTTPS_PROXY` comes from

- The runner's own egress proxy (`sandbox/egress-proxy.ts`, `startEgressProxy`) asks for **no proxy credentials**. Its
  access control is the 0600 Unix socket in a 0700 temp folder, plus (on Linux) the box's private network namespace. In
  there, `socat` bridges `127.0.0.1:BRIDGE_PORT` to the socket (`wrapInHarnessSandbox`). `proxyEnv(port)`
  (`harness-sandbox.ts:548`) sets `HTTP(S)_PROXY=http://127.0.0.1:<port>` with no user info.
- The user and password the builders saw come from **Claude Code's own sandbox proxy**
  (`HTTPS_PROXY=http://srt.<id>:<secret>@127.0.0.1:3128`). Claude Code makes them per session inside its own process.
  The runner never sees them, so it cannot put them into any variable or file at launch.
- Since GWP-920, on Linux **every Claude Code session (not DevOps work) runs in the runner's box with Claude Code's
  sandbox off** (revision, assumption 1). Codex (harness mode), Gemini CLI and opencode already run there. So on Linux
  the shell of every role that may run builds sees the runner's bridge, with no password. The credential question (R2)
  shrinks to "add none".

### 2.2 Call sites that put the proxy into an agent's environment

| Call site (on `33d486cc6`) | Runtime / box |
| --- | --- |
| `adapters/harness-session.ts:209` `harnessCliEnv` | Gemini CLI, opencode, every boxed Linux Claude Code session (`spawnInAgentBox`), path-limited sessions |
| `adapters/codex.ts:1549` (`boxCli`) | Codex box CLI / harness run |
| `adapters/codex.ts:2317` (`cmdFor`, scoped/harness session) | Codex harness session, Linux and macOS Seatbelt (bridge port) |
| `box/macos-launch.ts:55` `macBoxCommand` | macOS boxes: DevOps, `launchMacScopedBox` (path-limited Claude Code, Gemini CLI, opencode) |

All four write `{ ...env, ...proxyEnv(port) }`. Codex hands the shell exactly `shellEnv` (`shell_environment_policy`
`inherit: none`, `set`). The others inherit the CLI's environment.

### 2.3 Claude Code's subprocess scrub removes some names

The runner sets `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` (default since 1.10.0, kept inside the box). RUNNER.md now records
(GWP-919): the scrub removes `GRADLE_USER_HOME`, `GRADLE_OPTS`, `MAVEN_OPTS`, `MAVEN_ARGS` and `GIT_CONFIG_GLOBAL`, and
removes `JAVA_OPTS` as soon as it names `gradle.user.home`, `user.home` or `maven.repo.local`. The owner measured with the
real binary that `JDK_JAVA_OPTIONS` and `JAVA_TOOL_OPTIONS` reach the shell when their values are harmless, and that
Claude Code removes JVM options that point those folders somewhere, because such folders can hold credentials. This is
deliberate; the runner must not pass the same setting under another name.

Consequences for this card:

- The runner's `JDK_JAVA_OPTIONS` carries **only proxy settings** (4.1). It never names `user.home`, `gradle.user.home`
  or `maven.repo.local`.
- Whether the proxy properties survive is still unmeasured (harmless values were tested, proxy values were not): **T3**.
- Maven's repository folder reaches the agent as a plain path, like Gradle's (4.3).

### 2.4 Java's `user.home` is not `$HOME`

`java` reports `user.home=/home/<runner account>` (from the password database), not the agent's `HOME`. Maven (`~/.m2`),
Gradle's default home (`~/.gradle`) and Android tools (`~/.android`) use `user.home`. In the box the real home is not
bound and `/` is read-only (revision, assumption 3), so those defaults cannot be written. Maven therefore needs
`-Dmaven.repo.local` on its command line (4.3), as Gradle needs `GRADLE_USER_HOME` from `AOM_GRADLE_HOME`.

### 2.5 JVM mechanisms, measured with JDK 17.0.21 on this workstation

Probe: a local HTTP proxy (Python) that logs every request, optionally asks for Basic auth, lets `allowed.test` through
and answers 403 for other hosts. Also two origin servers, on `127.0.0.1` and `::1`, and a `HttpURLConnection` client.

| Check | Result |
| --- | --- |
| `JDK_JAVA_OPTIONS="-Dhttp(s).proxyHost/Port=... -Dhttp.nonProxyHosts=localhost\|127.*\|[::1]\|0.0.0.0\|[::0] ..."`, GET `http://allowed.test/file` | 200 through the proxy |
| same, `http://refused.test/file` | 403 from the proxy |
| same, `https://allowed.test/x` | `CONNECT allowed.test:443` reached the proxy (tunnel opened) |
| same, `https://refused.test/x` | `IOException: Unable to tunnel through proxy. Proxy returns "HTTP/1.1 403 Forbidden"` |
| `http://127.0.0.1:<p>/`, `http://localhost:<p>/`, `http://[::1]:<p>/` | all answered `direct`; the proxy saw none of them |
| Proxy asks for Basic, credentials given as `-Dhttps.proxyUser/Password` plus an `Authenticator` (what Gradle registers), **with** `-Djdk.http.auth.tunneling.disabledSchemes=` | `CONNECT ... auth=good`, tunnel opened; plain GET `auth=good`, 200 |
| same, **without** that setting (JDK default) | the CONNECT is sent once without credentials, the 407 is not answered, and the request fails |
| `JDK_JAVA_OPTIONS=@<argfile>` | works; the launcher prints only `NOTE: Picked up JDK_JAVA_OPTIONS: @<path>` |
| `JAVA_TOOL_OPTIONS=@<argfile>` | refused: `Unrecognized option: @...` (no argfiles) |
| Precedence, same `-D` in all three | `JAVA_TOOL_OPTIONS` < `JDK_JAVA_OPTIONS` < command line (`java -D...`, and `GRADLE_OPTS` / `MAVEN_OPTS`, which the launch scripts put on the command line) |

Known JDK behaviour (documented):

- The JDK itself does not read `http.proxyUser` / `http.proxyPassword`. An `Authenticator` does (Gradle installs one
  from these properties; Maven's resolver reads them when it uses system properties).
- `jdk.http.auth.tunneling.disabledSchemes` defaults to `Basic` on 8u111+ (so 17 and 21 too).
- `http.nonProxyHosts` replaces the JDK default `localhost|127.*|[::1]|0.0.0.0|[::0]` when set. This design sets
  exactly that default, so it is explicit. `https` uses `http.nonProxyHosts` as well.
- `JDK_JAVA_OPTIONS` is read by the `java` launcher (JDK 9+). That covers `gradlew` and the Gradle client, the Gradle
  daemon and workers (started with `java`), the Kotlin daemon, `mvn`, and `java -jar`. A JVM embedded through JNI does
  not read it. No build tool we support works that way.

### 2.6 Maven

- Maven 3.9+ uses the native (Apache HttpClient) transport. It takes proxies from `settings.xml` and **ignores** the
  JVM's `https.proxyHost` unless told otherwise: Resolver 1.9 uses `aether.connector.http.useSystemProperties=true`,
  Resolver 2.x (our pin `MAVEN_VERSION = '3.10.1'`, `toolchain/pins.ts:25`) uses
  `aether.transport.apache.useSystemProperties=true`. Maven reads resolver settings from JVM system properties as well
  as `-D` user properties. Resolver 2 adds: "Proxy authentication may use `http.proxyUser`/... when the corresponding
  proxy host and port match."
- Sources: [Resolver 2 configuration](https://maven.apache.org/resolver/configuration.html),
  [Resolver 1.9.22 configuration](https://maven.apache.org/resolver-archives/resolver-1.9.22/configuration.html),
  [Maven 3.10.0-rc-1 release notes](https://maven.apache.org/docs/3.10.0-rc-1/release-notes.html) (Resolver 2.x),
  [Resolver transport guide](https://maven.apache.org/guides/mini/guide-resolver-transport.html).
- Could not measure here: there is no Maven on this workstation. T5 and the devbox check settle it (fallback: 4.3).

## 3. Options

| | Variable | Covers | Password in output | Agent's own settings | Verdict |
| --- | --- | --- | --- | --- | --- |
| A | `JAVA_TOOL_OPTIONS` with the values inline | every JVM (also JNI) | "Picked up" line on every start; no secret here (2.1) | an agent `export` replaces ours; the lowest precedence, so anything overrides it | second choice |
| **B** | **`JDK_JAVA_OPTIONS` with the values inline** | every `java` launcher start (2.5) | the NOTE line shows host, port and switches, **no secret** | `JAVA_TOOL_OPTIONS`, `GRADLE_OPTS`, `MAVEN_OPTS` stay the agent's own; command-line `-D` overrides ours | **chosen** |
| C | `GRADLE_OPTS` + `MAVEN_OPTS` | the two tools only | none | collides with an agent's own | no: both are removed by Claude Code's scrub (2.3) |
| D | A Java agent (`-javaagent`) that reads `HTTPS_PROXY` inside each JVM | any proxy, credentials included | none | transparent | no: ships and runs runner code in every JVM for a case (credentials) that no longer exists on Linux (2.1) |
| E | `gradle.properties` / `settings.xml` in a shared folder | Gradle / Maven only | none | shared and writable by every agent | no: shared folder (the runner removes a shared `gradle.properties` on purpose), the per-session port is not the same on every platform |
| F | Per-session argfile (`JDK_JAVA_OPTIONS=@file`) | as B | as B, shorter NOTE line | as B | not needed: nothing secret to hide, and a file adds a mount per runtime |

Why B over A: nothing here is secret, so what decides is reach and precedence. B leaves `JAVA_TOOL_OPTIONS` free. The
builders' old workaround used it, and the precedence rule (2.5) means a stale hand-set value cannot override the runner's
correct one. An agent can still override any single property with `-D` on the command line, in `GRADLE_OPTS` or in
`MAVEN_OPTS` (constraint: "an agent's own JAVA_TOOL_OPTIONS / GRADLE_OPTS / MAVEN_OPTS keep working").

## 4. Design

### 4.1 New module `apps/runner/src/sandbox/java-proxy.ts`

```ts
/** The JVM form of the box proxy: host/port for http and https, loopback never proxied, Basic allowed for the proxy. */
export function jvmProxyArgs(port: number): string[] {
  const p = String(port);
  return [
    '-Dhttp.proxyHost=127.0.0.1', `-Dhttp.proxyPort=${p}`,
    '-Dhttps.proxyHost=127.0.0.1', `-Dhttps.proxyPort=${p}`,
    // the JDK default, stated explicitly: setting it replaces the default (R3)
    '-Dhttp.nonProxyHosts=localhost|127.*|[::1]|0.0.0.0|[::0]',
    // R4: Basic to the proxy, for this session's JVMs only (the JDK disables it for tunnels by default)
    '-Djdk.http.auth.tunneling.disabledSchemes=',
    '-Djdk.http.auth.proxying.disabledSchemes=',
    // Maven's resolver (Apache transport) takes the proxy from these properties only when told to: Resolver 1.9 / 2.x
    '-Daether.connector.http.useSystemProperties=true',
    '-Daether.transport.apache.useSystemProperties=true',
  ];
}

/** `{...env, ...proxyEnv(port)}` plus the JVM proxy in front of any JDK_JAVA_OPTIONS the session env already has. */
export function withProxyEnv(env: Record<string, string>, port: number): Record<string, string> {
  const own = env.JDK_JAVA_OPTIONS?.trim();
  return { ...env, ...proxyEnv(port), JDK_JAVA_OPTIONS: [...jvmProxyArgs(port), ...(own ? [own] : [])].join(' ') };
}
```

- `proxyEnv` stays as it is: it is the network env of non-JVM tools. `jvmProxyArgs` is pure and never takes a URL with
  user info. There is no code path that adds a credential (R2).
- No value has white space or a quote, so no quoting is needed in `JDK_JAVA_OPTIONS`. Unit-test that.
- The value names none of `user.home`, `gradle.user.home`, `maven.repo.local` (2.3): the scrub has no reason to remove
  it. Unit-test that too, so nobody adds one later.
- Do **not** set `socksProxyHost` (the bridge is HTTP only) or `java.net.useSystemProxies`.

### 4.2 The four call sites

Replace `{ ...X, ...proxyEnv(port) }` with `withProxyEnv(X, port)` at the four places in 2.2. Keep the order of the
later steps (Codex `pinGitCommandScope`, `boxPath`, `stripShellStartupEnv`; `harnessCliEnv`'s `SHELL`/guard handling).
`JDK_JAVA_OPTIONS` is not a shell-startup variable, and `stripShellStartupEnv` / `GUARD_LOADER_ENV` do not list it.
Leave them that way. `dependency-install.ts` (package managers, own env) and the browser box are not JVM paths: no
change.

### 4.3 Maven's repository folder reaches the shell as a plain path (revised)

Claude Code removes `MAVEN_OPTS` (and would remove a JVM option naming `maven.repo.local`), and `user.home` is not
writable in the box (2.4). So Maven in a Claude Code shell has nowhere to put what it downloads. Do what GWP-919 did
for Gradle:

- `sandboxEnv` (`sandbox.ts`, next to `AOM_GRADLE_HOME`) adds `AOM_MAVEN_REPO: sharedCacheDir(sb.cacheRoot, 'maven')`
  when there is a cache root. Add `'AOM_MAVEN_REPO'` to `CACHE_ENV_KEYS` (next to `'AOM_GRADLE_HOME'`), so the
  unsandboxed DevOps engineer does not get it. `cacheEnv` keeps `MAVEN_OPTS` unchanged (runtimes without the scrub and
  run steps use it).
- `toolchain/registry.ts`: add a `MAVEN_REPO_NOTE` next to `GRADLE_HOME_NOTE` and append it in `toolchainNote`:
  ``Run Maven as `mvn -Dmaven.repo.local="$AOM_MAVEN_REPO" ...` (also `./mvnw`). Without it Maven tries to write to a home folder it cannot use and downloads everything again.``
  Keep the wording plain, one line. Runtimes without a scrub get the same value from `MAVEN_OPTS`; the flag changes
  nothing there.
- **Do not** put `-Dmaven.repo.local` or `-Duser.home` into `JDK_JAVA_OPTIONS` or any other variable (owner's
  instruction on the card; it can take the proxy settings out of the shell with it).

**Maven fallback, only if T5 shows the pinned Maven 3.10.1 ignores the system-property switches:** stop and ask on the
card (`aom question`). The old idea (a per-session `settings.xml` found through `-Duser.home` in `JDK_JAVA_OPTIONS`) is
ruled out by 2.3. Options to put in the question: (a) a per-session `settings.xml` in the agent's home with one
`<proxy>` (no user or password) that the instruction line passes with `-s`; (b) Maven's JDK transport
(`-Dmaven.resolver.transport=jdk`) if T5 shows it honours the JVM proxy. Recommend (a) only if (b) fails.

### 4.4 Credentials (R2, AC 5)

- On Linux (every runtime) and in the macOS runner boxes, **there is no proxy user or password**: the bridge needs
  none, and `jvmProxyArgs` has no user or password argument. So there is nothing to leak into the repository, a shared
  folder, a log or the NOTE line.
- The per-session credentials "as today" are Claude Code's own sandbox proxy credentials. They stay exactly as Claude
  Code makes them where its sandbox is still used (macOS, 4.6). The runner never reads, copies or writes them.
- The NOTE line shows `127.0.0.1`, the bridge port and the switches. The bridge port exists only in the box's own
  network namespace (Linux). On macOS it is a runner-side loopback port that any local process can already reach
  without a credential (today's behaviour, stated in `codex.ts` at the scoped session). Printing it adds nothing.
- Tests assert that no proxy variable and no `JDK_JAVA_OPTIONS` built by the runner has user info,
  `proxyUser`/`proxyPassword`, or `@` in a URL (T1).

### 4.5 Claude Code: make sure the variable arrives (R5, AC 6) (revised)

`JDK_JAVA_OPTIONS` goes in the CLI's environment from `harnessCliEnv`, the way every other session variable goes. The
owner measured that `JDK_JAVA_OPTIONS` with a harmless value reaches the Bash shell with the scrub on. T3 measures, with
the real binary, scrub on and off, that **the proxy value** arrives.

**If T3 shows Claude Code removes it: stop and ask on the card.** Do not build a shell wrapper (`CLAUDE_CODE_SHELL`
re-export) that puts a removed setting back, and do not switch to `JAVA_TOOL_OPTIONS` without measuring it and asking
(owner's instruction). Record the Claude Code version and the result on the card either way.

### 4.6 macOS (R5, AC 7)

- Runner-built macOS boxes use the egress proxy (`macBoxCommand`: DevOps boxes and `launchMacScopedBox`, that is
  path-limited Claude Code, Gemini CLI and opencode; Codex Seatbelt sessions through `cmdFor(port)`). They get the same
  `withProxyEnv`, so the JVM settings reach them with no macOS-specific code. The Seatbelt profile already allows the
  bridge port, and the JVM connects to it the same way `curl` does.
- Claude Code roles on macOS that keep **Claude Code's own** Seatbelt sandbox (every non-path-limited role:
  `agentBoxMode` returns `null` off Linux) do **not** use the runner's egress proxy. Their proxy is Claude Code's, with
  its own per-session credential that the runner never sees. This card does not cover them. Say so explicitly on the
  card and in RUNNER.md. File a backlog suggestion: "JVM proxy in Claude Code's own macOS sandbox". It closes by itself
  when those roles move into the runner's Seatbelt box.
- Not verifiable here (no Mac on devbox). The unit tests cover `macBoxCommand`'s env. Mac QA runs `java` with an
  https URL in a macOS DevOps box. Linux is not blocked by this.
- Gradle daemon on macOS: the bridge port differs per session. Gradle applies the client's system properties to each
  build, so a daemon reused from an earlier session gets the new port. Mac QA should confirm that with a second
  session.

### 4.7 docs/RUNNER.md (R6, AC 9) (revised)

New subsection "Java, Gradle and Maven through the egress proxy", under the egress proxy section ("Sandbox parity of
the other runtimes"), linked from "Shared package caches". It covers:

- that Java ignores `HTTPS_PROXY`, and how the runner sets `JDK_JAVA_OPTIONS` for every boxed session (the list of
  properties, and which launchers read it);
- the loopback bypass (R3) and the tunnelling switch (R4), session-only, never in a shared JDK's `net.properties`;
- that the allow list is the same: a refused host fails with `Unable to tunnel through proxy ... 403`;
- credentials (4.4), and the NOTE line on stderr with what it shows;
- that `JDK_JAVA_OPTIONS` holds only proxy settings, never a folder (Claude Code's scrub, 2.3);
- that an agent's own `JAVA_TOOL_OPTIONS`, `GRADLE_OPTS`, `MAVEN_OPTS` and `-D` flags keep working and override. To
  add options, use `export JDK_JAVA_OPTIONS="$JDK_JAVA_OPTIONS -Xmx2g"`; replacing the variable drops the proxy;
- **that the manual `JAVA_TOOL_OPTIONS` proxy step is no longer needed**;
- every runtime, and the macOS limit (4.6).

Also: the `cache/maven` row of the caches table (today "`MAVEN_OPTS=-Dmaven.repo.local=<dir>`") gets
"`MAVEN_OPTS` and `AOM_MAVEN_REPO` (Claude Code's scrub removes the first; agents pass `-Dmaven.repo.local` from the
second)", and the Gradle wrapper section's "How the folder reaches the shell" paragraph gets one sentence for Maven. The
old instruction to correct "no other cache variable is on its list" is obsolete: GWP-919's text already lists
`MAVEN_OPTS`.

## 5. Build notes

### 5.1 Files

| File | Change |
| --- | --- |
| `apps/runner/src/sandbox/java-proxy.ts` | new (4.1) |
| `apps/runner/src/adapters/harness-session.ts` | `harnessCliEnv`: `withProxyEnv` |
| `apps/runner/src/adapters/codex.ts` | lines ~1549 and ~2317: `withProxyEnv` |
| `apps/runner/src/box/macos-launch.ts` | `macBoxCommand`: `withProxyEnv` |
| `apps/runner/src/sandbox/sandbox.ts` | `sandboxEnv`: `AOM_MAVEN_REPO`; `CACHE_ENV_KEYS`: add it (4.3) |
| `apps/runner/src/toolchain/registry.ts` | `MAVEN_REPO_NOTE` in `toolchainNote` (4.3) |
| `docs/RUNNER.md` | 4.7 |
| tests | 5.6 |

Do **not** change `egress-proxy.ts`, `egress-allow.ts`, `REGISTRY_DOMAINS` / `SHELL_DOMAINS` / `harnessAllowedHosts`,
`cacheEnv`'s existing values, or any JDK file. No change to `claude-code.ts` (the wrapper fallback is gone).

### 5.2 Callers to re-check (standing order "likely regression")

`grep -rn "proxyEnv(" apps/runner/src` must show only `withProxyEnv` and the `proxyEnv` definition. `cacheEnv` does not
change, so run steps (`runs/manager.ts`), merge checks, release-docs prep and dependency installs are untouched. Check
every user of `CACHE_ENV_KEYS` (the DevOps paths that delete them) still drops `AOM_MAVEN_REPO`, and every test that
snapshots `sandboxEnv` or the toolchain note (`toolchain-registry.test.ts` around l. 489-500, `sandbox-caches`). Update
any golden env snapshot that now has `JDK_JAVA_OPTIONS` or `AOM_MAVEN_REPO`, and name it in the handoff.

### 5.3 Traps

- `JDK_JAVA_OPTIONS` prints `NOTE: Picked up JDK_JAVA_OPTIONS: ...` on **stderr** at every `java` start. A script that
  parses `java -version 2>&1 | head -1` sees the NOTE first. `JAVA_TOOL_OPTIONS` has the same problem, and CI systems
  live with it. Document it.
- A Gradle daemon reused across sessions (4.6). On Linux the port is the same constant in every box, and a daemon in
  another box's network namespace cannot be reached anyway.
- Keep the runner's arguments **in front** of the session's `JDK_JAVA_OPTIONS`.
- Never build `jvmProxyArgs` from a URL string (no parsing of `HTTPS_PROXY`). The port comes from the launch.
- Never add a folder property to `JDK_JAVA_OPTIONS` (2.3).

### 5.4 E2E

None. No UI change, no E2E spec change.

### 5.5 Sizing

About 60 lines of product code, 4 call sites, 2 small env/instruction additions, about 250 lines of tests, and docs. It
touches adapters, box and sandbox modules, plus a real-binary test, so it is recorded as large.

### 5.6 Tests (AC → test)

| # | Test | Covers |
| --- | --- | --- |
| T1 | `apps/runner/test/java-proxy.test.ts` (unit): exact `jvmProxyArgs(43128)` list; no white space, quote, `@`, `proxyUser`, `proxyPassword`, `user.home`, `gradle.user.home` or `maven.repo.local` in it; `withProxyEnv` keeps a session's `JDK_JAVA_OPTIONS` **after** the proxy arguments, and sets the same `HTTP(S)_PROXY`/`NO_PROXY` as `proxyEnv`; for `harnessCliEnv` (a Gemini-, opencode- and Claude-shaped launch), Codex `boxCli` and scoped `cmdFor` shell env (`shell_environment_policy.set`), and `macBoxCommand`, the Java keys are identical and the proxy URLs have no user info | AC 1 (env side), 4, 5, test plan 1 |
| T2 | `sandbox-caches.test.ts` / `toolchain-registry.test.ts`: `sandboxEnv` has `AOM_MAVEN_REPO=<cache>/maven` with a cache root and not without; the key is in `CACHE_ENV_KEYS`; `cacheEnv` is unchanged (`MAVEN_OPTS` still there, no `JDK_JAVA_OPTIONS`); `toolchainNote` contains `MAVEN_REPO_NOTE` with `-Dmaven.repo.local="$AOM_MAVEN_REPO"` | AC 1 (Maven), constraint "DevOps keeps own" |
| T3 | Real Claude Code, opt-in: extend `apps/runner/test/claude-agent-box-real.test.ts` (`AOM_REAL_CLAUDE_BIN`), builder role, **scrub on and off**: the fake model's Bash command writes `printenv JDK_JAVA_OPTIONS` (and, with a JDK in the box, `java -XshowSettings:properties -version 2>&1`) to a file the host checks: non-empty, holds `-Dhttps.proxyHost=127.0.0.1` and the empty `jdk.http.auth.tunneling.disabledSchemes`. Record the Claude Code version and result on the card. If absent with the scrub on: stop and ask (4.5) | AC 6, test plan 2 |
| T4 | `apps/runner/test/java-egress-real.test.ts` (real JVM, the core test; **skipped, not failed, with no Java**). Find the JVMs: `$JAVA_HOME`, `java` on PATH, `/usr/lib/jvm/*-{17,21}-*`, Temurin folders under the toolchains root; run every distinct major found, 17 and/or 21. Set up: the **real** `startEgressProxy` (`allowedHosts: ['allowed.test']`, test hooks `resolve` → `127.0.0.1`, `allowPrivate`, `allowedPorts` = the origin ports), reached through `startTcpBridge` (`macos-launch.ts`, works on Linux); an HTTP origin and a self-signed HTTPS origin (cert made with the JDK's `keytool`, or a fixture; the trust store goes on the test's java command line only); a Java source-file probe (`java Probe.java <urls>`, JDK 11+ single-file launch), with env **only** `withProxyEnv({PATH, HOME, JAVA_HOME}, bridgePort)`. Cases: (a) `https://allowed.test:<p>/file` through CONNECT → 200 and body, `http://allowed.test:<p>/file` → 200; (b) `https://refused.test/` and `http://refused.test/` fail, and `proxy.denied()` has `refused.test`; (c) loopback origins on `127.0.0.1`, `localhost`, `[::1]` answer, and `proxy.asked()` has none of them (skip `::1` if the host has no IPv6 loopback); (d) Basic: a small test-only gate in front of the bridge answers 407 without `Proxy-Authorization: Basic <u:p>` and otherwise forwards the raw stream to the bridge. Java with the runner env plus `-Dhttps.proxyUser/-Dhttps.proxyPassword` on its command line and the probe's `Authenticator` (what Gradle registers) → the https and http requests succeed. **Negative control:** the same without the two `disabledSchemes` arguments → the https request fails with 407; (e) the JVM's stdout and stderr hold the `NOTE: Picked up JDK_JAVA_OPTIONS` line and never the gate's password (in (d)), nor any `proxyPassword` in the NOTE line | AC 1, 2, 3, 4, 5, 8, test plan 3 |
| T5 | Optional, same file, skipped without `mvn` / `gradle`: Maven `mvn -B -q -Dmaven.repo.local=<tmp repo> validate` (the form the instruction line gives) on a pom whose `<parent>` is only on the fake repository `https://allowed.test:<p>/repo` (Maven blocks plain-http repositories), trust store on the test's own command line → parent downloaded through the proxy into `<tmp repo>`. Gradle: a build resolving one module from the same repository → success. If the pinned Maven ignores the switches, stop and ask (4.3 fallback) | AC 1 (tools), settles 2.6 |
| T6 | Regression: full runner unit suite, including `google-maven-hosts.test.ts`, the egress tests (`egress-*.test.ts`, `broker-egress.test.ts`), `sandbox-caches`, `toolchain-registry`, and the Codex/Gemini/opencode env tests (update any golden env snapshot that now has `JDK_JAVA_OPTIONS` or `AOM_MAVEN_REPO`, and name it) | AC 10, test plan 4 |

Manual (tester on devbox, after landing): test plan 5 to 9. An Android project with `./gradlew --refresh-dependencies`
(after the `export GRADLE_USER_HOME="$AOM_GRADLE_HOME"` the instructions already give) and
`mvn -Dmaven.repo.local="$AOM_MAVEN_REPO" dependency:resolve` in a Claude Code builder shell and in one other runtime,
no manual proxy step. A JVM fetch from a host that is not allowed fails. A localhost test server works. Grep the
worktree, `<data dir>/cache`, the toolchains folder and the runner and agent logs for `proxyPassword` / the
Claude-sandbox credential: no hits. Read RUNNER.md.

## 6. Acceptance criteria → design

| AC | Design | Evidence |
| --- | --- | --- |
| 1 JVM, Gradle, Maven fetch with no manual proxy settings, every runtime (Linux) | 4.1, 4.2 (all four call sites), 4.3 (Maven repository from the instructions, like Gradle's home), 4.5 (Claude Code) | T1, T2, T3, T4(a), T5, devbox 5 |
| 2 Refused host still fails; no bypass, no wider list | the JVM goes only to the bridge; egress proxy and lists unchanged (5.1) | T4(b), T6 |
| 3 Loopback never proxied | `http.nonProxyHosts=localhost\|127.*\|[::1]\|0.0.0.0\|[::0]` | T4(c), measured 2.5 |
| 4 Basic for CONNECT on 17/21, session-only | both `disabledSchemes` empty in `JDK_JAVA_OPTIONS`; no JDK file touched | T4(d) with negative control, per JDK found; measured on 17 (2.5) |
| 5 Credentials per session, never written or printed | 4.4: the runner's box proxy has none, none is added; Claude Code's own stay in Claude Code | T1, T4(e), devbox grep |
| 6 Variable reaches the Claude Code Bash shell | 4.5 (value holds no folder property; ask if removed) | T3 (real binary, scrub on/off) |
| 7 macOS | 4.6: runner boxes covered through the same helper; Claude Code's own macOS sandbox explicitly not covered, follow-up suggested | T1 (`macBoxCommand`), Mac QA |
| 8 Automated real-Java test with an auth-requiring proxy, skipped without Java | T4 | T4 |
| 9 RUNNER.md | 4.7 | review |
| 10 Existing suite green | 5.2 | T6 |

Note on AC 1: "without the agent setting JAVA_TOOL_OPTIONS, GRADLE_OPTS, MAVEN_OPTS or proxy properties itself" holds.
The Maven `-Dmaven.repo.local` flag and the Gradle `GRADLE_USER_HOME` export are cache-folder steps from the agent's
instructions (the owner's chosen pattern for the scrub), not proxy settings.

## 7. Assumptions about the dependencies (checked on `33d486cc6`)

1. Linux Claude Code sessions run in the runner's box, Claude Code's sandbox off, env from `harnessCliEnv`. **Holds.**
2. The scrub stays on in the box and removes `GRADLE_USER_HOME`, `MAVEN_OPTS`, `GIT_CONFIG_GLOBAL` (and `GRADLE_OPTS`,
   `MAVEN_ARGS`, folder-naming JVM options). **Holds; consequence revised:** no folder property in `JDK_JAVA_OPTIONS`,
   no re-export wrapper; T3 measures the proxy value, and a removal means stop and ask.
3. The real home is not bound and `/` is read-only in the box. **Holds.**
4. `cacheEnv` adds `GRADLE_OPTS` with a reusable quoting rule. **Does not hold:** GWP-919 uses `AOM_GRADLE_HOME` and an
   instruction line; Maven follows that pattern with `AOM_MAVEN_REPO` (4.3). No quoting helper is needed.
5. A real-binary harness exists for T3. **Holds:** `claude-agent-box-real.test.ts`.
6. macOS Claude Code roles other than path-limited ones keep Claude Code's own sandbox. **Holds;** 4.6 stands.

## 8. Recommendation

Give every runner-built box the JVM form of its proxy in `JDK_JAVA_OPTIONS` (4.1), through one helper at the four places
that set the proxy today (4.2). Keep that variable to proxy settings only. Give Maven its shared repository as the plain
path `AOM_MAVEN_REPO` with one instruction line, as GWP-919 did for Gradle (4.3). No credential exists on the runner's
proxy path, so none is added, written or printed. Prove it with a real-JVM test against the real egress proxy, and a
real Claude Code check that the proxy value arrives. If that check or the Maven check fails, stop and ask on the card
instead of working around the scrub. Leave Claude Code's own macOS sandbox as an explicit, documented exception with a
follow-up.
