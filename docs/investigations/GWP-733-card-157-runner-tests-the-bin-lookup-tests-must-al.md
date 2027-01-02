# GWP-733: the bin-lookup tests must also pass inside a sandbox that leaves root unmapped

## Question

Inside a bubblewrap user namespace that maps only the current user, `/`, `/home`, `/usr` and `/usr/bin` show the
kernel's overflow uid (65534) as owner. Rule R3 of `lookupBin` (`apps/runner/src/adapters/bin-lookup.ts`) refuses a
binary when any entry from the file up to `/` belongs to a user other than the runner and root
(`writableByOthers` in `apps/runner/src/policy/startup.ts`). So 5 of the 11 tests in
`apps/runner/test/bin-lookup.test.ts` fail there, while they pass in CI and on devbox. How can the tests pass
everywhere without changing R3?

## Findings

1. Reproduced in the sandbox (uid 994, `/proc/self/uid_map` = `994 994 1`; `/`, `/home`, `/usr`, `/usr/bin` owned by
   65534, mode 755): `vitest run test/bin-lookup.test.ts` gives 5 failed and 6 passed. Every failure is refused at `/home`
   (`/home is writable by group or others, or belongs to another user, so .../bin/claude could be swapped`).
   The failing tests are: the bare-name lookup, the absolute name, the R2 test (its `forbiddenRoots: [<home>/other]`
   positive), the R3 group-write test (its final positive), and the lstat-owner test (its `/usr/bin/true` positive).
2. `chain()` always walks to `/`. No test root removes `/` or `/home` from the chain, and an unprivileged namespace can
   never map host root. So "a test root whose whole chain is known" cannot work while R3 stays active and the fs is
   real. The planning note found the same.
3. The R3 refusal tests pass in the sandbox today **for the wrong reason**. They assert only `ok: false` or a loose
   regex, and `/home` is refused before the folder the test made group-writable is ever reached. They prove nothing in
   the sandbox now, which goes against requirement 2.
4. The repository already solves this exact problem: `apps/runner/test/userns-root.ts`, `overflowOwnerAsRoot(fs)`. It
   is a `vi.mock('node:fs', ...)` wrapper that changes `statSync`/`lstatSync` results only when `/` itself shows the
   kernel overflow uid (read from `/proc/sys/kernel/overflowuid`) and the process is not running as that uid. In
   that case it reads an owner equal to the overflow uid as 0. Everywhere else (CI, devbox, macOS) it returns `fs`
   unchanged. It is covered by `test/userns-root.test.ts` and already used by six suites (opencode-adapter,
   opencode-devops-box, harness-devops-box, devops-parity-records, devops-box-same-turn-real, userns-root).
   `opencode-adapter.test.ts` and `userns-root.test.ts` pass in this sandbox (51/51).

## Options

| | What | Meets AC1 (all 11 pass in a shift) | R3 really exercised in a shift | Constraint "no stubbed fs ownership" |
|---|---|---|---|---|
| o1 | `overflowOwnerAsRoot` mock in bin-lookup.test.ts + exact refusal reasons | yes | yes, over the real test tree; only the host-root owner 65534 is read as 0 | waived for this narrow mapping (owner decision) |
| o2 | Expect `/home` refusal when the ancestors are foreign | yes, formally | no: `ok: true` and the real refusals are never observed | kept |
| o3 | Accept as environmental | no | no | kept |

## Decision

The question went to the owner's desk. **Ada (CEO) chose o1** (2026-12-25): reuse `overflowOwnerAsRoot` in
bin-lookup.test.ts with one `vi.mock`, change no product code and no helper, and tighten the R3 refusal tests so they
name the exact offending entry. This waives the "no stubbed fs ownership" constraint for this narrow mapping only.

## Design

### Files

- `apps/runner/test/bin-lookup.test.ts`: the only file that changes.
- Not changed: `src/adapters/bin-lookup.ts`, `src/policy/startup.ts`, `test/bin-home.ts`, `test/userns-root.ts`,
  `test/tmp-root.ts`.

### 1. The mock (same form as opencode-adapter.test.ts lines 49-50)

```ts
import { describe, expect, it, vi } from 'vitest';
...
// Root unmapped in a user namespace (a bubblewrap sandbox): read the host root's overflow owner as root, as it is on
// the host. R3 still checks every entry; nothing changes where root is mapped. See userns-root.ts.
vi.mock('node:fs', async (importOriginal) =>
  (await import('./userns-root.ts')).overflowOwnerAsRoot(await importOriginal<typeof import('node:fs')>()),
);
```

