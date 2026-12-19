# Core server tests: ci-audit triggers after the manual-run change, and mail-paths-from kind coverage

## Question

Two inventory tests in `apps/server/test` fail on the core CI job "Server tests (Postgres 18)" at development
`26b946bfe`. Both fell behind recent product changes. Why does each fail, does either failure point to a real bug,
and what is the smallest fix that keeps each test a strict guard?

1. `ci-audit.test.ts`, "runs on pull requests and pushes to main only: no new trigger".
2. `mail-paths-from.test.ts`, "every send names its kind, and every kind is one of the paths tested here" (41 kinds
   expected, 42 found).

## Findings

### 1. ci-audit: the new trigger is intended

Commit `f230aad03` ("Allow CI to be started by hand with workflow_dispatch") added two lines to
`.github/workflows/ci.yml`:

```yaml
on:
  push:
    branches: [main]
  pull_request:
  # Start CI by hand on any branch: Actions > CI > Run workflow, or gh workflow run ci.yml --ref <branch>.
  workflow_dispatch:

permissions:
```

The test (`apps/server/test/ci-audit.test.ts:23-29`) has two checks, and the change breaks both:

- `on.trim()` must equal `'on:\n  push:\n    branches: [main]\n  pull_request:'`. The slice from `\non:\n` to
  `\npermissions:` now holds the comment line and `workflow_dispatch:` as well.
- The whole file without comments must not match `/schedule:|workflow_dispatch|pull_request_target|workflow_run/`.
  `workflow_dispatch` is now there on purpose.

The trigger is safe for the property the test protects (fork pull requests cannot reach secrets).
`workflow_dispatch` can only be started by someone with write access. It runs with the same read-only
`permissions: contents: read` and the workflow uses no secrets. The workflow is out of scope for this card. The fix
belongs in the test only.

No other test pins the real `ci.yml` triggers. I checked `ci-import`, `ci-sources`, `dco`, `release` and
`code-v6`: they use their own fixture workflows.

### 2. mail-paths-from: one new kind, From is correct

I ran the test's own `sendSites()` logic as a grep over `apps/server/src`. It finds 42 send sites with 42 distinct
kinds. All 41 kinds in the `PATHS` table still exist in source. The one kind missing from the table is:

| Kind | Site | Added by |
|---|---|---|
| `installer.virtualization-guide` | `apps/server/src/commands/desktop-link.ts:197-202` (`sendFirmwareGuide`) | `6a731c6b2`, the Windows setup work that sends the virtualization guide |

The site:

```ts
await ctx.mailer.send({
  to: u.email,
  subject: mail.subject,
  text: mail.text,
  kind: 'installer.virtualization-guide',
});
```

**The From address is correct by construction, so no code fix is needed.** The site sets no `from`.
`createMailer().send` always resolves the header from `AOM_MAIL_FROM` (`resolveFrom`, `apps/server/src/mail/mailer.ts:122-159`)
and puts `from` last, so nothing in the message can override it. The site also names its kind, so the "every send
names its kind" check already passes for it. Only the table equality fails.

The card text mentions "42/44 found". At the base commit the scan returns 42 sites, 42 unique kinds and no site
without a kind. If the CI run on PR #36 shows a different number after this fix, the PR branch has gained another send
site. The builder should run the scan again on the branch (see Risks).

## Options

### ci-audit

| Option | Verdict |
|---|---|
| A. Strip comment lines from the `on:` slice, pin the exact block with `workflow_dispatch:` added, drop `workflow_dispatch` from the forbidden list and add the other event names. | **Recommended.** The test still fails on any new or changed trigger. |
| B. Parse the YAML and compare the keys of `on`. | It needs a YAML dependency in a text check, and it would not see changes inside `push` (for example new branches) unless that is written out too. Not worth it. |
| C. Drop the exact-block check and keep only a forbidden list. | This loosens the test, which the card forbids. Rejected. |

### mail-paths-from

| Option | Verdict |
|---|---|
| A. Add one `PATHS` entry, built like the site builds it (text only, no html, no orgId). Leave the count and equality assertions as they are. | **Recommended.** |
| B. Build the entry with the real `virtualizationGuideMail` from `desktop-link.ts`. | Importing that module pulls in the DB, push and installer modules for a test that only checks the From header. The site's fields are what matter. Not needed. |
| C. Make the inventory generic (accept any kind or count). | The card forbids it. Rejected. |

