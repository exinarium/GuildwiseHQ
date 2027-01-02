# GWP-651: opencode, every role reads the folders in readDirs

Repository GuildwiseHQ, `apps/runner`, target branch `development`. Base commit `21dbeb57e`.

## 1. Question

On opencode, `opencodePermission` (`apps/runner/src/adapters/opencode.ts:326`) opens `external_directory` only for a
woken CEO in the GWP-625 read box. Every other role gets `external_directory: 'deny'`. As a result, an architect, reviewer,
analyst or chat on opencode cannot read the reference repositories or vault clones with its file tools, even though the
harness box mounts them read-only. The card asks for every role to get the read-box allow-list (only `readDirs`), with no
widening of writes and the secret and sign-in masks still in force.

## 2. Findings

### 2.1 The allow-list already exists, and only one gate stops it

- `opencodePermission` (`opencode.ts:343-353`) already builds the GWP-625 allow-list from `i.readDirs`:
  `{'*': 'deny', d: 'allow', 'd/*': 'allow', ...}`, or `'deny'` when the list is empty. There is no separate GWP-625
  helper in `read-only-dirs.ts` or `ceo-read-box.ts`. The builder is this inline expression.
- The only caller is `runIn` (`opencode.ts:801-806`), which passes `readDirs` **only** under `opts.readBox`:
  `...(opts.readBox ? { readDirs: input.readDirs ?? [] } : {})`.
  This gate is the whole bug.
- The same `runIn` already passes `readDirs: input.readDirs ?? []` to the box for **every** role
  (`opencode.ts:861`). So the folders are mounted, and only opencode's own gate refuses them.

### 2.2 The box is the write barrier and the mask, for every role

`harnessMounts` (`sandbox/harness-sandbox.ts:274-280`) handles each `readDirs` entry the same way for every launch:

- read-only bind;
- `scanMasksFor(d)`, which puts `/dev/null` over secret files (`SECRET_FILE_GLOBS`: `.env*`, `*.pem`, `*.key`, `id_*`,
  `.npmrc`, `.netrc`, `.pypirc`, `.git-credentials`, plus the scan extras) and tmpfs over masked folders;
- a clone too large to scan is not mounted at all (fail closed).

`homeSecretsOf` (lines 301-311) then hides every sign-in folder or credential file of the owner's home that falls inside a
bound folder. On macOS, the Seatbelt box (`launchMacScopedBox`, `box/macos-launch.ts:261-280`) uses the same
`harnessMounts` plan, so the same masks become read denies there. None of this depends on `readBox`. Opening opencode's
`external_directory` therefore exposes only what the box already shows, and what a role with a shell can already `cat`
today.

### 2.3 What the other runtimes do (the target behaviour)

| Runtime | Read access to `readDirs` for every role |
| --- | --- |
| Claude Code | `--add-dir` for `addDirs` + `readDirs` (`claude-code.ts:643, 706`), plus `secretReadDenies` |
| Gemini CLI | `--include-directories` = `addDirs` + `readDirs` (`gemini.ts:1394-1396`) |
| Codex | `set(p, 'read')` for `addDirs` + `readDirs`, `SECRET_FILE_GLOBS` denied (`codex.ts:308-316`) |
| opencode | **CEO read box only** (this card fixes it) |

`addDirs` is now only the DevOps scan checkouts (`supervisor.ts:3254`), and DevOps on opencode always runs through
`opencodeBoxPermission` (`external_directory: 'allow'`). For a non-DevOps opencode session it is empty. The card names
`readDirs`, so `addDirs` stays out of the allow-list: an `addDirs` folder is mounted without secret masks
(`readonly`, not `readDirs`), and opening it would be a widening.

### 2.4 A trap: the organization vault of a card shift is only partly readable

A card shift reads the organization vault clone (one of `readDirs`) only in its own project's folder.
`ShiftStartInput.scopedVaults` (`adapters/types.ts:153-157`, built by `cardScopedVaults`, `supervisor.ts:1341`) lists it.
Claude Code hides the other projects' folders and the clone's `.git` (`scopedVaultHidden`,
`claude-policy.ts:178`). The harness box does **not** apply `scopedVaults`: only the Claude adapter reads it. Two
consequences follow:

- Today, an opencode role with a free shell can already `cat` another project's vault folder. Gemini and Codex already read
  it with their file tools. This gap is pre-existing in the harness box and is outside this card (see section 7,
  follow-up).
- If `readDirs` is opened naively, opencode roles **without** a shell (the analyst, every chat) would gain file-tool
  reads of other projects' vault folders. They cannot do that today. That would be a new widening.

