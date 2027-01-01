# Gradle wrapper distributions set up by the runner (design)

Base: `release/guildwise2.0` at `4acd13de3`. Runner app only (plus docs). Follows the Android detection change (gradle roots in
`apps/runner/src/toolchain/android.ts`).

## 1. Question

A repository with `gradlew` and `gradle/wrapper/gradle-wrapper.properties` needs the Gradle version named in the
properties. Inside the agent sandbox the wrapper asks `services.gradle.org`, which redirects to GitHub's release-asset
host. That host is closed to shells on purpose (gate-fixes-3, DESIGN S1). So `./gradlew` cannot start, even though the
environment check says ready, because the `gradle` stack asks only for a JDK when a wrapper is present. The approach is
already decided: the runner downloads the wrapper's distribution itself, outside the sandbox, checks it, and puts it where
the wrapper looks. This report works out the details.

## 2. Findings

### 2.1 Where the wrapper looks (confirmed)

- Agents get `GRADLE_USER_HOME=<runner root>/cache/gradle` (`sandbox/sandbox.ts` `cacheEnv`, `CACHE_KINDS` has `gradle`). It
  is the same for every runtime: Claude Code gets it through `sandboxEnv`, and the harness box (OpenCode, Codex, Gemini CLI)
  through the same env.
- Gradle's wrapper (`PathAssembler`) keeps a distribution in
  `$GRADLE_USER_HOME/wrapper/dists/<distName>/<urlHash>/`, where
  - `distName` is the file name without `.zip` (`gradle-8.7-bin`, `gradle-8.7-all`);
  - `urlHash` is `new BigInteger(1, MD5(utf8(uri))).toString(36)`, with `uri` the distributionUrl after
    `Download.safeUri` (user info removed). We refuse user info anyway (see 2.3), so this is the URL string as written.
  - I checked the rule against folder names Gradle is known to create. These values can be used as test vectors:

    | distributionUrl | hash folder |
    | --- | --- |
    | `https://services.gradle.org/distributions/gradle-8.7-bin.zip` | `bhs2wmbdwecv87pi65oeuq5iu` |
    | `https://services.gradle.org/distributions/gradle-8.7-all.zip` | `aan3ydargesu18aqyqjwhr3pc` |
    | `https://services.gradle.org/distributions/gradle-8.5-bin.zip` | `5t9huq95ubn472n8rpzujfbqh` |
    | `https://services.gradle.org/distributions/gradle-7.6-bin.zip` | `9l9tetv7ltxvx3i8an4pb86ye` |
    | `https://services.gradle.org/distributions/gradle-8.10.2-bin.zip` | `a04bxjujx95o3nb99gddekhwo` |

    In TypeScript: `BigInt('0x' + createHash('md5').update(url, 'utf8').digest('hex')).toString(36)`. This has no leading
    zeros, the same as Java's `BigInteger.toString(36)`.
- The wrapper's `Install.createDist` first takes an exclusive lock: it opens `<hash>/<distName>.zip.lck` **read-write**
  (`ExclusiveFileAccessManager`). Then, if `<hash>/` is a folder and `<hash>/<distName>.zip.ok` is a file, it checks that
  `<hash>/` holds **exactly one folder** (the unpacked `gradle-<VERSION>/`) and uses it. It downloads nothing and does not
  check any checksum (`distributionSha256Sum` is checked only on download).
- Target layout (R5):

  ```
  $GRADLE_USER_HOME/wrapper/dists/gradle-8.7-bin/bhs2wmbdwecv87pi65oeuq5iu/
    gradle-8.7/               unpacked distribution (the only folder here)
    gradle-8.7-bin.zip        the verified zip
    gradle-8.7-bin.zip.ok     marker
    gradle-8.7-bin.zip.lck    created by the wrapper when it runs (not by us)
  ```

  Both kinds unpack to a top folder named `gradle-<VERSION>`.
- The properties file may move the store (`distributionBase`, `distributionPath`, `zipStoreBase`, `zipStorePath`). The
  defaults are `GRADLE_USER_HOME` and `wrapper/dists`. If a repository sets anything else, the wrapper looks somewhere
  we do not set up, so that is a refusal with a plain reason (see 2.3).

### 2.2 What exists today

- `sources.ts` `gradleUserInstall` downloads `services.gradle.org/distributions/gradle-<pin>-bin.zip` and checks it against
  `<url>.sha256` (`sumFromText`). `user-install.ts` has `defaultFetchText`, `defaultDownload` (https only, follows
  redirects), `fileDigest`, `sumFromText`, `UserInstallError`, `withStageLock` (`stage-lock.ts`), `installerExecutor`
  (`/usr/bin/unzip` by absolute path).
