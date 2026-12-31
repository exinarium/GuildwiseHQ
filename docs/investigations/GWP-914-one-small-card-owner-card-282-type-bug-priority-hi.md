# GWP-914: desktop-manifest.mjs does nothing when started on Windows

## Question

`node scripts/desktop-manifest.mjs <dir> <version>` exits 0 and writes nothing on the Windows desktop CI job, so three
command tests in `apps/desktop/test/release.test.ts` fail there. Why, which other scripts have the same defect, and how
do we fix it and keep it from coming back?

## Findings

### The cause

`scripts/desktop-manifest.mjs:118`:

```js
if (import.meta.url === `file://${process.argv[1]}`) {
```

`import.meta.url` is a real file URL: forward slashes, percent-encoded, with a drive letter on Windows
(`file:///D:/a/GuildwiseHQ/GuildwiseHQ/scripts/desktop-manifest.mjs`). The hand-built string keeps the raw path
(`file://D:\a\...\desktop-manifest.mjs`). They never match on Windows, and on any system they do not match when the path
holds a character a URL encodes (a space becomes `%20`, as do `#`, `%`, non-ASCII and others). When they do not match,
the command body is skipped, the module only defines its exports, and node exits 0 with no output.

I reproduced this on Linux. A copy of the unchanged script in a folder named `with space` exits 0 and writes nothing for a
folder with a valid package. Comparison of the two forms:

```
pathToFileURL('/x/with space/old.mjs').href  -> file:///x/with%20space/old.mjs
'file://' + '/x/with space/old.mjs'          -> file:///x/with space/old.mjs
```

The three Windows failures follow from this: (1) empty output, (2) exit 0 instead of 1, (3) exit 0 instead of 2.

### Every run-as-command check in the repository

I searched all `.mjs/.js/.cjs/.ts/.mts` files (no `node_modules`, `dist`) for `process.argv[1]` and for `import.meta.url`
comparisons.

Broken, same hand-built `file://` comparison:

| File | Line | Who may change it |
| --- | --- | --- |
| `scripts/desktop-manifest.mjs` | 118 | builder |
| `e2e/support/preflight.ts` | 353 | tester (under `e2e/**`) |
| `e2e/support/seed.ts` | 146 | tester (under `e2e/**`) |
| `e2e/support/summary.ts` | 100 | tester (under `e2e/**`) |

The three e2e support scripts are started as `node support/<name>.ts` by `e2e/package.json` (`preflight`, `seed`,
`summary`), so they have the same bug on Windows or under a path with a space. They are e2e helpers: builders may not
edit anything under `e2e/**` (the handoff guard refuses `builder_edited_e2e`; ledger decisions 9b9d0ba6 and c823d222). I
record them for the tester with `aom e2e-change`, so the Test stage makes the same one-line change there.

Already correct, no change:

- `apps/desktop/scripts/check-icons.mjs:81`, `apps/desktop/scripts/make-icons.mjs:91`,
  `apps/desktop/scripts/smoke-start.mjs:162`: `process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href`
  (the reference form).
- `apps/runner/src/aom/aom-cli.ts:4694`: `pathToFileURL(realpathSync(process.argv[1])).href` (also handles symlinks).
- `packages/capabilities/generate.mjs:28`: `process.argv[1] === fileURLToPath(import.meta.url)`.
- `scripts/check-plain-words.mjs:107`, `scripts/build-stamp.mjs:170`: `resolve(process.argv[1]) === fileURLToPath(import.meta.url)`.
- `apps/server/src/db/migrate.ts:215`: `fileURLToPath(import.meta.url) === process.argv[1]`.

The other candidates the card names (`scripts/runner-manifest.mjs`, `media/build-manifest.mjs`,
`apps/server/scripts/build-library-manifest.mjs`, `apps/web/scripts/pwa-icons.mjs`, `docs/guide/*.mjs`) have no
run-as-command comparison at all.

## Options

1. **Reference form** (`pathToFileURL(process.argv[1]).href`), as in `check-icons.mjs`. Correct on Windows and for
   encoded characters; one import from `node:url`. This is what the card asks for.
2. `fileURLToPath(import.meta.url) === resolve(process.argv[1])`, as in `build-stamp.mjs`. Also correct, but the card
   names option 1 and the desktop scripts already use it.
3. Add `realpathSync` as in `aom-cli.ts` to also work when started through a symlink. Not needed: the release workflow
   runs `node scripts/desktop-manifest.mjs out "$V"` from the checkout, and the card forbids other changes.

