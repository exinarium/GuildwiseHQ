# GWP-658: hide other projects' vault folders in the runner's box (opencode, Gemini, Codex)

Design for the fix. Base: `ffd5018d1` (development). Area: `apps/runner`.

## Question

A card shift reads the organization vault clone in part: the other projects' folders
(`<vault>/projects/<x>`, x not the card's project) and the clone's `.git` must stay unreadable. Claude Code
enforces that through its own sandbox settings (`scopedVaultReadEntries`, `denyRead`) and Read deny rules. Do the
other runtimes enforce it, and if not, how do we close the gap in the runner's box with the same rule?

## Findings

### 1. The runner's box mounts the vault whole

- `harnessMounts` (`apps/runner/src/sandbox/harness-sandbox.ts:251`) binds every entry of `readDirs` read-only
  (lines 274-280), masking only secret files from `scanMasksFor`. `HarnessSandboxInput` / `HarnessMountInput`
  have no field for scoped vaults.
- The supervisor puts the organization vault in `readDirs` (`supervisor.ts:2982-2986`, `vaultReadFolder`) and
  sets `ShiftStartInput.scopedVaults` for card shifts only (`cardScopedVaults`, `supervisor.ts:1390`).
  `ChatStartInput.scopedVaults` carries the same value to delegated children (`delegate.ts:460,477`).
- So in the bubblewrap box, `cat <vault>/projects/b/...`, `ls <vault>/.git` and
  `git -C <vault> show HEAD:projects/b/...` all work from the shell.

### 2. Which launch paths card shifts really take

The card and the planning note name `startBoxed`. **That is the DevOps box only**
(`launchHarnessDevopsBox`, called when `input.devopsGuard || kind === 'devops' || isDevopsRole`). The constraints
say the DevOps box must not change, so the fix is not there. Card shifts and delegated children go through these
paths:

| Runtime | Card-shift path | Box input built in | Box |
|---|---|---|---|
| opencode | `start` → `run` → `runIn` | `runIn`, `launch.sandbox` (`opencode.ts:862-894`) | Linux: `launchInHarnessSandbox`; macOS: `launchMacScopedBox` (whole CLI) |
| Gemini | `start` → `run` | `launchSpec` (`gemini.ts:1270-1321`), used at `gemini.ts:1452` | same |
| Codex (Linux default `sandbox: auto` → `harness`) | `start` → `runHarness` → `runHarnessIn` | `harnessSpec` (`codex.ts:1845-1897`), used at `codex.ts:2016` | Linux: `launchInHarnessSandbox`; macOS path-limited: `launchMacScopedBox` |
| Codex (macOS default → `native`, or `sandbox: native`) | `start` → `startProfiled` | `profile()` → `codexFilesystem` (`codex.ts:296`) | Codex's own sandbox (Seatbelt on macOS) |
| Claude Code, path-limited edit | `startSession` → `spawnScoped` | `scopedClaudeSandbox` (`claude-scoped-box.ts:150`), called at `claude-code.ts:2725` | `launchInHarnessSandbox` / `launchMacScopedBox` |

Two of these paths are not in the card's list but have the same gap:

- **Claude Code's path-limited box.** `spawnScoped` deletes Claude's own sandbox settings
  (`claude-code.ts:2551`, "the runner's box is the boundary"). The Read deny rules still stop the Read tool, but
  the shell sees the whole vault because `scopedClaudeSandbox` does not pass the scoped vaults on. This is
  requirement 3's "every runtime that starts in the Linux harness box", so the design includes it.
- **Codex's own profile** (`startProfiled`) is what a Codex card shift runs in on macOS unless the session is
  path-limited. `codexFilesystem` opens `readDirs` whole (`set(p, 'read')`, line 312) and denies only secret
  globs. Without a fix here, the macOS acceptance criterion fails for Codex. Codex's table already supports
  folder-level `deny` (`deny` beats `read`, used for home secrets at line 348), and the OS sandbox enforces it for
  every command Codex runs, so the shell cannot bypass it.

opencode already computes `hiddenReads = scopedVaults.flatMap(scopedVaultHidden)` (`opencode.ts:810`), but only
for its own `external_directory` permission. That is a tool setting and the shell bypasses it. Keep it as
defence in depth; the box is the enforcement.

### 3. macOS: the masks carry over once the plan has them

`launchMacScopedBox` builds its plan from `harnessMounts({ ...l.sandbox, proxySocket })` (`macos-launch.ts:261`),
and `macScopedProfile` turns each `tmpfs` / `ro-null` mount into `(deny file-read* (subpath|literal …))` **after**
the `(allow file-read* …)` of the bound folders (`macos-profile.ts:248-251`; Seatbelt applies the last matching
rule). So once `harnessMounts` emits the masks and the adapters pass `scopedVaults` in `launch.sandbox` (the
macOS launch spreads the same `sandbox`), the Seatbelt box denies them with no change in `macos-*.ts`. No extra
`hiddenReads` are needed. Tests prove it (AC 5). `macCeoReadBoxReads` and `probeMacScopedBox` pass no
`scopedVaults` and stay unchanged.

### 4. bubblewrap semantics the design relies on

- Mounts are sorted parents-first by dest length (`harnessBwrapArgs`, line 217), so a `--tmpfs <vault>/projects/b`
  lands on top of the `--ro-bind <vault>`. The secret-file and dependency-folder masks already work this way and
  are proven by the real-bwrap test `masks secret files of a reference repository` (`test/harness-sandbox.test.ts:243`).
- The shell shim (opencode and Gemini through PATH, Codex through `shellOverride`) runs a nested
  `bwrap --bind / /`. bubblewrap binds recursively, so the outer box's submounts (our masks) stay in the nested
  view. This has to be **tested through the shim** (see T2), because that is the shell those runtimes really use.
- A symbolic link is resolved inside the box. `<vault>/shortcut -> projects/b` or `projects/a-alias -> projects/b`
  then reaches the tmpfs, not the host folder. A link whose target lies outside every bound folder dangles. So a
  hidden entry that is itself a link needs no mask of its own. bubblewrap could not mount over it anyway: it
  follows the link, and mounting on a dangling path makes the launch fail.
- `--tmpfs` is writable inside the box. A write into a masked folder goes to box memory and disappears at exit.
  It never reaches the host clone. This matches the existing dependency-folder masks.

### 5. The single rule and where it fails open

`scopedVaultHidden(v) = [<dir>/.git, ...vaultSiblingMasks(v)]` (`claude-policy.ts:160-180`).
`vaultSiblingMasks` returns `[]` on **any** `readdir` error. For ENOENT (no `projects/`) and ENOTDIR that is
right: there is nothing to hide. For other errors (EIO, EMFILE, a `projects` that is a link to elsewhere) it
fails open. Claude's behaviour must not change silently, so the strict behaviour is opt-in.

## Options compared

| | A. Mask the siblings in `harnessMounts` (chosen) | B. Allow-list: tmpfs over `projects/`, re-bind `projects/<own>` | C. Per-runtime tool settings |
|---|---|---|---|
| Uses `scopedVaultHidden` (AC 4) | yes | no (a second rule) | yes |
| Shell and file tool | both (box) | both (box) | file tool only: shell bypasses (forbidden) |
| macOS for free | yes (profile reads the plan) | yes | no |
| Folder created mid-shift | not masked (same as Claude today, documented) | hidden | n/a |
| Own folder created mid-shift | visible | invisible (tmpfs hides the sync) | n/a |
| `ls projects/` shows names | yes, as empty or denied folders | no | yes |

A is the only option that meets AC 4. B is stronger against mid-shift folders but adds a second rule and breaks
a project folder that sync creates during the shift. It is noted as a possible follow-up (see Risks), not built
here.

## Recommendation / design

### D1. `claude-policy.ts`: an opt-in strict listing (one rule)

```ts
export function vaultSiblingMasks(v: ScopedVault, opts: { strict?: boolean } = {}): string[] {
  const projects = join(resolve(v.dir), 'projects');
  // ...own as today...
  let names: string[];
  try {
    // strict: a `projects` that is a link would list another folder's entries; refuse it
    if (opts.strict && lstatSync(projects).isSymbolicLink()) throw new Error(`${projects} is a symbolic link`);
    names = readdirSync(projects);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (!opts.strict || code === 'ENOENT' || code === 'ENOTDIR') return [];
    throw err;
  }
  return names.filter((n) => n !== own).map((n) => join(projects, n));
}
export function scopedVaultHidden(v: ScopedVault, opts: { strict?: boolean } = {}): string[] {
  return [join(resolve(v.dir), '.git'), ...vaultSiblingMasks(v, opts)];
}
```

Note: the `lstatSync` ENOENT must also return `[]` in strict mode (put it inside the same try). Claude callers keep
calling without `opts`, so their behaviour is unchanged. Update the doc comments.

### D2. `harness-sandbox.ts`: the masks in the plan

- `HarnessSandboxInput` gets
  `scopedVaults?: ScopedVault[]` (type imported from `claude-policy.ts`, which this file already imports
  `homeSecretsOf` from). Doc: "card shifts: vault clones of which other projects' folders and `.git` are masked
  (`scopedVaultHidden`); absent: every folder opens as before". `HarnessMountInput` inherits it through the `Omit`.
  `HarnessLaunch['sandbox']` inherits it too, so the adapters can set it.
- At the **end** of `harnessMounts` (after the home-secret masks), for each scoped vault:

```ts
for (const v of i.scopedVaults ?? []) {
  const root = resolve(v.dir);
  // only a vault the plan shows (bound itself, under a bound parent, or with a bound folder inside it)
  if (!mounts.some((m) => (m.kind === 'bind' || m.kind === 'ro-bind') && (inside(m.dest, root) || inside(root, m.dest)))) continue;
  const masks = scopedVaultMasks(v);          // Mount[] | null
  const hidden = masks ? masks.hidden : [root];
  // nothing bound or masked at or below a hidden path survives (a scan mask would plant its name in the tmpfs; a bind would re-open it)
  for (let k = mounts.length - 1; k >= 0; k--)
    if (hidden.some((h) => inside(h, mounts[k].dest))) mounts.splice(k, 1);
  mounts.push(...(masks ? masks.mounts : [{ kind: 'tmpfs', dest: root }]));
}
```

  `inside(h, dest)` is true when `dest` equals `h` or lies below it. Normally `hidden` is `projects/b`,
  `projects/c` and `.git`, so the vault bind and its ancestors stay, and the scan masks and binds below a hidden
  folder go. In the fail-closed case `hidden = [root]`, so the vault's own ro-bind and all its masks go, and the
  tmpfs over `root` also covers an ancestor bind. Pin each case with a test.

- New private helper in the same file (no copy of the rule; it only decides **how** to mask each path):

```ts
/** The masks of a scoped vault: `scopedVaultHidden` (strict), a tmpfs over a folder, /dev/null over a file; a link is
 *  left alone (resolved in the box, its target is masked or not bound); a missing path needs nothing. null: the list
 *  or a path cannot be resolved; the caller hides the whole clone (fail closed). */
function scopedVaultMasks(v: ScopedVault): { hidden: string[]; mounts: Mount[] } | null {
  let hidden: string[];
  try { hidden = scopedVaultHidden(v, { strict: true }); } catch { return null; }
  const out: Mount[] = [];
  for (const h of hidden) {
    let st: Stats;
    try { st = lstatSync(h); } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      return null;
    }
    if (st.isSymbolicLink()) continue;
    out.push(st.isDirectory() ? { kind: 'tmpfs', dest: h } : { kind: 'ro-null', dest: h });
  }
  return { hidden, mounts: out };
}
```

  On `null`, write one line to stderr such as
  `WARN sandbox: the organization vault's project folders could not be listed; the vault is hidden in this session`.
  No path from the agent appears in it beyond the vault path. Follow the existing `process.stderr.write('WARN sandbox: …')`
  style.

- Fail closed: if the list cannot be resolved, the vault is never mounted readable. A tmpfs covers the whole
  clone, which works whichever bind brought it in, on Linux and in the Seatbelt profile.
- `harnessBwrapArgs`, `wrapInHarnessSandbox`, the shim, `boundDirsOf` and `grantAvoid` need no change. They read
  `harnessMounts`. Without `scopedVaults` the loop does nothing, so the output is identical (AC 6).

### D3. Pass `scopedVaults` into the box (Linux and macOS through the same object)

Use `...(input.scopedVaults?.length ? { scopedVaults: input.scopedVaults } : {})` in each place:

- `opencode.ts` `runIn`: in `launch.sandbox` (line ~862). Leave `hiddenReads` (line 810) as it is.
- `gemini.ts` `launchSpec`: add `scopedVaults?: ScopedVaultInput[]` to its `input` type and return it. Every
  caller passes the shift or chat input. CEO callers have none, so nothing changes for them.
- `codex.ts` `harnessSpec`: same.
- `claude-scoped-box.ts` `scopedClaudeSandbox`: optional `scopedVaults` input, returned in the sandbox. In
  `claude-code.ts` `spawnScoped` (line ~2725), pass `input.scopedVaults`.
- **Not** `launchHarnessDevopsBox` / `harness-devops-box.ts` (constraint: the DevOps box is unchanged; GWP-654 works
  there). Not the CEO read boxes.

### D4. Codex's own profile (`startProfiled`, macOS default)

- `CodexProfileInput.scopedVaults?: ScopedVault[]`. `profile()` passes `input.scopedVaults` (add it to the
  `input` type).
- In `codexFilesystem`, after the `readDirs` lines:

```ts
for (const v of i.scopedVaults ?? []) {
  let hidden: string[];
  try { hidden = scopedVaultHidden(v, { strict: true }); } catch { set(v.dir, 'deny'); continue; } // fail closed
  for (const h of hidden) set(h, 'deny');
}
```

  First check in `codex-hardening.test.ts` / `codex-adapter.test.ts` how a `deny` on a missing path is rendered
  and whether Codex accepts it (the `.git` of a fresh clone may be missing). If Codex rejects missing paths,
  `deny` only those that `lstat` finds. Do not deny symbolic links: the target governs. A deny on the folder path
  covers its subtree, as the home-secret denies at line 348 already rely on.

### D5. Docs

Update `docs/RUNNER.md` ("Other projects' folders in the organization vault (card shifts)", around line 3786):
the same list (`scopedVaultHidden`) is masked by the runner's box for opencode, Gemini CLI, Codex and Claude
Code's path-limited sessions (bubblewrap: an empty tmpfs over a folder, /dev/null over a file; macOS Seatbelt:
read denied), and by Codex's own profile (`deny`). If the `projects/` listing fails, the whole clone is hidden
(fail closed). Keep the existing note that a folder created mid-shift is masked from the next shift on.