So the design adds the `scopedVaultHidden` paths as `deny` entries **after** the allows. opencode's rule is last match
wins, so a deny placed later overrides the folder allow. This keeps opencode's file tools no wider than Claude Code's,
and reuses the existing `scopedVaultHidden` instead of a second list.

### 2.5 Callers and existing tests affected

- `opencodePermission`: called only from `runIn`. `registry.ts` (`buildAdapters`) and `merge-check/programs.ts` construct
  the adapter and do not touch the permission, so they do not change.
- `opencodeBoxPermission` (DevOps box): `external_directory: 'allow'`. The box is the boundary. **Not touched.**
- Tests that encode the old behaviour and must be updated (unit tests, not E2E):
  - `test/opencode-adapter.test.ts` ~line 1256, "retries once restricted when the read box launch fails": after
    `ceoReadBoxFallback` the restricted CEO still has `readDirs: ['/vault']`, and the test expects
    `external_directory` to be `'deny'`. With this change it becomes `{'*':'deny','/vault':'allow','/vault/*':'allow'}`.
    That is intended: GWP-600 says the restricted CEO keeps the organization vaults, Claude Code's restricted CEO reads
    them, and the box mounts them. The assertion that matters for the fallback stays: no `/clone` entry.
  - `test/ceo-read-box-harness.test.ts:48-56`: calls `opencodePermission` directly, so it stays green. Extend it there or in
    `opencode-adapter.test.ts`.
  - `test/opencode-adapter.test.ts:269-285`: calls without `readDirs`, so `'deny'` is still expected (the regression
    guard).

## 3. Options

| Option | What | Verdict |
| --- | --- | --- |
| A. Remove the `readBox` gate at `opencode.ts:805` only | Smallest change (1 line). Every role gets `readDirs`. | **Rejected alone.** It opens other projects' org-vault folders to aom-only roles (2.4). |
| B. Extract the inline allow-list into one exported helper, remove the gate, and add the `scopedVaultHidden` denies | One builder for the read box and for every role. No widening for card shifts. Pure. | **Chosen.** |
| C. Mask `scopedVaults` in the harness box (`harnessMounts`) for every harness runtime | Also closes the shell gap and the Gemini/Codex gap | **Out of scope.** It touches the box, which serves Gemini, Codex and the DevOps paths. Proposed as a backlog follow-up. |
| D. Also allow `addDirs` | Same as the other runtimes | **Rejected.** Those folders are mounted without secret masks, and the card names `readDirs`. |
| E. Also deny `SECRET_FILE_GLOBS` in opencode's `external_directory` | A second layer for secret files | **Not done.** The box masks are the guarantee (as in GWP-625). opencode's `external_directory` decides whether a path may be accessed at all, and secret patterns there would need verification against opencode 1.19 matching. Can be added later if the devbox check shows a need. |

## 4. Design

### 4.1 `apps/runner/src/adapters/opencode.ts`

**New exported pure helper**, placed just above `opencodePermission` in the permissions section:

```ts
/**
 * GWP-625/651: opencode's `external_directory` rule. With read folders: everything outside the working folder refused, then
 * each read folder (and everything under it) allowed, then the paths of those folders the shift must not read (a card
 * shift's other vault projects and the vault's `.git`) refused again; the last matching rule wins. Without read folders:
 * `'deny'`, exactly as before. The box mounts the folders read-only with secret files masked, so this opens reads only.
 */
export function opencodeExternalDirectory(
  readDirs: readonly string[] = [],
  hidden: readonly string[] = [],
): 'deny' | Record<string, 'allow' | 'deny'> {
  if (!readDirs.length) return 'deny';
  const rules: Record<string, 'allow' | 'deny'> = { '*': 'deny' };
  for (const d of readDirs) {
    rules[d] = 'allow';
    rules[`${d}/*`] = 'allow';
  }
  for (const h of hidden) {
    delete rules[h]; // a key set before keeps its old place: remove it so the deny comes last
    delete rules[`${h}/*`];
    rules[h] = 'deny';
    rules[`${h}/*`] = 'deny';
  }
  return rules;
}
```

Notes for the builder:

- The `delete` lines matter only if a hidden path equals a read dir (an edge case). They keep the "last wins" order
  correct, because JS objects keep insertion order for non-integer string keys and re-assigning a key does not move it.
- Keep the output for `hidden: []` **byte-identical** to today's read-box output (same key order: `*`, then `d`, `d/*` per
  folder). The existing test at `ceo-read-box-harness.test.ts:53` checks the entries in order.

**`OpencodePermissionInput`**: change the `readDirs` doc comment to "The read-only folders of the session (reference
repositories, vault clones), which opencode may read outside its working folder. Absent or empty: every outside path
refused." Add:

```ts
/** Paths inside `readDirs` the session must not read (a card shift's scoped vault: `scopedVaultHidden`). */
hiddenReads?: string[];
```

**`opencodePermission`**: replace lines 342-353 with
`external_directory: opencodeExternalDirectory(i.readDirs, i.hiddenReads),`. Update the doc comment bullet: "an access
outside the working folder: refused, except reads of the session's read folders (the box mounts them read-only with
secrets masked)".

**`runIn`** (line 801-806): pass `readDirs` for every role, and compute the hidden paths outside the pure function (because
`vaultSiblingMasks` lists the folder):

```ts
permission: opencodePermission({
  perms: opts.perms,
  roleKey: opts.roleKey,
  chat: opts.chat,
  readDirs: input.readDirs ?? [],
  hiddenReads: (input.scopedVaults ?? []).flatMap(scopedVaultHidden),
}),
```

Import `scopedVaultHidden` from `./claude-policy.ts`. `opencode.ts` already imports `agentEnv`, `toolchainReadPaths` and
others from there, so this is not a new dependency direction. Compute the hidden list once, before `cmdFor`: `cmdFor` runs
again on macOS with the bridge port.

Leave everything else alone:

- `readBox` still gates `aomOnlyShell`, `replaceShell`, `noShellHosts` (line 835) and the Seatbelt refusal (line 873).
- `edit`, `bash`, `webfetch` are unchanged. Writes are not widened.
- `opencodeBoxPermission` is unchanged. `boxCli` is unchanged.

`ChatStartInput` also has `scopedVaults` (`types.ts:359`). `runIn` reads `input.scopedVaults` for both shapes. Use
`'scopedVaults' in input ? input.scopedVaults : undefined` only if the type check complains. Both interfaces declare it
optional, so `input.scopedVaults` should type-check on the union.

### 4.2 Docs: `docs/RUNNER.md`

- Line ~2028 (opencode runtime, "Permissions are last match wins"): replace "`external_directory` is denied" with
  "`external_directory`: every path outside the working folder is denied, except reads of the session's read folders
  (reference repositories, vault clones). The box mounts them read-only with secret files masked. A card shift's other
  vault projects and the vault's `.git` stay denied."
- The "CEO read box / Harness runtimes" paragraph (around line 405, from GWP-625): if it says the read-folder allow-list is
  read-box only, note that every opencode role now gets it, while the read box still adds the aom-only shim and no shell
  hosts.

### 4.3 Not changed

`claude-code.ts`, `claude-policy.ts` (only imported from), `codex.ts`, `gemini.ts`, `read-only-dirs.ts`,
`harness-sandbox.ts`, `box/*`, `ceo-read-box.ts`, `registry.ts`, `merge-check/programs.ts`, `packages/`, `apps/server`.
GWP-652 (Codex read command, same group) touches `read-only-dirs.ts` and `codex.ts`. This card touches neither, so the two
cards do not conflict.

## 5. Risks

| Risk | Mitigation |
| --- | --- |
| A restricted CEO (and a CEO chat) on opencode now reads its vault folders with file tools | Intended: it matches Claude Code's restricted CEO and GWP-600 ("the organization vaults stay"). The project clones are still dropped by `ceoReadBoxFallback` before `runIn`. The test asserts that `/clone` is absent. |
| opencode's pattern match differs from the assumption (absolute path, `*` crosses `/`) | GWP-625 made the same assumption for the read box. Unit tests check the shape. The opt-in real test and the devbox check read a file for real. If matching fails, reads stay refused, which is today's behaviour, so nothing is widened. |
| Another project's vault folder through the shell | Pre-existing, and the same on Gemini and Codex (2.4). Not widened by this card. Backlog follow-up: mask `scopedVaultHidden` in `harnessMounts`. |
| A vault project folder created after the start is not in the hidden list | Same limit as Claude Code (`vaultSiblingMasks` doc comment): the list is built at every session start. |
| An `addDirs` folder (unmasked) | Not added to the allow-list (option D). |

## 6. Acceptance criteria mapped to the design and tests

All tests are in `apps/runner/test`, run with vitest. The real test is opt-in (`AOM_OPENCODE_REAL_BIN` and bwrap), as the
existing `opencode-real.test.ts` already is.

| Criterion | Design | Test |
| --- | --- | --- |
| Every role on opencode can read a file in a `readDirs` repository | 4.1: the gate is removed, `readDirs` goes to `opencodeExternalDirectory` | Unit (`opencode-adapter.test.ts`): `start()` for a builder, an architect (path-limited, with `writeScope`), an analyst (no shell), and `startChat()` for a reviewer, each with `readDirs: ['/ref']`. The captured config has `external_directory` equal to `{'*':'deny','/ref':'allow','/ref/*':'allow'}`. Unit: `opencodePermission` gives the same `external_directory` for role keys `builder`, `architect`, `reviewer`, `analyst`, `tester`, `writer`, `ceo`, with `chat` true and false. Real (opt-in, `opencode-real.test.ts`): a reviewer or architect run with `readDirs: [<tmp ref repo>]`. The fake API asks the `read` tool for `<ref>/README.md` holding a marker, and the marker reaches the model. |
| Paths outside `readDirs` and outside the working folder stay denied | `'*': 'deny'` first | Unit: the entries start with `['*','deny']` and contain no other allow. Real: a `read` of a file in a sibling temp folder that is **not** in `readDirs` (mounted through `addDirs` or simply absent) comes back refused or as an error, and its marker never reaches the model. |
| With no `readDirs`, the config is identical to today's | `opencodeExternalDirectory([])` returns `'deny'` | Unit: `opencodePermission` without `readDirs`, with `[]`, and with `hiddenReads` but no `readDirs` all give `'deny'`. A `toEqual` on the whole object for a builder, compared against a literal of today's object (the existing test at line 269 stays). Unit: a `start()` with no `readDirs` gives `external_directory: 'deny'` in the config. |
| A write or edit into a `readDirs` folder is refused | `edit` unchanged; read-only bind | Unit: `edit` is unchanged for each role (allow for builder, deny for analyst and chats). Real: a builder (edit allowed) calls `write` on `<ref>/new.txt`, and the file does not exist afterwards (EROFS from the box). The existing `harness-sandbox.test.ts` write case stays. |
| Secret and sign-in files in a `readDirs` folder are unreadable | Box masks (`scanMasksFor`, `homeSecretsOf`), unchanged | Real: `<ref>/.env` and `<ref>/.git-credentials` hold markers. A `read` of each returns empty or an error, and no marker reaches the model. Unit: `harnessMounts` already covers this (`harness-sandbox.test.ts`). Add one assertion that the opencode launch for a non-CEO role still lists the ref in `sandbox.readDirs` (that is what the masks key off), so the masks apply. |
| Allow-list shared with GWP-625, not duplicated | One `opencodeExternalDirectory`, used by the read box and every role through the same `opencodePermission` call | Unit: `opencodeExternalDirectory(['/c1','/c2'])` equals the old read-box entries in order. The existing read-box tests (`ceo-read-box-harness.test.ts:48-56`, `opencode-adapter.test.ts:1218`) stay green unedited. Review: `grep -n "'/\*'\|/\*\`" opencode.ts` finds a single builder. |
| Claude Code, Codex, Gemini unchanged | No edit outside `opencode.ts` and `docs/` | The `claude-*`, `codex-*`, `gemini-*` and `devops-guard-matrix` tests pass with no edits. `opencode-devops-box.test.ts:214` (`external_directory: 'allow'`) passes unedited. |
| (Trap 2.4) A card shift's other vault projects stay denied to file tools | `hiddenReads` from `scopedVaultHidden` placed after the allows | Unit: `opencodeExternalDirectory(['/v'], ['/v/.git','/v/projects/b'])` gives the entries `*` deny, `/v` allow, `/v/*` allow, `/v/.git` deny, `/v/.git/*` deny, `/v/projects/b` deny, `/v/projects/b/*` deny, **in that order**. Adapter: a `start()` with `scopedVaults: [{dir: <tmp vault>, keep: <tmp vault>/projects/a}]`, where the temp vault has `projects/a` and `projects/b`, gives a config with `projects/b` denied and `projects/a` not denied. |

**Updated existing test:** `opencode-adapter.test.ts` ~1256, "retries once restricted when the read box launch fails". The
expectation changes from `'deny'` to `{'*':'deny','/vault':'allow','/vault/*':'allow'}`, and the test also asserts there is no
`/clone` key. Say so in the handoff, because it is an intended change of a GWP-625 assertion.

**Regression run:** the `apps/runner` unit suite (`pnpm --filter runner test` or the repo's usual command). The
`*-real.test.ts` suites skip without the binaries.

## 7. After the build (non-blocking, devbox)

With the real opencode 1.19.x, run an architect on an opencode model on a card with a reference repository, then check:

- it reads a file in the reference repository;
- a write there fails;
- `.env` in the repository reads empty;
- a path outside the folders is refused.

## 8. Follow-ups (outside this card)

- **Harness box: apply `scopedVaults`.** Mask `scopedVaultHidden` (tmpfs) in `harnessMounts` for opencode, Gemini and Codex,
  so a card shift's shell and the Gemini and Codex file tools cannot read other projects' org-vault folders either. Filed
  as a backlog suggestion.