- `installArchive` can only install into the toolchains root (tool-pin-lib Decision 3, `inside(root, dest)`). It stages
  in `<toolchains>.stage`, which may be on a different filesystem from `<runner root>/cache`. It treats plain existence
  as "installed" and deletes the zip. So it cannot produce the wrapper layout unchanged. The download, checksum and lock
  helpers can be reused as they are.
- `stacks.ts`: the `gradle` stack sets `wrapper: '1'` only for a root `gradlew` and then asks for `['jdk']`. The `android`
  stack (root or subfolder, through `gradleRoots`) asks for `['jdk', ...ANDROID_SDK_TOOLS]` and knows nothing about a
  wrapper. `gradleRoots` is not exported.
- `ensure.ts`: tools are keyed by id across all detections, and their params are merged (`mergeParams`, where the higher
  version wins, and `tfmMajors` is a union). `probe` already has per-tool special cases (`docker-daemon`, `dotnet-sdk`),
  and `pickResolver` builds a per-machine resolver (`dotnet-sdk`). `undetermined` turns a requirement that cannot be read
  into a `failed` row, in `checkTools`, `planEnvironment` and `ensureTool` alike. Approvals (`toolAction`), the tool
  manager and the `allowInstall` gate all work on a resolver's `UserInstallPlan`.
- **Agents can write `cache/gradle`.** It is in Claude Code's `allowWrite` (docs/RUNNER.md "Shared package caches"), the
  harness box binds the cache root read-write (`harness-sandbox.ts` `bind(i.cacheRoot, true)`), and Codex sets it to
  `write` (`codex.ts`).
- `job-home-caches.ts` is only about DevOps job folders (package caches removed after a DevOps job). It does not apply to
  this cache. The comparable rule is tool-pin-lib: the runner's tool folder is verified against a pin at the start of a
  run, and anything that changed is not trusted.
- `services.gradle.org` is already in `REGISTRY_DOMAINS`, but its redirect target is not. After this change the wrapper
  makes no request at all.

### 2.3 Which addresses are allowed (R2)

The decision is one anchored regular expression on the **unescaped property value**. Nothing is normalized first, so
`..`, `%2e` and `%2f` can never match:

```ts
const WRAPPER_URL =
  /^https:\/\/services\.gradle\.org\/distributions\/gradle-(\d+\.\d+(?:\.\d+)?(?:-(?:rc|milestone)-\d+)?)-(bin|all)\.zip$/;
```

The reason for a refusal is worked out only afterwards, for the message. Try `new URL()` in a `try`, and pick the first
rule that applies:

| Case | Plain reason (example) |
| --- | --- |
| not `https:` | `the wrapper asks for an http:// address; only https://services.gradle.org/distributions is fetched` |
| other host | `the wrapper asks for a distribution from example.com; only services.gradle.org/distributions is fetched` |
| port | `the wrapper's address names a port (:8443); only https://services.gradle.org/distributions is fetched` |
| user info | `the wrapper's address has a user name or password in it; it is not fetched` |
| query or fragment | `the wrapper's address has a query or fragment; it is not fetched` |
| `..`, `%` or `\` in the raw path | `the wrapper's address has '..' or an encoded character in its path; it is not fetched` |
| other folder or file name | `the wrapper asks for <file>, not gradle-<version>-bin.zip or -all.zip in /distributions/` |
| version not strict | `the wrapper asks for Gradle version "<v>", which is not a plain Gradle version` |
| no `distributionUrl` | `gradle/wrapper/gradle-wrapper.properties has no distributionUrl` |
| `gradlew` without properties | `gradlew is there but gradle/wrapper/gradle-wrapper.properties is missing` |
| store moved | `the wrapper keeps its distribution in <base>/<path>; only GRADLE_USER_HOME/wrapper/dists is set up` |
| bad `distributionSha256Sum` | `distributionSha256Sum in <file> is not a sha256 (64 hex digits)` |

The value is untrusted. A message may only echo a host name (as the URL parser gives it) and a version or file token
that matches `/^[\w.+-]{1,40}$/`. Anything else is described, never quoted. Each message starts with the properties
path relative to the repository (`android/gradle/wrapper/gradle-wrapper.properties: ...`).

**Properties parsing.** `distributionUrl=https\://services.gradle.org/...` is the normal form: `:` and `=` are escaped
under the Java `.properties` rules. Write a small parser (at most 64 KiB, read as data):

