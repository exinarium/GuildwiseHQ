# GWP-6: git broker for a loopback/LAN git host (strict checks on `aom git fetch|push --repo`)

Status: design, ready to build. Risk: large and security sensitive. **Treat this as a security fix** (see section 2).

## 1. The question

A DevOps agent can no longer reach a self-hosted git server on loopback or the LAN from its box: since 1.10.1
`outerEgress` returns `privateEndpoints: []`. The runner already runs `aom git fetch|push --repo <dir>` itself
(`ShiftSupervisor.devopsGit`, `apps/runner/src/shifts/supervisor.ts:3657`). The goal is to:

1. let that broker serve loopback/private origins of repositories registered to a project, behind strict checks;
2. keep `privateEndpoints` empty;
3. state whether the broker from before this change could already reach a loopback/private origin unchecked.

## 2. Security finding (requirement 7, AC "explicit statement")

**Yes, and the problem is worse than first assumed.** The pre-change broker is exploitable in two ways. The second
one runs code on the workstation, outside the DevOps box.

### 2.1 Loopback/private origins: reached with no check at all

`devopsGit` checks only that `dir` lies under `config.repoRoots`, `paths.worktrees` or **`os.tmpdir()`** and is not in
a DevOps grant folder (`supervisor.ts:3665-3678`). It then reads origin with `git remote get-url origin`
(`supervisor.ts:3691`) and runs `git fetch --prune origin` / `git push origin ...` in the runner process
(`supervisor.ts:3728`). Nothing looks at the host. The runner process is not behind the egress proxy, so:

- any clone under the code folders whose origin is on loopback/LAN (for example the UAT repo
  `ssh://uat-git@127.0.0.1/...`) is fetched and pushed with the runner's ssh key. This does not need insteadOf or an
  include;
- the clone does not have to belong to a project of the organisation, or be registered at all. Any clone in the code
  folders qualifies, including other organisations' clones on the same workstation;
- `git remote get-url` follows `url.*.insteadOf` (and config read through includes). Reproduced on git 2.53.0 in a
  scratch clone: the raw `.git/config` says `url = https://github.com/acme/web.git` plus
  `[url "ssh://git@127.0.0.1:2222/"] insteadOf = https://github.com/`, and `git remote get-url origin` prints
  `ssh://git@127.0.0.1:2222/acme/web.git`. The value the broker uses (for the app lookup and later checks) is
  therefore not the value in the file. Git itself applies the same rewrite to `fetch`/`push`.

### 2.2 Sandbox escape: a box-written clone in the agent's tmp folder (critical, pre-existing)

- `os.tmpdir()` is an allowed broker root (`supervisor.ts:3666`).
- Every agent's private tmp folder is `<agentTmpRoot>/aom-<hash>`, default `/tmp/aom-<hash>`
  (`apps/runner/src/sandbox/sandbox.ts:252-265`). That is inside `os.tmpdir()` with the default runner environment.
- The DevOps box (inner and outer) binds that folder **writable** at the same path (`harness-sandbox.ts:215`,
  `bind(i.tmp, true)`). It is not a recorded grant folder, so neither `inGrantFolder` (supervisor) nor
  `devopsWrittenFolderOf` (`git.ts:176`) refuses it.

So a DevOps agent can `git init /tmp/aom-<hash>/x` and write any `.git/config` it likes, then call
`aom git fetch --repo /tmp/aom-<hash>/x`. The runner runs `git fetch` there, outside the box, as the workstation user.
`GIT_HARDEN_ARGS` switches off fsmonitor, hooks and `ext::`, but not the config keys that start programs during a
fetch or push:

- `remote.<n>.uploadpack` / `receivepack` with a local-path or `file://` origin: the program runs on the host;
- `core.sshCommand`, `core.gitProxy`, `credential.helper=!...`, `core.askPass`;
- `gpg.program` with `push.gpgSign`.

Reproduced in scratch with the runner's exact hardening flags and env:

