# GWP-652: a read-only `aom file` command, so a woken CEO on Codex can read project files

Repository GuildwiseHQ, `apps/runner` (plus one line in `packages/shared`). Base: `development` at `21dbeb57e`.
This is option D of the GWP-625 design (`docs/investigations/GWP-625-card-79-ada-s-read-box-on-opencode-the-gemini-cli.md`,
section 4). **Design first: the owner approves this design before the build starts.**

Part 1 of the parent brief (opencode: every role gets the `external_directory` allow-list for `readDirs`) is card **GWP-651**,
in the same group (`read-folders`). The builder does GWP-651 first. This design covers only the Codex part. It does not touch
`opencode.ts`.

## 1. The question

Codex reads files only through its shell. A woken CEO's shell on Codex runs only `aom` (the Q68 aom-only shim, hardened by
GWP-638). So GWP-625 left Codex without a read box: `CodexAdapter.ceoReadBoxMissing()` returns a fixed reason, and a Codex CEO
shift always runs restricted, with no project code.

What read-only `aom` command lets her read project files and reference repositories? It must run inside the box so the masks
apply, read only the shift's folders, refuse links, `..`, secrets and sign-ins, cap the size, and write nothing. And no other
runtime or Codex role may change.

## 2. Findings

### 2.1 `aom` already runs inside the Codex box

- A Codex harness session runs the whole CLI in bubblewrap (`launchInHarnessSandbox`). Every command Codex starts goes through
  the shim that replaces `/bin/bash` and `/usr/bin/bash` (`replaceShell`). The shim runs the command in a **nested** bwrap that
  adds the `hiddenFromShell` masks (Codex's `auth.json`), and `--unsetenv` removes `CODEX_API_KEY` and `CODEX_HOME`
  (`sandbox/harness-sandbox.ts:348-380`).
- `aom` is the runner's script from the read-only `bin` folder. It reaches the runner over the IPC socket, which is bound
  read-only into the box. So an `aom` process started by Codex **is** a process inside the box. It sees the box's file system:
  - the read dirs are bound read-only;
  - every secret file in them is `/dev/null` (`scanMasksFor`), and a dependency folder too big to scan is an empty tmpfs;
  - any sign-in folder of the real home inside a bound folder is masked (`homeSecretsOf`, lines 301-311);
  - the real home is not bound;
  - a clone too big to scan is not bound at all.
- Contrast: on Claude Code, `aom` is in `excludedCommands` (`claude-policy.ts:779 aomExcluded`). There it may run **outside**
  the agent's sandbox, which is why `confinedReader` (`aom-cli.ts:4209`) exists. **A file-reading verb must therefore never be
  usable where `aom` can run unsandboxed.** Section 3 makes this the core of the choice.

### 2.2 The aom-only shim already lets the new verb through

`aomOnlyPrologue.aom_valid` (`harness-sandbox.ts:398-419`) accepts any command that starts with `aom ` and is made of plain
words or quoted words. `aom file read apps/x.ts --from 120` and `aom file read 'dir with space/a.md'` both pass. `X=1 aom …`,
`env aom …`, pipes and redirects are refused, so **the agent cannot set an environment variable for `aom`**. The shim needs
no change, and "the aom-only shell must not gain any other program" holds trivially.

### 2.3 The Codex CEO launch today (restricted)

- `CodexAdapter.start` → `startCeo` → `runHarness` → `runHarnessIn` (`codex.ts:1353, 1818, 1852`).
- `harnessCeoProfile` perms have no `shell`, so `aomOnly` is true: the launch gets `aomOnlyShell`, `replaceShell` and the env
  strip.
- `harnessSpec` already passes `input.readDirs` as the box's `readDirs`. For a restricted CEO that list holds only the vaults.
- A Codex CEO is refused outside the harness box (`startCeo`: `!harness` throws). It never runs in Codex's own sandbox or on
  macOS.
- The supervisor asks `adapter.ceoReadBoxMissing()` (`supervisor.ts:3010-3016`). Only when that returns `null` does it resolve
  the clones, put them in `readDirs` and set `ceoReadBox`/`ceoReadClones` (`:3463`). It also appends `HARNESS_READ_BOX_NOTE`
  for non-Claude runtimes (`:3075`).
- `ceo-read-box.ts` already has the shared helpers that opencode and Gemini use: `isCeoReadBoxShift`, `harnessReadBoxMissing`,
  `ceoReadBoxFallback` and `warnReadBox`.

### 2.4 Reusable pieces

| Need | Existing code |
| --- | --- |
| Secret file names | `isScanSecretFileName` (`read-only-dirs.ts:106`): `SECRET_FILE_GLOBS` plus `*.env`, `*.tfvars`, `.pgpass`, `.htpasswd`. It is the same list the box masks with. |
| Sign-in names | `HOME_SECRET_ENTRIES` (`devops/home-secrets.ts:12`): `.ssh`, `.aws`, `.codex`, `.claude`, `.config/gh`, … (globs with `*`). The module imports only `node:fs` and `node:path`. |
| `.git/config` may carry a token | `scanCloneEntries` already leaves out `config` and `config.worktree` of `.git` (`read-only-dirs.ts:207`). |
| Separator-aware containment | `underRoot(child, root)` (`box/folder-check.ts:56`). |
| Safe open | `readBoxFile` (`folder-check.ts:396`): realpath under base, `O_NOFOLLOW\|O_NONBLOCK`, regular file, size cap. Its pattern is reused. Its error text ("your working folder") and whole-file read do not fit, so it is not called directly. |
| Runner-local RPC answered without the server | `fetch.pinned`, `devops.repair` (`supervisor.ts:4699, 4742`). The method name must be in `RpcMethodSchema` (`packages/shared/src/protocol/ipc.ts`). |
| Real-box test with a real `aom` and a real IPC | `aom-sandbox-real.test.ts` builds `dist/aom.mjs` with esbuild and runs an `IpcServer` with `issueShiftCredential`. `aom-only-shell.test.ts` covers the real-bwrap Codex box shape. |

### 2.5 A gap that exists today (not caused by this card, see 6 and 9)

Codex 0.163's `exec_command` takes a `shell` argument (GWP-622 report, line 63: `exec_command({cmd, shell: "/usr/bin/python3"})`
runs `<shell> -c cmd`). The response gate that refuses it (`box/codex-exec-gate.ts`) is applied only in the DevOps box. In an
aom-only Codex box the shim replaces only bash, so a model that asks for `shell: "/usr/bin/python3"` (or `/bin/sh` where that
is dash) gets a full program.