- lines starting with `#` or `!` (after leading white space) are comments;
- the key ends at the first unescaped `=`, `:` or white space;
- a `\` at the end of a line continues it;
- the escapes are `\:`, `\=`, `\ `, `\\`, `\t`, `\n`, `\r`, `\f` and `\uXXXX`.

Only these keys are read: `distributionUrl`, `distributionSha256Sum`, `distributionBase`, `distributionPath`,
`zipStoreBase`, `zipStorePath`. If a key appears twice, the last one counts (Java's rule).

### 2.4 Where the wrapper is looked for (R1, and planning note 1)

One rule: a **wrapper folder** is the project folder (`''`) or any folder `gradleRoots` returns (at most 5) that has both
`gradlew` and `gradle/wrapper/gradle-wrapper.properties`. If only one of the two is there, that folder gives the
"missing" reason above, but only when `gradlew` is the one present. A properties file alone is not a wrapper anyone runs.
The files are read with `repo.read(path, 64 * 1024)`, whether or not they appear in the depth-limited `repo.files` list.
Several wrappers are grouped by `url + sum`, so every distinct one is handled.

Both the `gradle` stack (root) and the `android` stack (root and subfolders) use the same helper. Each adds the tool
`gradle-wrapper` when its detection found at least one wrapper folder. Because a tool id is checked once, a wrapper that
both stacks find is handled once.

## 3. Options compared

| Question | Option | Verdict |
| --- | --- | --- |
| Install path | A. Reuse `installArchive` unchanged | No. It only installs into the toolchains root, its stage may be on another filesystem, it deletes the zip, and it treats existence as "installed". |
| | B. A new `gradle-wrapper.ts` with its own placement code, fed by a resolver plan, and reached from `installArchive` through one early branch | **Chosen.** Download, checksum, lock and unzip are the shared helpers. The approvals, the tool manager and the `allowInstall` gate see a normal plan. |
| | C. Special-case the install in `ensureTool`, outside the `UserInstaller` | No. It would bypass the injected installer that tests stub, and the grouped-approval path. |
| Tampering (R6) | Read-only to agents | **Not workable.** Every `gradlew` start opens `<zip>.lck` read-write inside the hash folder (2.1). A read-only mount makes gradlew fail. Making only that file writable would need mount rules for each runtime (Claude sandbox, harness bwrap, Codex, macOS), which breaks "no runtime-specific branches". |
| | Check again at shift start and fetch again when something differs | **Chosen.** It runs in the runner before any runtime starts, so it is the same for all of them. It follows the tool-pin-lib rule (verify against a pin taken at install time). With a stat-keyed digest cache it costs almost nothing. |
| Readiness | Exec check (`gradlew --version`) | No. That runs repository code, which the constraints forbid. |
| | Verify files against a runner-owned record (no network) | **Chosen** |

## 4. Design

### 4.1 New module `apps/runner/src/toolchain/gradle-wrapper.ts`

```ts
export const GRADLE_WRAPPER_TOOL_ID = 'gradle-wrapper';
export const WRAPPER_PROPS = 'gradle/wrapper/gradle-wrapper.properties';
export const WRAPPER_PROPS_MAX = 64 * 1024;

export interface WrapperDist {
  /** Folder of the wrapper, relative to the project ('' = root); used only in messages. */
  dir: string;
  url: string;            // matched WRAPPER_URL exactly
  version: string;        // 8.7, 8.11-rc-1
  kind: 'bin' | 'all';
  distName: string;       // gradle-8.7-bin
  zipName: string;        // gradle-8.7-bin.zip
  hash: string;           // urlHash (2.1)
  repoSum?: string;       // distributionSha256Sum, lower-case hex
}
export type WrapperRead = { dist: WrapperDist } | { refused: string };

export function parseProperties(text: string): Map<string, string>;           // 2.3
export function wrapperDistHash(url: string): string;                          // 2.1
export function readWrapper(dir: string, propsText: string | null, hasGradlew: boolean): WrapperRead | null;
export function findWrappers(repo: RepoView): WrapperRead[];                   // 2.4, uses gradleRoots
export function wrapperParams(repo: RepoView): Params;                         // see 4.2

