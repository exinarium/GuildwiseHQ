# GWP-757: the Bedrock box guard test times out on the cold frozen-folder read

## 1. Question

Core CI on `development` (runs 52017452852 and 52027180471) fails one runner test:
`apps/runner/test/bedrock-box-guard-real.test.ts`, "every folder reported under the system roots obeys the rule, and none
is a root or a plain-path outsider", which reported "Test timed out in 120000ms" after 217,088 ms. Run 52032836543 passed
(69,931 ms). How do we make the host-side frozen-folder read (`frozenDirs`, added by GWP-755, see
`GWP-755-card-174-slow-runner-test-the-bedrock-box-guard-te.md` §4.1) read once per file, run faster on a cold disk, and
carry its own safety limit, while the leave-out rule stays exactly the same?

## 2. Findings

1. `frozenDirs(roots)` (test file, lines 98-135) is a depth-first walk with `lstatSync`, `accessSync(W_OK)` and
   `readdirSync(withFileTypes)` for every folder under `systemRoBinds()` (`/usr`, `/etc` and the real `/bin`, `/sbin`,
   `/lib*` folders). On the CI image that is about 112,584 folders.
2. It is called twice with the system roots:
   - the test "every folder reported ..." (line 321), under the CI test limit of 120,000 ms (`vitest.config.ts`:
     `testTimeout: process.env.CI ? 120_000 : 30_000`);
   - the `beforeAll` of "the guard with the real bubblewrap" (line 345), limit 180,000 ms.

   The first call pays the cold disk (217 s on a fresh CI VM); the second took 2,611 ms because the inodes and directory
   blocks were then in the page and dentry caches.
3. A synchronous walk cannot be stopped by a vitest limit. Vitest enforces a limit with a timer, and the timer cannot fire
   while the walk blocks the event loop; this is why the test reports "timed out in 120000ms" only after 217 s. A 300 s
   safety limit for the shared read therefore needs an asynchronous read.
4. `fs.promises` calls run on the libuv thread pool, 4 threads by default. `UV_THREADPOOL_SIZE` is read when the pool is
   first used, and in a vitest fork the pool is already in use (module loading) before the test file runs, so setting the
   variable from the test file has no effect. CI does not set it (`.github/workflows/ci.yml`, no match in the repository).
   An in-process async read can therefore have at most 4 file-system calls running in the kernel at once. That is the
   realistic gain on a cold, latency-bound disk (the GitHub `ubuntu-24.04` runner's Azure disk serves parallel requests
   well): up to about 4 times faster on cold I/O. Fully cached, the async read costs more CPU (promises and thread
   hand-offs) than the sync one.
5. Measured here (read-only, a scratch copy of both walks outside the repository, the same roots as `systemRoBinds()`):

   | Run (in this order) | Result | Time |
   |---|---|---|
   | old sync walk | 355 left out of 25,004 folders | 372 ms |
   | new async walk, 64 in flight, pool 4 | 355 of 25,004 | 715 ms |
   | old sync walk again | 355 of 25,004 | 486 ms |
   | new async walk, 64 in flight, `UV_THREADPOOL_SIZE=32` | 355 of 25,004 | 591 ms |

   The sorted left-out lists of all runs were byte-identical (`cmp`: no difference). The page cache was **not** dropped
   (no root in this sandbox, and the sandbox shows a smaller `/usr` than CI), so all of these are warm numbers. They show
   the rule is reproduced exactly and the warm cost of the async read is small (CI's 112k folders: about 2.6 s sync, so
   roughly 4-6 s async, well within the limits). They say nothing about cold speed; the builder measures that (§6).

## 3. Options