With the read box, the **box** still holds every boundary this card's acceptance criteria name:
- read-only binds, so no write;
- `/dev/null` over secrets;
- no real home, so no sign-ins;
- only the bound folders exist, so no outside path;
- `noShellHosts`, so the only egress is Codex's own `cliHosts`.

What the gap loses is only "the shell runs only aom", which is the second layer. It is already open today for every
aom-only Codex session (chats, roles without `shell`). I file it as a backlog suggestion (section 9). It does not block this
card, and this card does not widen it.

## 3. Options

### How the verb learns its folders, and how it is kept to the box

| Option | What | Verdict |
| --- | --- | --- |
| A. Environment variable (`AOM_READ_DIRS`) set by the Codex adapter | Simple. The aom-only shell cannot set variables. | **Rejected.** `aom` is the same program for every role. On Claude Code it can run outside the sandbox (`excludedCommands`), and a builder with a full shell could run `AOM_READ_DIRS=/ aom file read ~/.aws/credentials`. The name check would catch that one file, but not "any file on the machine". An escape hatch. |
| B. Env var plus an "am I in the box" marker (for example `/run/aom-real-bash` exists) | Closes A on hosts. | Rejected. Brittle: it relies on a box path meaning "box", and the marker also exists in non-aom-only Codex boxes. |
| **C. Runner grant over IPC (chosen)** | `aom file` asks the runner `file.roots` with its shift token. The runner answers only for a session whose adapter marked it `inBoxReadRoots`. Only the Codex CEO read box sets that, and only for an aom-only harness launch. Every other session gets "not available". `aom` then reads **locally, inside the box**. | **Chosen.** Tamper-proof: the token maps to one session, and neither env nor arguments widen it. Works only where the masks apply. Other runtimes unchanged. Small: 1 shared line, ~10 supervisor lines, 1 type field. |
| D. The runner reads the file on the host and returns it | No in-box code. | **Rejected** by the card: on the host the box masks do not apply. |

### What the verb offers