/** No network: is this distribution in place and unchanged since the runner put it there? */
export function verifyWrapperDist(d: WrapperDist, where: WrapperHome, cache: DigestCache): Promise<{ ok: true } | { ok: false; reason: string; leftover?: boolean }>;
/** The placement (4.4). Called from installArchive's branch. */
export function placeWrapperDist(a: Archive, deps: UserInstallDeps, log: (l: string) => void): Promise<void>;
/** The resolver (4.3). */
export const gradleWrapperUserInstall: (where: WrapperHome) => UserInstallResolver;

export interface WrapperHome {
  /** The agents' GRADLE_USER_HOME (<runner root>/cache/gradle). */
  userHome: string;
  /** Runner-owned folder, not writable by agents: the record and the locks (<runner root>/gradle-wrapper). */
  stateDir: string;
}
```

Export `gradleRoots` (and `at` / `folderOf` if useful) from `android.ts`. Do not copy them.

### 4.2 Stack table (`stacks.ts`) and params

- `wrapperParams(repo)` returns `gradleWrappers` and/or `gradleWrapperRefused` as **JSON strings**:
  - `gradleWrappers`: `[{dir,url,sum?}]`, the distributions that passed;
  - `gradleWrapperRefused`: `[{dir,reason}]`.

  Params are `Record<string,string>`. JSON is safe here because the URL is already strict, and a folder name may hold any
  character.
- `gradle` stack: `detect` merges `wrapperParams(repo)` into its params. Keep the existing `wrapper: '1'` rule as it is,
  so the `gradle` tool is still skipped when a root `gradlew` exists (planning note 3). `tools` becomes:
  `['jdk', ...(d.params.wrapper ? [] : ['gradle']), ...(hasWrapperParams(d.params) ? ['gradle-wrapper'] : [])]`.
- `android` stack: `detect: (repo) => { const d = detectAndroid(repo); return d && { ...d, params: { ...d.params, ...wrapperParams(repo) } }; }`.
  `tools: (d) => ['jdk', ...(hasWrapperParams(d.params) ? ['gradle-wrapper'] : []), ...ANDROID_SDK_TOOLS]`.
- `ensure.ts` `mergeParams`: for `gradleWrappers` and `gradleWrapperRefused`, take the union of the two JSON arrays
  (key `url|sum`, or `dir|reason`). Do not let the "higher version wins" rule touch them.
- New `TOOLS` entry (in the `TOOLS` array next to `gradle`):

```ts
{
  id: 'gradle-wrapper',
  name: 'Gradle wrapper distribution',
  checks: () => [],                   // probe special-cases the id (4.5); nothing of the repository is run
  recipes: () => ({}),
  // userInstall is built per machine in pickResolver (needs the runner's GRADLE_USER_HOME), like the .NET roots
  manual: (p) => `Nothing to install by hand: run the Development environment check on this computer; the runner puts ${names(p)} into its Gradle cache.`,
  undetermined: (p) => refusedOf(p).length
    ? { status: 'failed', detail: refusedOf(p).map((r) => r.reason).join('; ').slice(0, 600),
        fix: 'Set distributionUrl in gradle/wrapper/gradle-wrapper.properties to https\\://services.gradle.org/distributions/gradle-<version>-bin.zip (or -all.zip) and keep the default distributionBase/zipStoreBase, then check again.' }
    : null,
}
```

  Not `versionPinned`: the wrapper's version comes from the repository, so `aom toolchain ensure` never installs it for a
  project that does not use it. If any wrapper of the project is refused, the whole tool is `failed`. It is ready only
  when every wrapper is fine, which keeps the rule simple.

### 4.3 Resolver (`gradleWrapperUserInstall(where)`)

Called by `pickResolver` when `spec.id === GRADLE_WRAPPER_TOOL_ID`, with `where` taken from `EnsureDeps` (4.6).
`planEnvironment` and `ensureTool` therefore get the same plan. For each entry of `gradleWrappers` that does **not**
verify already:

1. Check the URL again with `WRAPPER_URL`. Never trust params without checking.
2. Fetch `ctx.fetchText(url + '.sha256')` and take `sumFromText(text)` as `published`.
3. If `repoSum` is set and `repoSum !== published`, throw
   `UserInstallError('<dir>/gradle/wrapper/gradle-wrapper.properties sets distributionSha256Sum <repoSum>; Gradle publishes <published> for <zipName> (<url>.sha256): refused, nothing was downloaded')`.
   This covers AC 6 before any download.
4. Push an archive
   `{ url, checksum: { algo: 'sha256', hex: published }, format: 'zip', tool: 'gradle-wrapper', version: distName, wrapper: { userHome, stateDir, distName, zipName, hash, version, repoSum } }`.

The `version: distName` (`gradle-8.7-bin`) passes the `[\w.+-]` name check. `toolAction` then labels the approval
`install Gradle wrapper distribution gradle-8.7-bin`, and its hash covers the URL and the checksum.

Return `null` on `win32`, the same as the other resolvers. Throw `UserInstallError('nothing to fetch ...')` only if the
list is empty.

### 4.4 Placement (`placeWrapperDist`), reached from `installArchive`

In `user-install.ts`, add `wrapper?: WrapperTarget` to `Archive`, documented as the one exception to "installs nowhere
but the toolchains root". At the very top of `installArchive`, add
`if (a.wrapper) return placeWrapperDist(a, deps, log);`. `runUserInstall` stays as it is, and the `bins` / `links` steps
do nothing for these archives. Steps inside `placeWrapperDist`:

1. **Guard the target.** Compute `distName` and `hash` again from `a.url` (`WRAPPER_URL` plus `wrapperDistHash`). They must
   equal the values in `a.wrapper`. `userHome` must be absolute and inside `deps.accountHome()`. `stateDir` must be too,
   and must not be inside `userHome`. `H = <userHome>/wrapper/dists/<distName>/<hash>`. Create `wrapper/dists/<distName>`
   with `mkdir` and check it: every part from `userHome` down must be a plain folder under `lstat` (a link there means
   refuse, and the reason names it).
2. **Lock.** Use `withStageLock({ stage: join(stateDir, 'locks'), tool: 'gradle-wrapper', version: distName + '-' + hash }, deps.stageLock, log, ...)`.
   The lock is in the runner-owned folder, so an agent cannot plant a lock there. It also covers two runners, or a DevOps
   check and a shift start, doing the same version at once (the "concurrent shifts" constraint).
3. **Inside the lock.** If `verifyWrapperDist` is ok, log `already in place` and return (R9, no request). Otherwise:
   - **Clean up leftovers.** In `wrapper/dists/<distName>/`, remove every entry named `.<hash>.partial-*` or
     `.<hash>.old-*`. If `H` exists but does not verify (no `.ok`, no record, or changed), rename it to
     `.<hash>.old-<rand>` and remove that after the new copy is in place.
   - **Work folder.** `P = wrapper/dists/<distName>/.<hash>.partial-<pid>-<rand>` (mode 0700), a sibling of `H`. It must not
     be inside `H`, because the wrapper wants exactly one folder there.
   - `deps.download(a.url, join(P, zipName))`, then `fileDigest(..., 'sha256')`:
     - if it differs from `a.checksum.hex`, remove `P` and throw
       `checksum mismatch: refused (gradle-8.7-bin.zip from services.gradle.org has sha256 <got>; Gradle publishes <expected> at <url>.sha256); nothing was kept`;
     - if `repoSum` is set and differs, remove `P` and throw
       `... has sha256 <got>; <dir>/gradle/wrapper/gradle-wrapper.properties sets distributionSha256Sum <repoSum>; nothing was kept`.
   - **List the entries.** Run `deps.exec.run('/usr/bin/unzip', ['-Z1', zip])`. Refuse if any name starts with `/`, contains
     `\`, has a `..` or empty segment, or does not start with `gradle-<version>/`.
   - **Unpack.** Run `deps.exec.run('/usr/bin/unzip', ['-q', zip, '-d', P])` with a 20-minute timeout, as `installArchive`
     does.
   - **Walk `P` with `lstat`.** Refuse any symlink (Gradle distributions contain none) and anything that is not a file or a
     folder. Info-ZIP creates symlinks only after all files are written, so a link cannot be written through first. The
     walk then refuses it. The sha256 check above is the main guarantee; this is a second line of defence.
   - Require `P` to hold exactly `gradle-<version>/` (a folder) and the zip.
   - Write `P/<zipName>.ok` **last**, after everything else in `P`.
   - `renameSync(P, H)`. This single rename is the atomic step: the wrapper sees either no `H`, or a complete `H` with its
     `.ok`.
   - **Record.** Take the tree hash of `H/gradle-<version>` (`rootTreeHash` from `box/tree-hash.ts`, full budget, with the
     shared `DigestCache`) and seed the zip digest. Then write the record
     `<stateDir>/dists.json` → `{ [distName/hash]: { url, zipSha256, tree, at } }` with `writeFileAtomic`
     (`policy/store.ts`).
   - Remove the `.old-*` folder.
   - On any throw: `rm -rf P` in a `finally`.

A kill at any point leaves one of these states:

- `P` is there (a leftover, cleaned up and redone on the next run);
- `H` is there with `.ok` but no record (not verified, so it is redone);
- `H` and the record are both there (done).

`H` with `.ok` is only ever the content of a verified zip.

### 4.5 Verification, readiness and `probe` (R7, R9)

`verifyWrapperDist(d, where, cache)` uses no network:

1. Every part from `userHome` to `H` is a plain folder (`lstat`).
2. `readdir(H)` holds `gradle-<version>` (a folder), `<zipName>` (a file) and `<zipName>.ok` (a file). Besides those, at
   most `<zipName>.lck`, which must be a plain file of at most 4 KiB (the wrapper's own lock). Anything else fails.
3. There is a record for `distName/hash` with the same `url`.
4. The zip's sha256 equals `record.zipSha256`. The digest is kept in memory by `(dev, ino, size, mtimeNs, ctimeNs)`: an
   agent cannot reset ctime, so a change always means reading the file again.
5. `rootTreeHash(H/gradle-<version>)` equals `record.tree`.
6. When `repoSum` is set, `record.zipSha256 === repoSum`. This catches a repository that changes its sum after the
   distribution was placed.

Each failure returns one plain reason:

- `gradle-8.7-bin is not set up yet`
- `an unfinished copy of gradle-8.7-bin was left (it is redone on the next check)`
- `gradle-8.7-bin was changed after the runner put it in place (<first difference>)`
- `the distribution in place does not match distributionSha256Sum in <file>`

In `ensure.ts` `probe`, add a special case next to `docker-daemon` and `dotnet-sdk`: for `GRADLE_WRAPPER_TOOL_ID`, verify
every entry of `gradleWrappers`. The result is `{ ok, version: versions.join(', '), output: reasons.join('; ') }`.
`checkTools`, `ensureTool` (before and after the install) and `planEnvironment` all go through `probe`, so:

- the row reads ready only when the JDK row is ok (a separate tool, already in the stack) and every wrapper verifies;
- the project is ready only when every row is ready, as today.

### 4.6 Wiring

- `EnsureDeps` gets `gradleWrapper?: WrapperHome`. Where the runner builds `EnsureDeps` (`runner.ts`; grep `findRepo:`),
  pass `{ userHome: sharedCacheDir(sharedCacheRoot(paths), 'gradle'), stateDir: join(paths.root, 'gradle-wrapper') }`.
  Add `gradleWrapper` to `RunnerPaths` if that reads better.
- If it is absent (tests, or older callers), the probe reports
  `not set up: this check has no runner Gradle cache`, and `pickResolver` returns a `failed` report with the same text.
- `pickResolver`: `if (spec.id === GRADLE_WRAPPER_TOOL_ID) resolver = deps.gradleWrapper ? gradleWrapperUserInstall(deps.gradleWrapper) : undefined;`.
- `ensureSharedCaches` stays unchanged. `placeWrapperDist` creates `wrapper/dists/...` itself.

### 4.7 Shift start: check again, fetch again (R6)

In `shifts/supervisor.ts`, right after the worktree preparation block (around lines 3210-3225, before the tester build
and before `adapter.start`), for **every shift that has a worktree, resumed ones included, for every runtime**:

```ts
await this.recheckGradleWrappers(s);   // never throws; adds a progress note on a problem
```

1. Build `view = viewOf(projectDir)` (the worktree plus `projectPath`) and run `findWrappers(view)`.
2. For each distribution, run `verifyWrapperDist`. If it is ok, nothing more happens and there is no network request.
3. If it fails **and the record has this `distName/hash` with the same URL** (it was set up and approved before), call
   `placeWrapperDist` again through the default `UserInstallDeps` (the same fetch and checksum path). This is the
   "fetched again when it differs" case. The runner log names what changed.
4. If it fails and there is no record (a version the environment check never set up, for example a card branch that
   raised the wrapper version), **do not fetch**. A new version goes through the environment check and the owner's tool
   policy and approvals, as every other tool does. Add a note to the agent's instructions instead:
   `The Gradle wrapper's distribution gradle-8.9-bin is not set up on this computer, so ./gradlew cannot start in the sandbox; ask DevOps to run the environment check.`
