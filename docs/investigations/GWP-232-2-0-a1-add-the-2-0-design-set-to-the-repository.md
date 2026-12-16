# GWP-232: add the 2.0 design set to the repository (design)

## Question

How do we put the owner's 2.0 design set into `docs/design/v2/` so that it is byte-identical to the source, opens
offline from a checkout and is not changed by any repository tooling? What is missing before the copy can be made?

## Findings

### 1. What the source holds (project vault, `projects/gwp/docs/`, checked 2026-12-16)

The vault stores each uploaded document as either a Markdown file (the document itself) or a small Markdown stub
whose front matter points at a binary under `files/` and names the original file (`file_name:`).

State at 10:10 SAST, after the owner's second upload (the first check, at 08:00, found only 8 files):

| Vault path | Original name (front matter `title` / `file_name`) | Repo path | SHA-256 (vault, 10:10) |
| --- | --- | --- | --- |
| `gw2-00-start-here.md` | GW2-00-START-HERE | `docs/design/v2/GW2-00-START-HERE.md` | `f80fb3309a3606908221d8dddff2f1405f85cb24b5c45fe51bfcec01ef0c29e0` |
| `gw2-01-spec.md` | GW2-01-SPEC | `docs/design/v2/GW2-01-SPEC.md` | `d51e88e1517ff37be345c9363d20605d384f3fcce8d7707290b72d9466255a1f` |
| `gw2-02-screens.md` | GW2-02-SCREENS | `docs/design/v2/GW2-02-SCREENS.md` | `9885a33df350731cbcc96e8142dcf10e5c6ea2c4a0e989eb9309bd46bcf4f09c` |
| `gw2-03-design-notes.md` | GW2-03-DESIGN-NOTES | `docs/design/v2/GW2-03-DESIGN-NOTES.md` | `dd0e50fb6ad51e5ef00b20ecaf0763671232c6ff9fcd41dfee12731ef2f16996` |
| `gw2-04-build-cards.md` | GW2-04-BUILD-CARDS | `docs/design/v2/GW2-04-BUILD-CARDS.md` | `8ff98f6403109b2d796cbaa48f27c5e424dbf945792432c013d2babb22f4315e` |
| `gw2-05-design-system.md` | GW2-05-DESIGN-SYSTEM | `docs/design/v2/GW2-05-DESIGN-SYSTEM.md` | `5b573661790180c9b749e5c87be6d2a30307228d2828297811688c5f61e350df` |
| `files/gw2-boards-1-first-run.pdf` (stub `gw2-boards-1-first-run.md`) | GW2-boards-1-first-run.pdf | `docs/design/v2/GW2-boards-1-first-run.pdf` | `f69e53c2a69a9ca0e52d277e55592e03533e1494fa600acdc13bda714f43de4b` |
| `files/gw2-boards-2-new-project.pdf` (stub) | GW2-boards-2-new-project.pdf | `docs/design/v2/GW2-boards-2-new-project.pdf` | `6644d33b711dcc77dfdd568eb41c36a228b552774027dfda5d8ed80975a84f9f` |
| `files/gw2-boards-3-working-day.pdf` (stub) | GW2-boards-3-working-day.pdf | `docs/design/v2/GW2-boards-3-working-day.pdf` | `445fec4b87c6754062e0337201ed64b4c150d764967a5464f50ea296c00e4fb2` |
| `files/gw2-boards-4-settings.pdf` (stub) | GW2-boards-4-settings.pdf | `docs/design/v2/GW2-boards-4-settings.pdf` | `63f8b0d9a1ea0bc5da274050ef3e1d2b2d794eb12bcb5f2bc762a9ef4d0a873b` |
| **not in the vault** | GW2-boards-5-phone-and-watch.pdf | `docs/design/v2/GW2-boards-5-phone-and-watch.pdf` | (missing) |
| `files/gw2-boards-png.zip` (stub `gw2-boards-png.md`) | GW2-boards-png.zip | `docs/design/v2/GW2-boards-png.zip` | `6490c5e03af500cdb60d3726ba43f30a27a7d72499ee023fd51e92085da45845` |
| `files/gw2-prototype-source.zip` (stub `gw2-prototype-source.md`) | GW2-prototype-source.zip | `docs/design/v2/GW2-prototype-source.zip` | `d211a69ee76643d3ef8929bb250136a83a904fdc50804413994d2e801c5fd18f` |
| `files/gw2-prototype.html` (stub `gw2-prototype.md`) | GW2-prototype.html | `docs/design/v2/GW2-prototype.html` | `dc2378793f3f4b32687ebe34ae623f98a742fa0405bcadfea9e34c9dc28b5f86` |
| `files/gw2-round1-boards-corrected.zip` (stub `gw2-round1-boards-corrected.md`) | GW2-round1-boards-corrected.zip | `docs/design/v2/GW2-round1-boards-corrected.zip` | `7638314a9a67733300795a34061b7f08108ce20fd5ca98630b2136c26c6f134c` |

