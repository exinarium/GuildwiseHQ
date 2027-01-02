# The real-host merge-check box test refuses a variable the box sets itself

## Question

`apps/runner/test/merge-check-box-real.test.ts` ("cannot read the owner home, sign-ins, SSH keys or runner secrets")
fails on a real Linux host (`AOM_BOX_REAL=1`) at development `8e7fb0ecc2`. All file checks pass; the environment
check at the end fails. Why, and what is the smallest test-only fix that keeps the check strict?

## Findings

- The check (lines 94-96) runs `env` in the box and asserts:
  ```ts
  expect(env.out).not.toMatch(/^(ANTHROPIC|CLAUDE|OPENAI|GEMINI|GOOGLE|GH|GITHUB|AOM)_/m);
  expect(env.out).not.toMatch(/^SSH_AUTH_SOCK=/m);
  ```
- `boxEnv` in `apps/runner/src/merge-check/box.ts:233-259` always sets `AOM_TEST_TMP: BOX_TEST_ROOT`
  (`/tmp/test-root`, the throw-away test folder) and sets `AOM_TEST_RUN_ID` only when `runId` is given. Both are
  intentional: the test suites read `AOM_TEST_TMP` as their test root (`apps/runner/test/tmp-root.ts:203`,
  `apps/runner/src/runs/sandbox.ts:69`) and `AOM_TEST_RUN_ID` keeps one run's test data apart
  (`apps/runner/src/checks/units.ts:155`). Neither carries a secret. So the `AOM_` branch of the regex always hits
  `AOM_TEST_TMP=/tmp/test-root`; the box is right and the test is wrong.
- The real test calls `boxEnv` without `runId`, so today only `AOM_TEST_TMP` shows up; `AOM_TEST_RUN_ID` is allowed
  as well because production launches pass a run id.
- The old check also passes vacuously on empty output (a box that failed to start prints nothing and nothing matches).
- `apps/runner/test/helpers/` already exists and holds pure test helpers (`opencode-reach.ts`, `sshd.ts`, ...),
  imported as `./helpers/<name>.ts`. `vitest.config.ts` only collects `test/**/*.test.ts`, so a helper there is not
  run as a test. `tsconfig.json` includes `test`, so typecheck covers it; root `biome check .` lints it.

## Options

1. **Widen the regex** (e.g. a negative lookahead for `AOM_TEST_(TMP|RUN_ID)=`). Small, but the rule stays inside a
   test that CI never runs, so nothing proves it; lookaheads are easy to get wrong (`AOM_TEST_TMP_OTHER`). Rejected.
2. **Pure rule helper + line parser in `test/helpers`, used by the real test, proved by a CI unit test.** Exact-name
   allow-list, same prefixes as today, the rule is tested where CI runs. Chosen (also what the card asks for).
3. Run `compgen -e` instead of `env` to get names only. Exact, but changes what the box is asked to do and depends on
   bash; not needed. Rejected.

## Design

### New file `apps/runner/test/helpers/box-env-rule.ts` (test-only, pure, no imports from `src`)

```ts
/** Name prefixes the merge-check box must never pass in: sign-ins, API keys and the runner's own variables. */
const FORBIDDEN_PREFIXES = ['AOM_', 'ANTHROPIC_', 'CLAUDE_', 'OPENAI_', 'GEMINI_', 'GOOGLE_', 'GH_', 'GITHUB_'] as const;
/** Exact names the box must never pass in. */
const FORBIDDEN_NAMES: readonly string[] = ['SSH_AUTH_SOCK'];
/** The box's own variables (`boxEnv`): the throw-away test root and the run id. Exact names only, never a prefix. */
const ALLOWED_NAMES: readonly string[] = ['AOM_TEST_TMP', 'AOM_TEST_RUN_ID'];

export function isForbiddenBoxEnvName(name: string): boolean {
  if (ALLOWED_NAMES.includes(name)) return false;
  return FORBIDDEN_NAMES.includes(name) || FORBIDDEN_PREFIXES.some((p) => name.startsWith(p));
}

export function forbiddenBoxEnvNames(names: readonly string[]): string[] {
  return names.filter(isForbiddenBoxEnvName);
}

/**
 * The names in `env` output: per line, the text before the first `=` (the whole line when it has none). A value
 * that spans lines yields extra "names"; they are checked too, so the check is never laxer than a match at line starts.
 */
export function envOutputNames(output: string): string[] {
  return output.split('\n').map((l) => l.split('=', 1)[0] ?? '').filter((n) => n !== '');
}
```