5. A refused wrapper (2.3) adds the plain reason to the same note. Never fetch a refused one.

Put a time limit on it: the whole re-check has the budget `PREPARE_BUDGET_MS`. If a fetch is still running, it stops,
notes it, and the shift goes on.

**Remaining risk (document it):** an agent running at the same time could change the folder after the check. That is
the same trust level as the other shared caches ("Trade-off" in docs/RUNNER.md): the same OS user, the same shared
`cache/`. The check makes sure every shift *starts* with the verified copy.

### 4.8 Host lists (R8)

No change to `REGISTRY_DOMAINS`, `SHELL_DOMAINS`, `harnessAllowedHosts`, the egress proxy, `egress-allow.ts` or
`test-services.ts`. The download runs in the runner process (`fetch` in `defaultDownload`), which is not behind those
lists. Redirects are followed for that one request only. The target path comes from the checked URL, never from the
response URL, and the sha256 is checked whatever host served the bytes.

### 4.9 Web and shared types

The row is a normal `ToolReport` and `CheckedTool` (`tool: 'Gradle wrapper distribution'`, `stack: 'gradle'` or
`'android'`). I expect no change to `packages/shared/src/devops/environment.ts` or
`apps/web/src/pages/project/stack-model.ts`. Change them only if a web test shows the row is not listed.