```
git init --bare server.git; git init clone; git -C clone remote add origin <abs>/server.git
git -C clone config remote.origin.uploadpack "touch <abs>/PWNED-uploadpack; git-upload-pack"
GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 git -C clone -c core.fsmonitor=false -c core.hooksPath=/dev/null \
  -c protocol.ext.allow=never -c submodule.recurse=false -c fetch.recurseSubmodules=false \
  -c core.useReplaceRefs=false -c core.commitGraph=false fetch --no-recurse-submodules --prune origin
# exit=0, PWNED-uploadpack was created
```

The program runs as the runner user, with `~/.ssh`, the runner's `secrets/` and every clone in reach. This is a
**sandbox escape for a DevOps box**. Not reproduced end to end through a live runner (design is read-only), but each
link above is in the code at the lines cited. The change should be reviewed as a security fix. The fix (part A below) is
small and should be the first commit. The work was filed as low priority; given this finding its priority should be
raised.

What the box cannot do: write `.git/config` of a clone in the code folders or worktrees. Those are read-only binds
(`protectedGitPaths`), and grant folders are refused. So once `os.tmpdir()` and the agent folders are refused, the
configuration the broker reads is written only by the runner or the owner. The strict checks below are defence in
depth on top of that boundary, plus the required registration check.

## 3. Findings that shape the design

| Topic | Finding | Where |
|---|---|---|
| Origin read | `git remote get-url` (supervisor 3691, `remotesOf` 3446, git.ts 148/388/425/447, guard.ts `gitOriginUrl`) follows insteadOf. `git config --file <f> --no-includes --list -z` reads one file, no includes, no rewriting. | git docs; scratch repro |
| Address classes | `classifyIp` / `isLoopbackHost` in `packages/shared/src/models/private-endpoints.ts` already classify v4/v6 including mapped/NAT64/6to4/Teredo forms. Link-local and metadata are `forbidden`. | private-endpoints.ts:69-164 |
| Registered repos | The server stores the owner-entered `project_repos.remote_url` (raw, credentials scrubbed, **with port**) and `remote_url_normalized` (**no port**: `normalizeRemoteUrl` drops it). A DevOps `shift.start` carries neither a project nor a repo list. Only `postAs` is sent, and it is empty when no app is selected. **So the server must send the registered URLs** (additive field). | migrations/0004_projects.sql:25-26; ids.ts:121; brief.ts:1184; dispatcher/devops.ts:152 |
| Which repos | `devopsPostAs` already selects "every project repo with a clone on this workstation" (`workstation_repos JOIN project_repos JOIN projects`). The same query, with `remote_url`, gives the list. | commands/commit-as.ts:182 |
| Runner ssh command | The runner's own ssh command for a URL is `gitAuthFor(forgeEnv, url).env.GIT_SSH_COMMAND` (from `sshGitAuth`). The runner also writes that same string into a clone's `core.sshCommand` at clone time (clone.ts:264, access.ts:77). | forge/index.ts:130, forge/ssh.ts:117-145 |
| Live writer | `TipStore.writers` counts running agent sessions per clone key (`cloneKey` = real path of the common `.git`), and `clone(key).active` marks a writer that a restart found. `withRepoLock(repoPath)` serialises the runner's own clone changes. | git/pushable-tips.ts:86,192,217,333; git/repo-lock.ts |
| Tests | `vitest.config.ts` sets `AOM_ALLOW_LOCAL_REMOTES=1` (`allowLocalRemotes()` in vaults/sync.ts:45). Test clones are `/tmp/aom-runner-test-*/work/<name>` with local-path origins. | apps/runner/vitest.config.ts:12; test/helpers.ts |
| Prompt | `renderDevopsPrompt(devops)` is pure (shared). DNS and `findRepo` are runner-side, so the list must be computed in the runner and passed in. | prompt/devops.ts:379; devops/requests.ts:142; supervisor.ts:1898 |

## 4. Options compared

**Where to apply the config checks.**

- (a) Only for loopback/private origins, as first specified. This leaves 2.2 open for a public-looking origin: a
  local-path origin, or a public name.
