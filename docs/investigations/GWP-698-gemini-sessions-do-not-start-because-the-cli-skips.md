# GWP-698: Gemini sessions do not start, because the CLI skips the session's settings file

## 1. Question

Every normal Gemini CLI session (work, review, chat, CEO read box) ends at once with exit code 41 on devbox, on CLI 0.65.0 and on 0.74.1.
The questions:
- Why does this happen?
- How can each session get its own sign-in type and instruction file through a channel the CLI really reads, without root, while keeping GWP-77's per-session isolation and the security rules?
- Which other places in the runner rely on the CLI's system settings or system policies?
- What should the user see when the CLI ends with exit code 41?

## 2. Findings

### 2.1 Cause (confirmed in the CLI source at tags v0.65.0 and v0.74.1)

| Step | Source (google-gemini/gemini-cli) | Effect |
|---|---|---|
| The system settings and system defaults files are loaded by `loadSystemFile`. It calls `isFileAndDirectorySecureSync(filePath)` and on failure pushes `Security Warning: Skipping ${fileLabel} file '…': ${reason}` and uses `{}`. | `packages/cli/src/config/settings.ts` | The runner's `GEMINI_CLI_SYSTEM_DEFAULTS_PATH` file lives under `agents/<id>/gemini/aom-sessions/<key>/`, which is never root-owned, so it is dropped. |
| The user file `Storage.getGlobalSettingsPath()` = `homedir()/.gemini/settings.json`, where `homedir()` is `GEMINI_CLI_HOME` when set. It is loaded with plain `load()`, with **no** ownership check. | `settings.ts`, `core/src/utils/paths.ts`, `core/src/config/storage.ts` | The user layer is the channel the CLI reads without root. |
| `validateNonInteractiveAuth` computes `configuredAuthType \|\| getAuthTypeFromEnv()`. | `packages/cli/src/validateNonInterActiveAuth.ts` | With no `selectedType`, the auth type is guessed from the environment. |
| `getAuthTypeFromEnv`: `GOOGLE_GENAI_USE_GCA` gives oauth-personal, then Vertex, then **`GOOGLE_GEMINI_BASE_URL` gives `gateway`**, then `GEMINI_API_KEY` gives gemini-api-key, and so on, else `undefined`. | `core/src/core/contentGenerator.ts` | A key session (base URL set to the bridge) gets `gateway`. A Google-account session gets `undefined`. |
| `validateAuthMethod` has no `gateway` branch and returns `Invalid auth method selected.`. `undefined` gives `Please set an Auth method in your …settings.json …`. | `packages/cli/src/config/auth.ts` (0.65.0 and 0.74.1) | |
| Both errors end with `process.exit(ExitCodes.FATAL_AUTHENTICATION_ERROR)`, which is **41**. | `core/src/utils/exitCodes.ts` | Exit 41, and no request reaches the model. |

So the planner's hypothesis is right, with one addition: **Google-account sessions are broken too** (no auth type at all), not only key sessions.
The same loss removes the session's `context.fileName`, so the session's `GEMINI.aom-<key>.md` would not be read either.

**Devbox reproduction** (for the post-build check; it does not block the card). On the current development build, with `AOM_GEMINI_REAL_BIN` set to 0.65.0 and then to 0.74.1, run `gemini-real.test.ts` ("limits a role without a shell…", "streams a chat reply…").
- Expected before the fix: `exit` code 41, and stderr starting with `Security Warning: Skipping system defaults file '…/aom-sessions/…/settings.json': …` followed by `Invalid auth method selected.`.
- Expected after the fix: both tests pass unchanged.

### 2.2 Other settings channels the CLI offers (0.65.0 and 0.74.1)

- **CLI flags.** None sets a settings file, the auth type or the context file name. The full yargs list was checked: `-m -p -i --skip-trust -w -s -y --approval-mode --policy --admin-policy --acp --allowed-mcp-server-names --allowed-tools -e -l -r --session-file --session-id --list-sessions --delete-session --include-directories -o --raw-output …`.
- **`GEMINI_CLI_AUTH_OVERRIDE`.** It exists in both versions. `settings.ts` reads it, writes it into the *user* `selectedType` for this load, then `delete`s it from `process.env`. It is an internal variable "from relaunch supervisor across exit code 199" and is not documented. It covers only the auth type, not the instruction file name.
- **The context file name** comes from settings only (`setServerGeminiMdFilename(settings.context.fileName)`). There is no flag and no environment variable for it.
- **The workspace layer** (`<cwd>/.gemini/settings.json`) is read when the folder is trusted, and the runner trusts it (`--skip-trust`, `GEMINI_CLI_TRUST_WORKSPACE`). It belongs to the repository, so it is not a channel for the runner.