## Design

Two commits on the card branch, one per test. No product code or workflow changes.

### Commit 1: `apps/server/test/ci-audit.test.ts`

Replace the first `it` in `describe('O7: dependency audit in CI')`:

```ts
it('runs on pull requests, pushes to main and a manual run only: no new trigger', () => {
  const on = ci
    .slice(ci.indexOf('\non:\n'), ci.indexOf('\npermissions:'))
    .split('\n')
    .filter((l) => !/^\s*#/.test(l))
    .join('\n');
  expect(on.trim()).toBe('on:\n  push:\n    branches: [main]\n  pull_request:\n  workflow_dispatch:');
  // no other trigger anywhere below either (comments aside); the manual run is declared once, in the on block
  const code = ci.replace(/^\s*#.*$/gm, '');
  expect(code).not.toMatch(
    /schedule:|pull_request_target|workflow_run|workflow_call|repository_dispatch|merge_group|issue_comment/,
  );
  expect(code.match(/workflow_dispatch/g)).toHaveLength(1);
});
```

Also update the file's doc comment (lines 5-10) so it names the third trigger. For example: "on the existing
triggers only (pull requests, pushes to main, and a manual run with `workflow_dispatch`, which starts only for
people with write access and has the same read-only token)".

Notes for the builder:

- Filter comment lines **out of the slice** (`split`/`filter`/`join`). Do not run the `replace` regex on it.
  `/^\s*#.*$/gm` leaves an empty line where the comment was, so the exact comparison would then need a `\n\n`.
- The exact `toBe` stays: a new key under `on`, an input under `workflow_dispatch`, or a branch change under `push`
  still fails the test.
- `merge_group` and `issue_comment` are added to the forbidden list because they also start a workflow from
  outside the push and pull-request path. `pull_request_target` and `workflow_run` stay: they are the dangerous ones
  for forks.

### Commit 2: `apps/server/test/mail-paths-from.test.ts`

Add one entry to `PATHS`, next to the other text-only workstation mail (`'workstation.notice'`, line 133):

```ts
'installer.virtualization-guide': () => ({ to, subject: 'Turn on virtualization', text: 'text' }),
```

Leave everything else alone. `toBeGreaterThanOrEqual(40)`, the uniqueness check and
`expect([...kinds].sort()).toEqual(Object.keys(PATHS).sort())` stay. The table then has 42 entries and the scan
finds 42 kinds. The `it.each` block then tests the new kind for: no from, an empty from and a foreign from (all
must give the configured From), and a rejected send that logs `mailKind: 'installer.virtualization-guide'`.

## Acceptance criteria → design

| Criterion | How it is met |
|---|---|
| ci-audit passes and allows exactly the intended triggers including `workflow_dispatch`; another trigger still fails it | The exact `on` block comparison with comments removed, plus the forbidden list and the one-`workflow_dispatch` count (commit 1) |
| mail-paths-from passes; every kind is listed with its From path; the new kind is named | `installer.virtualization-guide` is added to `PATHS` and runs through the From test (commit 2). The new kind is named in this report and in the handoff. |
| A send site with a wrong From is fixed in code | None found: the site sets no `from`, and the mailer always applies `AOM_MAIL_FROM` |
| No test removed, skipped or loosened; one commit per test | Two separate commits. The assertions are kept or made stricter (the forbidden list grows, and a count check is added). |

## Risks

- **The PR #36 branch moves.** Before committing, the builder should list the send-site kinds again on the branch
  and compare them with `PATHS`. If another kind has appeared since `26b946bfe`, it gets its own entry (and its own
  check that it sets no `from` or only a configured sender). `mail.reply` is the only site allowed to choose a
  display name.
- **Running the tests locally:** vitest's global setup in `apps/server` connects to Postgres (`127.0.0.1:5433`).
  Without it, both files fail in setup even though neither needs a database. Run them where the server test database
  is up, or rely on the CI job "Server tests (Postgres 18)" on PR #36. Also, `pnpm --dir apps/server exec vitest run
  test/<file>` reported "No test files found" with a `test/` prefix. Pass the file name alone as the filter (for
  example `vitest run ci-audit`).
- Size: small (about 15 changed lines in two test files). No E2E change.