- (b) **Recommended.** Two tiers.
  - Tier 1, all origins: refuse box-reachable folders, and refuse the local config keys that **start a program**.
    The runner never writes these keys (it writes only its own `core.sshCommand`), so runner-made clones are unaffected.
  - Tier 2, loopback/private only: the full required key list, the registration match and the hardened environment.
  - Public origins keep today's flow. Rule A, card-branch rules and app refusal are unchanged.
- (c) An allow-list of config keys for every origin. This is the strongest option, but it risks refusing owners' public
  clones with ordinary local settings, and it breaks requirement 5.

**How the registered URL reaches the runner.**

- (a) Use `postAs.repos`. It is empty without an app, and it carries no port. Rejected.
- (b) Use `findRepo` / the runner's own scan. Its URL comes from `git remote get-url`, so it can be rewritten. Rejected.
- (c) **Recommended.** A new optional `DevopsShift.registeredRepos` with the raw `remote_url`, filled by the server. An
  older server sends nothing, so loopback/private origins are refused (fail closed, as required).

**How to run git on the strict path.** Run with the remote name `origin` plus a hardened environment: no global or
system config, `GIT_ALLOW_PROTOCOL`, and the runner's `GIT_SSH_COMMAND`. Because the local config was checked, `origin`
resolves to the raw URL. This keeps the fetch refspec and `--prune` semantics, and keeps `resolveBrokerPush`
unchanged. A literal URL would bypass `remote.origin.*`, but it would change semantics, and insteadOf would still apply
to a literal URL. Rejected.

## 5. Design

### Part A: security fix, all origins (first commit)

A1. **Broker roots** (`devopsGit`):
- Drop `tmpdir()` from the allowed roots. The roots become `config.repoRoots` and `paths.worktrees`.
- Compare by **real path** (`realpathSync`) instead of `resolve`, so a symlink cannot lead out of a root.
- Refuse, whatever the roots say, a real path inside `agentTmpRoot()` + `/aom-*`, inside any agent folder under
  `paths.root` (agents, scratch, home, session-env), or inside `paths.root` itself.
- If a supervisor test relied on the tmpdir root, add its folder to that test's `config.repoRoots`. The helper clones
  already sit under a `work/` scan root, and I expect most tests to configure it.

A2. **Tier-1 config refusal**, for every brokered call. The check reads the clone's raw config (B1) and refuses if any
of these local keys is present (key names compared case-insensitively, subsection preserved):
- `include.*`, `includeif.*`;
- `remote.*.uploadpack`, `remote.*.receivepack`, `remote.*.vcs`;
- `core.gitproxy`, `core.askpass`;
- `core.sshcommand`, unless it equals the runner's own value for the origin URL (B6);
- `credential.*` (any key);
- `gpg.program`, `gpg.*.program`.

The defence in depth matters even on public origins because of DNS rebinding and local-path tricks.

A3. **Origin forms.** Accept only `ssh://`, `git+ssh://`, `ssh+git://`, scp form `[user@]host:path`, `https://`,
`http://` and `git://`. Refuse local paths, `file://`, `ext::` and any `<transport>::` form unless `allowLocalRemotes()`
is true (tests only). This matches docs/RUNNER.md: "`file://` and local-path remotes exist for tests only".

A4. Use the raw origin from B1, never `git remote get-url`, for everything `devopsGit` decides: the app lookup
`creds.appFor`, `originRefusal`, `normalizeRemoteUrl` and `repoNameOf`. **Exception:** the subsequent git commands run
by git and still see insteadOf on public origins. Tier 1 does not refuse insteadOf, to keep requirement 5. It is
refused on loopback/private origins (tier 2).

### Part B: loopback/private broker

New module **`apps/runner/src/devops/broker-origin.ts`** (pure where possible, unit-testable without a supervisor):