Notes for the builder:
- Equality via `includes` on a string array is exact string equality; no regex, no `startsWith` on the allow-list.
- Case-sensitive like the old regex.
- Splitting on the first `=` answers the planner's open point: values with `=` or newlines cannot hide a name or
  make an allowed name match; any extra continuation line is checked as well (fail-closed). Compared with the old
  regex, the only things that now pass are the two exact names.
- Avoid names already used by GWP-765 (handoff-checks); `box-env-rule.ts` and these function names do not clash.

### Change in `apps/runner/test/merge-check-box-real.test.ts` (lines 94-96 only)

```ts
const env = await run('env');
expect(env.code, env.out).toBe(0);
const names = envOutputNames(env.out);
expect(names).toContain('PATH'); // the env output was parsed: an empty output must not pass
expect(forbiddenBoxEnvNames(names)).toEqual([]);
```

- Import `envOutputNames, forbiddenBoxEnvNames` from `./helpers/box-env-rule.ts`.
- `toEqual([])` prints only the offending names on failure, not the whole env output.
- `SSH_AUTH_SOCK` is now covered by the helper; drop the separate `^SSH_AUTH_SOCK=` assertion (or keep it; it is
  harmless). Do not touch the `REAL` gate, `describe.skipIf(!REAL)`, the path list or the file-access loop.

### New file `apps/runner/test/merge-check-box-env-rule.test.ts` (plain unit test, CI)

No sandbox, no `AOM_BOX_REAL`, no spawn. Cases:
- accepted: `AOM_TEST_TMP`, `AOM_TEST_RUN_ID`, and ordinary names (`PATH`, `HOME`, `CI`, `TMPDIR`).
- refused, each on its own: `AOM_TOKEN`, `AOM_TEST_TMP_OTHER`, `GH_TOKEN`, `ANTHROPIC_API_KEY`; plus one each of
  `CLAUDE_CODE_OAUTH_TOKEN`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `GITHUB_TOKEN`, `SSH_AUTH_SOCK`.
  Also `AOM_TEST_RUN_ID_X` and `AOM_TEST` (near misses of the allow-list) are refused.
- `forbiddenBoxEnvNames([...mixed])` returns exactly the refused ones, in order.
- `envOutputNames('PATH=/bin\nAOM_TEST_TMP=/tmp/test-root\nX=a=b\nmulti=line1\nAOM_TOKEN=x\n')` gives
  `['PATH', 'AOM_TEST_TMP', 'X', 'multi', 'AOM_TOKEN']`; then the full pipeline on that output gives `['AOM_TOKEN']`.
  A value continuation line such as `GH_TOKEN` (no `=`) is returned as a name and refused.
- the output a box would print for `boxEnv({ pathDirs: [], cacheEnv: {}, offline: {}, host: {}, runId: 'c0abc' })`
  (render as `NAME=value` lines) yields no forbidden names. Importing `boxEnv` from `src` in a test is fine (it is
  read-only use) and ties the unit test to what the box really sets; optional but recommended.

Use `it.each` where it reads better; follow the file style of nearby merge-check tests (vitest `describe`/`it`).

## Files

| File | Change |
| --- | --- |
| `apps/runner/test/helpers/box-env-rule.ts` | new, the rule and the line parser |
| `apps/runner/test/merge-check-box-real.test.ts` | env assertion uses the helper; gate and file checks unchanged |
| `apps/runner/test/merge-check-box-env-rule.test.ts` | new unit test |
| `apps/runner/src/**` | no change |

## Acceptance criteria mapping

1. Exact-name acceptance of `AOM_TEST_TMP` / `AOM_TEST_RUN_ID`: `ALLOWED_NAMES` + `includes`; the real test uses it.
2. Every other `AOM_*`, `ANTHROPIC_`, `CLAUDE_`, `OPENAI_`, `GEMINI_`, `GOOGLE_`, `GH_`, `GITHUB_`, `SSH_AUTH_SOCK`
   refused: `FORBIDDEN_PREFIXES` / `FORBIDDEN_NAMES`, proved by the unit test.
3. CI unit test with the four named refusals and two acceptances: `merge-check-box-env-rule.test.ts`.
4. No `apps/runner/src` change: check with `git diff --stat <base>...HEAD -- apps/runner/src` (must be empty).
5. `pnpm --filter @aom/runner typecheck`, `pnpm lint` (biome, from the repo root) and `pnpm --filter @aom/runner test`.

## Risks

- Low. Test-only. The real-host test is still skipped in CI (`describe.skipIf(!REAL)`), so the rewritten assertion is
  only exercised by the coordinator's rerun on devbox after the merge (not an acceptance criterion); the unit test
  covers the rule and the parser on the same kind of output.
- The new `expect(names).toContain('PATH')` makes an empty `env` output fail where it used to pass; that is the
  intended tightening. `boxEnv` always sets `PATH`.