That is **14 of the 15** files. `GW2-boards-5-phone-and-watch.pdf` (named in GW2-02-SCREENS, three times) has no
stub and no binary. The requirements say to stop and ask the owner when a file is missing, so the build waits for
it.

**These checksums are a snapshot, not the reference.** Between the two checks the vault re-approved the five
`gw2-01`..`gw2-05` documents and added `tags: ["gw2"]` to their front matter, which changed their bytes. The
builder takes the checksums from the vault at copy time and compares those with the repo copies.

Contents checked without unpacking: the four PDFs are PDF 1.4 with 8 pages each. `GW2-boards-png.zip` holds the 81
round-2 boards as PNGs (`fr-` first run, `np-` new project, `w-` working day, `s-` settings, `p-` phone, `wt-` watch,
`d-` devices). `GW2-prototype-source.zip` holds the prototype source (`src/*.js.txt`, `src/app.css`,
`src/icons.json`, `build.py.txt`, `tools/e2e.js.txt` the click-through test, `tools/shots.js.txt` the board
renderer, a README). `GW2-round1-boards-corrected.zip` holds the 76 round-1 boards as PNGs. The `.js.txt`/`.py.txt`
names mean nothing in the zip runs or is picked up by tooling.

The `gw2-*.md` files with only front matter (`gw2-prototype.md`, `gw2-boards-*.md`, `gw2-prototype-source.md`,
`gw2-round1-boards-corrected.md`) are **not stray files**: they are the vault's stubs for the binaries. They are not
part of the 15 and are not copied.

### 2. The Markdown files carry the vault's front matter

Every `gw2-0*.md` starts with a front matter block the documents store added on upload (`title`, `kind`, `status`,
`version`, `document_id`, `approved_at`, and `tags` on START-HERE). The acceptance criteria define the vault copy as
the reference ("byte-identical to its copy in the GWP project vault"), and the constraints forbid rewriting. So the
files are copied **with** the front matter, unchanged. Stripping it would be a rewrite and would break the
checksum match. Renderers (GitHub, editors) show it as a small table or hide it, so the content is unaffected.

### 3. File names

The vault stores lower-case names. The requirements ask for the original names. These come from the front matter
(`title` + `.md` for the documents, `file_name` for the binaries), so the copies are renamed on copy as in the table
above. The bytes are unchanged; only the target name differs from the vault path.

### 4. The prototype offline

`GW2-prototype.html` (154 KB, UTF-8, LF) is a single file with inline CSS and one inline `<script>`. Routing is
hash-based (`location.hash`, `hashchange`), so it works from `file://` with no server. It uses `localStorage` for
demo state, which works for a `file://` page in Chromium and Firefox.

It makes **one** network request: line 8 loads the Geist and Geist Mono web fonts from
`https://fonts.googleapis.com/css2?...`. With the network off this request fails and the page falls back to the
declared stacks (`ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif` and
`ui-monospace, Menlo, Consolas, monospace`). The prototype still renders and navigates; only the typeface differs
from GW2-05-DESIGN-SYSTEM ("Type: Geist"). So the page does not *need* the network, and the constraint to ask for a
self-contained version (which applies to a CDN script or font "it cannot work without") does not apply. The file
is not edited. The font request is reported in the thread so the owner can decide whether a self-contained version
is wanted. No other `http(s)://`, `fetch`, `XMLHttpRequest`, `@import` or external `<script>`/`<img>` was found.

### 5. Repository tooling will not touch the files

- `biome.json` `files.includes` already excludes `!docs` and `!**/*.md`. `pnpm lint` (`biome check .`) and
  `pnpm format` (`biome check --write .`) never read `docs/design/v2/`. **No ignore entry is needed.**