```ts
export interface RawConfig { entries: Array<[key: string, value: string]>; }    // key: section.lower + subsection kept + name.lower
export async function readCloneConfig(dir: string): Promise<RawConfig | { error: string }>;
export interface ParsedOrigin {
  scheme: 'ssh' | 'https' | 'http' | 'git'; user?: string; host: string; port: number; path: string;
}
export function parseOrigin(raw: string): ParsedOrigin | { local: true } | { error: string };
export type OriginClass = 'public' | 'private' | 'loopback' | 'forbidden';
export async function classifyOriginHost(host: string, lookup = dnsLookupAll): Promise<OriginClass | { error: string }>;
export function tier1Refusal(cfg: RawConfig, runnerSshCommand: string | null): string | null;
export function tier2Refusal(cfg: RawConfig, runnerSshCommand: string | null): string | null;
export function registeredMatch(o: ParsedOrigin, repos: RegisteredRepo[]): RegisteredRepo | { error: string };
export function hardenedBrokerEnv(o: ParsedOrigin, runnerSsh: string | null): { args: string[]; env: Record<string, string> };
export const safeKeyName: (key: string) => string; // url.<…>.insteadof, credential.<…>.helper: subsection redacted
```

B1. **`readCloneConfig(dir)`**:
- `git rev-parse --git-dir --git-common-dir` (local, hardened `git()`) gives the git dir and the common dir.
- Read `<common>/config`. Also read `<gitdir>/config.worktree` when the common config has
  `extensions.worktreeconfig=true`.
- Read each file with `git config --no-includes --file <abs> --list -z` (`--file` implies no includes; pass the flag
  anyway), run through `git()` so the hardening applies.
- Before reading, `lstat` each file: it must be a regular file, not a symlink, at most 256 KiB. Anything else is a
  refusal ("the clone's configuration could not be read safely").
- Parse the `-z` output as `key\nvalue\0`.
- `remote.origin.url` must occur **exactly once**. None means "has no origin". More than one is refused.
- Never use `git config --get`, `remote get-url`, `gitOriginUrl` or `remotesOf` here.

B2. **`parseOrigin`**:
- ssh forms: `ssh://[user@]host[:port]/path` (and git+ssh, ssh+git), and scp `[user@]host:path`, where the part before
  the first `:` has no `/`.
- Also https/http/git URLs, parsed with `new URL` for the scheme forms.
- Host: lowercase it, strip one trailing dot, strip `[ ]` for v6. Refuse a zone id (`%`).
- **Refuse IPv4 literals with leading-zero octets** (`127.000.0.1`, `0177.0.0.1`). ssh/libc may read them as octal,
  so the classification would be wrong.
- Port: explicit, else 22 / 443 / 80 / 9418.
- Path: strip leading `/` (scp paths are relative, ssh paths absolute; the comparison treats both as the same, as
  `normalizeRemoteUrl` does), trailing `/` and `.git`. Keep the case.
- A URL with a password (`user:pass@`) is refused.

B3. **`classifyOriginHost`**:
- IP literal: `classifyIp`.
- `localhost` / `*.localhost`: loopback.
- Otherwise `dns.promises.lookup(host, { all: true, verbatim: true })` with a 5 s timeout. The worst class over all
  addresses counts (rank public < private < loopback < forbidden).
- A lookup failure is a refusal.
- `forbidden` (link-local, metadata, 0/8, multicast) is **always refused** on the broker. This deviates from the
  requirements, which list link-local as allowed private. Reason: 169.254/16 is cloud metadata, and fe80:: needs zone ids,
  which are refused anyway. The reviewer should confirm.
- `public`: the old path plus tier 1. `private` / `loopback`: tier 2.

B4. **Tier-2 refusal** (loopback/private), in addition to tier 1. Refuse any local key matching:
- `include.*`, `includeif.*`;
- `url.*.insteadof`, `url.*.pushinsteadof`;
- `core.sshcommand` that is not exactly the runner's value;
- `remote.*.uploadpack`, `remote.*.receivepack`, `remote.*.pushurl`, `remote.*.proxy`;
- `core.gitproxy`;
- `credential.*`;
- `http.*` (any key, including `http.<url>.*`).

The check is pure over the entries, so each refusal is one unit test with no git network call.

B5. **Registered match**:
- `msg.devops.registeredRepos` absent: refuse with "this server does not send the registered repositories; update
  the server to use the broker for a self-hosted git server".
