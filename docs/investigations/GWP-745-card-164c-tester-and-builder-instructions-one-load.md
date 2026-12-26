# GWP-745: tester and builder instructions on load tests (one at a time, at most half of the cores, stop it afterwards)

## Question

On 26 December a tester shift started 112 busy processes on a 16-core machine; the runner's handoff
typecheck of another card timed out three times. The runner side (priority, timeout report, retry) is
GWP-743 and GWP-744. This card adds the agent side: the built-in tester and builder instructions must tell
the agent to run one load test at a time, use at most half of the cores and stop it afterwards. Text only,
in `packages/shared`.

## Findings

1. **Where the text lives.** `packages/shared/src/roles/builtin.ts`:
   - `BUILDER_INSTRUCTIONS` (line 20): intro, a numbered "How to work" list 1 to 7, then plain paragraphs
     (Card Brief/group, rework, came back from Test).
   - `TESTER_INSTRUCTIONS` (line 113): plain paragraphs that open with a short label and a full stop
     ("Scratch space.", "Handoff checks.", "Tests-only build.", ...).
   - Core rules (`BUILDER_CORE_RULES`, `TESTER_CORE_RULES`) are short prohibitions; the card asks for the
     *instructions*, so the rule goes there, not into the core rules.
   - Role definitions: builder `version: 14` (line 492), tester `version: 18` (line 567).
2. **No paragraph filtering.** `packages/shared/src/prompt/shift-prompt.ts` and `prompt/lean.ts` only cut
   sections out of the DevOps text (`DEVOPS_SCAN_DROP`); builder and tester instructions reach the session
   whole. A new paragraph needs no prompt-assembly change.
3. **Version convention** (same as GWP-701 for DevOps 10 to 11): a server registers each `(key, version)` once
   and agents only follow a newer version, so a text change needs a bump.
   `packages/shared/test/builtin-version-snapshot.test.ts` hashes every built-in definition against its
   version and fails on a content change without a bump. The pinned file is
   `packages/shared/test/fixtures/builtin-definitions.snapshot.json` (not under `__snapshots__`). It is
   regenerated, never hand-edited:
   `UPDATE_BUILTIN_SNAPSHOT=1 npx vitest run test/builtin-version-snapshot.test.ts` (from `packages/shared`).
   Update mode keeps the old `builder/14` and `tester/18` rows' guard and adds `builder/15` and `tester/19`.
4. **Tests that pin the current versions** (they fail after the bump and must be updated in the same change):
   - `packages/shared/test/wp3-architect.test.ts:125`: `expect(builder?.version).toBe(14)` becomes `15`.
   - `packages/shared/test/m4.test.ts:174`: `expect(tester?.version).toBe(18)` becomes `19`.
   No test in `apps/server`, `apps/runner` or `apps/web` pins these two versions (searched).
5. **Instruction snapshots.** `packages/shared/test/__snapshots__/` holds `ceo-runtime.test.ts.snap` and
   `devops-instructions/*.md`; none contains builder or tester text (checked: 0 matches). Nothing to
   regenerate there. No docs or help article copies the builder/tester role text.
6. **Other tests that read the tester/builder text** (must still pass, wording around them is not touched):
   `suite-report.test.ts:141` (tester target-commit lines), `wp3-architect.test.ts` (builder overlaps and
   "design report"), `m4.test.ts` (tester `aom test fail`, core rules), `role-guarantees.test.ts`,
   `follow-role.test.ts`. The new paragraph is additive, so these stay green.
7. **Web role preview.** `apps/web` reads the built-in text from the server/`BUILTIN_ROLES`; no code change.
   Checking that it shows the new lines is a manual check for the tester stage.
8. `RoleDefinitionSchema.instructions` is a plain `z.string()`: no length limit to worry about.

## Options

| Option | For | Against |
|---|---|---|
| A. One shared constant `LOAD_TEST_RULE`, interpolated into both template literals | Identical wording in both roles; one place to change; one test string | A small new constant in the file |
| B. Two separately typed paragraphs | Matches each role's local style exactly | The two texts drift over time |
| C. A core rule in both roles | Core rules are shown prominently | Card asks for the instructions; core rules are prohibitions, this is guidance with a "how" |

## Recommendation

Option A. Add a module-level constant above `BUILDER_INSTRUCTIONS` and interpolate it into both texts as its
own paragraph. Builder text: after step 7 ("Handoff checks.") and before "If this card has a Card Brief...".
Tester text: right after the "Scratch space." paragraph (both are about sharing the machine).