## Recommendation and design

Option 1, exactly as the card says.

### `scripts/desktop-manifest.mjs` (builder)

```js
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
...
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
```

Nothing else in the file changes: no change to manifest logic, options, output or exit codes.

### New test (builder): `apps/desktop/test/release-command-path.test.ts`

A sibling of `release.test.ts`, so the three existing tests stay as they are. Outline:

```ts
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const ROOT = resolve(import.meta.dirname, '../../..');

describe('the release manifest command in a folder whose name has a space', () => {
  let base = '';
  afterEach(() => { if (base) rmSync(base, { recursive: true, force: true }); });

  it('still writes the manifest and still refuses a bad call', () => {
    // realpath: on macOS the temp folder is behind the /var -> /private/var symlink and node gives
    // import.meta.url the real path of the main module, not the path it was started with
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'desktop-manifest-')));
    const scripts = join(base, 'gw manifest test');
    mkdirSync(scripts);
    const script = join(scripts, 'desktop-manifest.mjs');
    copyFileSync(join(ROOT, 'scripts/desktop-manifest.mjs'), script);
    const out = join(base, 'out');
    mkdirSync(out);
    // one Linux package is enough (pre-release or final, Linux needs no signature)
    ... write guildwise_2.0.0_amd64.deb and its .meta.json ({ name, signed: false }) into out ...
    const stdout = execFileSync(process.execPath, [script, out, '2.0.0'], { encoding: 'utf8', stdio: 'pipe' });
    expect(stdout).toContain('wrote desktop-manifest.json (1 files)');
    for (const f of ['desktop-manifest.json', 'SHA256SUMS', 'release-title.txt', 'release-notes.md'])
      expect(existsSync(join(out, f))).toBe(true);
    // the usage error proves the command body ran (the old check exits 0)
    ... run [script, out] (missing version), expect status 2 ...
  });
});
```

Points that matter:

- **Copy the file, do not symlink it.** Node sets `import.meta.url` of the main module from its real path, but
  `process.argv[1]` is only resolved, not real-pathed, so a symlinked script or folder fails even with the fix. The
  script imports only `node:` modules, so copying the one file is enough.
- **Real-path the temp folder** (`realpathSync.native`) for the same reason: the desktop job also runs on `macos-15`,
  where `os.tmpdir()` is under `/var`, a symlink to `/private/var`. On Windows, `.native` also expands a short 8.3
  temp path (`RUNNER~1`).
- Use `process.execPath` (as other tests do, or `'node'` as `release.test.ts` does; both work) and build every path with
  `path.join`. Remove the temp folder in `afterEach`.
- Assert real work: stdout text, the four output files, and exit code 2 for a bad call. Against the old check the first
  run prints nothing and writes nothing, and the bad call exits 0, so the test fails on Linux before the fix and passes
  after it. The builder confirms that order (test first, then the fix).

### e2e support scripts (tester, through `aom e2e-change`)

In `e2e/support/preflight.ts:353`, `e2e/support/seed.ts:146`, `e2e/support/summary.ts:100`: replace the check with
`process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href` and add
`import { pathToFileURL } from 'node:url';` to the imports. No other change.

## Risks

- A test that symlinks or does not real-path the temp folder would pass on Linux but fail on macOS CI; see above.
- The fix does not handle a script started through a symlink (neither does the reference form). Not a case in use.
- The Windows job going green is checked by the owner after merge; it cannot be run here.

## Acceptance criteria

| Criterion | Design |
| --- | --- |
| desktop-manifest.mjs uses `process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href`; the `file://` comparison is gone | The one-line change plus the `node:url` import |
| Every other script with the same comparison is corrected; the handoff names each one | Found: e2e/support/preflight.ts, seed.ts, summary.ts. Fixed by the tester through the recorded e2e-change (builders may not edit e2e/**). No other script has it; the list of correct ones is above. The builder names all of these in the handoff |
| New test runs a copy in a folder with a space, asserts output and exit code, fails on old code, passes with the fix on Linux | `apps/desktop/test/release-command-path.test.ts` |
| The three named release.test.ts tests pass | They fail only because of the check; unchanged by this card |
| apps/desktop unit suite passes on Linux | `pnpm --filter ./apps/desktop exec vitest run` |
| No other behaviour change, no unrelated files | Only the check line, its import, and the new test file (plus the three e2e lines by the tester) |