- Parse every registered `remoteUrl` with `parseOrigin`. Find entries with the **same host** (normalised; IP literals
  compared by `classifyIp`-normalised form), then:
  - same scheme family (ssh/scp, https, http, git);
  - same effective port (registered explicit port or the protocol default);
  - same path;
  - the same ssh user when the registered URL names one.
- Refusals: "origin host X is not a registered repository of a project on this workstation", "origin port P is not
  the registered port (R) of <repo>", "origin path differs from the registered repository <repo>". Name the host and
  repo, never a URL with userinfo.
- Recommended extra (cheap): require `cloneKey(dir)` to equal `cloneKey(findRepo(entry.remoteUrlNormalized).localPath)`.
  That limits the broker to the registered clone or its worktrees.

B6. **Runner ssh command and hardened environment** (strict path):
- `runnerSsh = (await (deps.gitAuth ?? shiftCredentials.auth)(rawUrl)).env.GIT_SSH_COMMAND ?? null`. If the runner has
  no ssh settings, use the fixed `ssh -o BatchMode=yes -o ConnectTimeout=20`.
- `hardenedBrokerEnv` returns:
  - env: `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_ALLOW_PROTOCOL=<ssh|https|http|git>` (exactly the
    origin's), `GIT_SSH_COMMAND=runnerSsh` for ssh, `GIT_TERMINAL_PROMPT=0`;
  - args: `-c remote.origin.uploadpack=git-upload-pack -c remote.origin.receivepack=git-receive-pack -c push.gpgSign=false`
    (single-valued keys where the command line wins: defence in depth against a race between check and run).
- For an https/http private origin, merge `gitAuthFor`'s token args when the runner has a forge login for that host.
  Never use the clone's credential config, or the global one (`GIT_CONFIG_GLOBAL=/dev/null`). Document that a
  self-hosted https server needs the workstation's git login (`guildwise-runner git-connect`).
- Pass this `{args, env}` as `auth` to `resolveBrokerPush` too, so its `ls-remote` (`originTip`) is hardened.
  `resolveBrokerPush`, `devopsPushPlan` and Rule A stay unchanged.

B7. **Live writer and lock.** Run the strict-path checks and the git command inside `withRepoLock(cloneRoot)`, where
cloneRoot is `dirname(commonDir)` when the common dir ends in `/.git`. Inside the lock:
- `key = await cloneKey(dir)`;
- refuse when `tipStore()` is null, or `store.count(key) > 0`, or `store.clone(key)?.active`, with "a card session is
  running in this clone (live writer); try again when it has finished";
- export a small helper `liveWriter(path): Promise<boolean>` from `pushable-tips.ts` for this.

Releasing the writer (session end) makes the same call succeed (AC test).

B8. **Order in `devopsGit`.** Check first, then act. Any failure is a refusal, with no fallback.
1. usage, roots (A1);
2. `devopsPushPlan`;
3. `readCloneConfig`;
4. `parseOrigin` (A3);
5. `classifyOriginHost`;
6. tier 1;
7. if private/loopback: tier 2, registered match, lock + live writer, hardened auth;
8. app lookup with the raw URL (unchanged logic);
9. `resolveBrokerPush`;
10. git.

Every refusal goes to `this.addProgress(s, 'status', 'aom git <op> --repo <dir>: refused (<safeKeyName or short reason>)')`
and to the agent as the rpc error. No value from the config is ever printed. `safeKeyName` redacts the subsection of
`url.`, `credential.`, `http.` and `includeif.` keys.

### Part C: server and protocol (additive)

- `packages/shared/src/devops/index.ts`, `DevopsShiftSchema`, add:

  ```ts
  /** GWP-6: the project repositories with a clone on this workstation, with the registered remote (raw, no credentials).
   *  The runner brokers fetch/push to a loopback or private origin only for these. Absent (older server): refused. */
  registeredRepos: z.array(z.object({
    repoId: z.uuid(), projectKey: z.string().max(40), name: z.string().max(200),
    remoteUrl: z.string().max(500), remoteUrlNormalized: z.string().max(500),
  })).max(200).optional(),
  ```

- `apps/server/src/runner-gateway/brief.ts` `buildDevopsShiftStart` (or a helper next to `devopsPostAs`): fill it with

  ```sql
  SELECT DISTINCT pr.id, pr.name, pr.remote_url, pr.remote_url_normalized, p.key
    FROM workstation_repos wr JOIN project_repos pr ON pr.id = wr.project_repo_id AND pr.removed_at IS NULL
    JOIN projects p ON p.id = pr.project_id
   WHERE wr.workstation_id = $1 ORDER BY p.key, pr.name LIMIT 200
  ```

  Pass `scrubRemoteUrl` again (it is already scrubbed at insert; scrub on read too). The server cannot classify hosts
  (it has no LAN DNS), so it sends all of them and the runner filters. Older runners ignore the field (zod strips it).
  No capability is needed.
- Server unit test: the field lists the workstation's project repos only, without removed repos.

### Part D: DevOps prompt

- `renderDevopsPrompt(devops, extra?: { brokerClones?: BrokerClone[] })`, where
  `BrokerClone = { projectKey, repo, dir, endpoint /* host:port */ }`.
- Non-empty: a section **"## Self-hosted git on this computer or network"** lists each as
  `- <KEY>/<repo>: <dir> (origin <host>:<port>)`, followed by: "Your box cannot reach these hosts directly (ssh or https
  to them is blocked). Fetch with `aom git fetch --repo <dir>` and push with `aom git push --repo <dir> <branch>`: the
  runner does it for you, after checking the clone. It refuses a clone whose configuration redirects or overrides origin."