Suggested wording (plain, the label style the tester text already uses; the builder may tighten it but must
keep the three parts of the card's rule):

```ts
const LOAD_TEST_RULE =
  'Load tests and other processor-heavy work (a load or stress test, a benchmark, many parallel workers). The machine is shared with the runner\'s checks and other shifts: run one load test at a time, use at most half of the machine\'s cores (set its workers, threads or concurrency to half of `nproc`, or `sysctl -n hw.ncpu` on macOS), and when it is done stop it, with every process it started, and check that none is left running.';
```

Inside the template literals: `...${LOAD_TEST_RULE}\n\n...` (a plain `${}` in the backtick string; the
constant itself must not contain backticks that would break it, it only holds inline code spans which are
fine inside a normal quoted string).

Do not change any other role.

## Design

### Files to change

1. `packages/shared/src/roles/builtin.ts`
   - Add `LOAD_TEST_RULE` (above).
   - `BUILDER_INSTRUCTIONS`: new paragraph `${LOAD_TEST_RULE}` between step 7 and "If this card has a Card
     Brief or belongs to a group...".
   - `TESTER_INSTRUCTIONS`: new paragraph `${LOAD_TEST_RULE}` after the "Scratch space." paragraph.
   - Builder `version: 14` to `15`; tester `version: 18` to `19`.
2. `packages/shared/test/fixtures/builtin-definitions.snapshot.json`: regenerate with
   `UPDATE_BUILTIN_SNAPSHOT=1` (adds `role/builder/15` and `role/tester/19`; existing rows stay).
3. `packages/shared/test/wp3-architect.test.ts:125`: `14` to `15`.
4. `packages/shared/test/m4.test.ts:174`: `18` to `19`.
5. New test `packages/shared/test/load-test-rule.test.ts`, in the style of `checklist-flags-prompt.test.ts`:

```ts
import { describe, expect, it } from 'vitest';
import { BUILTIN_ROLES } from '../src/index.ts';

describe('builder and tester instructions limit load tests', () => {
  it.each([
    ['builder', 15],
    ['tester', 19],
  ])('%s v%i', (key, version) => {
    const role = BUILTIN_ROLES.find((r) => r.key === key)!;
    expect(role.version).toBe(version);
    expect(role.instructions).toContain('run one load test at a time');
    expect(role.instructions).toContain("use at most half of the machine's cores");
    expect(role.instructions).toMatch(/stop it, with every process it started/);
  });

  it('no other role gets the rule', () => {
    for (const r of BUILTIN_ROLES.filter((x) => x.key !== 'builder' && x.key !== 'tester'))
      expect(r.instructions).not.toContain('one load test at a time');
  });
});
```

   (`role-builder.test.ts` tests `validateRoleDefinition`, not the built-in text, so a separate file fits the
   repository's pattern better than adding there.)

### Risks

- Forgetting the version bump or the snapshot regeneration: caught by `builtin-version-snapshot.test.ts`.
- Hand-editing the snapshot JSON: the hash would not match; always regenerate.
- The two pinned-version tests fail until updated: listed above.
- A backtick inside a `${}` constant is fine; a raw backtick typed directly in the template literal must be
  escaped (`\``) as the rest of the file does.
- Prompt size grows by about 450 characters per role: negligible.

### Acceptance criteria to design

| Criterion | Design |
|---|---|
| Tester instructions say one load test at a time, at most half of the cores, stop it afterwards | `LOAD_TEST_RULE` in `TESTER_INSTRUCTIONS`; asserted by `load-test-rule.test.ts` (tester row) |
| Builder instructions say the same | Same constant in `BUILDER_INSTRUCTIONS`; asserted by `load-test-rule.test.ts` (builder row) |
| Role text version bumped | builder 14 to 15, tester 18 to 19; `builtin-version-snapshot.test.ts` with regenerated fixture; version asserts in the new test, `wp3-architect.test.ts`, `m4.test.ts` |
| Snapshots updated and pass; shared tests, typecheck, lint pass | Fixture regenerated; no `__snapshots__` file holds builder/tester text (none to regenerate); run `pnpm --filter @aom/shared test`, `pnpm --filter @aom/shared typecheck`, `pnpm lint` (biome, root) |

Test plan for the tester: open the web role preview (Org designer) and check that the builder and tester
show the new "Load tests..." paragraph.
