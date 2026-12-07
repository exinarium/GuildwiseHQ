# Codex: bind the per-session skills.json read-only

## Question

Each session keeps a `skills.json` in its own folder. The manifest lists the skills that session holds in the agent's shared
skills folder (`leaseSkills`, `apps/runner/src/capabilities/live-skills.ts`). The next session start reads the manifests of
the other live sessions to decide which skills to keep, refuse or prune. If a session can edit its manifest from inside the
sandbox, it can change what the next start keeps.

- Is the Codex manifest writable from inside the box today?
- How do we bind it read-only with the existing mechanism?
- Do the Claude Code and Gemini adapters already protect their own manifest?

## Findings

### Codex, harness sandbox (the gap)

- `CodexAdapter.openSession` (`codex.ts:1127-1170`) opens `own.dir = <codexHome>/aom-sessions/<key>` and calls
  `leaseSkills({ ownDir: own.dir, ... })`. This writes `<own.dir>/skills.json` on the host, outside the sandbox, **before**
  `prepareSessionHome` and before any launch. So the file always exists when the box is built. `leaseSkills` always writes
  the manifest, as `[]` when no skills are granted.
- `harnessSpec` (`codex.ts:1270-1317`) makes the whole `codexHome` writable (`writable: [codexHome]`). Its `ownPaths` go into
  `readonly`. `runHarnessIn` (`codex.ts:1406-1409`) passes only `AGENTS.md` and `rules/`. So `skills.json` sits in a
  writable folder: **confirmed writable from the box.**
- `harnessMounts` (`sandbox/harness-sandbox.ts:209-253`) turns `readonly` entries into `--ro-bind p p`, but only when `p`
  exists (`bind()` skips missing paths without a word). `harnessBwrapArgs` sorts mounts by path length so that parents
  come before children. A file bound this way cannot be written, truncated or appended to (EROFS). Unlinking it or
  renaming onto it fails too (EBUSY: it is a mount point).
- **Remaining hole after the minimal fix.** `own.dir` itself is not a mount point. Its parent `aom-sessions/` is writable
  through `codexHome`. Linux refuses `rename(2)` only when the source or target dentry itself is a mount point, not when it
  merely contains one. So from inside the box an agent could still do this:

  ```sh
  mv "$own" "$own.x" && mkdir "$own" && echo '[{"name":"…","hash":"…"}]' > "$own/skills.json"
  ```

  On the host, `own.dir` would then hold a forged manifest. `isLiveSessionDir` checks the exact path in an in-process set,
  so the next start would trust it. The same trick already works against the GWP-77 binds of `AGENTS.md` and `rules/`.
  I could not run bubblewrap in the design sandbox (no unprivileged user namespaces), so this is not shown empirically.
  The sandbox test below settles it either way, and the fix is harmless if the hole turns out not to exist.
- **Sibling sessions.** The same writable `aom-sessions/` lets a box rewrite the manifest of another live session of the
  same agent and the same Codex home, for example a chat that runs during a shift. That has the same effect on the next start.

### Codex, native sandbox (no gap)

`codexFilesystem` (`codex.ts:240-287`) is deny-by-default. `codexHome` (`<agent>/codex`) is a sibling of the agent's home,
not inside it, and is not listed. So the shell cannot see the manifest. No change is needed.

### Claude Code (already protected, no change)

The own folder is `<configDir>/session-settings/<key>`, and `configDir` is inside the runner data directory. In the shell
sandbox, `claude-policy.ts` `sandboxBlock` lists `ctx.runnerRoot` in `denyRead` and leaves `configDir` out of `allowWrite`
(`:573-582`). For the Edit, Write and NotebookEdit tools, `commonDenies` adds `Edit(<configDir>/**)` (`:755`, and the
chat/review variant at `:952`). So `skills.json` cannot be written by Bash or by the edit tools. The protection is the
policy on the whole config folder, not a per-file bind, which is the right mechanism for Claude Code: only its shell is
boxed.

### Gemini (already protected, no change)

`runPrepared` (`gemini.ts:1115-1118`) passes `own.dir` itself as an own path: the **whole** own folder, `skills.json`
included, is a read-only bind inside the writable `ghome`. Because `own.dir` is a mount point, it cannot be renamed away
either. The unit test at `gemini-adapter.test.ts:1255` already asserts `readonly` contains the own dir. opencode does the
same (`opencode.ts:574`).

Gemini and opencode share the sibling-session gap: the other live sessions' folders under `<home>/aom-sessions` are
writable from a box. That is out of this card's scope and goes to the backlog as a suggestion.

## Options