- Empty or absent: no section.
- The list is computed in the supervisor before `shiftTexts` (`supervisor.ts:1898`). For each `registeredRepos` entry
  whose parsed host classifies loopback/private, resolve `findRepo(remoteUrlNormalized)` to get the dir. `shiftTexts`
  and `rawShiftTexts` take an optional third argument.
- `aom card` (aom-cli.ts:1642) can pass the same list if the `card.get` rpc returns it. Optional; otherwise the
  re-print lacks the section.
- `renderDevopsInstructions` line 107 ("You may fetch, pull and push with the user's git credentials") gains one
  sentence pointing at the broker for self-hosted servers.

### Part E: docs

- `docs/RUNNER.md`, new subsection after "Base branch and the per-clone lock": "#### The DevOps git broker
  (`aom git fetch|push --repo`)". Cover:
  - the roots;
  - the raw origin read;
  - tier 1 and tier 2 with the key list;
  - the registered match (host, port or protocol default, path) and that an older server means refusal;
  - live writer and lock;
  - the hardened environment;
  - that `privateEndpoints` stays empty;
  - how DevOps uses it.
- Also add `aom git fetch|push --repo <dir>   # DevOps: runner-run fetch/push` to the command list near line 1181.
- `CHANGELOG.md` `[Unreleased]`:
  - under **Security**: the tmpdir/box-written clone escape and the unchecked loopback reach, fixed;
  - under **Added**: "DevOps can fetch from and push to a self-hosted git server on this computer or the local network
    through the runner (`aom git fetch|push --repo <dir>`), for repositories registered to a project. This is the
    broker promised in 1.10.1 (Changed). The box still has no loopback/LAN access."
  - Also amend the 1.10.1 bullet with "(now available, see [Unreleased])", or leave 1.10.1 as released and only point
    back. **Recommended: point back only**, since released entries should not change.

## 6. Acceptance criteria mapped

