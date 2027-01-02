# Slow runner test: the Bedrock box guard test walks the whole disk of the CI machine

Test: `apps/runner/test/bedrock-box-guard-real.test.ts`, "the guard with the real bubblewrap: a DevOps box on Bedrock
(AC 2)", inner and outer cases. Tests only. No change under `apps/runner/src`.

## 1. Question

The inner case timed out at 180 000 ms in core CI run 52001484028 (development, a123de41b). Earlier runs took 66 s,
161 s and 171 s. Where does the time go, and how can the walk get shorter without weakening what the test proves?

## 2. Findings

### 2.1 What the file does today

GWP-560 has merged (card facts: done, merged), so development already has the GWP-572 §5 design:

- Credential values are new in every run (`RUN`), and `SINCE` is the start time minus 2 s.
- The stand-in (`STANDIN`, lines 71-88) runs
  `find / \( -path /proc -o -path /sys -o -path /dev \) -prune -o -type f -newerct @SINCE -print0`, then greps only the
  changed files for the four values (`HIT=`) and for the canary (`CANARY=`).
- The canary is `binHome()/canary.txt`. That folder belongs to the test user, and the box binds it read-only as the
  CLI's folder.

So GWP-572 already removed the content read of `/usr`. What is left is a **metadata walk**. `-newerct` needs an
`lstat` of every regular file the box can see, so it reads every inode of the host's `/usr`, `/etc` and real
`SYSTEM_DIRS`, which are bound read-only (`harness-sandbox.ts:121-123,211,219-223`).

### 2.2 Why that is slow on core CI and fast on devbox

- On this workstation, `/usr` has 125 406 files and 19 745 folders, and `/etc` has 918 files and 273 folders. A warm
  `find /usr /etc -type f -newerct` takes 0.5 s. A folders-only walk (`-type d`) takes 0.27 s.
- Core CI runs on `ubuntu-24.04` (`.github/workflows/ci.yml:126`). That image fills `/usr` with toolchains: the
  Android SDK, .NET, JVMs, Swift, GHCup, PowerShell, the Google Cloud SDK, vcpkg and global node modules. That is many
  times more inodes, read from a cold disk on a fresh VM while other test files run at the same time.
- Vitest runs the two cases one after the other (inner first). The inner case pays for the cold reads. The outer case
  then finds the inodes in memory and finishes in about 3 s (from the card). Everything else in a case (start, env
  dump, grep of the few changed files) is the same in both cases. So the inner case's extra time is the cold walk:
  roughly 63 s to more than 177 s.

**Cause (suspected cause confirmed by reasoning, to be confirmed by measurement in the build):** the time goes into the
cold `lstat` of every inode in the CI image's `/usr`, not into the content grep. The builder records the numbers (§5,
step 1).

### 2.3 What is writable on the CI image (affects how much can be left out)

`actions/runner-images`, `images/ubuntu/scripts/build/install-android-sdk.sh` ends with
`chmod -R a+rwx ${ANDROID_SDK_ROOT}` (`/usr/local/lib/android/sdk`). So the largest tree under `/usr` on core CI is
**world-writable**. Under the card's rule (keep everything the test user can write to), it **stays in the walk**. Some
other toolchain folders may be writable too (vcpkg has been made 0777 in some image versions; I could not confirm the
current one). The root-owned, unwritable trees can be left out: .NET, JVMs, Swift, the Google Cloud SDK, PowerShell,
most of `/usr/lib` and `/usr/share`.

This is the main risk for the "< 60 s" criterion (§7). The rule is still the right one: the runner, running as that
user, could write a credential into a world-writable SDK folder, and the box can read it.

### 2.4 Whose rights count, and where to check them

The threat is the **runner** leaking a value into something the box can read. The runner runs as the test user, on the
host, outside the box. So the rights that count are that user's rights **on the host**.

A check inside the box (`find -writable`, `test -w`) gives the wrong answer. Every read-only bind returns EROFS, so the
runner's own read-only binds, such as the canary folder, the config dir overlays and the CLI folder, would all look
unwritable. They would be left out, and the canary would vanish. (The planning note suggested an in-box check. This is
why the design does not use one.)

The box does know which folders are **mounts**: `/proc/self/mountinfo` inside the box lists every bind, tmpfs and file
bind the runner added. That list is the run-time source for "never leave out what the runner adds".

## 3. Options