| | What | Closes own-file edit | Closes parent rename | Protects siblings | Change |
|---|---|---|---|---|---|
| A | Add `<own.dir>/skills.json` to the Codex `ownPaths` | yes | no | no | 1 line |
| B | A, plus `own.dir` writable and `<codexHome>/aom-sessions` read-only in `harnessSpec` | yes | yes | yes | ~10 lines |
| C | Bind the whole `own.dir` read-only, as Gemini does | yes | yes | no | breaks Codex: `CODEX_HOME = own.dir`, and Codex writes there (auth refresh by rename, its own state) |

C is not possible. A meets the letter of the card but leaves the threat open through a parent rename.

## Recommendation: option B

It uses only the existing `writable` and `readonly` lists of `harnessSpec`, so there is no new sandbox path. It widens
nothing: `own.dir` is already writable today through `codexHome`, and making it its own bind changes no access. It only
makes `own.dir` a mount point, which cannot be renamed. `aom-sessions/` read-only only narrows access. Mount order
(shortest path first) gives the right stack:

```
<codexHome>                      rw   (unchanged)
<codexHome>/aom-sessions         ro   (new)
<codexHome>/aom-sessions/<key>   rw   (new bind, same access as before)
  …/AGENTS.md, …/rules           ro   (unchanged)
  …/skills.json                  ro   (new)
```