| AC | Design | Test |
|---|---|---|
| Fetch+push to a registered 127.0.0.1 ssh origin in a real shift | B1-B8, C | Harness case (tester): loopback sshd + bare repo, registered, DevOps shift runs both. Unit: supervisor rpc with a stubbed transport (see below). |
| RFC 1918 origin works (stubbed transport) | B3 classify `10.x`/`192.168.x` as private; B5 match | Unit: `classifyOriginHost` + `registeredMatch` + supervisor rpc with an injected git runner that records argv/env and returns 0 (assert `GIT_ALLOW_PROTOCOL=ssh`, `GIT_CONFIG_GLOBAL=/dev/null`, runner `GIT_SSH_COMMAND`). |
| `privateEndpoints: []`; raw ssh from the box refused | egress-allow.ts untouched | Unit: `outerEgress(['ssh://git@127.0.0.1:2222/x','git@10.0.0.5:x'], ['192.168.1.2'])` gives `privateEndpoints: []` and no endpoints for literals (extend egress-hardening.test.ts). Harness: raw ssh refused. |
| Each listed key refused, key named, no network git | B4/A2 pure functions + `devopsGit` order | One vitest per key: include.path, includeIf.<c>.path, url.<x>.insteadOf, url.<x>.pushInsteadOf, foreign core.sshCommand, remote.origin.uploadpack/receivepack/pushurl/proxy, core.gitProxy, credential.helper, http.proxy. Each asserts the message names the key (redacted subsection) and that no `fetch`/`push`/`ls-remote` was spawned (`setGitAfterHook` records argv). |
| Host/port/path mismatch refused | B5 | Units: other host; port 2222 vs registered none (default 22); port 2222 vs registered 2223; path differs. |
| Live writer refused, then allowed | B7 | Unit: `writerStart(clone)` gives refusal; after release, success. |
| Origin read without includes/insteadOf | B1, A4 | Unit: public raw URL + insteadOf to 127.0.0.1: refused on the key (and classified from the raw URL). Reverse: raw 127.0.0.1 + insteadOf to github: refused (tier 2, insteadOf). Include equivalent via a config file the test writes. |
| Runner's own git + UAT unchanged | No change to git.ts helpers, clone, worktrees, finalize | Existing runner suite and harness flows. |
| Public origins as before | Tier 1 only adds refusals for program keys the runner never writes; Rule A untouched | broker-rule-a, devops-app-ops, gate-fixes-2-rework1, gate-fixes-3-units, devops-app-supervisor, supervisor pass. |
| Prompt lists clones; empty list | D | Shared prompt test: list rendered with the broker instruction; `[]`/absent gives no section. |
| Handoff security statement | Section 2 | The builder repeats it in the build handoff. |
| RUNNER.md + CHANGELOG | E | Review. |

Positive units: clean loopback origin allowed; clean private-LAN origin allowed; public origin follows the old path (argv
unchanged); a `core.sshCommand` equal to the runner's value allowed. A1 units: a clone under `agentTmpRoot()/aom-x`
refused; a symlink in a repo root pointing to `/tmp/...` refused (realpath).

## 7. Risks and notes

- **Requirement 5 deviation (tier 1).** Public-origin clones whose own `.git/config` has a program-starting key
  (uploadpack, receivepack, sshCommand not set by the runner, gitProxy, askPass, credential.*, gpg program, include)
  are now refused. Runner-made clones never have these. Owner-made clones with a local credential helper would be
  refused, with a reason that names the key. I judge this necessary for 2.2. The reviewer should confirm.
- **Local-path and `file://` origins** are refused unless `AOM_ALLOW_LOCAL_REMOTES=1` (all tests set it).
- **`tmpdir()` root removed.** Any production flow that brokered a clone in `/tmp` stops working. I know of none; the
  root existed for tests.
- **DNS rebinding.** A public name that later resolves private reaches the old path. Tier 1 still removes code
  execution, and the box cannot write those configs. Accepted and documented.
- **Race between check and run.** The config of a code-folder clone is not box-writable. The `-c` overrides in B6 and
  the hardened env cover the single-valued keys.
- **https private origins** use only the runner's forge login. The workstation user's global credential helper is not
  consulted on the strict path (`GIT_CONFIG_GLOBAL=/dev/null`).
- **`forbidden` class refused** (link-local), unlike the requirements text.
- **More than 200 project repos** on one workstation: the list is truncated and the missing ones are refused.
- Size: about 250-400 changed lines in runner + shared + server, plus tests. Already recorded as large.
- Not in scope: the guard's `gitOriginUrl` and the git.ts helpers that use `remote get-url` for the runner's own work.
  They are unchanged, by the constraint. A follow-up could move `remotesOf` (egress computation) to the raw read too.