### 4.10 docs/RUNNER.md (R10)

- A new subsection `#### Gradle wrapper distributions` under "Stack tools". It covers:
  - what is read (the properties as data, 64 KiB at most, root and Gradle roots; gradlew is never run);
  - the allowed address form and the refusals;
  - both checksums;
  - the layout and the hash rule;
  - the atomic placement and cleanup;
  - the record in `<data dir>/gradle-wrapper/`;
  - the shift-start re-check and why a read-only copy is not used (the `.lck` file);
  - what the check reports;
  - that nothing is added to any host list;
  - that it works the same for every runtime and backend (Claude Code, OpenCode, Codex, Gemini CLI; it runs in the runner
    before the session starts).
- In the "Shared package caches" table row for `cache/gradle`, add "plus `wrapper/dists`, set up by the runner".
- In "Stack tools", note the one exception to "installs only into the toolchains folder".

## 5. Files to change

| File | Change |
| --- | --- |
| `apps/runner/src/toolchain/gradle-wrapper.ts` | **new**, 4.1 to 4.5 |
| `apps/runner/src/toolchain/android.ts` | export `gradleRoots` (no behaviour change) |
| `apps/runner/src/toolchain/stacks.ts` | `gradle` and `android` detect/tools; `gradle-wrapper` TOOLS entry |
| `apps/runner/src/toolchain/ensure.ts` | `EnsureDeps.gradleWrapper`, `mergeParams` union, `probe` and `pickResolver` special cases |
| `apps/runner/src/toolchain/user-install.ts` | `Archive.wrapper` and the one early branch in `installArchive` |
| `apps/runner/src/runner.ts` | pass `gradleWrapper` into `EnsureDeps` |
| `apps/runner/src/shifts/supervisor.ts` | `recheckGradleWrappers` at shift start |
| `docs/RUNNER.md` | 4.10 |
| tests | `apps/runner/test/gradle-wrapper.test.ts` (new), additions to `toolchain-ensure.test.ts`, `toolchain-android.test.ts`, `google-maven-hosts.test.ts` |