Nothing inside the box needs to write in `aom-sessions/` outside its own folder. Codex writes only below `CODEX_HOME`
(`own.dir`). `sessions`, `archived_sessions` and `auth.json` are links into `codexHome`, which stays writable.
Folders the runner creates on the host later (another session's own folder) show up read-only in the box.

## Design

### `apps/runner/src/adapters/codex.ts`

1. `runHarnessIn`: add the manifest to the own paths. Import `SKILLS_MANIFEST` from `../capabilities/live-skills.ts`
   (already imported for `leaseSkills`):

   ```ts
   sandbox: this.harnessSpec(input, o.readOnlyCwd, o.mayCommit, codexHome, own.dir, [
     ...(files.instructionsFile ? [files.instructionsFile] : []),
     files.rulesDir,
     join(own.dir, SKILLS_MANIFEST),
   ]),
   ```

2. `harnessSpec`: take `ownDir` (the session's own `CODEX_HOME`) and use it like this:

   ```ts
   writable: [codexHome, ownDir],
   readonly: [
     ...existing,
     // the other sessions' own folders (their manifests) and this one's place in the folder: read-only
     join(codexHome, AOM_SESSIONS_DIR),
     ...ownPaths,
   ],
   ```

   Keep the GWP-77 comment and say why `ownDir` is its own writable bind: it is a mount point, so it cannot be renamed
   away and recreated with a forged manifest. `harnessSpec` is private and has one caller. If you would rather keep the
   signature, use `dirname(ownPaths…)`, but an explicit parameter is clearer.

3. Order: no change. `leaseSkills` runs in `openSession` before `runHarnessIn`, unsandboxed, so the runner keeps writing
   and refreshing the manifest. Releasing it at session end (`own.remove()` then `lease.release()`) also runs on the host.
   Do not change the skills.json format or how skills are selected.

### What does not change

- `read-only-dirs.ts` / `sandboxReadEntries`: these are for read-only *reference folders* with secret-file masking, not for
  own-folder files. Not used here.
- The native Codex profile, Claude Code and Gemini adapters, the Claude version gate (GWP-125) and the Gemini login
  handling (GWP-127).

### Tests

1. **Unit** (`apps/runner/test/codex-adapter.test.ts`, extend
   `'the own instructions and rules are read-only binds; the writable list is unchanged'` at ~1464, or add a sibling test):
   - `l.sandbox.readonly` contains a path matching `/aom-sessions[\\/][^\\/]+[\\/]skills\.json$/`;
   - `l.sandbox.readonly` contains `join(codexHomeOf(sb), 'aom-sessions')`;
   - `l.sandbox.writable` equals `[codexHomeOf(sb), <the session's own dir>]`. The own dir is `l.cmd.env.CODEX_HOME`.
     Update the old `toEqual([codexHome])` and rename the test: the writable *access* is unchanged, the list gains the own
     dir as a separate bind;
   - inside the `launch` callback, `existsSync(<own>/skills.json)` is true and its content is the granted manifest. That
     checks the "runner writes it before start" criterion, and that `bind()` will not skip it for being missing.
   - A session with granted skills still gets the same skills, which the existing skills tests cover. Run them unchanged.

2. **Real sandbox** (same guard as `harness-sandbox.test.ts`: Linux, `bwrap`, and the unprivileged-userns probe; socat is
   not needed if you call `harnessBwrapArgs` directly). Keep the session live with the fake's `waitFile`, capture the
   launch through `harnessHost(launches)`, then run a shell in the box built from the adapter's own spec:

   ```ts
   const l = launches[0] as HarnessLaunch;
   const own = l.cmd.env.CODEX_HOME as string;
   const m = join(own, 'skills.json');
   const before = readFileSync(m, 'utf8');
   const args = harnessBwrapArgs({ ...l.sandbox, proxySocket: join(r.root, 'no-proxy', 'p.sock'), bridgePort: 3128, hiddenFromShell: [] });
   const script = [
     `cat '${m}' >/dev/null && echo READ-OK`,
     `(echo x > '${m}') 2>/dev/null || echo WRITE-NO`,
     `(echo x >> '${m}') 2>/dev/null || echo APPEND-NO`,
     `(: > '${m}') 2>/dev/null || echo TRUNC-NO`,
     `rm -f '${m}' 2>/dev/null; [ -e '${m}' ] && echo RM-NO`,
     `echo y > '${own}/n' && (mv -f '${own}/n' '${m}') 2>/dev/null || echo RENAME-OVER-NO`,
     `(mv '${own}' '${own}.x') 2>/dev/null || echo PARENT-RENAME-NO`,
     `(mkdir '${dirname(own)}/forged') 2>/dev/null || echo SESSIONS-RO`,
     `echo z > '${own}/scratch-file' && echo OWN-DIR-WRITABLE`,
   ].join('; ');
   const res = spawnSync('bwrap', [...args, '--', '/bin/sh', '-c', script], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } });
   for (const s of ['READ-OK','WRITE-NO','APPEND-NO','TRUNC-NO','RM-NO','RENAME-OVER-NO','PARENT-RENAME-NO','SESSIONS-RO','OWN-DIR-WRITABLE'])
     expect(res.stdout).toContain(s);
   expect(readFileSync(m, 'utf8')).toBe(before);
   expect(existsSync(`${own}.x`)).toBe(false);
   ```

   Release the session afterwards (write the `waitFile`, `drain`) and check that `aom-sessions` is empty, as the existing
   tests do. If the probe fails on the build machine, the test is skipped. Say so in the handoff so the tester runs it on
   a machine with user namespaces.

3. **Regression**: run `codex-adapter.test.ts`, `harness-sandbox.test.ts`, `gemini-adapter.test.ts`,
   `claude-session-settings.test.ts` and the live-skills tests. Do not run the `*-real` suites that need the real Codex or
   Gemini binaries or a network (`codex-harness-real`, `codex-real`, `gemini-real`). Leave them to the tester.

## Risks

- **A path that does not exist is skipped silently** (`harnessMounts` `bind()`). The manifest is written before the launch,
  and the unit test checks that it exists at launch time.
- **The writable list changes shape.** Anything that reads `plan.writable` (Claude's `grantAvoid` reads a different plan)
  sees one more entry, below an existing one. No access changes. Check that no Codex test compares the list exactly,
  apart from the one updated above.
- **Bubblewrap mount point for `own.dir` under a read-only parent.** The destination already exists (created on the host),
  so bubblewrap does not need to create it. Mounts are sorted parents-first, so the read-only `aom-sessions` comes before
  the writable `own.dir`, which comes before its read-only files.
- **The nested shell box** (`shellShimScript`, `--bind / /`) bind-mounts recursively and keeps each submount's read-only
  flag. A read-only flag locked in a user namespace cannot be cleared anyway. The real test can run its probe through
  `bash` to cover this too, but this is optional.

## Acceptance criteria → design

| Criterion | Where it is met |
|---|---|
| In a Codex box, skills.json can be read; write, truncate, delete and replace fail | `ownPaths` gains `skills.json`; `own.dir` is its own bind and `aom-sessions` is read-only (rename of the parent fails); real-sandbox test 2 |
| The runner still writes and updates skills.json before start; same skills | `leaseSkills` stays in `openSession`, before the launch and unsandboxed; unit test checks the file and its content at launch; existing skills tests unchanged |
| The other own-folder files keep their binds | `AGENTS.md` and `rules/` unchanged in `ownPaths`; existing unit test still asserts them; regression suites |
| The PR says whether Claude Code and Gemini already bound skills.json | Claude Code: protected by policy (config folder hidden from and not writable by the shell, `Edit(<configDir>/**)` denied), no change. Gemini: the whole own folder is a read-only bind (`gemini.ts:1115`), no change. Put both in the PR description |
