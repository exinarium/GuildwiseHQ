# GWP-912: Linux deb and rpm packages do not declare the ALSA library

## Question

The desktop app's deb and rpm packages install on a trimmed system without `libasound.so.2`. The Electron executable links to that library, so `/opt/Guildwise/guildwise` stops at once. How should `apps/desktop/electron-builder.yml` declare the dependencies so that:

- the deb works on Ubuntu 22.04, 24.04 and newer, and on Debian 12 and 13;
- the rpm works on Fedora and openSUSE;
- a test catches it if the ALSA entry is ever removed?

The fix must change nothing else in the app.

## Findings

1. **electron-builder defaults.** These come from the `depends` doc comments in app-builder-lib 26.x, `out/options/linuxOptions.d.ts`. The repo is on app-builder-lib 26.18.x, per ledger 0c094662.
   - deb: `libgtk-3-0, libnotify4, libnss3, libxss1, libxtst6, xdg-utils, libatspi2.0-0, libuuid1, libsecret-1-0`. The deb `recommends` default is `libappindicator3-1`; it is a separate key and this change leaves it alone.
   - rpm: `gtk3, libnotify, nss, libXScrnSaver, (libXtst or libXtst6), xdg-utils, at-spi2-core, (libuuid or libuuid1)`. These are **not** the deb names. The rpm list has no `libsecret` and no `libxss1`.
   - A `depends` key you set for a target replaces that target's default list. It does not add to it.
   - **The builder must check both lists against the installed version.** Read `node_modules/app-builder-lib/out/options/linuxOptions.d.ts`, or the default-depends code in `out/targets/FpmTarget.js`. Copy them word for word. If they differ from the lists above, the installed version wins, and the handoff should say so.
2. **Why ALSA is missing.** Electron links to `libasound.so.2` directly. No default entry pulls it in through dependencies. That is why apt installs the package without complaint and the loader then fails.
3. **ALSA package names.**
   - deb: Ubuntu 24.04 and newer and Debian 13 ship `libasound2t64` (the 64-bit time_t transition). Ubuntu 22.04 and Debian 12 ship `libasound2`. The alternative `libasound2t64 | libasound2` resolves on all of them.
   - rpm: Fedora's package is `alsa-lib`; openSUSE's is `libasound2`. Both provide the soname capability `libasound.so.2()(64bit)` on x86_64 and aarch64. That is the standard rpm way to depend on a shared library, and it does not depend on any distribution's package name. **Choice: `libasound.so.2()(64bit)`.**
   - The `(64bit)` form is only right for 64-bit architectures. If `linux.target` builds a 32-bit arch (ia32 or armv7l), electron-builder cannot set depends per arch. In that case use the rich dependency `(alsa-lib or libasound2)` instead, as the default list already does for libXtst and libuuid, and say so in the handoff.
4. **Other libraries Electron links that defaults may not cover.**
   - The usual gap in clean containers is `libgbm.so.1`. GTK3 does not pull in libgbm on Debian/Ubuntu or Fedora. Its deb is `libgbm1` (same name on 22.04, 24.04, Debian 12 and 13); its rpm capability is `libgbm.so.1()(64bit)`.
   - `libdrm` comes in with libgbm. `libxkbcommon`, `libcups`, cairo, pango and X11 come in through GTK3.
   - Only `ldd` in a clean container proves this, so the design treats `libgbm1` as expected but confirmed by ldd (see the procedure below).
5. **Meaning of "covered".**
   - The card asks that every linked library is either shipped in the package or covered by a depends entry. Listing every soname (glib, X11, …) directly would be a long, distro-fragile list, and the card's proof is a clean-container ldd.
   - So: a library counts as covered when it is provided by a declared dependency **or that dependency's own dependencies**. The proof is that after `apt-get install ./x.deb` in a clean image, ldd shows nothing as `not found`.
   - Anything that shows `not found` gets its own entry: the deb package name, and the rpm soname capability.
6. **ldd on one build covers deb and rpm.** Both packages contain the same `linux-unpacked` tree, so ldd on `dist/linux-unpacked` finds the linked set for both formats. What changes between the two is only the package names used to cover it.

## Options for the guard (AC 5)

| Option | Pros | Cons |
|---|---|---|
| **A. Unit test in apps/desktop/test reading electron-builder.yml** | Runs in `pnpm --filter @aom/desktop test` with no packaging and no rpmbuild. The card prefers it. Fails in seconds. | Checks the configuration, not the built package. |
| B. CI step after "Build and package (unsigned)" using `dpkg-deb -f` and `rpm -qpR` | Checks the real package. | Only runs in CI on the Linux runner. Touches ci.yml, which GWP-907 also edits. |