The only layer the runner can own without root is the **user settings file**. It is the same file for every session of the agent, because `GEMINI_CLI_HOME` is per agent and per account.

### 2.3 Audit: every use of the CLI's system settings or system policies in the runner

| # | Place | What it relies on | Does the CLI read it without root? | Action |
|---|---|---|---|---|
| A1 | `GeminiAdapter.sessionEnv` / `prepareHome` (`gemini.ts:1150`, `:1261`): `GEMINI_CLI_SYSTEM_DEFAULTS_PATH = <own.dir>/settings.json` for every normal session (work, review, chat, CEO read box; Linux and macOS) | system defaults | **No** (skipped) | **Repair** (design §4.1 / §4.2) |
| A2 | `runPrepared` `unsetForShell: [… 'GEMINI_CLI_SYSTEM_DEFAULTS_PATH']` | env hygiene | n/a | The variable is no longer set. Keep the name in the list as a defensive unset. |
| A3 | `buildGeminiCommand` `--admin-policy <own.dir>/aom-policy.toml` (`geminiPolicy`, normal sessions) | admin-tier policy file by flag | **Yes**: `core/src/policy/config.ts` says "Supplemental admin policy paths are NOT subject to strict security checks" (0.65.0 and 0.74.1) | Keep. **Add a fail-closed check (§4.4)**: the CLI drops `--admin-policy` ("Ignoring --admin-policy because system policies are already defined") when the system policies folder holds `*.toml`. |
| A4 | `boxCli.command` `--admin-policy <configDir>/aom-policy.toml` (`geminiBoxPolicy`, DevOps box) | as A3 | **Yes** | As A3: the same check. |
| A5 | GWP-654 (branch, not merged): `geminiBoxSystemSettings` through `GEMINI_CLI_SYSTEM_SETTINGS_PATH = <configDir>.ro/gemini-system.json` | system settings | **No** (skipped; GWP-654 says so itself) | Already repaired by GWP-654: the same pins are in the box's user `home/.gemini/settings.json` (`geminiBoxSettings`), which the runner rewrites at every start, and `<cwd>/.gemini` is masked. Keep it, and add the §5 test that asserts every pin is in the user layer. |
| A6 | DevOps box user settings `home/.gemini/settings.json` with `security.auth.selectedType: 'gemini-api-key'` (`boxCli.command`) | user settings | **Yes** | Nothing to change. The DevOps box was never hit by this bug. |
| A7 | `src/setup/policy-file.ts`, `src/setup/safety-apply.ts` | (the runner's own policy) | n/a | No Gemini or CLI system-policy use (grep: no `gemini`, `/etc/gemini-cli` or `SYSTEM_*` matches). Nothing to do. |
| A8 | `login-runtimes.ts:354`, `login-accounts.ts:141` (terminal sign-in) | `GEMINI_CLI_HOME` only | n/a | Nothing to do. |
| A9 | Default `/etc/gemini-cli/settings.json` (not set by the runner) | system settings of the host | read only if root-owned | Not the runner's file: a host administrator's settings outrank everything, by design. Document it. |

### 2.4 Other findings

- **F1 (stale real test).** In `gemini-real.test.ts` the test "runs a builder in the sandbox…" checks `INSTRUCTIONS-MARKER`. It sets the marker through `adapter.writeInstructions(...)`, which is a no-op (`gemini.ts:931`), and starts with `instructionsMarkdown: ''`. That check cannot pass whatever this card does. It is not one of the two tests the card requires. §5 gives the new instructions test.
- **F2 (wrong side effect of exit 41 today).** `isGeminiAuthFailureText` matches `invalid auth method` and `please set an auth`. A login session that hit this bug was reported as `authFailed`, which marked the owner's Google login expired (`authBad`, `markExpired`). After the fix this cannot happen through a missing auth type. §4.5 keeps a configuration error from marking a login expired.
- **F3 (out of scope, follow-up).** In normal sessions the agent's Gemini home (`<ghome>/.gemini`) stays writable to the session: `extensions/`, `policies/`, `commands/`, and the shared user settings file outside the per-session bind. The CLI loads extension MCP servers and hooks at the **next** start, outside the shell shim. GWP-654 closed this for the DevOps box only. A backlog suggestion is filed. This card makes the user settings the CLI reads read-only (better than today, where the shared `settings.json` is writable by the shell), but does not reset the other folders.

## 3. Options

| Option | What | Works without root on 0.65 + 0.74.1 | Per-session isolation (GWP-77) | Settings not writable by the session | Cost / risk |
|---|---|---|---|---|---|
| **O1. Per-session user settings bound over the user file (Linux)** | Write the session's **whole** settings to `<own.dir>/settings.json` and read-only-bind it at `<ghome>/.gemini/settings.json` inside the session's bubblewrap box. Every box has its own mount namespace, so every session sees its own user file at the same path. | Yes (user layer, no check) | Yes (separate mount namespaces) | Yes (ro bind; unlink/rename of a mount point fails) | Small: one new mount kind in `harness-sandbox.ts`. Linux only. |
| O2. Per-session `GEMINI_CLI_HOME` | Every session gets its own root, with the shared state (chats in `tmp/` for `--resume`, `projects.json`, login copy, skills) linked into the agent's home. | Yes | Yes | Needs extra binds | **Fragile**: the CLI's state files vary by version, `projects.json` is rewritten by rename (it would replace a link), and login refresh and harvest would be per session. Rejected. |
| O3. `GEMINI_CLI_AUTH_OVERRIDE` for the auth type | An environment variable per session. | Yes, but internal and undocumented; the CLI deletes it before it relaunches its child | Auth only, **not** the instruction file name | n/a | Covers half of the problem with an internal API. Rejected. |
| O4. Shared user file written per session, under a start lock | Write the session's whole settings into the shared user file, holding a per-home lock until the CLI has read it (its first `init` event, or its exit). | Yes | Yes at start (settings and memory are read once, before `init`) | Only if the box makes the file read-only | Serialises the *starts* of one agent's sessions. The only way on macOS (Seatbelt has no mount namespace). |
| O5. Instructions in the prompt (stdin) | | n/a | Yes | n/a | Changes the instructions' standing (user turn, not system memory) and repeats them on every resumed turn. Rejected. |

## 4. Recommendation and design

**Linux / WSL (bubblewrap): O1.**
**macOS (Seatbelt, key-only): O4, with the shared user file read-only in the box.**
Both deliver the session's sign-in type and instruction file name through the **user settings layer** (the GWP-654 direction: "session-scoped user-level settings", read-only to the session). Nothing session-specific goes through `GEMINI_CLI_SYSTEM_*` any more.

### 4.1 Settings content (`gemini.ts`)

- Replace the `shared`/`session` split with a function that returns the session's **whole** user settings:
  ```ts
  /** GWP-698: the session's whole user settings (the layer the CLI reads without root): the shared settings, the session's auth
   *  type, and its own instructions file first in context.fileName. */
  export function geminiSessionUserSettings(full: Record<string, unknown>, instructionsName: string): Record<string, unknown> {
    const ctx = (full.context ?? {}) as { fileName?: string[] };
    return { ...full, context: { ...ctx, fileName: [instructionsName, ...(ctx.fileName ?? [])] } };
  }
  ```
  `geminiSessionSettings` can stay exported with `shared` computed as today, because the host file content in §4.2 uses `shared`. If it is removed, check its callers and tests with `aom graph impact geminiSessionSettings`. The merged result must equal today's merge of `shared` and `session` (a unit test pins this).
- `prepareHome` returns `userSettingsFile` (`<own.dir>/settings.json`, holding the whole settings) instead of `defaultsFile`.
- `sessionEnv(input)` loses the `defaultsFile` parameter and **never** sets `GEMINI_CLI_SYSTEM_DEFAULTS_PATH`.
- `buildGeminiCommand` (`agentEnv` extra) explicitly **does not pass** `GEMINI_CLI_SYSTEM_DEFAULTS_PATH`, `GEMINI_CLI_SYSTEM_SETTINGS_PATH` or `GEMINI_CLI_AUTH_OVERRIDE` from the parent or session env. The only exception is the DevOps box's own `systemSettings` input (GWP-654), which stays. A unit test covers this.

### 4.2 Linux: the bind (`harness-sandbox.ts`, `gemini.ts`)

- `HarnessSandboxInput` gets:
  ```ts
  /** GWP-698: a file the runner wrote, shown read-only at another path inside the box (a session's own copy of a CLI's
   *  shared config file). The source must exist; the destination must exist on the host (it is the mount point). */
  fileBinds?: Array<{ src: string; dest: string }>;
  ```
  `harnessMounts` adds `{ kind: 'ro-bind', src, dest }` for each entry and **throws** when `src` or `dest` is missing. It must never create a mount point on the host (fail closed, the GWP-480 lesson). Sorting by destination length puts it after the writable `ghome` bind. The shell shim's nested `bwrap --bind / /` is recursive, so the shell sees the same read-only file.
- `runPrepared` (Linux branch): `sandbox.fileBinds = [{ src: home.userSettingsFile, dest: join(dotGemini(ghome), 'settings.json') }]`. `own.dir` and the instructions file stay read-only binds, as today.
- The host file `<ghome>/.gemini/settings.json` stays and is written with `writeIfChanged(split.shared)`, as today. It is the mount point. No session reads it.
  - Keep it **constant**: Linux detaches a bind in another namespace when its host dentry is renamed over. A runner upgrade that changes the content would detach the bind of a session that is already running. That is harmless, because the CLI reads settings only at start, but the content must not vary per session.
- The settings file of a session is therefore not writable by the CLI or its shell, and two sessions see two different files at the same path. Nothing new is created on the host, so the sweep (`sweepSessionDirs`) needs no change: `<own.dir>` is still under `aom-sessions`, and old runners' folders and `GEMINI.aom-*.md` files are removed as before.

### 4.3 macOS (Seatbelt; key-only, so the auth type is always `gemini-api-key`)

- `runPrepared` seatbelt branch, before the launch: take a per-`ghome` in-process lock (a `Map<string, Promise>` chain, like `withAuthLock`). Under the lock:
  1. write the session's whole settings to `<ghome>/.gemini/settings.json` (`writeFileAtomic`);
  2. put that path in `sandbox.readonly`, so the Seatbelt plan denies writes to it;
  3. start the CLI.
- Release the lock on the first `session` event from `parser.parseLine` (the CLI's `init` line, printed after settings and memory are loaded), on exit, or after 120 s, whichever comes first.
- Instructions: the session's `GEMINI.aom-<key>.md`, as today (read-only).
- Effect: the starts of one agent's sessions are serialised; the sessions themselves run concurrently.
- **Mac QA required.** It does not block the card, as with GWP-570.

### 4.4 Fail-closed check for system policies (A3, A4)

`geminiSystemPoliciesProblem(platform, fs = node:fs): string | null` lists `*.toml` in the system policies folder: `/etc/gemini-cli/policies` on Linux, `/Library/Application Support/GeminiCli/policies` on macOS.
- When there are any, the CLI ignores `--admin-policy`. So `run()` and `boxCli` throw: `the Gemini CLI would ignore the runner's role policy: <dir> holds system policies (<n> files); remove them or use another runtime`.
- `boxMissing` and `sandboxProblem` report the same text, so the runtime report shows it before a shift starts.

### 4.5 Exit code 41 (`gemini.ts`, `process-session.ts`, `harness-devops-box.ts`)

- `ProcessSpec` gets an optional `failureText?: (code: number | null, stderrTail: string) => { text: string; stderr?: string } | undefined`. When it returns a value, the exit error is `[text, exitError?.(), stderr ?? '']` instead of the raw `stderrTail`. Without it, behaviour is unchanged for every other adapter.
- A new pure function in `gemini-stream-parser.ts`:
  ```ts
  export function geminiSignInExit(code: number | null, stderr: string, expected: 'gemini-api-key' | 'oauth-personal')
    : { text: string; stderr: string; configError: boolean } | undefined
  ```
  - It returns `undefined` unless `code === 41`.
  - It drops lines that start with `Security Warning:` / `Warning:` from `stderr`.
  - It picks the CLI's message line, and maps:
    - `Invalid auth method selected` gives "the CLI chose an auth type it cannot use (probably 'gateway', from GOOGLE_GEMINI_BASE_URL)", with `configError: true`;
    - `Please set an Auth method` gives "the CLI found no auth type", with `configError: true`.
  - It adds "the CLI skipped its settings file" when a `Skipping system (defaults|settings) file` warning is present.
  - Text: `Gemini sign-in failed (exit code 41): the Gemini CLI did not accept the <Google Gemini key|Google account> sign-in: <reason>`.
- Wire it in `runPrepared` (normal sessions) and in `boxCli.session` (DevOps box; `HarnessBoxCli.session` gets the same optional `failureText`, passed through by `launchHarnessDevopsBox`).
- `authFailure`: when `geminiSignInExit(...).configError` is true, return `false`, so a runner misconfiguration never marks the owner's login expired (F2). Real token errors still count.

### 4.6 Files to change

- `apps/runner/src/adapters/gemini.ts`: §4.1–§4.5 (`prepareHome`, `sessionEnv`, `buildGeminiCommand`, `runPrepared`, `boxCli`, new `geminiSessionUserSettings`, `geminiSystemPoliciesProblem`). Update the header doc comment (lines 86–102) and the comment at `:1174`.
- `apps/runner/src/sandbox/harness-sandbox.ts`: `fileBinds`.
- `apps/runner/src/adapters/process-session.ts`: `failureText`.
- `apps/runner/src/adapters/gemini-stream-parser.ts`: `geminiSignInExit`.
- `apps/runner/src/box/harness-devops-box.ts`: pass `failureText` from `cli.session` (GWP-654's file; small).
- `docs/RUNNER.md`, "Gemini CLI runtime": replace the `GEMINI_CLI_SYSTEM_DEFAULTS_PATH` text with the user-layer bind, the macOS start lock, and the system-policies check.
- `claude-session-settings.ts`, `runner.ts` sweep: **no change** (verify with the existing sweep tests).

## 5. Tests (acceptance criteria mapping)

A test helper `test/helpers/gemini-effective-settings.ts` models what the CLI reads:
- It reads the user file *as the box shows it*: the `fileBinds` source whose `dest` is `<GEMINI_CLI_HOME>/.gemini/settings.json`, else the host file at that path.
- It **ignores** any file named by `GEMINI_CLI_SYSTEM_DEFAULTS_PATH` or `GEMINI_CLI_SYSTEM_SETTINGS_PATH` (their folders are never root-owned in a test).
- It returns the merged settings.

| AC | Test |
|---|---|
| Cause confirmed and written on the card | Card note posted in this shift (source-level, both tags). Devbox reproduction steps in §2.1. |
| Real CLI 0.65.0 and 0.74.1: the no-shell test and the chat test pass unchanged | `gemini-real.test.ts`, run on devbox after the build (not in the shift). |
| The session's instructions reach the model; two concurrent sessions get their own instructions and sign-in type | **Real** (devbox): a new test in `gemini-real.test.ts` starts session A (org key, `instructionsMarkdown` with `MARK-A`) and session B (Google login with fake creds as in the existing login test, `MARK-B`) of one agent with `Promise.all`. The fake API asserts: A's bodies contain `MARK-A` and not `MARK-B`, and carry the org key; B's bodies contain `MARK-B` and not `MARK-A`, and carry `Bearer ya29.fake-access`. **Unit** (`gemini-adapter.test.ts`, fake launch): the two launches have different `fileBinds` sources, each holding its own `selectedType` and its own `GEMINI.aom-<key>.md` first in `context.fileName`; after B ends, A's files are byte-identical. |
| work, review, chat × workstation key, org key, Google account: each a unit test; the real run covers the workstation key | `gemini-adapter.test.ts`: `it.each` over 9 cases (builder `start`, reviewer `start`, `startChat`) × (`ownKey`, `orgKey`, login). Assert `effectiveSettings(launch).security.auth.selectedType` (`gemini-api-key` / `oauth-personal`) and `context.fileName[0] === geminiInstructionsName(key)`. The real chat test uses the workstation key path (`ownKey`). |
| A unit test fails when a session setting comes only through `GEMINI_CLI_SYSTEM_DEFAULTS_PATH` / `GEMINI_CLI_SYSTEM_SETTINGS_PATH` | The same matrix uses the helper that ignores both: it **fails on the current code** (no `selectedType`). Also assert that `launch.cmd.env` has neither variable for normal sessions, and that every key of `geminiBoxSystemSettings()` is in the DevOps box's user file (`harness-devops-box.test.ts`, A5). |
| The settings file is not writable by the agent; no key or login file is readable from the agent's shell | `harness-sandbox` real-bwrap test (skip without bwrap): with `fileBinds`, inside the box, `cat <dest>` shows the source content, while `echo x > <dest>`, `mv <dest> x`, `rm <dest>` and a write to `<src>` all fail. The host file is unchanged. `harnessMounts` throws on a missing src or dest. In `gemini-adapter.test.ts`, extend the existing checks: `hiddenFromShell` holds the login paths, `cmd.env` has no real key (`AIza…`), `unsetForShell` has `GEMINI_API_KEY`. |
| Other system settings and policy uses are listed and repaired or shown to be read | §2.3 table on the card. A unit test for `geminiSystemPoliciesProblem` (an empty folder gives null; a `*.toml` gives the text; `run()` throws). |
| Exit 41: the error names the sign-in | `gemini-stream-parser.test.ts`: stderr `Security Warning: Skipping system defaults file '…': Parent directory … is not owned by root (uid 0)\nInvalid auth method selected.\n` with code 41 gives text starting `Gemini sign-in failed (exit code 41)`, containing `gateway` and not starting with `Security Warning`. `process-session` test: `failureText` replaces the raw tail. Adapter test: a fake bin that exits 41 gives an `exit` event with that error, and `authFailed` is not set for a login session (F2). |
| The GWP-654 DevOps-box path still works | `harness-devops-box.test.ts`, `box-config-reset.test.ts`, `opencode-devops-box.test.ts` unchanged and green. |
| Real binaries not in the sandbox | Devbox check after the build (section 2.1 steps and the new real test). |

Unchanged behaviour to guard:
- `geminiSessionUserSettings` equals the old shared+session merge.
- The sweep tests in `claude-session-settings.test.ts` still pass: old `aom-sessions/*/settings.json` folders and orphan `GEMINI.aom-*.md` are removed.
- Codex and opencode session dirs are untouched.

F1: the existing "runs a builder" real test sets its marker through the no-op `writeInstructions`. Its check cannot pass, and it is not in this card's criteria. Leave its checks alone. The new concurrent test is the instructions proof. Mention it in the handoff for the devbox run.

## 6. Risks

- **The CLI writes to the user settings file at runtime.** For example, a settings migration of a deprecated key would fail with EROFS on the read-only bind. On 0.65 `saveSettings` catches and logs this. Keep `geminiSettings` free of deprecated keys. The devbox run must show no "Error saving" line and exit 0 on 0.74.1.
- **Bind detached by a host rename** (§4.2). This is why the host file content must stay constant.
- **macOS start lock.** A CLI that never prints `init` holds the lock for 120 s at most. Mac QA after the build.
- **Merge overlap.** GWP-654 adds `maskDirs` beside where `fileBinds` goes, plus `roDir` and `keepState` in `harness-devops-box.ts`. GWP-658 may touch `harness-sandbox.ts`. Both are textual, not semantic, conflicts.
- **Size.** About 250 changed lines in src, plus tests, across 6 modules, including a sandbox mount change: recorded as large.

## 7. Assumptions about unlanded dependencies (GWP-654)

1. GWP-654 merges as on its branch: the DevOps box writes `geminiBoxSettings` (agent settings plus pins, `selectedType: 'gemini-api-key'`) to `home/.gemini/settings.json` at every start, and keeps `GEMINI_CLI_SYSTEM_SETTINGS_PATH` as a redundant layer. If it drops the user-file pins, the A5 test in §5 fails and the pins must move to the user file in this card.
2. GWP-654 adds `maskDirs` to `HarnessSandboxInput` and `roDir` to `HarnessBoxCli.command`. `fileBinds` is a separate field and does not reuse them. If GWP-654 renames them, only the merge changes.
3. `HarnessBoxCli.session` keeps its shape. This card adds an optional `failureText`. If GWP-654 changes the session spec, wire `failureText` into the new shape.
