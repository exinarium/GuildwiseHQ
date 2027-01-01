# Android projects: find them in a subfolder, read the API level, reach Google's library servers

## Question

The first Android project on devbox (guildwise-caller: app in `android/`, plugins named through a version catalog,
`compileSdk { version = release(37) { minorApiLevel = 2 } }`, no `buildToolsVersion`) got an environment check that said
**ready** although nothing of Android was installed, and the builder could not run Gradle. Three faults in
`apps/runner`:

1. `stacks.ts` android stack does not see a plugin named through `alias(libs.plugins.<x>)`, and the subfolder manifest
   `android/app/src/main/AndroidManifest.xml` is deeper than the 3 levels `scanRepoFiles` walks.
2. `androidApi` reads only `compileSdk <number>` and silently falls back to `34`; `androidBuildTools` invents
   `<api>.0.0`.
3. `REGISTRY_DOMAINS` (`adapters/claude-policy.ts`) has Maven Central and the Gradle hosts but not `dl.google.com` and
   `maven.google.com` (where Gradle's `google()` repository lives).

## Findings

### F1. Why guildwise-caller was taken for "no Android"

`scanRepoFiles` lists files in folders up to 3 levels deep. In guildwise-caller `android/app/build.gradle.kts`,
`android/settings.gradle.kts` and `android/gradle/libs.versions.toml` **are** in that list (folder depth 2). Only the
manifests (`android/app/src/main/AndroidManifest.xml`, folder depth 4) are not. The real miss is the plugin test:
`/com\.android\.(application|library)|id\(["']com\.android/` never matches `alias(libs.plugins.app)`; the real id is
only in `gradle/libs.versions.toml` (`app = { id = "com.android.application", version.ref = "agp" }`). The fallback
"manifest + any gradle file" did not fire because the manifest was not in the file list. So no stack was detected at all
(the `gradle` stack looks only at the repository root), no tool was needed, and the verdict was "ready".

### F2. The environment check has no way to say "I could not read what this tool needs"

`ensureTool` (`toolchain/ensure.ts`) probes, installs or reports `needs_access`/`failed`. A tool whose *requirement* is
unknown has no path: today the stack table papers over it with defaults (`androidApi ?? '34'`,
`buildTools ?? '<api>.0.0'`). The verdict (`finishReport`) is `ready` unless a deciding report is `needs_access`,
`failed` or `missing`; `skipped` never blocks. The same tool table is also evaluated read-only by `checkTools`
(inspect, `repo-inspect`) and by `planEnvironment` (grouped approvals). All three must honour an "unknown" state.

### F3. The Android API level forms in the wild

| Form | Example | Today |
| --- | --- | --- |
| Classic number | `compileSdk 34`, `compileSdk = 34`, `compileSdkVersion 34`, `compileSdkVersion(34)` | read |
| Classic string | `compileSdkVersion "android-34"` | fallback 34 (silently right or wrong) |
| Minor (AGP 8.x) | `compileSdkMinor = 1` next to `compileSdk = 36` | minor lost |
| Block (AGP 8.13+/9) | `compileSdk { version = release(37) { minorApiLevel = 2 } }` (one or several lines) | fallback 34 (wrong) |
| Catalog | `compileSdk = libs.versions.compileSdk.get().toInt()`, `release(libs.versions.sdk.get().toInt())` | fallback 34 |
| Root ext / property (React Native and older templates) | `compileSdkVersion rootProject.ext.compileSdkVersion` with `ext { compileSdkVersion = 35 }` in the root `build.gradle`; `property("android.compileSdk")` with `gradle.properties` | fallback 34 |
| Convention plugin / buildSrc constant | `compileSdk = Versions.compileSdk`, `id("myorg.android.application")` | fallback 34 |

The SDK package of a minor level is `platforms;android-<major>.<minor>` (Android 16 QPR2 = `platforms;android-36.1`,
see developer.android.com "Set up the Android 16 QPR2 SDK"); minor 0 or no minor is `platforms;android-<major>`. So
guildwise-caller needs `platforms;android-37.2`.

`buildToolsVersion` forms: `buildToolsVersion "34.0.0"`, `buildToolsVersion '34.0.0'`, `buildToolsVersion = "34.0.0"`,
`buildToolsVersion("34.0.0")`, and a catalog reference `libs.versions.buildTools.get()`. When absent the Android
Gradle plugin (AGP) uses its own default build-tools, which depends on the AGP version (guildwise-caller: AGP 9.5.3 from
`[versions] agp`). No file in the repository states that number, so it must not be invented.

### F4. Host lists per runtime

`REGISTRY_DOMAINS` in `adapters/claude-policy.ts` is the single source:

- **Claude Code**: `buildShiftSettings` puts `REGISTRY_DOMAINS` in `sandbox.network.allowedDomains` only when the role
  has the `shell` tool and the profile is not `offline` (line ~689); no-shell roles get only the IPC endpoint.
- **harness box (opencode, Codex on Linux harness mode, Gemini CLI)**: `harness-session.ts` re-exports it as
  `SHELL_DOMAINS`; `harnessAllowedHosts` adds it unless `noShellHosts` (the read boxes set it in `codex.ts:2404`,
  `gemini.ts:2205`, `opencode.ts:1058`). `sandbox/egress-proxy.ts` only enforces the `allowedHosts` it is given.
- **macOS harness launch** (`box/macos-launch.ts:251`) and **DevOps harness box** (`box/harness-devops-box.ts:608`)
  use `SHELL_DOMAINS` directly.
- **Codex native profile (macOS)**: network off for the shell, no per-domain list: nothing to add.
- `devops/dependency-install.ts` `DEFAULT_REGISTRY_HOSTS` is the npm/yarn registry check for `aom devops install`
  (JavaScript lockfiles), not a shell library-server list: unchanged.

So adding the two hosts to `REGISTRY_DOMAINS` reaches every runtime; no runtime keeps its own copy. Tests that pin the
exact list and must be updated with it: the four golden files in `apps/runner/test/fixtures/session-policy/`
(`shift-builder.json`, `shift-tester.json`, `shift-reviewer.json`, `mention-builder.json`; record again with
`UPDATE_GOLDEN=1` or edit by hand, lists are sorted) and the inline snapshot in `test/box-work-dirs.test.ts:763`. Tests
that spread `REGISTRY_DOMAINS`/`SHELL_DOMAINS` (`card22-texts`, `test-services`, `tester-sandbox`,
`gate-fixes-3-units`, `ceo-read-box-harness`) follow automatically.

## Options

**Deeper detection.**

- A. Raise `MAX_DEPTH` for everyone. Rejected: slows every scan, changes other stacks (the card forbids it).
- B. A second, Android-only directory walk to depth ~6 for marker files. Works, but still walks folders and needs its
  own budget.
- C. **Follow Gradle's own structure** (recommended): the Gradle roots are the folders of `settings.gradle(.kts)` already
  in the 3-level list; their `include(...)` lines name the modules; each module's build script and
  `src/main/AndroidManifest.xml` are read **by path** through `repo.read` (null = absent). No directory is walked, so the
  cost is a handful of file reads per module, zero for a repository without a Gradle file, and `node_modules`, `.git`,
  `build` and `.gradle` are never entered. `detect.ts` and `RepoView` need no change.

**Unknown requirement in the check.**

- A. Keep defaults but log a warning. Rejected: the card forbids silent guessing and the check must not say ready.
- B. Put the failure in the detection and special-case Android in `ensure.ts`. Works, but hard-codes a stack in the
  engine.
- C. **A data hook on `ToolSpec`** (recommended): `undetermined(p)` returns `failed` (requirement unreadable, with the
  file and what to do) or `skipped` (nothing to check: the build supplies it), evaluated before any probe or install in
  `ensureTool`, `checkTools` and `planEnvironment`. The engine stays table-driven (as the file header demands) and the
  next stack with the same need reuses it.

## Recommendation and design

### D1. New module `apps/runner/src/toolchain/android.ts`

Like `playwright.ts`/`dotnet.ts`: pure functions, no I/O beyond `RepoView.read`.

```ts
export function detectAndroid(repo: RepoView): Detection | null;
// exported for unit tests
export function gradleIncludes(settings: string): Array<{ name: string; dir: string }>;
export function catalogOf(toml: string): { plugins: Map<string, string>; versions: Map<string, string> };
export function readCompileSdk(script: string, ctx: LookupCtx): { api?: string; raw?: string };
export function readBuildTools(script: string, ctx: LookupCtx): string | undefined;
export const platformPackage = (api: string) => `platforms;android-${api}`;
```

Steps of `detectAndroid`:

1. **Gradle roots**: the folders of every `settings.gradle` / `settings.gradle.kts` in `repo.files` (at most 5, shallow
   first). When there is none, a root `build.gradle(.kts)` (or the shallowest build scripts in `repo.files`) is a
   single-module root. No Gradle file at all: return `null` at once (no extra read).
2. **Modules** per root: `gradleIncludes` on the settings text with comments removed (`/* */`, and `//` not preceded by
   `:` so `https://` survives). Accept `include(":app", ":wear")`, `include ':app', ':lib'`, several `include` lines,
   nested `":feature:login"` -> `feature/login`, and `project(":x").projectDir = file("path")`. Ignore `includeBuild`.
   **Refuse** any module path that is absolute, has a `..` segment, or passes through a `SKIP_DIRS` name (export
   `SKIP_DIRS` from `detect.ts` and reuse it): `repo.read` joins paths onto the root, so a `..` would read outside the
   repository. Cap at 64 modules per root. The root folder itself is also a module.
3. **Per module** (`<root>/<dir>`): read `build.gradle.kts`, else `build.gradle`; check `src/main/AndroidManifest.xml`
   with `repo.read(...) !== null`.
4. **Catalog** per root: `<root>/gradle/libs.versions.toml`. `catalogOf` is a small line parser that tracks the
   `[versions]` and `[plugins]` tables; a plugin value is `"com.android.application:9.5.3"`, `"com.android.application"`
   or `{ id = "com.android.application", ... }`. Keys are normalised like Gradle's accessors (`-`, `_` -> `.`), so
   `android-application` matches `libs.plugins.android.application`.
5. **Android plugin in a script**: the existing direct test (quoted or unquoted `com.android.application` /
   `com.android.library`, `id("com.android…")`, `apply plugin:`) **or** `alias(<cat>.plugins.<key>)` whose key maps to
   `com.android.application` or `com.android.library` in the catalog. A module is an *Android module* when its script
   applies the plugin (not only `apply false`), or when it has `src/main/AndroidManifest.xml` (plugin applied by a
   convention plugin). A root script with only `alias(...) apply false` is evidence too, but needs no compileSdk.
6. **Not Android**: no Android module and no Android plugin anywhere. A manifest anywhere else (`docs/AndroidManifest.xml`,
   `samples/AndroidManifest.xml` outside a module source set) no longer counts: today "any manifest + any gradle file"
   does, which is the stray-manifest false positive of the card.
7. **Detection**: `{ id: 'android', name: 'Android', evidence: <first script that applies the plugin, else the
   manifest>, params }` with

   | Param | Meaning |
   | --- | --- |
   | `androidApi` | highest readable level over the Android modules: `34`, `37.2` (minor only when > 0) |
   | `androidApiFrom` | the file it was read from |
   | `androidApiUnread` | set when an Android module's level cannot be read: `<file>: <raw text, max 80 chars>` or `<file>: no compileSdk` (first such module) |
   | `buildTools` | highest `buildToolsVersion` read; absent when none is set |
   | `buildToolsFrom` | its file |
   | `agpVersion` | the catalog's AGP version when the plugin entry has `version.ref`/`version` (for the message only) |

   Params stay strings (`Params` type); `mergeParams` in `ensure.ts` already keeps the higher dotted number, so
   `37.2` beats `34` when MAUI and native Android share a repository.

`readCompileSdk` (on one script, comments removed), in this order:

1. Block: find `compileSdk\s*\{`, take the balanced `{...}` (brace scanner, at most 600 chars); inside,
   `release\(\s*(<int>|<ref>)\s*\)` gives the major and `minorApiLevel\s*=\s*(<int>|<ref>)` the minor.
   `preview(...)`/`addOn(...)` or anything else in the block: unreadable, `raw` = the block text.
2. Assignment/call: `\bcompileSdk(?:Version)?\b\s*(?:=|\()?\s*(<value>)`, where the value is an int, `"android-<n>"`
   (or `"android-<n>.<m>"`), or a reference. `compileSdkMinor\s*=\s*(<int>|<ref>)` adds the minor.
3. References resolved through `LookupCtx`: `<cat>.versions.<key>.get()` (with or without `.toInt()`/`.toInteger()`) via
   the catalog `[versions]`; `rootProject.ext.<k>`, `rootProject.ext["k"]`, `rootProject.extra["k"]`, `ext.<k>`,
   `extra["k"]`, `property("k")`, `providers.gradleProperty("k")` via `<k>\s*=\s*<int>` in the root `build.gradle(.kts)`
   (ext block) or `k=<int>` in `<root>/gradle.properties`. A value that resolves to a non-integer is unreadable.
4. Anything else (`Versions.compileSdk`, a variable): unreadable with `raw` = the text after `compileSdk`.

`readBuildTools`: `\bbuildToolsVersion\b\s*(?:=|\()?\s*["']([\d.]+)["']` or a catalog reference resolved the same way.

### D2. `stacks.ts`

- `android` stack: `detect: detectAndroid` (import from `./android.ts`); `tools` unchanged
  (`['jdk', ...ANDROID_SDK_TOOLS]`).
- **Remove** `androidApi = p.androidApi ?? '34'` and `androidBuildTools = p.buildTools ?? ...`. The specs read
  `p.androidApi` / `p.buildTools` only after `undetermined` has let them through (use a small `must(p.androidApi)`
  helper that throws, so a future path without the hook fails loudly instead of printing `android-undefined`).
- `android-platform`: `checks`/`recipes`/`manual` use `platforms;android-${p.androidApi}` (so `android-37.2`), and

  ```ts
  undetermined: (p) =>
    p.androidApi && !p.androidApiUnread ? null : {
      status: 'failed',
      detail: `Android API level unknown: ${p.androidApiUnread ?? 'no compileSdk found'} could not be read`,
      fix: 'Set compileSdk to a number or release(N) { minorApiLevel = M } in that build script (or a [versions] entry of gradle/libs.versions.toml), or install the platform yourself: sdkmanager "platforms;android-<level>", then check again.',
    },
  ```

  When some modules are readable and one is not, the detail also names the readable level (`... ; android-37.2 read
  from android/app/build.gradle.kts`). The check stays failed: it cannot know what the unreadable module needs.
- `android-build-tools`:

  ```ts
  undetermined: (p) => p.buildTools ? null : {
    status: 'skipped',
    detail: `buildToolsVersion is not set${p.androidApiFrom ? ` in ${p.androidApiFrom}` : ''}: the Android Gradle plugin${p.agpVersion ? ` ${p.agpVersion}` : ''} uses its default build-tools`,
  },
  ```

  `skipped` never decides the verdict (as today for Playwright on an unsupported platform).
- **MAUI keeps its behaviour**: `dotnetMaui.detect` sets `androidApi` from the target framework or the documented .NET
  release default (unchanged `androidApiOfTfm`), and now also `buildTools: \`${api}.0.0\`` explicitly, which is the .NET
  for Android default `AndroidSdkBuildToolsVersion` and exactly what the generic default produced before (so the MAUI
  install test in `toolchain-ensure.test.ts:183` still expects build-tools 34.0.0). When the MAUI target framework comes
  from a property (`tfms` empty) or gives no level, set `androidApiUnread: '<csproj>: the Android target framework
  comes from a property'`: this was the silent 34 on the MAUI path and becomes the same "unknown" failure.

### D3. `types.ts` and `ensure.ts`

```ts
// ToolSpec
/**
 * The repository's requirement for this tool cannot be read (`failed`: the file and what to set) or there is nothing to
 * check because the build supplies it (`skipped`). Evaluated before any check or install; null: go on as usual.
 */
undetermined?: (p: Params) => { status: 'failed' | 'skipped'; detail: string; fix?: string } | null;
```

- `ensureTool`: right after the `after` blocker and the `allowInstalls === false` guard:
  `const u = spec.undetermined?.(params); if (u) { log(\`${spec.name}: ${u.detail}\`); return { ...base, ...u }; }`.
  The verdict then is `failed` and the summary reads e.g.
  `Not ready: Android SDK platform (Android API level unknown: android/app/build.gradle.kts: compileSdk = Versions.sdk could not be read)`.
- `checkTools`: `failed` -> `state: 'missing'` with `note: detail`; `skipped` -> `continue` (as the Playwright skip).
- `planEnvironment`: `failed` -> `problems.push(\`${spec.name}: ${detail}\`)`; `skipped` -> `continue`.
- No change in `finishReport`; callers `inspect.ts`, `prepare-worktree.ts`, `starter-run.ts`, `cli.ts`, `runner.ts`
  (`toolchainEnsure`) only see new param keys on the Android detection (they do not read them).
  `devops/requests.ts` `devopsBoxNote` does not read the Android params (checked: no reference).

### D4. `adapters/claude-policy.ts`

Add `'dl.google.com'` and `'maven.google.com'` to `REGISTRY_DOMAINS` right after `'services.gradle.org'` and extend the
doc comment ("... Maven Central, Gradle and Google's Maven for Android ..."). Exact hosts, no wildcard. Nothing else:
the no-shell / offline / `noShellHosts` paths already drop the whole list.

### D5. Docs

- `docs/RUNNER.md` around line 4915: "**native Android** (the Android application or library plugin in a Gradle build
  script, named directly or through `gradle/libs.versions.toml`, at the root or in a subfolder: the modules named in
  `settings.gradle(.kts)` are read by path, so `android/app/src/main/AndroidManifest.xml` is found without a deeper
  scan; a manifest outside a module's `src/main` does not count)".
- Line ~4930: the platform comes from `compileSdk` in the classic, string, catalog, root-`ext`/`gradle.properties` and
  block forms (`release(37) { minorApiLevel = 2 }` -> `platforms;android-37.2`); an unreadable level makes the check
  `failed` with the file named, never a default; build-tools from `buildToolsVersion`, else "the Android Gradle plugin's
  default applies" (`skipped`, no install); MAUI: the target framework or the .NET release default, build-tools
  `<API>.0.0` (the .NET for Android default).
- Line ~3560 (`sandbox.network` row): "Maven/Gradle, Google's Maven (`dl.google.com`, `maven.google.com`)".
- `docs/STACK-CATALOGUE.md` has no Android or host-list text (checked): no change.

## Acceptance criteria -> design -> test

| AC | Design | Test (apps/runner/test) |
| --- | --- | --- |
| Root project, plugin named directly (Groovy and Kotlin) | D1 step 5 direct test | `toolchain-detect.test.ts` new `describe('android')`: `settings.gradle` + `app/build.gradle` with `id 'com.android.application'`; same with `.kts` and `id("com.android.library")` |
| Version catalog alias | D1 steps 4-5 | fixture `app/build.gradle.kts` `alias(libs.plugins.app)` + `gradle/libs.versions.toml` `app = { id = "com.android.application" ... }`; a second with `com.android.library` and the string notation |
| App in a subfolder | D1 steps 1-3 | fixture shaped like guildwise-caller: `android/settings.gradle.kts` `include(":shared", ":app")`, `android/app/build.gradle.kts`, `android/app/src/main/AndroidManifest.xml`, `android/gradle/libs.versions.toml`; assert detected, evidence `android/app/build.gradle.kts`, `androidApi` `37.2`; plus a `mobile/client/android/...` variant where the module script is deeper than 3 levels and only reachable through `include` |
| Negatives | D1 step 6 | iOS-only (`App.xcodeproj/project.pbxproj`, `Podfile`), plain Java Gradle (`settings.gradle` + `app/build.gradle` with `id 'java'`), Maven (`pom.xml`), Java Gradle + `docs/AndroidManifest.xml`: `ids()` has no `android` |
| API level forms and catalog | D1 `readCompileSdk` | unit tests of `readCompileSdk` for each row of F3: 34 (three classic forms, `"android-34"`), block one-line and multi-line -> `37.2`, block without minor -> `37`, `compileSdkMinor`, catalog reference, `rootProject.ext` + root `ext {}`, `gradle.properties` |
| buildToolsVersion / plugin default | D1 `readBuildTools`, D2 build-tools `undetermined` | Groovy and KTS forms read; absent -> `ensureEnvironment` report for "Android build-tools" is `skipped` with "default" in the detail and no `build-tools;` install call |
| Unreadable level: file named, not ready, no 34 | D2 platform `undetermined`, D3 | `toolchain-ensure.test.ts`: `compileSdk = Versions.sdk` -> `state` `failed`, summary contains the file name and "unknown", no exec call contains `android-34`; `checkTools` returns `missing` with the note; `planEnvironment` lists it in `problems`. Also a static guard: `stacks.ts` source has no `?? '34'` (optional) |
| Hosts per runtime, shell only | D4 | `sandbox-caches.test.ts` (or a new `google-maven-hosts.test.ts`): Claude `buildShiftSettings` builder has both, a no-shell role and an offline reviewer have neither; `harnessAllowedHosts` with and without `noShellHosts` (covers opencode, Codex harness, Gemini, which all launch through it); one launch-capture test per adapter (`host.launch` stub as in the existing adapter tests) asserting the launch's effective hosts for a builder contain both and the read box does not; golden files and `box-work-dirs` snapshot updated |
| 3-level depth unchanged, no slowdown | D1 reads by path only; no change to `scanRepoFiles` | existing `scanRepoFiles` depth test unchanged; new test: a tree with `node_modules/react-native/ReactAndroid/src/main/AndroidManifest.xml` + `build.gradle` and a big generated `node_modules` — not detected as Android, and a spy `RepoView` (wrapping `viewOf`) shows no `read` of a path containing `node_modules`, `.git`, `build`, `.gradle` or `..`; a `settings.gradle` with `include '../x'` is ignored |
| Docs | D5 | review |
| Existing suites green | MAUI keeps `buildTools` explicitly (D2) | run `toolchain-detect`, `toolchain-ensure`, `stack-catalogue-runner`, `repo-inspect`, `starters-real`, `session-policy-golden`, `sandbox-caches`, `test-services`, `tester-sandbox`, `ceo-read-box-harness`, `gate-fixes-3-units`, `box-work-dirs`, `card22-texts` |

The existing test `toolchain-ensure.test.ts:374` (`compileSdk 35`, no `buildToolsVersion`) expects build-tools
`35.0.0` installed through `androidSdkInstalls(m, installer, '35', '35.0.0')`. Under the new rule build-tools is
`skipped` there; update that test to assert `skipped` (or add `buildToolsVersion "35.0.0"` to its fixture and keep the
install assertion, then add a separate absent case). This is the intended change, not a regression.

## Risks

- **Build-tools at build time.** With no `buildToolsVersion`, AGP downloads its default build-tools on the first build
  into the SDK folder. If the SDK lives in the toolchains folder, agents may only read it, so that download fails inside
  the builder's sandbox with a Gradle message naming the package; DevOps then installs it. The card forbids naming a
  number the repository does not state, so this is accepted and documented; a follow-up could read AGP's default from
  the plugin after a first sync. The optional devbox check in the card ("names build-tools 36/37") will instead show
  "the Android Gradle plugin 9.5.3 uses its default build-tools".
- **Several compileSdk levels** in one build (app 35, library 34): only the highest platform is checked, as today
  (single `androidApi` param). Pre-existing, out of scope.
- **Projects that were silently fine with 34** (compileSdk from a `buildSrc` constant or convention plugin) now fail the
  check with a clear message until the owner sets the level or installs the platform. That is the card's "no silent
  guessing"; the React Native and catalog patterns are resolved, which covers the common templates.
- `..` in an `include` path would let `repo.read` leave the repository: refused in D1 step 2 and tested.
- A Gradle root deeper than 3 folder levels (settings file itself not in the list) is still not found; the project path
  setting (Project settings, Repositories) covers it.

## Size

Roughly 250-350 changed lines of product code (new `android.ts` ~180, `stacks.ts`, `types.ts`, `ensure.ts`,
`claude-policy.ts`) plus tests and fixtures: large for one card, one module area (`apps/runner/src/toolchain` and one
constant).