| Option | Verdict |
| --- | --- |
| `aom file read` + `aom file list` | **Chosen**, as the card's example. Enough to navigate a tree and read code. |
| + `aom file search` (grep) | Out of scope: a second, larger surface with its own limits. Backlog suggestion (section 9). |

### Working folder

**Included.** The roots are `[input.cwd, ...input.readDirs]`. For a woken CEO, `cwd` is her scratch, where Codex's
`apply_patch` writes her notes. Reading back her own files is harmless, and it is useful (a draft, a downloaded log). Everything
in it is already hers. Secret names stay refused there too.

### Size

Codex truncates long tool output in the middle. So one call prints a bounded **window**, and the agent pages with `--from`:

- **File limit: 4 MiB.** A larger file is **refused** with
  `<path> is <n> MiB, above the 4 MiB read limit of aom file read: not read`.
- **Window per call: at most 250 lines and at most 16 KiB of text**, whichever comes first. Default `--from 1 --lines 250`.
  `--lines` is capped at 250. When the window ends before the file does, output is **truncated** at a line boundary with the
  trailer `… truncated: lines <a>-<b> of <N> shown; continue with: aom file read <path> --from <b+1>`.
- **Binary** (a NUL byte in the first 8 KiB): refused with `<path> is a binary file: not shown`.
- `list`: at most 500 entries, then `… <k> more entries not shown`.

These are exported constants (`FILE_READ_MAX_BYTES`, `FILE_READ_MAX_LINES`, `FILE_READ_WINDOW_BYTES`, `FILE_LIST_MAX`), so the
devbox check can tune them in one place.

## 4. Design

### 4.1 Command surface

```
aom file read <path> [--from <line, ≥1>] [--lines <n, 1-250>]
aom file list [<dir>]
```

- `<path>` is absolute, or relative to the process's working directory (Codex's `workdir`, the shift's `cwd`). `list` without
  an argument lists the roots.
- **read** output is `cat -n` style. First a header `== <resolved path> (lines a-b of N) ==`, then `%6d\t<line>` per line,
  then the trailer when truncated. The resolved path is printed because the agent then knows the real place.
- **list** output is one entry per line, sorted, folders first. Suffixes: `/` for a folder, `@` for a link, ` [not readable]`
  for a secret or sign-in name or a masked entry. No content and no sizes beyond `stat`. `list` of no argument prints
  `<root>/` per root.
- **Exit codes** follow `runAom`:
  - 0 ok;
  - 1 refusal (`aom file: <reason>` on stderr, never any file content);
  - 2 not available in this shift (`NotAvailable`).
- **Refusal texts** (fixed, tested):
  - outside: `<p> is outside the folders this shift may read (<roots…>)`;
  - via a link or `..`: `<p> leads outside the folders this shift may read (its real location is <real>)`;
  - secret: `<p> is a secret file (.env, keys, certificates): not read`;
  - sign-in: `<p> is inside a sign-in or credential folder (<entry>): not read`;
  - git config: `<p> may hold a remote with a token: not read`;
  - masked: `<p> is hidden in this box (a secret or sign-in file): not read`, for a character device or a non-regular file;
  - missing: `<p> does not exist (or is not opened in this box)`;
  - folder given to read: `<p> is a folder: use aom file list`;
  - not available: `aom file is available only in a Codex CEO read box, where the shell runs only aom; use your file tools`.

### 4.2 New module `apps/runner/src/aom/file-read.ts` (pure apart from `fs`, no writes)

```ts
export const FILE_READ_MAX_BYTES = 4 * 1024 * 1024;
export const FILE_READ_MAX_LINES = 250;
export const FILE_READ_WINDOW_BYTES = 16 * 1024;
export const FILE_LIST_MAX = 500;

export type Resolved = { ok: true; real: string; root: string } | { ok: false; reason: string };

/** Containment: lexical first, then the real location; both inside one of the roots' real paths. */
export function resolveReadable(arg: string, cwd: string, roots: readonly string[]): Resolved;
/** Name rules on the path relative to its root AND the absolute real path: secret file, sign-in entry, .git/config. */
export function nameRefusal(real: string, root: string): string | null;
export function readWindow(arg: string, cwd: string, roots: readonly string[], o: { from: number; lines: number }): { text: string } | { error: string };
export function listDir(arg: string | undefined, cwd: string, roots: readonly string[]): { text: string } | { error: string };
```