**Recommendation: A.** Add B only if the builder cannot build the rpm locally (no `rpmbuild`). In that case B gives the AC 3 evidence through CI logs: a Linux-only step that prints both lists and fails if the ALSA entry is missing.

## Design

### Files

- `apps/desktop/electron-builder.yml`: add `depends` under the existing top-level `deb:` and `rpm:` sections. Change nothing else, including GWP-907's icon keys and `files:` entries.
- `apps/desktop/test/linux-depends.test.ts` (new, vitest, same style as `smoke-start.test.ts` / `release.test.ts`).
- `.github/workflows/ci.yml`: only touched under the fallback in "Options for the guard".
- Nothing in `apps/desktop/src`, `package.json`, the lockfile or `desktop-release.yml`. Do not run `make-icons.mjs`.

### Configuration (snippet)

```yaml
deb:
  # (existing packageName / artifactName unchanged)
  # An own list replaces electron-builder's default list: keep every default entry.
  depends:
    - libgtk-3-0
    - libnotify4
    - libnss3
    - libxss1
    - libxtst6
    - xdg-utils
    - libatspi2.0-0
    - libuuid1
    - libsecret-1-0
    - "libasound2t64 | libasound2"
    - libgbm1            # keep only if the ldd check shows it is needed
rpm:
  # (existing packageName / artifactName unchanged)
  # An own list replaces electron-builder's default list: keep every default entry.
  depends:
    - gtk3
    - libnotify
    - nss
    - libXScrnSaver
    - "(libXtst or libXtst6)"
    - xdg-utils
    - at-spi2-core
    - "(libuuid or libuuid1)"
    - "libasound.so.2()(64bit)"
    - "libgbm.so.1()(64bit)"   # keep only if the ldd check shows it is needed
```

Quote every entry that contains `|`, parentheses or spaces. If ldd shows another library as not found, add it to both lists in the same way: the deb package name (with a `t64 | old` alternative if it was renamed in 24.04), and the rpm soname capability.

### Unit test (snippet)

The constraints rule out a new YAML dependency: AC 8 does not allow a `package.json` or lockfile change.

- First check whether a YAML parser is already importable from `apps/desktop`: its own dependencies, or whatever GWP-907's `test/icons.test.ts` / `scripts/check-icons.mjs` use to read `electron-builder.yml`. If there is one, use it.
- If not, use the small strict reader below. It fails loudly on any layout it does not understand.

```ts
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const CONFIG = new URL("../electron-builder.yml", import.meta.url);
const DEB_DEFAULTS = ["libgtk-3-0", "libnotify4", "libnss3", "libxss1", "libxtst6",
  "xdg-utils", "libatspi2.0-0", "libuuid1", "libsecret-1-0"];
const RPM_DEFAULTS = ["gtk3", "libnotify", "nss", "libXScrnSaver", "(libXtst or libXtst6)",
  "xdg-utils", "at-spi2-core", "(libuuid or libuuid1)"];
const DEB_ALSA = "libasound2t64 | libasound2";
const RPM_ALSA = "libasound.so.2()(64bit)";

/** Block-style `depends:` list under a top-level section, or null when absent. */
function readDepends(yaml: string, section: string): string[] | null {
  const lines = yaml.split(/\r?\n/);            // Windows CI: no line-ending dependence
  const start = lines.findIndex((l) => l.trimEnd() === `${section}:`);
  if (start < 0) return null;
  let i = start + 1;
  for (; i < lines.length && !/^\S/.test(lines[i]); i++) {
    const m = /^(\s+)depends:\s*$/.exec(lines[i]);
    if (!m) continue;
    const out: string[] = [];
    for (let j = i + 1; j < lines.length; j++) {
      const item = /^(\s+)-\s+(.+?)\s*(#.*)?$/.exec(lines[j]);
      if (!item || item[1].length <= m[1].length) break;
      out.push(item[2].replace(/^(["'])(.*)\1$/, "$2"));
    }
    return out;
  }
  return null;
}

function problems(yaml: string): string[] { /* missing defaults + missing ALSA for deb and rpm */ }

describe("linux package depends", () => {
  const yaml = readFileSync(CONFIG, "utf8");
  it("deb and rpm keep every default and declare ALSA", () => expect(problems(yaml)).toEqual([]));
  it("fails when the deb ALSA entry is removed", () =>
    expect(problems(yaml.replace(/^.*libasound2t64 \| libasound2.*\r?\n/m, ""))).not.toEqual([]));
  it("fails when the rpm ALSA entry is removed", () =>
    expect(problems(yaml.replace(/^.*libasound\.so\.2\(\)\(64bit\).*\r?\n/m, ""))).not.toEqual([]));
  it("fails when a default entry is dropped", () =>
    expect(problems(yaml.replace(/^\s+- libsecret-1-0.*\r?\n/m, ""))).not.toEqual([]));
});
```