## Data model / API

No wire or storage change. Internal types only: `HarnessSandboxInput.scopedVaults?`, `CodexProfileInput.scopedVaults?`,
`scopedClaudeSandbox` input `scopedVaults?`, and `vaultSiblingMasks` / `scopedVaultHidden` get an optional `opts`.

## Tests

| # | File | What |
|---|---|---|
| T1 | new `test/harness-scoped-vault.test.ts` (unit) | Fixture vault: `projects/a/PROJECT.md`, `projects/b/notes.md` + `projects/b/.env`, `projects/c/`, `org/x.md`, `README.md`, `.git/HEAD`, links `shortcut -> projects/b`, `projects/a-alias -> projects/b`. `harnessMounts` with `readDirs: [vault]`, `scopedVaults: [{dir, keep: projects/a}]`: tmpfs on `projects/b`, `projects/c`, `.git`; nothing on `projects/a`, `org`, links; no mount under `projects/b` (the `.env` scan mask is gone); the set of masked dests equals `scopedVaultHidden(v)` minus links and missing paths. `harnessBwrapArgs` has `--tmpfs <vault>/projects/b` after `--ro-bind <vault> <vault>`. A `readonly` entry inside `projects/b` is dropped. Fail closed: `projects` replaced by a link → output has `tmpfs <vault>` and no readable bind of the vault. Without `scopedVaults` (absent and `[]`): `toEqual` the output for the same input built today (no vault masks). |
| T2 | same file, `describe.skipIf(!ok \|\| !probe)` (real bwrap + socat, the pattern of `test/harness-sandbox.test.ts:26-48, 87-163`) | Launch through `launchInHarnessSandbox` (the path the three adapters use, with `proxyTest`) and run the command **through the shell shim** in both modes: PATH shim (opencode, Gemini: `hiddenFromShell` non-empty) and `replaceShell: true` (Codex). Inside: `cat`/`ls`/`find` of `projects/b`, `.git`, `shortcut/notes.md`, `projects/a-alias/notes.md` print no content (B's marker string absent, `ls -A` empty or error); `git -C <vault> log` fails; `cat projects/a/PROJECT.md`, `org/x.md`, `README.md` succeed. A run without `scopedVaults` still reads `projects/b` (proves the fixture). **Revert check**: with the D2 block removed, the test fails. Say so in the handoff. |
| T3 | `opencode-adapter.test.ts`, `gemini-adapter.test.ts`, `codex-adapter.test.ts` (existing `host.launch` capture) | A card shift with `scopedVaults` → `l.sandbox.scopedVaults` equals it, and `harnessMounts(l.sandbox)` has the `projects/b` mask. A shift without → no field. A delegated child (`startChat` with `scopedVaults`) → same. A DevOps start (`startBoxed`) → unchanged. |
| T4 | `claude-scoped-box.test.ts` (around 472/615) | `spawnScoped` with `scopedVaults` → its `harnessMounts(l.sandbox)` masks `projects/b` and `.git`. Without → as today. |
| T5 | `codex-hardening.test.ts` or `codex-adapter.test.ts` | `codexFilesystem` with `scopedVaults`: `projects/b`, `.git` → `deny`; `projects/a`, vault root → `read`; fail-closed case → vault `deny`. Without → table unchanged. |
| T6 | `macos-scoped-profile.test.ts` | Plan with `readDirs: [vault]` + `scopedVaults` → `macScopedProfile(resolvedMounts(harnessMounts(plan)))` has `(deny file-read* … (subpath <vault>/projects/b) … (subpath <vault>/.git))` on a line **after** the `(allow file-read* … (subpath <vault>))` line; no deny for `projects/a`, `org`. Also through `launchMacScopedBox` with the test hooks (`missing: () => null`, `realpath`): read the written profile. Plus `describe.skipIf(process.platform !== 'darwin')` real `sandbox-exec` run of the same reads (runs on a Mac only; name it in the handoff). |
| T7 | regression | `harness-sandbox`, `box-work-dirs`, `ceo-read-box*`, `macos-*`, `claude-scoped-box`, `vault-project-scope`, `sign-in-folders`, `ref-fence-binds`, `harness-devops-box`, `opencode-devops-box`, the three adapter suites. |

## Acceptance criteria → design

| AC | Covered by |
|---|---|
| opencode, Gemini, Codex (Linux): no list/read of `projects/B`, file tool and shell | D2 masks in the box (the CLI's file tool and the shell both run inside it); D3 wiring; T2 through both shim modes, T3 |
| no list/read of the vault `.git` | `scopedVaultHidden` includes `.git`; T1, T2 |
| own `projects/A` and shared folders readable | `vaultSiblingMasks` excludes the own entry; nothing else is masked; T1, T2 |
| list comes from `scopedVaultHidden`, no second rule | D1 (option only), D2 helper calls it; T1 set equality |
| macOS: same three checks by test | §3 (profile reads the plan), D4 for Codex's own profile; T6, T5 |
| no scopedVaults → exactly as before | the loop is empty; strict mode opt-in; T1 equality, T7 |
| real box test, fails without the change | T2 + revert check |

## Risks and limits

- **Folder created mid-shift**: not masked until the next shift (same as Claude today, already documented).
  Option B would close it. Suggest it as a backlog follow-up only if the owner wants it.
- **Names visible**: `ls <vault>/projects` still shows `b`, `c` as empty (Linux) or denied (macOS) folders.
  Their contents are hidden. Claude's box behaves the same way.
- **The mount order trap**: the masks must be appended after the vault bind and the scan masks, and nothing may
  stay mounted below a hidden path. T1 pins this.
- **Shim nesting**: if a future change makes the shim's nested bwrap non-recursive, the masks would vanish for
  the shell only. T2 runs through both shim modes for exactly this reason.
- **Codex `deny` on a missing path**: check its rendering first (D4).
- **Not changed (out of scope)**: the DevOps box (`launchHarnessDevopsBox`; DevOps "reads anywhere anyway"),
  CEO read boxes, chats without `scopedVaults`. GWP-654 touches `harness-devops-box.ts`; this design does not
  edit that file.
- **Size**: about 120-200 lines of product code across 6 files plus tests. Already recorded as large.