- No Prettier, markdownlint, cspell, Husky or lint-staged in `package.json`; no pre-commit hook is configured.
- `.gitattributes` has only `/CHANGELOG.md merge=union`; `core.autocrlf` is `false` here. Git stores the files as
  they are. Git detects the PDFs and zips as binary by their content (NUL bytes), so no `binary` attribute is needed.
- No Git LFS in the repository; the files are committed as normal git files (about 18 MB for the
  14 files present, plus the fifth PDF; this is accepted by the constraints).
- CI (`.github/workflows/ci.yml`) runs typecheck, `pnpm lint`, unit tests and `pnpm audit`. None reads `docs/`.
  Gitleaks uses default rules; the design files contain no credentials (the sample data is fictional names).

### 6. Path mismatch inside the design set (note only)

GW2-04-BUILD-CARDS (line 13) says later work refers to `docs/design/v2/boards/` and `docs/design/v2/prototype.html`,
and GW2-03-DESIGN-NOTES lists `boards/index.html`, `boards/png/`. These paths describe the owner's working folder.
The requirements here are a flat folder with original names and no unpacking, so those paths will not exist. The
README maps them: the prototype is `GW2-prototype.html`, the board pictures are the GW2-boards PDFs and
`GW2-boards-png.zip` (one image per board, file name = board name). This goes in the thread as a note; the
design files are not edited.

## Options considered

| Option | Verdict |
| --- | --- |
| A. Copy the present files now, add the rest later | Rejected: the requirements say to stop and ask when a file is missing; a partial set would also break the "15 files and nothing else" criterion. |
| B. Wait until all 15 are in the vault, then copy them in one change | **Chosen.** The owner chose this on 2026-12-16 ("I will upload the 7 missing files; build after they are in the vault"). Six arrived; `GW2-boards-5-phone-and-watch.pdf` is still outstanding. |
| C. Rebuild the PDFs from the prototype or the zip | Rejected: recreating owner files is forbidden. |
| Strip the vault front matter from the Markdown files | Rejected: a rewrite, and the checksums would no longer match the vault. |
| Unpack the zips into `boards/` to match the paths in GW2-04 | Rejected: unpacking is forbidden. |
| Add a `.gitattributes` `-text` rule for the folder | Not needed: autocrlf is off and there are no eol rules. Keeping the diff inside `docs/design/v2/` meets the diff-scope criterion. Windows clones with `core.autocrlf=true` could check out the `.md`/`.html` with CRLF; the stored blobs stay identical. Noted as a rare case. |

## Design

### Files to add (only these)

```
docs/design/v2/
  README.md                          (new text, the only authored file)
  GW2-00-START-HERE.md
  GW2-01-SPEC.md
  GW2-02-SCREENS.md
  GW2-03-DESIGN-NOTES.md
  GW2-04-BUILD-CARDS.md
  GW2-05-DESIGN-SYSTEM.md
  GW2-boards-1-first-run.pdf
  GW2-boards-2-new-project.pdf
  GW2-boards-3-working-day.pdf
  GW2-boards-4-settings.pdf
  GW2-boards-5-phone-and-watch.pdf   (not in the vault at 10:10; wait for it)
  GW2-boards-png.zip
  GW2-prototype-source.zip
  GW2-prototype.html
  GW2-round1-boards-corrected.zip
```

No other file in the repository changes. Use the exact names the owner's upload gives (the stub `file_name:`); if
they differ from the names above (for example a different PDF suffix), use the uploaded names and note it.

### Copy procedure

1. Check the vault holds all 15 (the 6 `gw2-0*.md`, and a stub with `file_name:` plus its binary under `files/`
   for each of the 9 others). If not, stop and ask the owner; copy nothing.
2. Copy with `cp` (no editor, no formatter), one file at a time, from vault path to the original name. For a
   binary, read the target name from the stub's `file_name:`.
3. `sha256sum` the vault source and the repo copy; both lists must be equal. Post both lists in the thread.
4. Commit the 15 files and the README in one commit. Run `git diff --stat` against the base: only
   `docs/design/v2/` shows up.

### README.md (content outline)

Short, plain, no front matter. Sections:

1. **What this folder is**: the reference for every 2.0 screen. Later 2.0 work points at these files. Where the
   design documents mention `boards/` or `prototype.html`, use the files listed below.
2. **Open the prototype**: open `GW2-prototype.html` straight from the checkout in a browser (double-click, or
   `file:///.../docs/design/v2/GW2-prototype.html`). No server, no build, no network. Screens are reached by the
   links in the page; each screen has its own `#/...` address. Offline, the page uses the system font in place of
   Geist (it tries to load Geist from Google Fonts; nothing else needs the network). It has no server and fakes
   every wait: it shows behaviour, it is not code to copy.