If `libgbm` is added, assert it too. The mutation tests check the guard on every run. AC 5 also asks for one manual run with the entry really removed from the file, once for deb and once for rpm. Record that output in the handoff and restore the file.

### Proof procedure (builder)

1. `pnpm --filter @aom/desktop test` (unit tests only, with the hang limit).
2. Package unsigned for Linux as the CI desktop job does: deb and rpm. electron-builder needs `rpmbuild` for the rpm. If it is missing, ask `aom devops` for it, or fall back to the CI step.
3. Check the built packages:
   - `dpkg-deb -f dist/<deb> Depends` must show all defaults and the ALSA alternative.
   - `rpm -qpR dist/<rpm>` must show `libasound.so.2()(64bit)`.
4. Run ldd on the unpacked tree: `find dist/linux-unpacked -type f \( -name guildwise -o -name '*.so*' -o -name chrome_crashpad_handler \) -exec ldd {} + | sort -u`. List the result in the handoff.
5. Clean installs, for each of `ubuntu:22.04`, `ubuntu:24.04` and `debian:12` (optionally `debian:13`):
   ```
   docker run --rm -v "$PWD/dist:/dist:ro" <image> bash -c \
     'apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq /dist/<deb> >/dev/null \
      && ldd /opt/Guildwise/guildwise | grep "not found"; echo "grep-exit=$?"'
   ```
   `grep-exit=1` means nothing is missing. Run it first with the config before the change (or with `libgbm1` left out) to show which entries are really needed. Pass the registry hosts in `allowed_domains` if the sandbox asks. If the images cannot be pulled or Docker cannot be reached, **do not work around the sandbox**: say so plainly in the handoff.
6. Run `apps/desktop/scripts/smoke-start.mjs` against the packaged app on the workstation.
7. Optional, if it can be pulled: `fedora:41` with `dnf install -y /dist/<rpm>` and the same ldd check.

## Acceptance criteria mapping

| AC | Design |
|---|---|
| 1. deb depends: defaults plus ALSA alternative | `deb.depends` in the configuration snippet; asserted by the unit test |
| 2. rpm depends: defaults plus Fedora/openSUSE-safe ALSA | `rpm.depends` with `libasound.so.2()(64bit)` (reason: Finding 3); asserted by the unit test |
| 3. dpkg-deb / rpm -qpR show the entries | Procedure step 3, output in the handoff (CI step fallback if no local rpmbuild) |
| 4. ldd: no uncovered library; extras added | Procedure steps 4–5; `libgbm1` / `libgbm.so.1()(64bit)` expected; ldd output in the handoff |
| 5. Guard fails without ALSA | `linux-depends.test.ts` mutation tests plus one manual removal run per format |
| 6. Clean installs in three images | Procedure step 5, or an explicit "could not fetch images" note |
| 7. Smoke start, desktop tests, CI desktop job green | Procedure steps 1 and 6; CI on the PR |
| 8. No other change | Only `electron-builder.yml` and the new test (ci.yml only under the fallback) |

## Risks

- **Different defaults in the installed app-builder-lib:** copy from the installed version (Finding 1).
- **32-bit Linux targets:** the soname `(64bit)` would be wrong; use the rich dependency instead (Finding 3).
- **YAML layout:** the test reader expects block lists under top-level `deb:` / `rpm:`. A flow list (`[a, b]`) makes the test fail loudly. That is acceptable: keep block style.
- **openSUSE beyond ALSA:** the rpm defaults use Fedora package names (`gtk3`, `nss`, `libXScrnSaver`, `at-spi2-core`). Whether every one resolves on openSUSE is outside this card. Only the new ALSA entry is made distro-neutral.
- **Docker access from the sandbox** may be refused. The card already allows reporting that instead.

## Assumptions about unlanded dependencies

GWP-907 (icons) edits the same `electron-builder.yml`. This design assumes:

1. GWP-907 keeps the top-level `deb:` and `rpm:` sections where they are, with block-style keys, and sets no `depends` itself. If it does set `depends`, merge into its list and keep its entries.
2. GWP-907 adds `linux.icon`, `mac.icon`, `win.icon` and `files:` entries that this card leaves untouched. If its keys sit inside `deb:`/`rpm:` (for example a per-target `icon`), the test reader still works, because it only looks for `depends:` in those blocks.
3. GWP-907's `test/icons.test.ts` / `scripts/check-icons.mjs` may already parse `electron-builder.yml`. If they use an importable YAML parser, the new test reuses it instead of the line reader.
4. GWP-907's CI desktop steps (check-icons, log grep) stay as they are. If the ci.yml fallback is used, the new step goes after them and after "Build and package (unsigned)".