`vi.mock` is hoisted and applies to the whole module graph of the file. That includes `bin-lookup.ts` (named imports
`lstatSync`, `statSync`) and `startup.ts` (named `statSync` import), and also `bin-home.ts`/`tmp-root.ts`. Their
ownership checks compare against this user's uid, and the test tree is owned by this user, not by 65534, so they are
unaffected. The test tree's real owners and modes pass through untouched. Only an owner equal to the overflow uid is
rewritten, and only when `/` shows it.

### 2. Exact refusal reasons (tightening, no assertion removed)

Add a small helper in the test file for R3's chain reason (the text is copied from bin-lookup.ts. If the product text
ever changes, these tests fail on purpose):

```ts
const swapped = (bad: string, p: string): string =>
  `${bad} is writable by group or others, or belongs to another user, so ${p} could be swapped: fix its permissions (for example an npm prefix under ~/.local)`;
```

`install()` may also return `lib` (`join(home, 'lib')`). That is a local change to the file's own helper, not to bin-home.ts.

Expected reasons, worked out from `lookupBin`. It checks `hit` (the link) first, then `real`. The first entry of each
chain is stat-ed **following** the link:

| Test step | Expected result |
|---|---|
| `chmod lib 0o775` | `{ ok: false, reason: swapped(lib, i.real) }`: lib is not in the link's chain, so the real path's chain names it |
| `chmod bin 0o777` | `{ ok: false, reason: swapped(i.bin, i.link) }` |
| `chmod real 0o775` | `{ ok: false, reason: swapped(i.link, i.link) }`: `statSync(link)` follows to the 775 file, so the first chain entry of the hit is named |
| all back to 0o755 | `{ ok: true, path: i.link, real: i.real }` (was `.ok === true`) |
| R3 "a file owned by another user" (uid+1) | `{ ok: false, reason: \`${i.link} belongs to another user\` }` (was `/another user/`) |

Keep the existing `toMatch(/writable by group or others/)` line or replace it with the exact `toEqual`. The exact form
is stricter, so it is allowed. If a computed reason differs from this table when you run it, trust the product code
and fix the expectation, but keep it exact and naming the folder or file the test changed (never `/home` or `/`).
Without the mock in the sandbox, these exact assertions fail (the reason would name `/home`). That is the point: the
refusal tests now prove the right refusal everywhere.

Leave the other refusal tests as they are: relative path, missing from PATH, relative/empty PATH entries,
non-executable first hit, folder or broken link, the R2 refusals and the system-tmp R2 refusal. They are refused before
R3, so the mock does not touch them.

### 3. What stays as is

- The two `it.skipIf(uid === null || uid === 0)` tests stay. They are not sandbox detection (uid is 994 in a shift, so
  they run there), and the card forbids only skips based on detecting the sandbox.
- The `/usr/bin/true` positive with `uid + 1`: in the sandbox, `/usr`, `/usr/bin` and the file show 65534, which is
  now read as 0. It passes as on the host. It still proves that root may own the whole chain.
- No product file, no `bin-home.ts` change (AC6 is satisfied trivially).

### Risks

- The mapping only applies when `/` shows the overflow uid. On a host where `/` is really owned by 65534 and the runner
  is not 65534, it would also read such files as root. That case is already accepted for six suites, and it is
  test-only.
- If `/usr/bin/true` in some sandbox resolves through a group-writable target, that positive fails. In this sandbox
  `/usr/bin` is 755, and the mock leaves modes alone.
- The handoff check sandbox's read-only `~/.aom-test` (EROFS, ledger 0f01a79e) is a separate, accepted environmental
  failure. Do not confuse it with this bug.

## Acceptance criteria mapping

| AC | How it is met | Check |
|---|---|---|
| All 11 pass in a shift, none skipped | mock reads host root's overflow owner as 0; R3 runs over the real test tree | `pnpm -C apps/runner exec vitest run test/bin-lookup.test.ts` in a shift: 11 passed, 0 skipped (uid ≠ 0 there) |
| Pass in CI and on devbox | mock is a no-op where `/` is root-owned (covered by userns-root.test.ts) | CI run |
| bin-lookup.ts and startup.ts unchanged | diff touches `apps/runner/test/bin-lookup.test.ts` only | `git diff --stat <base>...HEAD` |
| Every refusal test present, none loosened | all assertions kept; R3 ones become exact `toEqual` naming lib / bin / link | review |
| No positive passes by bypassing R3 | `uid` stays `process.geteuid()` (never null); only an owner of 65534 is read as 0; modes untouched | review |
| bin-home.ts additive | not changed | diff |
| Runner unit tests, type check, lint | | `pnpm -C apps/runner exec vitest run test/bin-lookup.test.ts test/userns-root.test.ts`, type check and lint as the repo runs them |
