# Combined E2E: point the run at the toolchain's Playwright browsers

## Question

`pnpm -C e2e combined`, run as the runner account, fails lane A10 (`e2e/combined/specs/a-commit-as.spec.ts`, the first
spec that uses the `browser` fixture) with `Executable doesn't exist at .../.cache/ms-playwright/...`. The browsers for
this account live in the shared toolchain folder that the runner manages. Where and how should the combined run pick that
folder up, without hard-coding a host path, while an explicit `PLAYWRIGHT_BROWSERS_PATH` still wins and a developer
machine with browsers in the default cache keeps working?

## Findings

1. **Cause.** `e2e/scripts/combined.sh` sets
   `export PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:-$HOME/.cache/ms-playwright}"` (added with the harness in
   c789cfe2e). When the variable is not set, Playwright is forced to the account's default cache, which is empty for the
   runner account. Nothing else in `e2e/combined` or `e2e/support` sets a browser location
   (`e2e/support/env.ts` has none; `playwright.combined.config.ts` sets no `channel` or `headless`).
2. **The runner's folder.** `apps/runner/src/toolchain/playwright.ts`:
   - `playwrightBrowsersPath(tcRoot = toolchainsRoot())` returns `<toolchainsRoot>/playwright-browsers`;
   - `toolchainsRoot()` (`toolchain/user-install.ts`) is `<passwd home>/.local/share/guildwise/toolchains`, taken from
     `os.userInfo().homedir`, never from `$HOME`;
   - `playwrightBrowsersEnv()` returns `{ PLAYWRIGHT_BROWSERS_PATH }` only when that folder exists, else `{}`.
   The supervisor, the run manager and the tool box use the same function to set the variable for tester shifts.
3. **It can be imported from the script.** The e2e package already imports runner sources (`combined/support/*.ts`), and
   plain `node` (22.23, type stripping on) imports the module directly. Checked read-only on this workstation as the
   runner account:
   ```
   node --input-type=module -e "const m = await import(process.argv[1]); console.log(JSON.stringify(m.playwrightBrowsersEnv()))" <root>/apps/runner/src/toolchain/playwright.ts
   {"PLAYWRIGHT_BROWSERS_PATH":"<runner home>/.local/share/guildwise/toolchains/playwright-browsers"}
   ```
   No build, no tsx, no network. The import has no side effects (it defines functions and constants only).
4. **Revision match.** The toolchain installs Chrome Headless Shell at the revision pinned for the lockfile's Playwright
   (`pins.ts`: `versions: { '1.65': '1254' }`); the lockfile has `@playwright/test@1.65.0`. Headless Chromium in Playwright
   1.65 launches `chromium_headless_shell-<rev>`, which is what the toolchain folder holds. The combined config asks for
   no other browser or channel, so the folder is enough.
5. **Who inherits the variable.** The script exports the environment before `npx playwright test`; the Playwright main
   process, the global setup and the worker all inherit it. Runner hosts started by the specs get it through
   `HOST_ENV_ALLOWLIST` in `combined/support/host.ts` (`PLAYWRIGHT_BROWSERS_PATH` is on it). The hosts run with a fake
   `HOME` and `XDG_CACHE_HOME`, which is why the old line exported an absolute path instead of leaving the variable unset;
   the fallback below keeps that.
6. **Tester shifts** already get `PLAYWRIGHT_BROWSERS_PATH` from the runner when their sandbox may read the folder
   (`shifts/supervisor.ts`, `testerShiftEnv`). The explicit-wins rule keeps that value.

## Options

| Option | Where | Verdict |
|---|---|---|
| A. Resolve the default in `combined.sh` with the runner's `playwrightBrowsersEnv()` (one `node` call), fall back to the old `$HOME/.cache/ms-playwright` | `e2e/scripts/combined.sh` | **Recommended.** One place, set before Playwright starts, same source as the runner, natural fallback (`{}` when missing). |
| B. Set `process.env.PLAYWRIGHT_BROWSERS_PATH` at the top of `playwright.combined.config.ts` | config | Works in practice (workers inherit the env after the config is loaded), but depends on load order inside Playwright; the script still exports the old default first, so it would have to change anyway. Two places for one setting. |
| C. Compute `<home>/.local/share/guildwise/toolchains/playwright-browsers` in bash | script | Rejected: duplicates the path and the passwd-home rule; breaks when the runner's layout changes (AC2). |
| D. Unset the variable and let Playwright use its default | script | Rejected: hosts run with a fake `HOME`/`XDG_CACHE_HOME`, so the default would point into the temp dir for them. |

## Recommendation and design

Change only `e2e/scripts/combined.sh`. Replace the single `export PLAYWRIGHT_BROWSERS_PATH=...` line with:

```bash
# Browsers: an explicit PLAYWRIGHT_BROWSERS_PATH wins; else the runner's shared browser folder (playwrightBrowsersEnv in
# apps/runner/src/toolchain/playwright.ts, the folder the runner sets for tester shifts; empty when it does not exist);
# else the account's default Playwright cache, as before. Nothing is installed or copied here.
if [ -z "${PLAYWRIGHT_BROWSERS_PATH:-}" ]; then
  tc_browsers="$(node --input-type=module -e 'const m = await import(process.argv[1]); process.stdout.write(m.playwrightBrowsersEnv().PLAYWRIGHT_BROWSERS_PATH ?? "")' "$root/apps/runner/src/toolchain/playwright.ts" 2>/dev/null || true)"
  PLAYWRIGHT_BROWSERS_PATH="${tc_browsers:-$HOME/.cache/ms-playwright}"
fi
export PLAYWRIGHT_BROWSERS_PATH
echo "browsers   $PLAYWRIGHT_BROWSERS_PATH"
```

Notes for the builder:

- Keep it where the old line is (after `cleanup`/traps, with the other exports), or just before the `# --- isolation`
  block; either is fine. The `echo` line is a diagnostic in the preflight style (it is not a NOT READY check: a missing
  browser is reported by Playwright itself, per lane, as before).
- `set -euo pipefail`: `${PLAYWRIGHT_BROWSERS_PATH:-}` guards `-u`; `|| true` inside the command substitution keeps a
  failing `node` call (old node without type stripping, a moved module) from aborting the run; it then falls back to the
  old default. Do not add `local`; this is top-level script code.
- Empty counts as unset (same as the old `:-`). A value such as `0` (Playwright's "browsers in node_modules") is
  explicit and is kept.
- Use `$root` (already computed at the top of the script) for the module path, not a relative path: the script `cd`s
  into `$here` later.
- Do not change `apps/runner` code, `host.ts` (the allowlist already passes the variable), the config or any spec.
- Optional, docs only: one sentence in `e2e/README.md` near the combined-run notes saying where the combined run takes
  its browsers from (explicit variable, then the runner's shared folder, then the default cache).

### Data model / API

None. No product code, no new exports; the script reuses the existing `playwrightBrowsersEnv()`.

### Risks

- **Revision drift.** If `@playwright/test` is bumped past the pinned versions in `pins.ts`, the toolchain folder may
  not hold the new revision and A10 fails with a missing-executable error that names the toolchain folder. That is the
  same failure the tester shifts would see and is fixed by the runner's pin, not here.
- **Sandboxed shells** that cannot read the toolchain folder: `existsSync` is false there, so the fallback applies (old
  behaviour). In a tester shift the runner already sets the variable, so the script does not resolve anything.
- **Developer machines** without the runner's toolchain folder: `playwrightBrowsersEnv()` returns `{}`, the old default
  applies, nothing changes.

## Acceptance criteria mapping

| AC | Covered by |
|---|---|
| A10 finds and launches chromium from the toolchain folder as the runner user | Default resolves to `playwrightBrowsersEnv()` → `<toolchains>/playwright-browsers`, which holds `chromium_headless_shell-1254` for Playwright 1.65 (findings 2-4). |
| Folder comes from the runner's own source, not a hard-coded path | The script imports `playwrightBrowsersEnv` from `apps/runner/src/toolchain/playwright.ts`; no path literal for the toolchain. |
| Explicit `PLAYWRIGHT_BROWSERS_PATH` respected | The resolution runs only when the variable is empty or unset; otherwise it is exported unchanged. |
| No toolchain folder → Playwright's default location as before | `{}` → fallback to `$HOME/.cache/ms-playwright`, the exact previous value. |
| Other lanes keep their result | Only the browser location changes; the same variable reaches hosts through the existing allowlist. No spec, config or support file changes. |

## Verification

Builder (no server needed):

1. `bash -n e2e/scripts/combined.sh`, and `shellcheck e2e/scripts/combined.sh` if it is installed.
2. The node call alone, as in finding 3, prints the toolchain folder on this workstation; with a nonexistent module path
   it prints nothing and the fallback applies.
3. `pnpm -C e2e typecheck` (no TypeScript changes; it must stay green).

Left for the testers (needs the server, Postgres on 5433, Mailpit and bubblewrap; devbox as the runner account): the
full `pnpm -C e2e combined`, per the card's test plan: A10 launches chromium; a run with `PLAYWRIGHT_BROWSERS_PATH` set to
another valid folder uses it; a machine without the toolchain folder still uses the default cache; the other lanes keep
their previous result (A7/A7-L2 remain red until GWP-456 lands).