`resolveReadable`, in this order:
1. `abs = resolve(cwd, arg)`, which normalises `..`. Real roots are `realpathSync` of each root, skipping a root that does not
   exist in this box. **Lexical check:** `abs` must satisfy `underRoot` against a root's given path or its real path. A `..`
   that climbs out is refused here as "outside".
2. `real = realpathSync(abs)`. On `ENOENT` the answer is "does not exist". `real` must satisfy `underRoot(real, someRealRoot)`;
   otherwise the answer is "leads outside (its real location is …)". This covers a symlink anywhere in the path, and a `..`
   after a link.
3. `nameRefusal(real, root)`, and the same on `abs` (a link named `notes.txt` that points at `.env` is refused by the real name;
   a path that names a sign-in folder is refused before it is resolved):
   - `isScanSecretFileName(basename)`;
   - any run of path segments that matches an entry of `HOME_SECRET_ENTRIES` (multi-segment entries such as `.config/gh` match
     consecutive segments; `*` is a glob inside one segment), checked on the segments **below the root** and also on the
     whole real path. A root that itself lies inside a sign-in folder is then refused too;
   - the segments `.git/config` or `.git/config.worktree` at the end.

`readWindow`:
- Run `resolveReadable`.
- `fd = openSync(real, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)`.
- Re-check that `readlinkSync('/proc/self/fd/<fd>')` equals `real` on Linux. This is the folder-check rule-4 pattern; it
  catches a link swapped in between.