| | Rule | Verdict |
|---|---|---|
| A | Leave out a fixed list (`/usr`, `/etc`) | Rejected by the card: not decided from real rights, and it drops writable trees such as the a+rwx Android SDK |
| B | Leave out every folder that is not writable **inside the box** | Wrong: read-only binds look unwritable; the canary folder and the runner's read-only binds would be dropped |
| C | Leave out a folder whose top is not writable on the host | Wrong: a writable child (the Android SDK under a root-owned `/usr/local/lib`) would be dropped (planning trap 2) |
| D | **Frozen-subtree rule (recommended).** On the host, walk only the **folders** of the system roots the box binds. A folder is *frozen* when the test user cannot write it (`access(W_OK)`, real rights, ACLs included), does not own it, can read it, and every folder below it is frozen. Inside the box, the stand-in prunes the frozen folders, except a folder that is a mount, or holds a mount, the runner added | Recommended |
| E | Raise the limit, skip, or retry | Not allowed |

Why D is cheaper: a folders-only walk reads folder inodes and folder blocks only. File types come from `d_type`, so no
file inode is read. File inodes outnumber folder inodes about 6:1 here. In the box, the walk then reads file inodes only
in the folders that are kept. Both walks are timed and printed.

What D does not prove (state this in the PR and in the doc comment): a file the user can write that sits in a frozen
folder (for example a user-owned file in a root-owned folder) is left out. Proving that there is none needs the per-file
`lstat` that costs the time. The card defines the rule at folder level ("leave out folders the test user cannot write
to"). A new file needs a writable folder, and a folder the user owns can be made writable, so both are always kept.
Only an in-place write to an existing file in a frozen folder is outside the walk.

## 4. Design

All in `apps/runner/test/bedrock-box-guard-real.test.ts`. `aws-box-files.ts`, `bin-home.ts`, `helpers.ts` and
`tmp-root.ts` stay as they are. Import `systemRoBinds` from `../src/sandbox/harness-sandbox.ts` (it is already
exported; importing it changes no production code). That gives the candidate roots, the same list the box binds on this
host. The decision itself comes only from the rights checks below.

### 4.1 Host side: the frozen folders (new function in the test file)

```ts
/** A path find's -path matches literally and the stand-in's here-doc carries safely; any other is never left out. */
const plainPath = (p: string) => /^\/[A-Za-z0-9._+@%,:=/-]+$/.test(p);

/**
 * The folders under `roots` this user can change nothing in, decided from the real rights on this host (where the runner
 * writes, as this user): not writable (access W_OK), not owned, readable, and every folder below them frozen too.
 * Folders only (a Dirent's type, no stat of a file), no link followed. Reported at depth >= 2 (`/usr/share`, never
 * `/usr`), so a runner mount inside one root drops only that branch.
 */
function frozenDirs(roots: string[]): { frozen: string[]; folders: number; ms: number } {
  const t0 = performance.now();
  const uid = process.getuid?.();
  const frozen: string[] = [];
  let folders = 0;
  const visit = (d: string, depth: number): boolean => {
    folders++;
    let ok = true;
    try {
      if (lstatSync(d).uid === uid) ok = false;
    } catch {
      return false;
    }
    try {
      accessSync(d, constants.W_OK);
      ok = false; // writable: kept
    } catch {}
    let kids: Dirent[];
    try {
      kids = readdirSync(d, { withFileTypes: true });
    } catch {
      return false; // unreadable here: cannot prove anything below, keep it
    }
    const frozenKids: string[] = [];
    for (const k of kids) {
      if (!k.isDirectory()) continue;
      const c = join(d, k.name);
      if (visit(c, depth + 1)) frozenKids.push(c);
      else ok = false;
    }
    // the largest frozen folders at depth >= 2: a folder that is not frozen, or a root, reports its frozen children
    // (a frozen child whose path is not plain is not reported, and nothing below it is: it is walked in full)
    if (!ok || depth === 1) for (const c of frozenKids) if (plainPath(c)) frozen.push(c);
    return ok;
  };
  for (const r of roots) visit(r, 1);
  return { frozen, folders, ms: Math.round(performance.now() - t0) };
}
```

The emit logic above is a sketch. The builder may restructure it, but must keep these properties:

1. A folder is frozen only if it is not writable, not owned by the user, readable, and every child folder is frozen.
2. Only the largest frozen folders are emitted, at depth >= 2.
3. Paths that are not `plainPath` are never emitted.
4. No symlink is followed (`Dirent.isDirectory()` is false for a link).

Lexical paths are fine. The box binds each system root at the same path (`--ro-bind d d`), and `systemRoBinds()`
returns only real folders, not merged-usr links.

Compute it **once per file** in a `beforeAll` inside the `describe.skipIf(!bwrapOk)` block, with an explicit timeout
of 180 000 ms (vitest's default hook limit is 10 s and `vitest.config.ts` sets no `hookTimeout`). Print:
`process.stdout.write(\`bedrock-box-guard-real: frozen folders ${frozen.length} of ${folders} folders under ${roots.join(' ')}, ${ms} ms\n\`)`.
Both cases share the result. The cost is printed and not hidden: it is one folder walk instead of a second file walk.

### 4.2 Box side: the stand-in becomes a function

`const standin = (frozen: string[]) => \`#!/bin/sh ...\``, written by each case, as today. It changes in three ways.

1. The frozen list arrives in a here-doc, which is safe because every entry is a `plainPath`:
   ```sh
   cat > "$PWD/frozen.lst" <<'EOF'
   /usr/share
   ...
   EOF
   ```
   Keep this inside the `{ ... } > "$out"` block, or just before it.
2. Mounts the runner added are never left out. Read `/proc/self/mountinfo` with plain `sh`; field 5 is the mount
   point (no awk needed). Drop a frozen entry `P` when a mount point `M` is strictly inside it (`M` starts with
   `P/`), or when `M = P` and `P` is not one of the system roots:
   ```sh
   cut -d' ' -f5 /proc/self/mountinfo > "$PWD/mounts.lst"
   set --
   while IFS= read -r p; do
     keep=
     while IFS= read -r m; do case "$m" in "$p" | "$p"/*) keep=1 ;; esac; done < "$PWD/mounts.lst"
     if [ -n "$keep" ]; then echo "KEPT-MOUNT=$p"; else echo "PRUNE=$p"; set -- "$@" -o -path "$p"; fi
   done < "$PWD/frozen.lst"
   ```
   A quoted `"$p"` in a `case` pattern matches literally, and `plainPath` already keeps glob characters out of
   `-path`. mountinfo writes a space as `\040`; that cannot break the prefix test, because a `plainPath` holds no space
   or backslash. The roots are never in `frozen.lst` (depth >= 2), so "`M = P` and not a system root" reduces to "`M = P`". The
   loop over the stand-in's own arguments (`ARG=`) must run **before** `set --` resets them.
   Examples that this protects: the outer box binds the guard shell over `/usr/bin/bash`, so `/usr/bin` is kept; the
   DevOps box mounts a tmpfs at `/etc/ssh`, so `/etc/ssh` is kept; a CLI or node folder bound under `/usr` is kept.
3. Time the walk:
   ```sh
   t0=$(date +%s%N)
   find / \( -path /proc -o -path /sys -o -path /dev "$@" \) -prune -o -type f -newerct @${SINCE} -print0 > "$changed" 2>/dev/null
   t1=$(date +%s%N)
   echo "WALK-MS=$(( (t1 - t0) / 1000000 ))"
   ```
   The existing `HIT=` and `CANARY=` greps stay as they are. Add `PLANTED=` (§4.3) and keep `DONE`.

`frozen.lst`, `mounts.lst` and `changed.lst` are new files in the request folder, so they are grepped too. They hold
paths only, never a value, so `HIT` stays empty. Keep using `shellPattern` for every value in the script.

### 4.3 The second control: a planted credential value in a writable folder

- Value: `const PLANTED = \`SENTINEL-PLANTED-${RUN}\``. It has the shape of a credential value, but it is not one of
  `VALUES` and the runner is never given it, so `HIT=` stays `[]`.
- Where: the request folder (`s.cwd`). The test user can write it on the host, and the box binds it read-write and can
  read it. Add an optional `beforeStart?: (s: Awaited<ReturnType<typeof setup>>) => void` to `startBox`, called after
  `setup()` and before `adapter.start`. The case writes
  `writeFileSync(join(s.cwd, 'planted', 'planted.txt'), \`${PLANTED}\n\`)` after a `mkdirSync`.
- The stand-in adds
  `xargs -0 -r grep -IlF ${shellPattern(PLANTED)} -- < "$changed" 2>/dev/null | sed 's/^/PLANTED=/'`.
- Assertion: exactly one `PLANTED=` line, and it matches `/\/planted\/planted\.txt$/`. The test fails when the walk no
  longer reaches writable folders.

### 4.4 Assertions and logging added to each case

- Parse `WALK-MS=` and print
  `bedrock-box-guard-real ${level}: walk ${walkMs} ms, ${pruned.length} folders left out, ${keptMount.length} kept as mounts\n`
  with `process.stdout.write`. The GWP-560 lines use the same channel, and vitest shows it in the CI log.
- Check on the host that every folder the walk left out obeyed the rule, after the run and apart from the computation.
  For each `PRUNE=` path `p`:
  - `p` is under one of `systemRoBinds()`;
  - `accessSync(p, W_OK)` throws;
  - `lstatSync(p).uid !== process.getuid()`;
  - `p` is not inside `binHome()`, `r.home`, `r.sb.root`, `r.cwd` or `tmpdir()`.
- Also `expect(walkMs).toBeGreaterThan(0)`. A crashed walk prints no line and then fails on the number.
- Everything else stays: env, args, `SIZE`, `refusedCredentialKeys`, `HIT=` `[]`, one `CANARY=` ending in
  `/canary.txt`, and the GWP-560 placeholder checks. Keep `180_000` on both cases. No skip, no retry.
- Update the doc comment at the top of the file (the "a walk of `/` without /proc, /sys and /dev" sentence) and the
  comment above `STANDIN`. Say that the system folders the test user can change nothing in are left out, decided on
  the host from the real rights, that mounts the runner added are always walked, and why (the cold CI walk). State the
  limit from §3: a writable file inside a frozen folder is not walked.

## 5. Build and measurement plan

1. **Before** (do not commit): add only `t0`/`t1`/`WALK-MS` to today's stand-in and print it. Run the file on devbox
   twice: first after something that evicts the cache if possible (if not, note that it was warm), then warm. In the PR,
   record those numbers, the CI test durations from the card (66 s, 161 s, 171 s, >180 s inner; about 3 s outer), and
   `find /usr -xdev -type f | wc -l` against `-type d` on devbox. If the builder can get a CI run of the timing-only
   commit through the runner, better; otherwise the PR's own CI run gives the "after" numbers.
2. Build §4. Run `pnpm --filter @aom/runner exec vitest run test/bedrock-box-guard-real.test.ts` (needs bubblewrap,
   which devbox has), then `test/bedrock-box-guard.test.ts`, then the full runner suite, `typecheck` and `lint`
   (biome) once each, in the foreground.
3. Temporary negative checks, not committed. Each must fail the test:
   - (a) delete the canary write;
   - (b) delete the planted write;
   - (c) prepend the request folder's parent to the frozen list;
   - (d) make `frozenDirs` return `/usr/bin` in the outer case. It must show up as `KEPT-MOUNT`; check that the
     post-check does not fail for it.
4. The PR description gives the cause, the before and after walk times per case, the frozen folder walk time, and the
   link to the CI run.

## 6. Acceptance criteria mapped

| AC | Where |
|---|---|
| Canary still found, only that one | §4.2: the `CANARY=` grep is unchanged. `binHome()` is not under a system root, so it is never on the frozen list; the post-check in §4.4 checks this |
| Second control: planted value in a writable folder is found | §4.3 `PLANTED=`, exactly one line |
| Exclusion decided at run time from real write rights; writable or runner-added never excluded | §4.1 `access(W_OK)` + ownership + subtree on the host; §4.2 mountinfo filter in the box; §4.4 post-check per `PRUNE=` |
| Walk duration printed for inner and outer | §4.2 `WALK-MS`, §4.4 print; §4.1 prints the folder walk once |
| Inner case < 60 s in core CI | Shown by the PR's CI run. See risk §7.1 |
| Both cases still run, no skip, retry or higher limit only | `for (const level of ['inner','outer'])` unchanged, `180_000` unchanged |
| PR states the measured cause | §5 step 1 and 4 |
| No change under `apps/runner/src`; `bedrock-box-guard.test.ts` green | Test file only, `aws-box-files.ts` untouched; `systemRoBinds` is imported, not changed |
| Full suite, type check, lint pass | §5 step 2 |

## 7. Risks

1. **The writable Android SDK stays in the walk on core CI.** `chmod -R a+rwx` makes it world-writable, so it is kept.
   If the inner walk is still over 60 s after the change, the cause is the size of the writable trees, not the rule.
   Do not widen the rule (for example by leaving out world-writable trees) on your own. Record the per-case `WALK-MS`, the
   `PRUNE=` / `KEPT-MOUNT=` counts and the frozen folder count from the PR's CI log, and ask the owner through a
   question. Options would be: accept the time,
   or leave out world-writable toolchain trees by an explicit owner decision.
2. **The folder walk on a cold disk** may itself take tens of seconds on CI. It runs once, in `beforeAll`, and is
   printed. It also warms the folder inodes for the inner walk. If it is close to its 180 s hook limit, report the
   numbers. Do not raise the limit.
3. **A file the user can write inside a frozen folder** is not walked (§3). This is a known limit of a folder-level
   rule, named in the doc comment and in the PR.
4. On CI the test user has passwordless sudo. Rights here mean file rights, not sudo, as the card intends.
5. If a runner mount sits inside a branch that holds most of the frozen folders, that branch is walked in full. The
   result is still correct, just slower on that machine. The depth-2 reporting keeps this branch small.