3. **Files**: one line each:
   - `GW2-00-START-HERE.md`: start here; what the set is and the rules for building from it.
   - `GW2-01-SPEC.md`: the requirements. Section 4: the words on the screens (use them as written). Section 5: the
     numbered requirements, each tied to screens and work items. Section 8: the owner's decisions.
   - `GW2-02-SCREENS.md`: every screen in words: route, state, exact text, actions.
   - `GW2-03-DESIGN-NOTES.md`: why, what today looks like, what changed from round 1, open decisions.
   - `GW2-04-BUILD-CARDS.md`: the work in build order, with sizes and dependencies.
   - `GW2-05-DESIGN-SYSTEM.md`: colours, type, components, writing rules.
   - `GW2-boards-1-first-run.pdf` … `GW2-boards-5-phone-and-watch.pdf`: pictures of the boards, one PDF per group
     (one line per PDF: first run, new project, working day, settings, phone and watch); GW2-02-SCREENS names the
     PDF for each group. Do not claim "one board per page": the PDFs have 8 pages each while the first-run group
     alone has 19 boards.
   - `GW2-boards-png.zip`: the 81 round-2 boards as separate PNG images (file name = board name, for example
     `fr-01-welcome.png`).
   - `GW2-prototype-source.zip`: the prototype's source (JavaScript stored as `.js.txt`, CSS, icons), its build
     script and its click-through test; for reading, nothing in it is built or run here.
   - `GW2-prototype.html`: the running prototype, the reference for behaviour.
   - `GW2-round1-boards-corrected.zip`: the 76 earlier (round 1) boards with corrections, as PNG images, for the
     screens round 2 did not redraw.
4. **Do not edit**: these are copies of the owner's design set. Do not edit, reformat, rename or unpack them in
   place. Changes come from the owner as a new version of the set. The Markdown files start with a short metadata
   block from the owner's document store; it is part of the copy.

## Acceptance criteria mapping

| Criterion | How it is met |
| --- | --- |
| Folder has the 15 files under original names + README, nothing else | Copy procedure steps 1-2; file list above; no unpacking. |
| Byte-identical, checksums posted | `cp` only; step 3 compares `sha256sum` of source and copy and posts both lists. The table in section 1 is a snapshot; take the vault checksums again at copy time. |
| README explains reference, offline open, one line per file | README outline sections 1-4. |
| Opens offline from a fresh clone and navigates | Hash routing and inline code (finding 4). Verify with a fresh clone and a headless browser that aborts every non-`file://` request; the only blocked request should be the Google Fonts stylesheet (and the font files it would load), which the page does not need. |
| Lint/format/check pass and do not change the files | Biome excludes `docs` and `*.md` (finding 5); run `pnpm lint` and `pnpm -r --if-present typecheck`, then recompute the checksums. |
| No changes outside `docs/design/v2/` | No ignore entry needed (finding 5); `git diff --stat` check. |
| Rare cases noted in the thread, not on the backlog | Notes listed below. |

## Notes for the thread (rare cases, not backlog items)

1. The prototype loads Geist from Google Fonts; offline it shows the system font. It works without it. The owner may
   want a self-contained version if the exact typeface matters offline.
2. GW2-04-BUILD-CARDS and GW2-03-DESIGN-NOTES refer to `docs/design/v2/boards/` and `docs/design/v2/prototype.html`;
   the copied set is flat (`GW2-prototype.html`, boards inside PDFs and zips). The README maps them.
3. The Markdown copies keep the document store's front matter (document id, approval time).
4. A Windows clone with `core.autocrlf=true` may check out the `.md` and `.html` with CRLF, so a checksum taken in
   that working tree would differ. The stored blobs are identical.

## Risks

- **Missing file (blocking)**: `GW2-boards-5-phone-and-watch.pdf` is not in the vault. The build cannot finish
  until the owner uploads it.
- **The vault copies can change** (a re-approval rewrites the front matter). Copy and checksum in the same step,
  and if the vault changes after the copy, copy again rather than editing.
- Repository size grows by the zips and PDFs (about 18 MB plus the fifth PDF). Accepted by the constraints (no LFS).
- The headless offline check needs a browser; if none is available where this is built, it is left for the
  test step, and that is said plainly in the handoff.