Do **not** change: `sources.ts` `gradleUserInstall`, the sandbox and egress files, `job-home-caches.ts` (not relevant,
see 2.2), or `ensureSharedCaches`.

## 6. Acceptance criteria → design → test

All network access is stubbed through `UserInstallDeps.fetchText` and `download`, with a counter. Zips are built in the
test with `/usr/bin/zip` or a tiny fixture: `gradle-8.7/lib/gradle-launcher-8.7.jar` plus `bin/gradle`.

| AC | Design | Test (name it in `gradle-wrapper.test.ts` unless stated) |
| --- | --- | --- |
| Root wrapper is set up in `wrapper/dists/gradle-V-bin/<hash>/` with the unpacked copy and `.ok` | 4.2, 4.3, 4.4 | "root -bin": layout, hash `bhs2wmbdwecv87pi65oeuq5iu` for 8.7-bin, one folder in `H`, zip and `.ok` present, check ready |
| Subfolder wrapper (GWP-918 roots) | 2.4 | "subfolder -all": `android/gradlew` plus properties with `-all.zip`; hash `aan3ydargesu18aqyqjwhr3pc` |
| -bin and -all in the wrapper's layout | 2.1 | the two tests above, plus `wrapperDistHash` vectors from 2.1 |
| Other host, scheme, port, user info, query, `..`, encoded characters, other name, bad version: not fetched, with a reason | 2.3, 4.2 `undetermined` | "refusals" table test: each case gives zero `fetchText` or `download` calls and the exact plain reason; also `checkTools` shows a `missing` row with the note |
| Changed file refused, nothing kept | 4.4 | "published sha mismatch": the download serves other bytes; error names both values; `dists/gradle-8.7-bin/` has no `H`, no `.partial-*` and no zip |
| `distributionSha256Sum` mismatch names both values | 4.3 step 3, 4.4 | "repo sum differs": zero `download` calls, message has both values and both sources; second case: published equals repo, but the served bytes differ from both |
| Interrupted download or unpack leaves nothing that counts as complete; next run cleans up | 4.4 | "interrupted": (a) `download` throws partway, so no `H` and no `.ok`, then the next run removes `.partial-*` and completes; (b) a leftover `.<hash>.partial-x` with files; (c) `H` with `.ok` but no record is redone; (d) the unzip step fails |
| Second run makes no request | 4.4 step 3, 4.5 | "second run": counter stays at 0 and the check is ready |
| Check lists the wrapper, ready only with JDK plus verified copy | 4.2, 4.5 | `toolchain-ensure.test.ts`: stack `gradle` with root wrapper lists `jdk` and `gradle-wrapper`, not `gradle`; not ready before, ready after; JDK missing means the project is not ready |
| Tampering handled and documented | 4.7 | "tamper": change a jar in `gradle-8.7/lib`, add a folder in `H`, replace the zip, link `gradle-8.7-bin` elsewhere; each fails `verifyWrapperDist`; `recheckGradleWrappers` fetches again when the record exists, and adds a note without fetching when it does not; a `.lck` file from the wrapper still verifies |
| Host lists unchanged | 4.8 | `google-maven-hosts.test.ts` (or a new test): `REGISTRY_DOMAINS` deep-equals the current list, and `SHELL_DOMAINS` is the same object |
| docs/RUNNER.md describes it, for every runtime | 4.10 | review |
| Real devbox run: `./gradlew --version` works in the builder sandbox without a download | all | manual, after it lands (below) |

