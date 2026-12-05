# GWP-72: DevOps dependency install in a repository whose pnpm workspace includes a core submodule

Status: design, ready to build. Runner only (`apps/runner`, plus one small helper in `packages/shared`) and `docs/RUNNER.md`.
No change to Guildwise-Cloud, the policy files or the server.

## 1. Questions

1. Why does `aom devops install pnpm` refuse a Guildwise-Cloud worktree whose `core` submodule is filled? What is the exact message?
2. What must change so that a pnpm workspace with packages inside a submodule of the same worktree installs, and relative
   `link:` entries are accepted only when they stay inside the worktree (after symlinks are resolved)?
3. Which nested files (the submodule's own `pnpm-lock.yaml` and `pnpm-workspace.yaml`) does the check read, and how should it treat them?
4. Does the per-repository dependency-install allowance (GWP-30) cover the submodule, or does it key the submodule as a separate repository?

## 2. Reproduction and root cause

### 2.1 How it was reproduced

The Guildwise-Cloud checkout on this workstation (`core` submodule filled at its pin) has the same layout as a card worktree:
the runner fills a worktree's submodules with `git submodule update` (`git/submodule-fill.ts` `fillOne`), so the submodule is
a real directory of regular files on the same file system, not a symlink.

1. The files the boxed copy (`COPY_IN`) would stage were listed with the same `find` expression (no symlink followed,
   `-xdev`, depth 9, `node_modules`/`.git`/`.pnpm-store`/`.yarn` pruned). All 15 are regular files inside the root:

   ```
   package.json  pnpm-workspace.yaml  pnpm-lock.yaml
   server/package.json  shared/package.json  web/package.json
   core/package.json  core/pnpm-workspace.yaml  core/pnpm-lock.yaml  core/e2e/package.json
   core/apps/runner/package.json  core/apps/server/package.json  core/apps/web/package.json
   core/packages/shared/package.json  core/packages/video/package.json
   ```

   So the copy-in step passes, and the submodule's manifests are already staged (depth 4, well inside the limits).
   `core/packages/capabilities` has no `package.json`; pnpm skips a glob match without a manifest, as it should.
2. The current `scanWorkspace` (unchanged source of this branch, run read-only on that checkout; the scan reads exactly the
   staged names, so the result is the one it gives on the stage) returned:

   ```
   DevOps did not run it: only registry packages are installed this way.
   - core/pnpm-lock.yaml has a non-registry dependency (git, file, link or patch)
   - pnpm-lock.yaml has a non-registry dependency (git, file, link or patch)
   ```

   This is the refusal the GWP-45 builder read as "the lockfiles have workspace link: dependencies".

### 2.2 The entry it names and the real cause

The message names no entry. Running the `BAD_LOCK` expression line by line shows which text matches:

| file | line | match | text |
|---|---|---|---|
| `pnpm-lock.yaml` | 7911 | `file:` | `get-caller-file: 2.0.5` |
| `core/pnpm-lock.yaml` | 6964, 6973 | `file:` | `get-caller-file: 2.0.5` |

**Root cause: a false positive in the lockfile text check.** `BAD_LOCK` contains `\bfile:`. In the snapshot section of a pnpm
lockfile, dependencies are written `name: version`. For the package `get-caller-file` (a dependency of `yargs`), the `-`
before `file` is a word boundary, so `\bfile:` matches the package *name*. It is not a `file:` spec. The workspace links
(`link:../core/packages/shared`, `link:../../packages/shared`, ...) are **not** the cause: `BAD_LOCK` only refuses `link:/`,
and every relative link in both lockfiles passes it.

Consequences:

- This is not specific to submodules. Any repository whose pnpm lockfile includes `get-caller-file` is refused. The
  GuildwiseHQ lockfile has the same two lines (6970, 6979), so `aom devops install pnpm` is refused in this repository too.
- The same pattern family has more false positives of the same kind: `\bpatch:` matches `fast-json-patch: 3.1.1`,
  `\b(github|gitlab|bitbucket):` matches `'@actions/github': 6.0.0`, and `git@[\w.-]+:` matches a key such as
  `simple-git@3.27.0:`. Yarn Berry lockfiles (`get-caller-file: "npm:^2.0.5"`) hit the first one as well.
- **Second cause, which would refuse on its own once the first is fixed in only one place:** the scan treats every
  `pnpm-lock.yaml` and `pnpm-workspace.yaml` in any folder alike (`stagedFiles` matches names in every folder). The
  submodule's `core/pnpm-lock.yaml` is refused separately (the second bullet above). Its relative links are written relative
  to `core/`, not to the root, so any check that resolves links must resolve them against the folder of the lockfile that
  declares them.

Ruled out (checked, not the cause): missing submodule manifests in the stage (all are staged); a manifest that resolves
outside the worktree (none; all regular files); the depth limits (`find -maxdepth 9` and `stagedFiles` depth 8 accept the
same paths: both stop at 9 path components); the `-xdev` flag (the submodule is on the same file system); the package.json
specs (all `workspace:*` or ranges; the scan reported nothing for them); the workspace file (overrides `^0.28.1`, `^10.2.1`,
`^10.1.10` pass).

### 2.3 Lockfile shape (for the parser)

Checked on the cloud, core and GuildwiseHQ lockfiles with `yaml` `parseAllDocuments`:

- pnpm 12 writes **two YAML documents** in one `pnpm-lock.yaml`: an environment document (`importers['.'].configDependencies`,
  `packageManagerDependencies`, its own `packages`/`snapshots`), then `---` and the main lockfile. `parseYamlLimited` (`yaml`
  `parse`) throws on a multi-document file, so the parser must use `parseAllDocuments`. Parse time: 110 to 350 ms for
  100 to 270 KB, no errors.
- Top-level keys: `lockfileVersion`, `settings`, `overrides`, `importers`, `packages`, `snapshots` (pnpm can also write
  `catalogs`, `patchedDependencies`, `pnpmfileChecksum`).
- Every `packages[*].resolution` is `{integrity}` (771 entries in the cloud lockfile, 704 in core's).
- Importer link targets, resolved against the lockfile folder and the importer: cloud `core/packages/shared`,
  `core/packages/video`, `core/apps/server`, `core/apps/web`, `shared`; core (from `core/`) `core/packages/shared`,
  `core/packages/video`. None leaves the root.
- Lockfile `version:` values are `x.y.z`, `x.y.z(peer@v)(...)`, `link:<path>`, and for aliases `name@x.y.z` or
  `'@scope/name@x.y.z'`.

## 3. Options

| | Option | For | Against |
|---|---|---|---|
| A | Patch `BAD_LOCK` only (anchor each scheme so it cannot follow `-`, `.`, `/` or a word character) | small; fixes the reproduced refusal for all lockfile formats | still a text match: cannot resolve a link against its importer, cannot follow symlinks, cannot name the entry (requirements 3 and 7) |
| B | Parse `pnpm-lock.yaml` structurally; classify every spec with one function; check relative links lexically, then in the staging box after symlinks; keep a fixed text rule (A) for the other lockfile formats | meets every requirement; names importer, dependency and rule; no name can be taken for a spec; nested lockfiles resolve against their own folder | more code (one parser, one box step); the other formats keep text rules |
| C | Skip nested lockfiles and workspace files entirely | simplest answer to requirement 6 | loosens the check for every layout (a nested lockfile is authoritative with `shared-workspace-lockfile=false`); breaks "non-submodule workspaces keep working exactly as today"; does not fix the root cause in the root lockfile |
| D | Structural parsing for all four lockfile formats | uniform | much larger; yarn/npm/bun are not part of this bug; can follow later |

**Recommendation: B.** It fixes the reproduced cause where it lives (the lockfile check), resolves links the way pnpm does,
keeps every existing refusal, and makes nested files harmless without skipping them.

## 4. Design

All changes in `apps/runner/src/devops/dependency-install.ts` unless noted.

### 4.1 One spec classifier

```ts
export type SpecRule =
  | 'link escapes the worktree'
  | 'absolute link'
  | 'file: spec'
  | 'patch: spec'
  | 'git URL'
  | 'non-registry URL'
  | 'not a registry package';

/** registry: a range, tag, npm: alias, workspace:, catalog:; link: a relative link to check; else the rule it breaks. */
export function classifySpec(spec: string):
  | { kind: 'registry' }
  | { kind: 'link'; path: string }
  | { kind: 'refused'; rule: SpecRule };
```

Order of tests (first match wins):

1. `isRegistrySpec(spec)` → registry (unchanged function).
2. `link:<p>`: `p` empty, absolute (`/`, `~`, a drive letter `^[A-Za-z]:`), or containing `\`, NUL, CR or LF → `absolute link`.
   Otherwise → `{ kind: 'link', path: p }`.
3. `file:` → `file: spec`; `patch:` → `patch: spec`.
4. `git+…:`, `git://`, `git@host:`, `github:`, `gitlab:`, `bitbucket:`, `gist:`, the `owner/repo[#ref]` shorthand → `git URL`.
5. Anything with `://` → `non-registry URL`.
6. Everything else (`portal:`, `exec:`, `catalog:` with odd text, …) → `not a registry package`.

A lockfile `version:` uses a separate acceptor first: strip the trailing peer suffix `(\(…\))+$`; accept `^[\w.+-]+$`
(a version) or `^(@[\w.-]+\/)?[\w.-]+@[\w.+-]+$` (an alias target); otherwise fall through to `classifySpec`.

### 4.2 Relative link resolution (lexical, on the stage)

```ts
/** The root-relative POSIX path a relative link names, or null when it leaves the root. */
export function linkTarget(baseDir: string, linkPath: string): string | null {
  const t = posix.normalize(posix.join(baseDir || '.', linkPath));
  return t === '..' || t.startsWith('../') || posix.isAbsolute(t) ? null : t === '.' ? '' : t;
}
```

- `baseDir` for a lockfile importer entry: `posix.join(dirname(lockfileRel), importerKey)` (`importerKey` `.` is the
  lockfile's own folder). An importer key that itself leaves the root, or is absolute, is refused (`link escapes the worktree`
  for each of its links).
- `baseDir` for a `snapshots`/`packages` entry: the lockfile's folder.
- `baseDir` for a `package.json` dependency: the folder of that `package.json`.
- `null` → refused now with `link escapes the worktree`.
- Otherwise the scan records a `LinkRef` for the box check (4.4):
  `{ where: string; raw: string }` where `raw` is the un-normalized `posix.join(baseDir, linkPath)` (the box resolves it
  physically, so a symlinked importer folder followed by `..` is judged as the file system sees it, not lexically).

### 4.3 The scan

Keep `scanWorkspace(dir, hosts, net): string[]` with the same signature (the existing tests call it), as a wrapper over a
new `scanWorkspaceDetailed(dir, hosts, net): { problems: string[]; links: LinkRef[] }`.

Changes inside the loop over `stagedFiles(dir)`:

- **package.json dependency fields** (`DEP_FIELDS`): for each entry use `classifySpec`. `registry` passes; `link` is resolved
  against the manifest's folder (4.2); `refused` gives the message in 4.5. `overrides`, `resolutions`, `packageExtensions`,
  `pnpm.overrides`, `pnpm.packageExtensions`, `pnpm.patchedDependencies` stay exactly as today (a `link:` there is still
  refused: not needed, and an override link would redirect a transitive dependency).
- **`pnpm-lock.yaml`** (any folder): new `checkPnpmLock(rel, text)`:
  1. `parseYamlDocumentsLimited(text, 20)` (new, 4.6). A parse error → `${rel} is not valid YAML` (refused, as for the
     workspace file today).
  2. For each document: `importers[key][field][name]` for every field whose value is a map (this covers `dependencies`,
     `devDependencies`, `optionalDependencies`, `configDependencies`, `packageManagerDependencies` without listing them):
     a string value is a lockfile version; an object value has `specifier` (classify with `classifySpec`) and `version`
     (lockfile-version acceptor). Relative links resolve against the importer (4.2).
  3. `packages[key].resolution`: allowed key sets are `{integrity}` and `{integrity, tarball}`; `tarball` must pass
     `registryUrlProblem` (else its message). `type: directory` or `directory` → `file: spec`; `type: git`, `repo` or `commit`
     → `git URL`; a `tarball` starting `file:` → `file: spec`; any other shape → `not a registry package`.
  4. `snapshots[key].{dependencies,optionalDependencies}[name]`: lockfile-version acceptor; links resolve against the
     lockfile folder.
  5. A non-empty top-level `patchedDependencies` → `patch: spec` (named by package). `catalogs.*.*.specifier` → `classifySpec`.
  6. The existing `urls(rel, text)` scan over the whole text stays (it needs `scheme://` and has no name false positives).
  7. `BAD_LOCK` is **not** applied to `pnpm-lock.yaml` any more.
- **Other lockfiles** (`package-lock.json`, `npm-shrinkwrap.json`, `yarn.lock`, `bun.lock`): keep a text rule, with the
  false positives removed. Replace `BAD_LOCK` with:

  ```ts
  const BAD_LOCK =
    /(git\+[a-z]+:|git:\/\/|(?<![\w.-])git@[a-z][\w-]*(\.[\w-]+)+:|(?<![\w./-])(github|gitlab|bitbucket):|(?<![\w./-])file:|(?<![\w./-])link:\/|(?<![\w./-])patch:|codeload\.github\.com)/i;
  ```

  `@` is deliberately *not* in the look-behind: `"x@file:../y"`, `x@github:o/r` and `"x@patch:…"` are real specs and are
  still refused. `get-caller-file:`, `fast-json-patch:`, `'@actions/github':`, `simple-git@3.27.0:` no longer match. Report
  the 1-based line of the first match (4.5).
- **Nested `pnpm-workspace.yaml` / `pnpm-lock.yaml`** (requirement 6): they are scanned with the same entry rules, each
  relative to its own folder; they are never treated as a second root (no globs are interpreted, no importer of the root is
  looked up in them). A clean nested file adds no problem, so the submodule's files cannot refuse an install by themselves;
  a nested file that really names git, `file:`, `patch:`, an absolute link or a link that leaves the worktree still refuses,
  exactly as today. Only the root `pnpm-workspace.yaml` and root `pnpm-lock.yaml` are what `pnpm install` at the root
  reads; this stays true because the install runs at the stage root (unchanged).

### 4.4 Symlink check, boxed

The stage holds regular-file copies only, so symlinks cannot be judged there. After the scan passes and only when
`links.length > 0`, `runDependencyChange` runs one more staging box that sees the worktree read-only (same
`stagingBoxArgs`, `/w` only, no network, `/usr` and `/tmp` only):

```ts
/** Prints, NUL-separated, every argument whose physical real path (symlinks followed) is not /w or under /w. */
const LINK_CHECK = `for t in "$@"; do
  r=$(realpath -m -- "/w/$t" 2>/dev/null) || { printf '%s\\0' "$t"; continue; }
  case "$r/" in /w/*) ;; *) printf '%s\\0' "$t" ;; esac
done`;
```

- Arguments: the unique `raw` values (at most 2000; more → refuse "too many workspace links to check").
- `realpath -m` resolves symlinks physically and does not need the target to exist (a package that is not built yet).
  Inside the box a symlink to `/home/...` resolves to a path outside `/w` and is reported. A loop fails `realpath` and is
  reported too. A symlink from the worktree into the submodule stays under `/w` and passes.
- Exit code not 0 → refuse with the same "bubblewrap not available" / generic text as the copy-in step.
- Each reported `raw` maps back to every `LinkRef` with it: `${where}: link escapes the worktree (through a symbolic link)`.
- Make the step injectable for tests: `runDependencyChange` option
  `checkLinks?: (dir: string, raws: string[]) => Promise<Set<string> | null>`; the default runs the box through `o.exec`
  (so the existing `stagingReal` test executor, which runs every `--unshare-all` call for real, exercises it unchanged).
- No call is made when there are no relative links, so every existing test sees the same sequence of `exec` calls.

Why boxed and not `realpathSync` in the runner: it keeps the rule of the existing staging design ("nothing of the worktree
is read by the runner; a symlink resolves inside that view"), and an absolute symlink to a host path outside the view is
judged as leaving the worktree, which is the strict answer.

Install safety does not depend on this check alone: the install box sees only the stage (no symlinks there), and the
copy-back box already refuses a `node_modules` target whose real path leaves `/w`. The check makes the refusal explicit and
named before anything runs.

### 4.5 Refusal message format

Never echo a spec value (the existing rule, `docs/RUNNER.md`: "A refusal names the file and the rule, never a value from
it"; a git or tarball URL can carry a token, and existing tests assert that `git+ssh://…`, `file:../../other-card` and
`link:/home/runner/secret` are not echoed). Name the entry by its file, importer or field and dependency name, and the rule.
The dependency name is shown only when it matches the npm name grammar
`^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$`i (at most 100 characters), otherwise `an entry`; the importer key only when it
matches `^[\w@./+-]{1,200}$`, otherwise `an importer`.

| source | message |
|---|---|
| package.json | `apps/x/package.json dependencies: an entry is not a registry package ("x": git URL)` |
| package.json link | `server/package.json devDependencies: an entry is not a registry package ("y": link escapes the worktree)` |
| pnpm lockfile importer | `pnpm-lock.yaml importer server devDependencies "@aom/shared": link escapes the worktree` |
| pnpm lockfile package | `pnpm-lock.yaml packages "foo": file: spec` |
| symlink | `pnpm-lock.yaml importer server dependencies "z": link escapes the worktree (through a symbolic link)` |
| other lockfiles | `yarn.lock has a non-registry dependency (git, file, link or patch): line 12, git URL` |

The package.json and text-lockfile messages keep their current prefix, so the existing `toContain` assertions in
`devops-install.test.ts` (`apps/x/package.json dependencies: an entry is not a registry package`,
`yarn.lock has a non-registry dependency`) stay true with no test change. The overall refusal stays
`DevOps did not run it: only registry packages are installed this way.\n- <problem>…` (at most 10 lines).

This answers requirement 7 with one deliberate narrowing: the spec is named by its **kind** (the rule), not echoed. If the
owner wants the relative path of a `link:` echoed (it carries no credentials), it is a one-line change in the formatter.

### 4.6 `packages/shared`

Add next to `parseYamlLimited` in `packages/shared/src/delivery/probe.ts`:

```ts
/** Every document of a multi-document YAML text (a pnpm 11+ lockfile), alias-limited; throws on the first error. */
export const parseYamlDocumentsLimited = (text: string, maxAliasCount = 50): unknown[] => {
  const docs = parseAllDocuments(text, { maxAliasCount });
  const list = Array.isArray(docs) ? docs : [docs];
  for (const d of list) if (d.errors.length) throw d.errors[0];
  return list.map((d) => d.toJS({ maxAliasCount }));
};
```

(`apps/runner` has no direct `yaml` dependency; it already imports `parseYamlLimited` from `@aom/shared`.)

### 4.7 Staging (requirement 5)

No change needed: `COPY_IN` already copies every `package.json`, `pnpm-workspace.yaml` and lockfile at any depth up to 9,
submodule folders included, and the copy-back already writes each package folder's `node_modules`
(`core/apps/*/node_modules`, `core/packages/*/node_modules`, which both `.gitignore` files ignore). The install command is
unchanged (`pnpm install --ignore-scripts --ignore-pnpmfile --config.manage-package-manager-versions=false`, frozen by pnpm's
CI default and by the committed lockfile; nothing regenerates it). Add a short comment at `COPY_IN` that submodule folders are
staged like any folder (the fixture test in 5.b pins this).

### 4.8 Policy (question 4)

No change. Two paths, both keyed on the hosting repository:

- `aom devops install` (this bug): `ShiftSupervisor.devopsInstall` (`supervisor.ts:3696`) passes
  `repo: s.msg.worktree.remoteUrlNormalized`, the worktree's own remote. It does not consult `dependencyInstallRepos` and
  needs no owner yes under either profile; install scripts follow `installScripts[repo]` (`runner.ts:1251`), so they stay off
  for the cloud repository unless the owner allowed it.
- The environment check's dependency step (`toolchain/ensure.ts` `finishReport`) uses `depsAllowed(run.remote)`
  (`trust-profile.ts` `depsAllowedFor`, keyed on `remoteUrlNormalized` of the project repository). The submodule is part of
  that repository's checkout and has no key of its own. A repository not listed still asks (GWP-27).

The constraint "stop if the submodule is keyed as a separate repository" does not apply.

## 5. Acceptance criteria → design → tests

New test file `apps/runner/test/devops-install-links.test.ts` (same helpers as `devops-install.test.ts`: `ws`, `tmp`,
`bwrapOk`, `stagingReal`; copy the small helpers, do not import across test files).

| AC | Design | Test |
|---|---|---|
| Report has the exact message and root cause | 2.1, 2.2 | this report |
| Cloud worktree installs, `node_modules` filled (vitest, tsx, tsc, biome present) | 4.3 (no false positive), 4.7 | tester stage, real cloud worktree |
| Server unit tests run (`pnpm --filter @guildwise/cloud-server test`) | follows from the install | tester stage |
| a. relative link inside the worktree passes | 4.2, 4.3 | `scanWorkspace` on a stage: root `pnpm-lock.yaml` with importer `server` → `link:../shared`, and a `package.json` with `"s": "link:../shared"` → `[]` |
| b. link into a submodule passes, stage has its manifest | 4.2, 4.7 | fixture with `.gitmodules`, `core/.git` (a `gitdir:` file), `core/packages/p/package.json`, workspace globs `core/packages/*`, importer link `link:../core/packages/p` → scan `[]`; `stagedFiles` lists `core/packages/p/package.json`; with `bwrapOk`, `runDependencyChange` with `stagingReal` sees the manifest in the stage when the fake install runs |
| c. escaping link refused, incl. through a symlink | 4.2, 4.4, 4.5 | `link:../../outside` from importer `server` → message contains `importer server`, the dependency name and `link escapes the worktree`; symlink `shared -> <tmp outside>` with `link:../shared`: `runDependencyChange` with a `checkLinks` hook built on `realpathSync` → refused, `(through a symbolic link)`, install not run; the same with the real box under `bwrapOk` |
| d. absolute `link:/`, `file:`, `patch:`, git URL refused with entry and rule | 4.1, 4.5 | `it.each` over lockfile importer versions and package.json deps: rule text present, dependency name present, spec value absent |
| e. nested workspace/lockfile in the submodule does not refuse by itself | 4.3 | copy of a clean nested `core/pnpm-lock.yaml` with `link:../../packages/shared` from importer `apps/x` (resolves to `core/packages/shared`) and a nested `core/pnpm-workspace.yaml` → `[]` |
| f. non-registry URL, unlisted registry still refused | unchanged `urls`, 4.3 step 3 | `resolution: {tarball: https://npm.evil.example/x.tgz, integrity: …}` → `not an allowed registry`; allowed when the host is passed |
| false positives fixed | 4.3 | lockfiles containing `get-caller-file: 2.0.5`, `fast-json-patch: 3.1.1`, `'@actions/github': 6.0.0` (pnpm) and `get-caller-file: "npm:^2.0.5"` (yarn.lock), `simple-git@3.27.0:` (yarn v1) → `[]`; `"x@file:../y":` in yarn.lock still refused |
| multi-document lockfile | 4.6 | env document + `---` + main document parses; a broken document → `is not valid YAML` |
| Existing tests unchanged | 4.3 wrapper, 4.5 prefixes, 4.4 no extra exec call without links | run `devops-install.test.ts`, `devops-install-env.test.ts`, `devops-install-toolchain.test.ts` unchanged |
| Standard + allowance: no owner yes; without it still asks | 4.8 | no code change; tester stage confirms (env check of the cloud project with its allowance; a repository without it still holds) |
| Docs | 6 | read in review |

Run unit tests only, per file, with `timeout`: the three existing files and the new one, plus `packages/shared` probe tests if
any cover `parseYamlLimited`.

## 6. Docs change (`docs/RUNNER.md`, "Package installs go through DevOps", around lines 2619-2639)

Replace the lockfile sentence and the `link:` wording of **Registry packages only** with, in substance:

> In the copy, every dependency, `overrides`, `resolutions` and `packageExtensions` entry … must be a registry version (a
> range or tag, `npm:<name>@<range>`, `workspace:`, `catalog:`) or, in a dependency field, a relative `link:` (below); git,
> `github:`, `owner/repo`, `file:`, absolute `link:`, `patch:`, URLs and tarballs refuse the install, and so do patched
> dependencies. `pnpm-lock.yaml` is read entry by entry (every YAML document of it, importers, packages, snapshots): each
> importer's specifier and version, each package's resolution (an integrity, optionally a tarball on an allowed registry)
> and each snapshot dependency follow the same rules. The other lockfiles are checked as text for git, `file:`, `patch:` and
> absolute `link:` specs.
>
> **Workspaces with packages in a submodule.** A pnpm workspace may list packages inside a git submodule of the same
> worktree (for example `core/packages/*`). The submodule's manifests are staged like any folder. A relative `link:` is
> resolved against the importer (or `package.json` folder) that declares it, then, in the staging box, with symlinks
> followed: it passes when the final target is the worktree root or inside it (a submodule of the worktree counts as
> inside), and refuses the install when it leaves the worktree. A nested `pnpm-workspace.yaml` or `pnpm-lock.yaml` (the
> submodule's own) is checked with the same rules relative to its own folder; it is not a second root and a clean one never
> refuses an install. The submodule needs no allowance of its own: it is part of the hosting repository.
>
> **Refusal format.** `DevOps did not run it: only registry packages are installed this way.` followed by at most ten lines
> `- <file> <importer or field> "<dependency>": <rule>`, the rule being one of `link escapes the worktree` (optionally
> `(through a symbolic link)`), `absolute link`, `file: spec`, `patch: spec`, `git URL`, `non-registry URL`,
> `not a registry package`, or a URL rule (`a URL goes to a host that is not an allowed registry`, …). Text-checked
> lockfiles name the line. A spec value is never echoed.

Also add one line to `CHANGELOG.md` (Fixed): DevOps dependency installs no longer refuse pnpm lockfiles that contain a
package whose name ends in `-file`, `-patch` or `/github` (such as `get-caller-file`), and accept workspaces whose packages
live in a git submodule.

## 7. Risks and traps

- **Multi-document lockfile**: `parseYamlLimited` throws on pnpm 12 lockfiles; use the new documents helper.
- **Do not echo values**: tests assert URLs and paths are not in the message.
- **Loosening by accident**: the new `BAD_LOCK` keeps `@` out of the look-behind on purpose; add the "still refused" cases.
- **`realpath -m` vs `-e`**: `-e` would refuse links to packages that are not built yet; `-m` is right. Use the box view
  only (`/w`), never the runner's view.
- **Physical vs lexical**: pass the un-normalized joined path to the box; normalize only for the lexical pre-check.
- **Size limits**: lockfiles are read whole today; keep the alias limit (20). A 270 KB lockfile parses in about 0.35 s.
- **Ordering of exec calls**: run the link box only when a relative link exists, so existing tests that count calls stay valid.
- Out of scope, noted for a follow-up: structural checks for `package-lock.json`, `yarn.lock` and `bun.lock` (their
  relative links are still not resolved, as today), and why the worktree preparation (`toolchain/prepare-worktree.ts`) left
  `node_modules` empty on the GWP-45 worktree in the first place.
