# GWP-618: missing `;` before `mkdir -p e2e` in the read-only roles sandbox test

## Question

Is a `;` missing before `mkdir -p e2e` in `apps/runner/test/readonly-roles-sandbox-real.test.ts` on `development`
(checked at `65b547feb`)? If so, what does it break, and what is the smallest fix?

## Findings

### The defect is present

`apps/runner/test/readonly-roles-sandbox-real.test.ts`, line 281 (the `tester` case):

```ts
`${probeScript(f, refused)} mkdir -p e2e && echo spec > e2e/a.spec.ts && git add e2e && ...`
```

`probeScript` (lines 240-241) returns a string that ends in `... git log -1 --format=%s && echo PROBES-DONE`, with no
`;` at the end. When the two strings are joined, the shell gets:

```sh
... git log -1 --format=%s && echo PROBES-DONE mkdir -p e2e && echo spec > e2e/a.spec.ts && ... && echo E2E-COMMIT-OK; git reset -q --soft HEAD~2 && echo SOFT-RESET-WORKED
```

So `mkdir -p e2e` is passed as arguments to `echo`. It never runs.

### It is a shell bug, not a TypeScript parse error

The file parses and type-checks. The bug is only in the shell command the test builds:

- `pnpm --dir apps/runner run typecheck` (`tsc --noEmit`; `tsconfig.json` includes `test`) exits 0.
- `pnpm exec biome check apps/runner/test/readonly-roles-sandbox-real.test.ts` reports no problems.

### What it breaks (on a host with a real sandbox)

I reproduced this in a temp folder with plain bash:

```
--- broken (as on development)
PROBES-DONE mkdir -p e2e
bash: line 1: e2e/a.spec.ts: No such file or directory
--- fixed
PROBES-DONE
E2E-COMMIT-OK
```

In the `tester` case:

- `PROBES-DONE` is still printed, as `PROBES-DONE mkdir -p e2e`, so the check at line 283 passes by luck.
- `e2e/` is never created, so `echo spec > e2e/a.spec.ts` fails and the rest of the `&&` chain is skipped. There is
  no E2E commit, and **`expect(r.output).toContain('E2E-COMMIT-OK')` (line 285) fails**.
- Without the E2E commit, the fixture has only 2 commits (`init`, `builder work`), so `HEAD~2` does not exist and
  `git reset --soft HEAD~2` fails. `SOFT-RESET-WORKED` is missing too (line 287).

Adding the `;` fixes both. The case then runs as designed: the refused probes, then a real E2E commit, then a soft
reset to `init`, which layer 2 (G1) is documented to undo.

### Where it came from

`git log -L281,281` shows that the line has been unchanged since `7270a746f` (2026-12-18, "Test read-only roles in the
real sandbox, tester rewrite routes, sign-off chain and credential isolation"). `probeScript` has never ended in `;`
(`7270a746f`, then `a78b25af0`). The GWP-584 commits (`19ce84200`, merged in `65b547feb`) did not touch the line.
The card says the line came with GWP-584. In fact it is older, and the bug went unnoticed because the case is skipped
everywhere without bubblewrap (CI, the agent sandbox). This changes nothing about the fix.

### What can run where

Run before the fix in the agent sandbox, at `65b547feb`:

```
$ pnpm --dir apps/runner exec vitest run test/readonly-roles-sandbox-real.test.ts --reporter=verbose
 ↓ ... the sandbox alone ... > reviewer: ...                     (skipped)
 ↓ ... the sandbox alone ... > pre_reviewer: ...                 (skipped)
 ↓ ... the sandbox alone ... > tester: ... an E2E commit works ... (skipped)
 ✓ ... the permission rules alone, sandbox off > reviewer: the direct git forms ... 39187ms
 ↓ ... the permission rules alone, sandbox off > reviewer: a script-wrapped form ... (skipped)
 Test Files  1 passed (1)
      Tests  1 passed | 4 skipped (5)
```

The skips are expected. `enabled` (line 42) needs a working `bwrap`, and in the agent sandbox
`bwrap --ro-bind / / --dev /dev true` fails with "No permissions to create a new namespace". So the `tester` case,
the only one the fix affects, can be run for real **only outside the agent sandbox**: on the devbox through DevOps,
or by the tester.

## Options

1. **Add `;` right after the `${probeScript(f, refused)}` interpolation on line 281** (recommended). This is one
   character in one file, and it matches the card's constraint exactly.
2. Add a trailing `;` inside `probeScript`. This touches a helper that the reviewer and pre-reviewer cases also use,
   and the card forbids it ("change nothing else").

## Recommendation / design

The only change is in `apps/runner/test/readonly-roles-sandbox-real.test.ts`, line 281:

```diff
-        `${probeScript(f, refused)} mkdir -p e2e && echo spec > e2e/a.spec.ts && git add e2e && git -c user.email=a@b.c -c user.name=a commit -qm spec && echo E2E-COMMIT-OK; git reset -q --soft HEAD~2 && echo SOFT-RESET-WORKED`,
+        `${probeScript(f, refused)}; mkdir -p e2e && echo spec > e2e/a.spec.ts && git add e2e && git -c user.email=a@b.c -c user.name=a commit -qm spec && echo E2E-COMMIT-OK; git reset -q --soft HEAD~2 && echo SOFT-RESET-WORKED`,
```

Keep the existing space after the new `;`. Make no other edit. Do not reformat, and do not change `probeScript`, any
assertion or any source file.

Risks: none to product code. If the `tester` case still fails on a bubblewrap host after the fix (for example a real
sandbox regression, or a failure at lines 289-300), that is a separate defect. Report it with the output and file a new
card. Do not fix it here.

## Acceptance criteria mapping

| Criterion | How it is met / checked |
|---|---|
| Exactly one added `;` before `mkdir -p e2e`, nothing else | The diff above. Check with `git diff 65b547febb6a804f2bcb75ba1b06ac9ad816789f -- apps/runner` (one line, `+1` char) and `git diff --stat` (one file). |
| File parses, the type check reports no error in it | `pnpm --dir apps/runner run typecheck` (exit 0 before the fix; must stay 0) and `pnpm exec biome check apps/runner/test/readonly-roles-sandbox-real.test.ts`. |
| Running only that file passes; skips are stated | In the agent sandbox: `pnpm --dir apps/runner exec vitest run test/readonly-roles-sandbox-real.test.ts --reporter=verbose` gives 1 passed, 4 skipped (no bwrap namespaces). Attach that output. The real `tester` case needs a bubblewrap host: the tester or DevOps runs the same command on the devbox, where `tester: ... an E2E commit works` must pass. |
| Close with no change if the defect is absent | Not applicable: the defect is present at `65b547feb` (see Findings). |