Also test:

- unzip refuses names with `..` or an absolute path, and a symlink entry is refused after unpacking (constraint, test plan
  item 10);
- the `parseProperties` escapes (`https\://`, continuation lines, `h`);
- `distributionBase=PROJECT` is refused;
- `mergeParams` takes the union of two repositories' wrappers;
- the existing `gradle` stack without a wrapper still asks for `gradle`.

**Devbox check (AC 13, tester or owner after it lands):** on the first Android wrapper project, run the environment check
and see the "Gradle wrapper distribution" row ready. In a builder shift, `./gradlew --version` should print the wrapper's
version. The egress log should show no request to `services.gradle.org` or GitHub. Also confirm that, after a build, the
next shift's re-check still passes: Gradle writes nothing into `gradle-<V>/` (my expectation; if it does, list that path
in the verification's allowed entries).

## 7. Risks and traps

- **`.lck` file:** the wrapper creates `<zip>.lck` in `H`. Verification must allow exactly that one small file, or every
  shift after the first would fetch again.
- **Exactly one folder in `H`:** never put the work folder or any other folder inside `H`.
- **Properties escaping:** `https\://` is the normal form. A naive `split('=')` yields `https\://...`, which fails the
  strict regex on every real project.
- **Param merging:** `mergeParams` would otherwise keep only one wrapper's JSON. Union it.
- **Tool policy:** the shift-start path only repairs distributions that are already recorded. It never fetches a new
  version, so the tool manager, the approvals and `allowInstall` are not bypassed.
- **Decision 3 exception:** the new `installArchive` branch must check its target itself (4.4 step 1). Keep the branch
  tiny and test that a plan whose `wrapper.hash` does not match its URL is refused.
- **Disk:** an -all distribution is about 200 MB zipped plus the unpacked copy. Old versions are not removed. Deleting
  `<data dir>/cache` is still safe: the record stays, the check shows "not set up", and the next check or shift start
  fetches again.
- **Untrusted text in messages:** echo only the sanitized tokens (2.3).
- Not covered (out of scope): a plain Java (non-Android) Gradle project in a subfolder is not detected by any stack
  today, so its wrapper is not set up either.

## 8. Recommendation

Build 4.1 to 4.10 as one change in the runner. The work is a new module with a narrow hook in `installArchive`, the stack
table rows, the `probe` and `pickResolver` special cases, and a shift-start re-check in the supervisor. Tampering is
handled by checking again and fetching again at shift start, not by a read-only copy, because the wrapper needs to write
its lock file in the distribution folder.