- `fstatSync`:
  - a char device (the box's `/dev/null` mask) or any non-regular file is refused as masked or not a regular file;
  - a directory is refused with "use list";
  - a size above `FILE_READ_MAX_BYTES` is refused.
- Read the whole file (at most 4 MiB). Check for a NUL in the first 8 KiB. Split on `\n`, cut the window by lines and then by
  bytes (whole lines; a single line longer than the byte window is cut and marked `…`), then format. `closeSync` in
  `finally`.

`listDir` follows the same resolve and name rules. It uses `readdirSync(real, { withFileTypes: true })`. An entry whose name
matches the rules gets ` [not readable]`, and nothing below it is ever read.

**No write API is imported** into this module: no `writeFile*`, `appendFile*`, `mkdir*`, `rm*`, `rename*`, `unlink*`,
`copyFile*`, `symlink*`, `utimes*`, and no `open` with a write flag. A source test pins this (5, T8).

Imports: `underRoot` from `../box/folder-check.ts`, `isScanSecretFileName` from `../adapters/read-only-dirs.ts`,
`HOME_SECRET_ENTRIES` from `../devops/home-secrets.ts`. `aom-cli.ts` already bundles `devops/guard.ts`. If importing
`folder-check.ts` pulls `git/harden.ts` into `dist/aom.mjs` and breaks the bundle or a bundle test, copy nothing. Instead move
`underRoot` into `src/fs-safe.ts` and re-export it from `folder-check.ts`, so existing imports stay unchanged.

### 4.3 `apps/runner/src/aom/aom-cli.ts`: the verb

- `VERBS.file = async (ctx, p) => …`:
  - sub-command `p.positionals[0]` is `read` or `list`;
  - `const r = await rpc(ctx, 'file.roots')`, then validate with zod: `{ roots: z.array(z.string().refine(isAbsolute)).min(1) }`;
  - an rpc error whose text is the runner's "not available" becomes `throw new NotAvailable(...)`, so the exit code is 2;
  - call `readWindow`/`listDir` with `process.cwd()` (pass `cwd` through `AomContext`, optional field `cwd?: string`,
    defaulting to `process.cwd()`, so tests can set it). Print with `ctx.io.out`, refuse with `throw new Error(reason)`, which
    gives exit 1.
- Parse `--from` and `--lines` as integers. A non-integer or out-of-range value is a `UsageError` with
  `usage: aom file read <path> [--from <line>] [--lines <1-250>] | aom file list [<dir>]`.
- `USAGE` gains one line:
  `file read <path> [--from <line>] [--lines <n>] | file list [<dir>]   CEO read box on Codex: read the project folders (read-only, inside the box; elsewhere use your file tools)`.
- Do not use `ctx.readFile` / `confinedReader`. That path is for reading a flag's file and confines to the worktree/scratch.

### 4.4 `packages/shared/src/protocol/ipc.ts`

Add `'file.roots'` to `RpcMethodSchema`, with the comment "GWP-652: the folders `aom file` may read in this session, answered
by the runner itself (never forwarded)". This is the only change outside `apps/runner`.

### 4.5 `apps/runner/src/adapters/types.ts`: `RuntimeSession`

```ts
/**
 * GWP-652: the folders `aom file read|list` may read in this session. Set only by an adapter whose commands all run inside the
 * runner's harness box with the shell limited to aom (the Codex CEO read box), so the box's masks apply to every read.
 * Absent: `aom file` is not available.
 */
inBoxReadRoots?: string[];
```

### 4.6 `apps/runner/src/adapters/codex.ts`

1. **`ceoReadBoxMissing()`** becomes:
   ```ts
   const platform = this.host.platform ?? process.platform;
   return harnessReadBoxMissing({
     runtime: 'Codex',
     platform,
     probe: () => (this.host.harnessProbe ?? (() => probeHarnessSandbox(platform)))(),
   });
   ```
   Update the doc comment (GWP-652: Codex reads through `aom file`). The stray doc comment of `probeSandbox` that sits above it
   today (`codex.ts:945-948`) moves back above `probeSandbox`.
2. **`startCeo`** (it becomes `async`, or returns the promise chain), following opencode `start` (`opencode.ts:1097-1125`):
   ```ts
   const ceoOpts = (i, readBox: boolean) => ({ prompt: …, chat, readOnlyCwd: chat, mayCommit: false, perms: ceo.perms,
     roleKey: i.agent.roleKey, extraHosts: ceo.extraHosts, ...(readBox ? { readBox } : {}) });
   if (!chat && isCeoReadBoxShift(input)) {
     const why = this.ceoReadBoxMissing();
     if (!why) {
       try { return await this.runHarness(input, ceoOpts(input, true)); }
       catch (err) { warnReadBox(err instanceof Error ? err.message : String(err)); }
     } else warnReadBox(why);
     input = ceoReadBoxFallback(input);
   } else if ('ceoReadBox' in input && input.ceoReadBox) input = ceoReadBoxFallback(input); // a chat never gets the read box
   … today's role check and harnessCeoProfile …
   return this.runHarness(input, ceoOpts(input, false));
   ```
   The role checks (`codexRoleProblem`, `!harness`) stay before both launches.
3. **`runHarness` / `runHarnessIn`** gain `readBox?: boolean`. When it is true:
   - fail closed: `if (!aomOnly || seatbelt) throw new Error('codex_role_refused: the read box needs the aom-only shell in the runner box')`.
     A CEO is always aom-only and harness, so this never fires in practice; it guards later edits.
   - the launch adds `noShellHosts: true` (as opencode/Gemini). `extraHosts` stays the CEO's `[]`. `readDirs` already flows
     through `harnessSpec`.
   - after `this.spawn(...)`: `session.inBoxReadRoots = [input.cwd, ...(input.readDirs ?? [])]`, next to
     `session.otherBranchesFenced = true`.
4. Nothing else in `codex.ts` changes:
   - not `shellEnv`, `buildCodexHarnessCommand`, `codexRules` or `harnessSpec`;
   - not the non-CEO paths (`start` for other roles, `startChat`, `startProfiled`, `boxCli`).

### 4.7 `apps/runner/src/shifts/supervisor.ts`

- **RPC.** In `handlerFor(s).rpc`, directly after the consult check (`:4667`), add:
  ```ts
  // GWP-652: `aom file` reads inside the box; the runner only says which folders, and only to the session that may
  if (req.method === 'file.roots')
    return s.session?.inBoxReadRoots?.length
      ? ({ ok: true, result: { roots: s.session.inBoxReadRoots } } as IpcRpcResponse)
      : ({ ok: false, error: FILE_ROOTS_UNAVAILABLE } as IpcRpcResponse);
  ```
  `FILE_ROOTS_UNAVAILABLE` is the "not available" text in 4.1. The CLI maps that exact text to `NotAvailable`: export the
  constant from `aom/file-read.ts` and import it in both places. A consult shift stays refused by the line above it.
- **Instructions.** Replace the single `HARNESS_READ_BOX_NOTE` with a runtime choice at `:3075`:
  ```ts
  const CODEX_READ_BOX_NOTE =
    'Read the project folders listed above with `aom file list <folder>` and `aom file read <file> [--from <line>]` (at most 250 lines per call; continue with --from). Your shell runs only aom: no cat, ls, rg or git. Secret files, sign-in folders and anything outside these folders are refused. A design on a card branch is read through aom or the vault.';
  texts.instructions += `\n${msg.agent.runtime === 'codex' ? CODEX_READ_BOX_NOTE : HARNESS_READ_BOX_NOTE}\n`;
  ```
  This is how the role prompt for Codex tells the agent to use the command. Codex's `AGENTS.md` is these same instructions.
- `runner.ts:3757` (capability `ceo-read-box:1`) is unchanged. A workstation that has only Codex now advertises it on Linux
  when the harness box probes ok. That is the intended effect.

### 4.8 Docs: `docs/RUNNER.md`

- "CEO read box" (`:402-406`): replace "opencode, Gemini CLI and Codex have no read box yet" with the harness runtimes'
  state:
  - opencode and Gemini read with their file tools;
  - Codex reads through `aom file read|list`, inside the box;
  - all three only on Linux, with the aom-only shim and no shell hosts;
  - macOS stays restricted.
- "Reference repositories and other read-only folders" (`:3816`): add a paragraph on `aom file`:
  - where it is available (a session the runner marked, so today only the Codex CEO read box);
  - that it reads inside the box;
  - the roots (`cwd` plus `readDirs`);
  - the refusal rules;
  - the limits (4 MiB, 250 lines / 16 KiB per call, 500 entries);
  - exit codes;
  - why it is refused elsewhere (on Claude Code `aom` may run outside the sandbox).
- The runtime table row at `:1938` (CEO profile, Codex): add "read box on Linux through `aom file`".
- The "Codex without a shell (Q68)" paragraph (`:1957`): one sentence that `aom file` is an ordinary `aom` command for the shim.

## 5. Tests (all `apps/runner` unit tests; the real-box ones `describe.skipIf(!bwrapOk)`)

| # | File | What |
| --- | --- | --- |
| T1 | new `test/aom-file-read.test.ts` | Temp tree: `root/src/a.ts` (300 lines), `root/.env`, `root/certs/x.pem`, `root/x/.codex/auth.json`, `root/.config/gh/hosts.yml`, `root/.git/config`, `root/bin.dat` (NUL), `root/big.txt` (4 MiB + 1), a link `root/in -> src/a.ts`, a link `root/out -> <outside>/secret.txt`, a link `root/notes.txt -> .env`, a folder link `root/up -> ..`, `outside/secret.txt`. Roots `[root]`. **Reads:** `src/a.ts` relative and absolute (header, numbered lines 1-250, trailer naming `--from 251`); `--from 251` gives lines 251-300 with no trailer; `--lines 10`; `in` (a link inside) works. **Refusals, each with its exact text:** `../outside/secret.txt` (outside, lexical); `out` and `up/outside/secret.txt` (leads outside, with the real location); `.env`, `certs/x.pem`, `notes.txt` (secret); `x/.codex/auth.json`, `.config/gh/hosts.yml` (sign-in); `.git/config` (token); `bin.dat` (binary); `big.txt` (above 4 MiB, "not read"); `missing.ts` (does not exist); `src` (a folder: use list); `--lines 0`, `--lines 251`, `--from 0` (usage). A file of 1 line of 40 KiB: cut at 16 KiB and marked. **list:** root (sorted, folders first, `.env [not readable]`, `out@`), more than 500 entries gives the "more" line, `list` of `../outside` is refused, no argument lists the roots. |
| T2 | same | **Writes nothing:** snapshot (relative path, type, size, mtimeMs, mode) of the root and the outside folder before and after running every T1 case; equal. |
| T3 | same | **Masked file:** a root containing a FIFO and (when `/dev/null` can be bind-mounted, real box only, see T6) a char device; refused as hidden/not regular; the FIFO open does not block (`O_NONBLOCK`). |
| T4 | `test/aom-cli.test.ts` (or new `aom-cli-file.test.ts`) | `runAom(['file','read','src/a.ts'], ctx)` with a fake `fetch` answering `file.roots`: exit 0 and output. The rpc answering `ok:false` with `FILE_ROOTS_UNAVAILABLE`: exit 2 and that text. An invalid roots answer (relative path, empty): exit 1. A refusal: exit 1, the reason on stderr, nothing on stdout. `USAGE` contains `file read`. |
| T5 | supervisor test (pattern of `ceo-read-box.test.ts`) | The rpc handler: a session with `inBoxReadRoots` answers them. A session without them (a Claude CEO read box, a builder, a Codex restricted CEO) answers `ok:false` with the text. A consult shift is refused by the consult gate. A Codex CEO read-box shift's instructions contain `CODEX_READ_BOX_NOTE`; opencode/Gemini still get `HARNESS_READ_BOX_NOTE`; Claude gets neither. |
| T6 | `test/aom-only-shell.test.ts`, new describe "aom file in the Codex read box" (real bwrap) | Bundle `dist/aom.mjs` with esbuild as `aom-sandbox-real.test.ts` does. A real `IpcServer` plus `issueShiftCredential` whose handler answers `file.roots` with `[scratch, clone]`. `launchInHarnessSandbox` the Codex CEO shape: `readDirs: [clone]`, `aomOnlyShell`, `replaceShell`, `noShellHosts`, `hiddenFromShell: [<codexHome>/auth.json]`, ipcSocket. The clone holds `src/a.ts`, `.env`, `k.pem`, `.codex/auth.json`. Through `/bin/bash -lc`: `aom file read <clone>/src/a.ts` prints it; `.env` and `k.pem` are refused (secret, and in the box they are `/dev/null`); `.codex/auth.json` is refused (sign-in); `<codexHome>/auth.json` and `/etc/passwd` are refused (outside); `aom file read <clone>/../x` is refused. `cat <clone>/src/a.ts`, `ls`, `python3 -c …` via bash are refused by the shim (exit 126). `touch <clone>/n` via bash is refused; the clone is unchanged (snapshot). Also call the module directly on a real `/dev/null` bind (or via the box's mask) for the char-device refusal. |
| T7 | `test/codex-adapter.test.ts` | Stubbed `host.launch`, `harnessProbe ok`, linux. (a) A CEO start with `ceoReadBox`, clones and vaults in `readDirs`: the launch has the clones in `sandbox.readDirs`, `aomOnlyShell`, `replaceShell`, `noShellHosts: true`, `extraHosts: []`; the session has `inBoxReadRoots = [cwd, ...readDirs]`. (b) `host.launch` throws once: the second launch has no clone (`ceoReadBoxFallback`), no `noShellHosts`, and the session has **no** `inBoxReadRoots`; the WARN line is written. (c) `ceoReadBoxMissing()` gives `null` on linux with an ok probe, a reason on darwin and on a failing probe. (d) Regression: a CEO without `ceoReadBox`, a chat (`startCeo(…, true)`, even with `ceoReadBox` set), a builder with `shell`, and a role without `shell`: launches are exactly today's (deep-equal to a captured baseline, no `noShellHosts`) and the sessions have no `inBoxReadRoots`. |
| T8 | `test/aom-file-read.test.ts` | Source check: `src/aom/file-read.ts` contains none of `writeFile`, `appendFile`, `mkdir`, `rmSync`/`rm(`, `rename`, `unlink`, `copyFile`, `symlink`, `utimes`, `O_WRONLY`, `O_RDWR`, `O_CREAT`, `'w'`/`'a'` flags. |
| T9 | `test/ceo-read-box-harness.test.ts` | Update the Codex case (`:67`): `ceoReadBoxMissing` is now `null` on linux with an ok probe and a reason elsewhere (it called the prototype with `{}`; give it `host: { platform, harnessProbe }`). |
| Reg | — | Whole `apps/runner` unit suite and the typecheck. Unchanged and green: `opencode-adapter`, `gemini-adapter`, `claude-*`, `ceo-read-box*.test.ts` (apart from T9), `reference-repos.test.ts`, `scan-guard.test.ts`, `harness-sandbox.test.ts`, `aom-only-shell.test.ts` (existing cases). `packages/shared` tests for the schema. `*-real.test.ts` suites that need a real Codex are left for devbox. |

## 6. Risks

| Risk | Mitigation |
| --- | --- |
| `aom file` used where `aom` runs outside a sandbox | The runner grant (`inBoxReadRoots`) is set only by the Codex aom-only harness read box. Every other session gets exit 2. T5 and T7(d). |
| A `..` or link escape | Lexical check, realpath check against the real roots, `O_NOFOLLOW`, and the `/proc/self/fd` recheck. The read dirs are read-only in the box, so the agent cannot plant links there. T1, T6. |
| A secret the box did not mask (a name outside the scan list, a sign-in folder inside a clone) | The name rules in the verb are a second layer over the box masks: `isScanSecretFileName`, `HOME_SECRET_ENTRIES` segments, `.git/config`. T1. |
| Codex truncates the window in the middle | Window of 250 lines / 16 KiB with an explicit trailer. The devbox check confirms Codex shows a full window. If it does not, lower `FILE_READ_WINDOW_BYTES` (one constant). |
| The aom-only shim is bypassable through `exec_command({shell})` (2.5) | Exists today. The box still enforces every AC boundary. Backlog suggestion filed (section 9). |
| `codex.ts` overlap with GWP-622 / GWP-638 | Only `ceoReadBoxMissing`, `startCeo` and three lines in `runHarnessIn`. |
| GWP-651 edits nothing here | Separate files (`opencode.ts`). Same group, built first. |
| Clone too big to scan | Not bound in the box, so `aom file` says "does not exist (or is not opened in this box)". Fail closed, as today. |

## 7. Acceptance criteria → design → tests

| AC | Design | Test |
| --- | --- | --- |
| Design written and approved by the owner before the build | This report. `aom design` hands it to the owner's approval. | — |
| A woken Ada on Codex reads a project file and a reference-repo file through the new command | 4.6 (the Codex read box on Linux: clones and vaults in `readDirs`, grant `inBoxReadRoots`), 4.3/4.2 (`aom file read`), 4.7 (instructions) | T1, T4, T6, T7(a); devbox manual run (section 8) |
| Runs inside the box; secret and sign-in files refused | 2.1 (`aom` in the box, masks apply); 4.2 name rules + masked-file refusal; 3 option C (no host reads) | T1, T3, T6 |
| A path outside readDirs refused, incl. a symlink or `..` | 4.2 `resolveReadable` | T1, T6 |
| A file above the size limit refused or truncated as specified | 3 "Size": above 4 MiB refused; windows of 250 lines / 16 KiB truncated with a trailer | T1 |
| Writes nothing; writes through it or the aom-only shell refused | 4.2 (no write API); box read-only binds; shim unchanged | T2, T8, T6 (`touch` refused, snapshot equal) |
| Other runtimes and other Codex roles keep their behaviour | Grant only in the Codex CEO read box; `opencode.ts`, `gemini.ts` and `claude-*.ts` untouched; Codex non-CEO paths untouched; `aom file` gives exit 2 elsewhere | T5, T7(d), T9, regression list |

## 8. After the build (devbox, non-blocking)

On devbox with real Codex (0.163.0 and 0.180.0), wake Ada on GuildwiseHQ and check:
1. the runner log says `CEO read box`, not `restricted`;
2. `aom file list <clone>` and `aom file read <clone>/apps/runner/src/aom/aom-cli.ts --from 4000` show the text in Codex's
   output without middle truncation;
3. `aom file read <clone>/.env`, `<clone>/../`, `/etc/passwd` and her `CODEX_HOME/auth.json` are refused;
4. `cat`, `ls`, `git` and `touch <clone>/x` are refused.

## 9. Follow-ups (backlog suggestions, outside this card)

1. **The aom-only Codex box: refuse `exec_command` with `shell`/`login`** (the GWP-622 response gate, or a shim over `sh`,
   `dash`, `python3`…), so "the shell runs only aom" holds against Codex's own `shell` argument. Today it is bypassable in every
   aom-only Codex session; the box boundary still holds.
2. `aom file search <dir> --text "<literal>"`, a bounded grep under the same rules, if Ada on Codex needs to find code faster.
3. Other aom-only Codex roles (roles without `shell` that should read their worktree) could get the same grant. That is a
   behaviour change, so it needs its own card.

## 10. Recommendation

Build option C: the runner-granted, in-box `aom file read|list`, with the Codex CEO read box switched on through the shared
GWP-625 helpers. Its boundary is the box (masks, read-only binds, no real home, no shell hosts). The verb's own rules
(containment by real path, secret and sign-in names, size windows) are a second layer, and the runner grant keeps the verb
from ever running where `aom` is unsandboxed.