| | Approach | Cold speed-up | Limit possible | Cost / risk |
|---|---|---|---|---|
| A | Only memoise the sync walk (one call per file) | none: the first caller still pays 217 s | no (sync) | the 120 s test or the 180 s hook still fails on a cold VM |
| B | **Async walk with `fs.promises` (`lstat`, `access`, `readdir`) under a bounded gate, memoised, awaited in one file-level `beforeAll` with its own limit** | up to about 4x on cold I/O (thread pool of 4) | yes: `AbortSignal` in the walk plus the hook limit | small; one function, one file |
| C | B, but in a child `node` process started with `UV_THREADPOOL_SIZE=32-64` (a plain `.mjs` helper, killed by `execFile`'s `timeout`) | more parallel I/O than B | yes (kill) | a JS helper outside the type check, JSON over stdout, a second copy of the rule in another language level; more moving parts for a test-only fix |
| D | Parallel `find -writable -printf '%U'` processes per subtree | unclear, uneven split (`/usr/share`, `/usr/lib` dominate) | yes | the rule would be re-expressed in `find` and stderr parsing; read errors cannot be tied to folders reliably; violates "same rule, exactly" in spirit |
| E | Raise the test limits | n/a | n/a | forbidden by the card |

## 4. Recommendation: option B

B fixes CI on its own merits even when the cold speed-up is modest: the whole cold cost moves into one file-level hook
whose limit is 300 s, which is above the worst run seen (217 s with the slower sync walk), and both the 120 s test and the
180 s hook then only use a finished result. The parallel reads are the margin on top. C is kept as a fallback only if the
builder's cold measurement shows B gives no gain (not expected), and would need a new card note first.

## 5. Design

Only `apps/runner/test/bedrock-box-guard-real.test.ts` changes. No change to `apps/runner/src`, `guard.ts`,
`vitest.config.ts`, `bedrock-box-guard.test.ts` or CI files.

### 5.1 `frozenDirs` becomes async (same rule, same reporting)

```ts
import { access, lstat, readdir } from 'node:fs/promises';

/** At most this many file-system calls of the frozen-folder read in flight (the thread pool runs 4; no EMFILE). */
const FROZEN_READ_CONCURRENCY = 32;

async function frozenDirs(
  roots: string[],
  signal?: AbortSignal,
): Promise<{ frozen: string[]; folders: number; ms: number }> {
  const t0 = performance.now();
  const uid = process.getuid?.();
  const frozen: string[] = [];
  let folders = 0;
  // a gate around each single call, never around a folder's whole visit (a visit that held a slot while waiting for its
  // children would deadlock once the gate is full)
  let active = 0;
  const waiting: (() => void)[] = [];
  const gate = async <T>(call: () => Promise<T>): Promise<T> => {
    if (active < FROZEN_READ_CONCURRENCY) active++;
    else await new Promise<void>((r) => waiting.push(r));
    try {
      signal?.throwIfAborted();
      return await call();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
  const visit = async (d: string, depth: number): Promise<boolean> => {
    signal?.throwIfAborted();
    folders++;
    let ok = true;
    try {
      if ((await gate(() => lstat(d))).uid === uid) ok = false; // owned: its mode can be changed, kept
    } catch (e) {
      if (signal?.aborted) throw e;
      return false;
    }
    try {
      await gate(() => access(d, constants.W_OK));
      ok = false; // writable: kept
    } catch (e) {
      if (signal?.aborted) throw e;
    }
    let kids: Dirent[];
    try {
      kids = await gate(() => readdir(d, { withFileTypes: true }));
    } catch (e) {
      if (signal?.aborted) throw e;
      return false; // unreadable here: nothing below it is proven frozen, kept
    }
    const dirs = kids.filter((k) => k.isDirectory()).map((k) => join(d, k.name));
    const res = await Promise.all(dirs.map((c) => visit(c, depth + 1)));
    const frozenKids = dirs.filter((_, i) => res[i]);
    if (frozenKids.length < dirs.length) ok = false;
    if (!ok || depth === 1) for (const c of frozenKids) if (plainPath(c)) frozen.push(c);
    return ok;
  };
  await Promise.all(roots.map((r) => visit(r, 1)));
  return { frozen: frozen.sort(), folders, ms: Math.round(performance.now() - t0) };
}
```

(`Dirent` then comes from `node:fs` as a type only; `readdirSync` is no longer used and its import goes, or biome fails.)

Points the builder must keep:

- **The rule, line for line**: `lstat` error -> `false` (kept); owned -> not frozen; `access(W_OK)` success -> not
  frozen; `readdir` error -> `false`; a child that is not frozen makes the parent not frozen; only folders by the
  Dirent's type (no link followed; `readdir` of a root that is a link follows it exactly as `readdirSync` did); report
  frozen children of a kept folder or of a root, plain paths only, so depth >= 2. Any error keeps the folder (it is
  walked in the box). Only an abort is re-thrown instead of being read as "not frozen" — otherwise a timed-out read
  would silently return a too-short, still valid-looking list.
- **Order**: completion order differs from the sync walk, so the result is sorted. Nothing depends on the order (the
  stand-in's prune list and `pruned.length + keptMount.length === frozen.length` are order-free).
- **Concurrency**: 32 calls in flight through the gate. That keeps the 4 pool threads always fed; more gives nothing
  in-process. File descriptors: `lstat`/`access` hold none, `readdir` (`scandir`) holds one only while it runs on a pool
  thread, so at most 4 are open at once and the gate is the formal bound of 32 — far from EMFILE. Pending `visit`
  promises for the whole tree exist at once (about 112k small objects on CI; tens of MB, fine).

### 5.2 One read per file, with its own limit

```ts
/** The safety limit of the shared read (a slow CI disk); the tests' own limits stay as they are. */
const FROZEN_READ_MS = 290_000;

let systemRead: Promise<{ roots: string[]; frozen: string[]; folders: number; ms: number }> | undefined;
/** The frozen folders under the system roots, read once per file (the first caller starts the read; all share it). */
function systemFrozen() {
  if (!systemRead)
    systemRead = (async () => {
      const roots = systemRoBinds();
      const signal = AbortSignal.timeout(FROZEN_READ_MS);
      const f = await frozenDirs(roots, signal).catch((e: unknown) => {
        throw signal.aborted ? new Error(`the frozen-folder read passed ${FROZEN_READ_MS} ms`) : e;
      });
      process.stdout.write(
        `bedrock-box-guard-real: frozen folders ${f.frozen.length} of ${f.folders} folders under ${roots.join(' ')}, ${f.ms} ms\n`,
      );
      return { roots, ...f };
    })();
  return systemRead;
}

// Once per file, before every describe block: the cold read of the system folders (on a fresh CI disk the slow part) is
// paid here, under its own limit, never inside a test's limit (also warms the folders for the box walk below)
beforeAll(async () => {
  await systemFrozen();
}, FROZEN_READ_MS + 10_000);
```

- The file-level `beforeAll` is new; its limit is 300,000 ms (`290_000 + 10_000`), at most what the card allows. The
  walk's own signal fires 10 s earlier, so a slow machine fails with the clear message above, the read stops (no
  background walk keeps the fork busy) and vitest fails every test of the file — visible, never a silent pass.
  `AbortSignal.timeout` uses an unref'd timer, so it does not keep the fork alive.
- The memoised promise makes a second walk impossible even when a run filters tests (`-t`): every caller gets the same
  promise. The stdout line is inside it, so it prints exactly once per file run.
- Place both right after `leftOutWrongly` / before the first `describe` (it needs `systemRoBinds`, `plainPath` and
  `frozenDirs`).

### 5.3 The two describe blocks

- "a folder this user owns or can write ...": `expect((await frozenDirs([d])).frozen).toEqual([])`, the test becomes
  `async`. It keeps testing the real (new) walk on a tmp tree.
- "every folder reported ...": `async`, uses `const { roots, frozen, folders } = await systemFrozen();` and keeps all
  three expectations unchanged (`folders > 0`, `plainPath`, not a root, `leftOutWrongly(p, roots, [tmpdir()])` empty).
  No limit argument (stays at the config's 120 s; it now only checks a few hundred to a few thousand folders, warm).
- "the guard with the real bubblewrap": drop the describe's own `beforeAll` (with its print) and `let frozen`; each case
  starts with `const { roots, frozen } = await systemFrozen();` (or keep a `beforeAll(async () => { ({ roots, frozen } =
  await systemFrozen()); }, 180_000)` — either is fine, but its limit must not be raised and it must not walk). The rest of
  the case is unchanged: `standin(frozen)`, the `PRUNE`/`KEPT-MOUNT` count check, `leftOutWrongly` with `runnerDirs`,
  the environment, AWS file, `HIT`, `CANARY`, `PLANTED` and placeholder checks. Its 180,000 ms limit stays.
- Update the doc comment above `frozenDirs` (async, bounded, read once per file, why) and the block comment at the top of
  the file ("Each case prints its walk time" plus one line: the system folders are read once per file under their own
  limit).

### 5.4 Optional, recommended: one small test for the limit

In "the frozen system folders" describe: `await expect(frozenDirs([d], AbortSignal.abort())).rejects.toThrow()` on the
tmp tree — proves that an abort is thrown, not turned into "not frozen". It walks a three-folder tmp tree, not the
system roots, so it is not a second walk.

## 6. Evidence the builder records on the card (not committed)

1. A temporary, untracked script (outside the repository or deleted before the commit) with the old sync `frozenDirs`
   copied verbatim and the new one, over `systemRoBinds()`. Run old, then new, each after
   `sync; echo 3 > /proc/sys/vm/drop_caches` if the machine allows it (needs root; if it does not, say so plainly and give
   the first-run and repeat-run times instead). Record folders, left-out count and ms for both.
2. Write both sorted lists to files and `diff` them: must be empty. Post the count.
3. `npx vitest run test/bedrock-box-guard-real.test.ts` in `apps/runner` on a machine with real bwrap: exactly one
   `bedrock-box-guard-real: frozen folders ...` line, inner and outer cases ran (not skipped).
4. Negative checks as in GWP-755 (remove the canary write, then the planted write; each must fail), reverted, not committed.
5. Full `apps/runner` test suite, `pnpm --filter @aom/runner typecheck`, lint (biome); after the merge, link the core CI run
   whose runner job is green and whose log shows the line.

## 7. Acceptance criteria -> design

| Criterion | Where |
|---|---|
| Old and new give the same left-out list (sorted sets, count shown) | §5.1 same rule line for line, result sorted; §2.5 identical lists here (warm); §6.1-2 builder's comparison on the card |
| Computed once per file; one cold read logged; both describes use it | §5.2 memoised `systemFrozen()` + file-level `beforeAll`; print inside the memo; §5.3 both describes await it |
| Rule unchanged; unreadable or unchecked folder walked in the box | §5.1 every error -> kept; only an abort is re-thrown (and fails the file) |
| Shared read has its own limit <= 300,000 ms; no test or hook limit raised | §5.2 hook `FROZEN_READ_MS + 10_000 = 300_000`, walk signal 290,000; 120 s and 180 s untouched |
| Old/new cold times, cache dropped or not, approach explained | §6.1; approach and concurrency (32, pool of 4) in §4 and §5.1 |
| Canary, planted, credential checks unchanged, nothing skipped | §5.3: case bodies unchanged except where `frozen`/`roots` come from |
| Log shows folder count and cold-read time | §5.2 the same stdout line, printed once |
| Suite, type check, lint pass | §5.1 note on unused imports; §6.5 |
| CI runner job green with the line in the log | §4 cost moved into a 300 s hook; §6.5 |

## 8. Risks

- **Cold CI still slower than 290 s.** Not seen: the worst cold run was 217 s with the slower sync walk. If it ever
  happens, the file fails with a clear message rather than a misleading test timeout; the fallback is option C.
- **Swallowed abort.** If the builder copies the sync `catch {}` blocks verbatim, an abort becomes "not frozen" and the
  read returns early with a short list that still passes. The `if (signal?.aborted) throw e` lines (and the §5.4 test)
  prevent this.
- **Deadlock in the gate.** The gate must wrap single calls, never a whole visit.
- **Other test files in the same fork.** Vitest runs files in parallel forks; each has its own thread pool, so this read
  does not starve other files beyond the disk contention that exists today.
