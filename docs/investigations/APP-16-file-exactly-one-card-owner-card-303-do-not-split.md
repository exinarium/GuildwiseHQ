# APP-16: Check web-game files before a project: upload and summary (build design)

Date: 2027-01-01. Base branch `development` (commit `3fa4df88c`). Never `release/guildwise2.0`.

This is the build design for **card 1 of section 12** of the agreed design
`docs/investigations/APP-4-file-exactly-one-card-owner-card-288-in-project-gu.md` (called "APP-4" below). It is not a
second design: it only fixes file placement, names, the data model, the API and the tests, so the builder can build
sections 3.1 to 3.6 and screens S2/S3 of APP-4 as agreed. Where this document is more precise than APP-4, the reason is
given; the few real deviations are listed in section 9.

---

## 0. The question

Where and how to build, in GuildwiseHQ:

1. one shared, in-memory reader for a single HTML file, a folder (files with relative paths) and a zip, with every limit
   and threat of APP-4 3.4 and the summary of 3.6 (R1, R2);
2. a separate, private upload on the server, removed when unused (R3);
3. the "I already have it as a web page" tile (S1/S2) and the summary screen (S3) on `/new`, working at 390 px (R4-R6);
4. a card-attachment file picker that offers exactly what the server accepts, from one shared list (R7).

## 1. Findings (checked in the code on `development`)

| Fact | Where |
|---|---|
| Card-attachment rules: `ATTACHMENT_KINDS`, `EXECUTABLE_EXTENSIONS`, `executableMagic`, `magicMatches`, `checkAttachment`, `safeAttachmentName`, `formatBytes`. Uses `Buffer` inside functions. | `packages/shared/src/attachments/index.ts` |
| `@aom/shared` index is browser-safe and imported by the web app. Node-only code is a **subpath export** (precedent: `"./minisign": "./src/security/minisign.ts"`, "Node only, not part of the browser-safe index"). | `packages/shared/package.json`, `packages/shared/src/security/minisign.ts` |
| The server bundles `@aom/shared` and its dependencies with tsup (`noExternal: [/^@aom\//]`) and gives the ESM bundle a `require` (CommonJS deps such as `yaml` work). A CommonJS `yauzl` in `packages/shared` is bundled the same way. | `apps/server/tsup.config.ts` |
| Raw-body upload pattern: plugin-scoped `addContentTypeParser('*', { parseAs: 'buffer' })`, `bodyLimit = MAX + 64 KB`, name in the query, `serveAttachment` headers. Route already named `/api/runner/uploads/:uploadId` (card-attachment tickets) and table `card_attachment_uploads` exist: the new names must not reuse "uploads" alone in SQL. | `apps/server/src/routes/card-attachments.ts` |
| Operational tables (not projections, no events) with `org_id`/`user_id` `ON DELETE CASCADE`: `app_drafts`. Latest migration on the base: `3086_form_starts.sql`. | `apps/server/migrations/3085_app_drafts.sql` |
| Retention jobs run in `Scheduler.runMaintenance()` every 5 minutes (`pruneMail`, `prunePersonaChats`, `pruneLoginFailures`); each is a small idempotent `DELETE ... WHERE < cutoff` using `ctx.clock.now()`, and the test calls the prune function directly after moving the clock. | `apps/server/src/scheduler/scheduler.ts` L143-170, `apps/server/src/mail/inbound/prune.ts`, `apps/server/test/inbound-mail.test.ts` L666 |
| `/new` and its plan routes are Owner/Admin only (`canCreateProject`, `assertManager`). `requireOrg(ctx, req)` gives `{ session, orgId, role }`. | `apps/web/src/pages/new-project/NewProject.tsx` L57-68, `apps/server/src/commands/project-plan.ts` L55-58, `apps/server/src/routes/project-plan.ts` |
| `/new` is one route; sub-screens (Bring in, Start from a stack) are in-place states of `PlanFlow` (`bringing`, `picking`). The tiles grid is `grid-cols-2 sm:grid-cols-4`, test ids `plan-tile-*`. Words live in `words.ts` / `bring-in-words.ts`. | `NewProject.tsx` L71-134, L210-231 |
| Web upload helper `upload<T>(path, file)` sends the raw body as `application/octet-stream` and appends `name=` to the query. | `apps/web/src/api/client.ts` L118-153 |
| **Two** card-attachment pickers offer `image/*,application/*,text/*,audio/*,video/*`: `AttachmentsPanel.tsx` L64 **and** `NewCardFiles.tsx` L30 (the New card form, whose files go to the same card-attachment route). `Documents.tsx` L67 already derives its list from `ATTACHMENT_KINDS` (extensions only). | `apps/web/src/components/*`, `apps/web/src/pages/Documents.tsx` |
| `apps/web/src/test/mobile.test.tsx` L259 asserts the New card picker `accept` contains `image/*` (camera on phones). It must change with R7 (see 6). | web tests |
| `yauzl` is not installed (`unzipper` is, as a transitive desktop dependency; not to be used). yauzl 3.x: `fromBuffer(buf, {lazyEntries, decodeStrings, validateEntrySizes, strictFileNames})`; with `decodeStrings:false`, `entry.fileName` is a Buffer and `getFileNameLowLevel(flag, nameBuf, extraFields, strictFileNames)` decodes it (UTF-8 flag / CP437 / Info-ZIP Unicode path) **without** validating; `entryCount` comes from the central directory; `isEncrypted()`; methods other than 0/8 error on `openReadStream`; `validateEntrySizes` errors when the real size differs; CRC-32 is **not** checked. | yauzl README (3.4.0) |

## 2. Options compared (only where APP-4 left a choice)

| Question | Options | Choice |
|---|---|---|
| Where the zip code lives | (a) all in `@aom/shared` index; (b) browser-safe rules in the index, Node-only reader as a subpath export; (c) reader in `apps/server` | **(b)**. (a) would pull yauzl/zlib into the web bundle. (c) breaks APP-4 "one shared function" (card 2's runner re-runs the same checks). |
| What the server stores | (a) each part as received (loose file or zip) plus its scan; (b) every expanded file | **(a)**. At most 100 MB per upload instead of up to 200 MB expanded; card 2 re-reads parts through the same reader. |
| How the summary is built across several requests | (a) re-read every stored part on every new file (O(n²) for a 500-file folder); (b) keep a per-part scan (facts only, no bytes) and combine scans | **(b)**. `scanGamePart` (Node) once per part, `summarizeGameScans` (pure) over all scans. |
| Whole-upload vs per-file refusal | APP-4 3.2: "a refused file never stops the upload"; 3.4: ".git anywhere refuses the whole upload", "nothing is kept from a refused upload" | Per-file (listed under Left out) by default. **Refusing the part** (nothing of it kept) only where the zip itself is suspect: unreadable, overlap, size lie, too many entries, too large expanded, `.git`, and the upload-wide limits. |
| Tests for 20 MB / 200 MB limits with small files | real-size fixtures vs injectable limits | Injectable `limits` (defaults = APP-4 3.3). Every other threat uses the real limits. |
| Progress per file (S2) | XHR with progress events vs `fetch` | `fetch` (existing helper) with a per-file state (waiting / sending / done / refused). A real progress bar belongs to card 5 (5 MB parts). |

## 3. Shared code: `packages/shared/src/uploads/`

### 3.1 Files

| File | Browser-safe? | Content |
|---|---|---|
| `packages/shared/src/uploads/index.ts` | yes, `export * from './uploads/index.ts'` in `packages/shared/src/index.ts` | limits, the game allow-list, accept list, refusal codes and sentences, notice codes and sentences, zod schemas of scan/summary/DTO, `checkGamePath`, `checkGameFile`, `summarizeGameScans`. Use `Uint8Array` and `TextDecoder`, not `Buffer`. |
| `packages/shared/src/uploads/read.ts` | **no** (Node: `yauzl`, `node:crypto`). Subpath export `"./uploads/read": "./src/uploads/read.ts"` in `packages/shared/package.json`. Never imported from the index. | `scanGamePart`, `readGameUpload`. |
| `packages/shared/src/uploads/refs.ts` | yes | the pattern matching of 3.6 (references, external URLs, title, viewport, canvas, engines, saves). |

Dependency: `yauzl` (^3.4) in `packages/shared` dependencies, `@types/yauzl` as dev. The builder cannot edit
`package.json`: `aom devops install pnpm add yauzl` / `... add @types/yauzl --dev`, asking DevOps in words to add them
**to the `@aom/shared` workspace package** (`pnpm --filter @aom/shared add ...`), then commit `package.json` and the lockfile.

### 3.2 Constants

```ts
export const GAME_UPLOAD_LIMITS = {
  maxFileBytes: 20 * 1024 * 1024,      // one request body, one loose file, one expanded entry (3.3)
  maxUploadBytes: 100 * 1024 * 1024,   // all stored parts of one upload
  maxExpandedBytes: 200 * 1024 * 1024, // all accepted files, expanded
  maxFiles: 2000,                      // zip entries in one central directory, and files in the whole upload
  maxDepth: 16, maxPathBytes: 240, maxNameChars: 200,
  ratioFromBytes: 1024 * 1024, maxRatio: 100,
  keepDays: 14,
} as const;
export type GameUploadLimits = { -readonly [K in keyof typeof GAME_UPLOAD_LIMITS]: number };

export type GameFileGroup = 'page' | 'script' | 'style' | 'data' | 'picture' | 'sound' | 'font' | 'video';
/** APP-4 3.2. Separate from ATTACHMENT_KINDS on purpose (3.1): widening this never widens card attachments. */
export const GAME_FILE_KINDS: Record<string, { group: GameFileGroup; mime: string; text: boolean }> = {
  html/htm (page), js/mjs (script), css (style), json/txt/md/csv/xml (data),
  png/jpg/jpeg/gif/webp/svg/ico/bmp/avif (picture), mp3/m4a/aac/ogg/oga/wav/opus (sound),
  woff/woff2/ttf/otf (font), mp4/webm (video)
};
/** The game picker's accept list: every extension (".html,...") plus the MIME types of GAME_FILE_KINDS and application/zip. */
export const GAME_UPLOAD_ACCEPT: string;
export const GAME_SERVER_CODE = new Set(['php','py','rb','pl','cgi','asp','aspx','jsp']);
export const GAME_ARCHIVES = new Set(['zip','rar','7z','tar','gz','tgz','bz2','xz']);
export const GAME_SYSTEM_FILES: (segment: string) => boolean; // __MACOSX, .DS_Store, ._*, Thumbs.db, desktop.ini
```

Content checks (`checkGameFile(path, bytes)`) reuse `executableMagic` from the attachments module and add magic numbers
for the new types (keep them in the uploads module, do not change `magicMatches`): avif (`ftyp` at 4 and `avif`/`avis`),
mp3 (`ID3` or `0xFF 0xE?` frame sync), m4a/aac (`ftyp` at 4, or ADTS `0xFFF`), ogg/oga/opus (`OggS`), wav (`RIFF`…`WAVE`),
woff (`wOFF`), woff2 (`wOF2`), ttf (`00 01 00 00` or `true`), otf (`OTTO`), mp4 (`ftyp` at 4), webm (`1A 45 DF A3`).
Text types: no NUL in the first 8 KB; `html/htm` also valid UTF-8 (`new TextDecoder('utf-8', { fatal: true })`, a BOM is
fine); `js/mjs/css` no `#!` (already `executableMagic`); svg contains `<svg`. `package.json` (any folder) whose parsed JSON
has a `scripts` key is refused. `cjs` stays refused (it is in `EXECUTABLE_EXTENSIONS`, and not in `GAME_FILE_KINDS`).

### 3.3 Refusals: one code, one plain sentence each

All sentences live in one table in `uploads/index.ts`:
`export const GAME_REFUSALS: Record<GameRefusal, { scope: 'part' | 'file'; sentence: (p: { path?: string; ext?: string }) => string }>`.
`path` is shown cut to 120 characters. A unit test asserts that every code has a sentence and that no two sentences are
equal. The web shows the sentence the server sends; it never builds its own except for the 20 MB pre-check, which uses
the same table.

**Part refused (nothing of the file or zip is kept, HTTP 422 `game_upload_refused`, `details.reason` = code):**

| Code | Sentence | Threat (APP-4) |
|---|---|---|
| `empty_file` | This file is empty. | 3.2 |
| `file_too_large` | This file is larger than 20 MB. Please send the game as separate files, or make it smaller. | 3.3 one file |
| `upload_too_large` | Together your files are larger than 100 MB, the most one game can have. | 3.3 whole upload as sent |
| `too_many_files` | Your game has more than 2,000 files, more than an app on a phone can use. | 3.4 too many files (central directory count, and whole upload) |
| `expanded_too_large` | Unpacked, your files come to more than 200 MB, which is too big for an app on a phone. | 3.4 very large content / 3.3 expanded |
| `zip_unreadable` | This zip could not be opened; it may be damaged. Please make the zip again. | corrupt zip, strong encryption |
| `zip_overlap` | This zip is built the way harmful zips hide a huge amount of data in a small file, so it was not opened. | 3.4 overlapping entries |
| `zip_size_lie` | A file in this zip is bigger than the zip says, which is a sign of a damaged or harmful zip, so it was not opened. | 3.4 data-descriptor size mismatch (`validateEntrySizes`) |
| `git_folder` | Your files contain a hidden .git folder, which can hold settings that run programs, so nothing was kept. Please send the game without it. | 3.4 `.git` segment |

**File left out (the rest goes on; listed under Left out):**

| Code | Sentence | Threat (APP-4) |
|---|---|---|
| `path_outside` | "{path}" tries to point outside your game folder, so it was left out. | path traversal (`..`, `.`) |
| `path_absolute` | "{path}" points to a fixed place on a computer instead of your game folder, so it was left out. | absolute paths (`/x`, `C:x`, `\\x`, `~x`) |
| `path_bad_characters` | "{path}" has characters that a file name cannot have, so it was left out. | backslash, NUL, control characters, empty segment |
| `path_too_deep` | "{path}" is inside more than 16 folders, so it was left out. | 3.3 depth |
| `path_too_long` | "{path}" has a path longer than 240 characters, so it was left out. | 3.3 path bytes |
| `name_too_long` | "{path}" has a name longer than 200 characters, so it was left out. | 3.3 name length |
| `link` | "{path}" is a shortcut to somewhere else, not a real file, so it was left out. | symbolic links |
| `duplicate` | "{path}" is in your files twice (capital and small letters count as the same), so only the first was kept. | hard links / duplicates; also a file and a folder with the same name |
| `entry_too_large` | "{path}" is larger than 20 MB when unpacked, so it was left out. | 3.3 one expanded entry |
| `entry_ratio` | "{path}" grows more than 100 times bigger when unpacked, which is how harmful zips fill up a computer, so it was left out. | zip bomb, high ratio |
| `nested_archive` | "{path}" is a packed file inside your files; packed files inside packed files are not opened. | nested archives |
| `encrypted` | "{path}" is locked with a password, so it could not be read. | encrypted entries |
| `unsupported_packing` | "{path}" is packed in a way we cannot read. Please make the zip again with your computer's normal Compress. | compression other than stored/deflate |
| `hidden` | "{path}" is a hidden settings file that a game does not need, so it was left out. | hidden files (`.env`, `.github/`, `.vscode/`, `.htaccess`, any other `.` segment) |
| `system` | "{path}" is a file your computer adds by itself; your game does not need it. | system files (listed as "system files", no warning tone) |
| `program` | "{path}" is a program, and programs cannot be uploaded. | `EXECUTABLE_EXTENSIONS` minus js/mjs |
| `server_code` | "{path}" is code for a web server; an app on a phone cannot run it, so it was left out. | php, py, rb, pl, cgi, asp/aspx, jsp |
| `executable_content` | "{path}" is really a program inside, whatever its name says, so it was left out. | executable header (`executableMagic`), `#!` |
| `content_mismatch` | "{path}" is not really a .{ext} file: what is inside does not match its name, so it was left out. | content lies about its type (magic) |
| `binary_text` | "{path}" should be text but holds other data, so it was left out. | NUL in a text type |
| `not_utf8` | "{path}" is not saved as standard text (UTF-8). Open it, save it again as UTF-8 and add it again. | pages must be UTF-8 (3.2) |
| `wasm` | "{path}" is a WebAssembly file, as game engines like Godot or Unity make; these are not supported yet. | risk R-8 |
| `package_scripts` | "{path}" lists commands to run on a computer, which an upload may not have. | `package.json` with `scripts` |
| `type_not_allowed` | "{path}": .{ext} files are not used by web games here, so it was left out. (no extension: "{path}" has no file type, so it was left out.) | any other type |
| `empty_entry` | "{path}" is empty, so it was left out. | empty file inside a folder or zip |

### 3.4 Names: `checkGamePath(raw: string)`

Pure string work, never `node:path`, never `path.resolve`:

1. Refuse `path_absolute` when the raw name starts with `/`, `~`, `\\` or matches `^[A-Za-z]:`.
2. `path_bad_characters` for any `\`, NUL, code point < 0x20 or 0x7F.
3. `.normalize('NFC')`, split on `/`. A trailing `/` means a folder entry (skipped after the checks, never listed).
4. `path_outside` for a `.` or `..` segment; `path_bad_characters` for an empty segment (`a//b`).
5. `name_too_long` (a segment > 200 chars), `path_too_long` (UTF-8 bytes > 240), `path_too_deep` (> 16 folders).
6. Rebuild as `segments.join('/')`. Returns `{ ok: true, path, segments } | { ok: false, code }`.

Then, in this order: a `.git` segment anywhere → `git_folder` (part); a system name (`__MACOSX` segment, `.DS_Store`,
`._*`, `Thumbs.db`, `desktop.ini`) → `system`; any other segment starting with `.` → `hidden`.

Duplicates: key = `path.normalize('NFC').toLowerCase()`. A later file whose key equals an earlier file's key, **or** equals
an earlier file's folder prefix (or vice versa: `a` as a file and `a/b.png`), is `duplicate`. Checked within a zip and
across the parts of one upload (in `summarizeGameScans`).

### 3.5 The reader: `read.ts`

```ts
export type GamePart = { path: string; bytes: Uint8Array };   // path: file name, or the browser's relative path
export type GamePartScan = z.infer<typeof GamePartScanSchema>;
export type ReadOptions = { limits?: Partial<GameUploadLimits> };

/** One part, in memory. Throws nothing for bad input: returns { ok:false, reason } for a refused part. */
export async function scanGamePart(part: GamePart, opts?: ReadOptions):
  Promise<{ ok: true; scan: GamePartScan } | { ok: false; reason: GamePartRefusal }>;

/** The one entry point for a single HTML file, a folder (several parts) or a zip: scans every part, then summarizes. */
export async function readGameUpload(parts: GamePart[], opts?: ReadOptions):
  Promise<{ summary: GameUploadSummary; refused: { path: string; reason: GamePartRefusal }[] }>;
```

`scanGamePart`:

- Empty → `empty_file`; `> maxFileBytes` → `file_too_large`.
- `checkGamePath(part.path)`; a refused name → a scan with no files and one `leftOut` entry.
- A part is read as a zip **only** when its extension is `zip`, its path has no folder (APP-4: "zip (top level only)") and it
  starts with `PK`. A `.zip` inside a folder upload → `nested_archive`. Anything else → one loose file through
  `checkGameFile`.
- Zip, pass 1 (no data read): `yauzl.fromBuffer(buf, { lazyEntries: true, decodeStrings: false, validateEntrySizes: true,
  strictFileNames: true })`. `entryCount > maxFiles` → `too_many_files` before anything else. Read every central directory
  entry with `readEntry()`; decode the name with `yauzl.getFileNameLowLevel(entry.generalPurposeBitFlag, entry.fileName,
  entry.extraFields, true)` (keeps backslashes so step 2 of 3.4 refuses them), then `checkGamePath`. A `.git` segment →
  `git_folder` at once. Symlink: `((entry.externalFileAttributes >>> 16) & 0o170000) === 0o120000` → `link`.
  `entry.isEncrypted()` → `encrypted`. `compressionMethod` not 0 or 8 → `unsupported_packing`. Type by extension
  (`program`, `server_code`, `nested_archive`, `wasm`, `type_not_allowed`). Duplicates.
- Overlap (before any data is read): sort all entries by `relativeOffsetOfLocalHeader`; for each neighbour pair refuse
  `zip_overlap` when `a.offset === b.offset` or `a.offset + 30 + a.fileNameLength + a.compressedSize > b.offset` (a lower
  bound of the local record; catches the shared-kernel bomb). Any yauzl error in pass 1 → `zip_unreadable`.
- Pass 2 (only the entries still accepted): `openReadStream`, count bytes as they arrive and hash them
  (`createHash('sha256')`). Stop and destroy the stream at `maxFileBytes` → `entry_too_large`; at the running total
  `maxExpandedBytes` → `expanded_too_large` (part); when the count passes `ratioFromBytes` and
  `count / max(compressedSize,1) > maxRatio` → `entry_ratio`. A `validateEntrySizes` error → `zip_size_lie` (part).
  Keep the bytes only for text types (page, script, style, data, svg) long enough to run `checkGameFile` and the
  reference scan; keep only the first 4 KB of binary types for the magic check. Nothing is written anywhere.
- `checkGameFile` on each entry (3.2), then `refs.ts` for pages, scripts and styles.

`GamePartScanSchema` (stored as `jsonb`, facts only, never bytes or whole text):

```ts
{ kind: 'file' | 'zip',
  files: { path, group, size, sha256, page?: { title: string|null, viewport: boolean, canvas: boolean },
           refs: string[],            // relative references already resolved to upload paths (strings only)
           external: { url, host, kind: 'script'|'style'|'font'|'image'|'media'|'fetch'|'link', library: string|null }[],
           saves: boolean }[],
  leftOut: { path, reason: GameFileRefusal }[],
  bytes: number,            // size of the part as sent
  expandedBytes: number }
```

### 3.6 The summary: `summarizeGameScans(scans, limits?)` (pure, browser-safe)

Returns `{ ok: true, summary } | { ok: false, reason }` (`too_many_files`, `expanded_too_large`, `upload_too_large`
across all parts). `GameUploadSummarySchema` = APP-4 3.6:

- `root`: the single top folder every kept file shares (a dropped folder `FarmMemory/…`, or a zip with one top folder), or
  `null`. Game detection is relative to it; `files[].path` keeps the full path.
- `games[]`: `{ page, title (≤ 80 chars), viewport, canvas, engines[] }`. Rule: `index.html`/`index.htm` at the root → one
  game; else exactly one HTML file → that one; else one game per top-level folder that holds an `index.html`; else none.
- `files[]`: `{ path, group, size, sha256 }`; `totals`: `{ files, bytes, expandedBytes, byGroup }`.
- `missing[]`: `{ path, from }`: a reference of a page, style or script that matches no kept file.
- `external[]`: `{ url (≤ 200 chars), host, kind, library, from }`.
- `saves`: any `localStorage` / `indexedDB`.
- `leftOut[]`: `{ path, reason, sentence, system }` (`sentence` filled from `GAME_REFUSALS`; `system` true for `system`).
- `notices[]`: the **Needs a look** list, built from the above, each `{ code, sentence }`:
  `missing` ("{path}" is used by {from} but was not in your files.), `external_library` (Loads {library} from the
  internet; we will put it inside the app so it works offline.), `external_file` (Loads {kind} from {host} on the
  internet; an app for children should not.), `external_link` (Has a link to a website ({host}); children's apps may not
  link out without a grown-up check.), `no_page` (We did not find a web page (an .html file) in your files.),
  `no_start_page` (We found several web pages but none called index.html, so we do not know which one starts the game.).
  One notice per missing path and per external URL, each naming it (AC 4).

References (`refs.ts`, simple linear regexes only, no nested quantifiers, input already capped at 20 MB):

- HTML: `src`, `href`, `poster`, `data` attributes of `script`, `link`, `img`, `audio`, `video`, `source`, `a`, `object`;
  `url(…)` in `<style>` and `style=""`; `<title>`; `<meta name="viewport"`; `<canvas`.
- CSS: `url(…)`, `@import`.
- JS: `import … from '…'`, `fetch('…')`, and quoted string literals that look like a relative asset path
  (`^[\w\-./ ]+\.(png|jpe?g|gif|webp|svg|avif|mp3|m4a|aac|ogg|oga|wav|opus|woff2?|ttf|otf|mp4|webm|json|css|js)$`).
  A JS literal counts as missing only if it resolves neither against the script's folder nor against the game's root
  (scripts run relative to the page).
- Ignore `data:`, `blob:`, `#…`, `mailto:`, `tel:`, `javascript:`; strip `?…`/`#…`; `decodeURIComponent` (ignore on error);
  resolve `./` and `../` by string work on segments; a reference that climbs above the root is missing.
- `http://`, `https://` and `//host` → `external`. `library` from the file name (`phaser`, `pixi`, `p5`, `three`, `howler`,
  `jquery`, `gsap`, `tone`, `react`, `vue`, else the file name); `fonts.googleapis.com`/`fonts.gstatic.com` → `font`;
  `<a href>` → `link`.
- Engines (games[].engines): file names `phaser*.js`, `pixi*.js`, `p5*.js`, `three*.js`, `howler*.js`, kept or external.

## 4. Server

### 4.1 Migration `apps/server/migrations/<next free number>_game_uploads.sql`

Operational tables, no events (APP-4 R-3: "Postgres only, no event log"):

```sql
-- Game uploads (web-game files checked before a project, docs/investigations/APP-4 section 3). OPERATIONAL, not a
-- projection: no events. Private to the uploader. Removed 14 days after the last file was added unless a project uses it.
CREATE TABLE IF NOT EXISTS game_uploads (
  id          uuid PRIMARY KEY,
  org_id      uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id  uuid NULL,              -- set by the later "start a project from an upload" step; never set here
  summary     jsonb NOT NULL,
  bytes       bigint NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL,
  updated_at  timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS game_uploads_owner ON game_uploads (org_id, user_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS game_uploads_unused ON game_uploads (updated_at) WHERE project_id IS NULL;

CREATE TABLE IF NOT EXISTS game_upload_parts (
  upload_id  uuid NOT NULL REFERENCES game_uploads(id) ON DELETE CASCADE,
  n          int  NOT NULL,
  path       text NOT NULL,           -- the validated name or relative path, a string only
  size       int  NOT NULL,
  sha256     text NOT NULL,
  scan       jsonb NOT NULL,
  data       bytea NULL,              -- NULL when nothing in the part was kept (a left-out loose file)
  created_at timestamptz NOT NULL,
  PRIMARY KEY (upload_id, n)
);
```

Use `ctx.clock.now()` for the timestamps (the prune test moves the test clock).

### 4.2 Commands `apps/server/src/commands/game-uploads.ts`

- `createGameUpload(ctx, user, org)`: `canCreateProject({ orgRole })` else `forbidden` (same rule and message style as
  `assertManager`: the page is Owner/Admin only). Quietly deletes the same user's unused uploads beyond the newest 4 (at
  most 5 kept per person). Inserts an empty summary.
- `addGameUploadFile(ctx, user, org, uploadId, rawPath, bytes)`: (1) `scanGamePart` **outside** the transaction (CPU,
  no lock held); a part refusal → `unprocessable('game_upload_refused', sentence, { reason })`. (2) `withTx`: `SELECT … FROM
  game_uploads WHERE id=$1 AND user_id=$2 AND org_id=$3 FOR UPDATE` → `notFound('upload not found')` otherwise; load the
  stored scans; `summarizeGameScans([...old, scan])`; a refusal → 422 as above, nothing stored; else insert the part
  (`data` = bytes when the scan kept at least one file, else NULL), update `summary`, `bytes`, `updated_at`.
  Also refuse `upload_too_large` when stored bytes + this part > 100 MB, and `too_many_files` when parts ≥ 2,000.
- `getGameUpload(ctx, user, org, id)` and `deleteGameUpload(...)`: always `WHERE id AND user_id AND org_id`; another
  person, including an Owner or Admin of the same organization, gets **404** (same as not existing: no hint that it
  exists).
- `pruneGameUploads(ctx): Promise<number>`: `DELETE FROM game_uploads WHERE project_id IS NULL AND updated_at < now - 14
  days` (parts go by cascade). Add it to `Scheduler.runMaintenance()` with the same `.catch(log 'game upload retention
  failed')` pattern.
- DTO `GameUploadDtoSchema` (shared): `{ id, createdAt, keptUntil (updated_at + 14 days), parts: { n, path, size }[],
  summary }`. Never bytes, never raw text.

### 4.3 Routes `apps/server/src/routes/game-uploads.ts`, registered in `app.ts` beside `cardAttachmentRoutes`

Plugin-scoped `addContentTypeParser('*', { parseAs: 'buffer', bodyLimit })` exactly as card attachments.
`BODY_LIMIT = GAME_UPLOAD_LIMITS.maxFileBytes + 64 * 1024`. Auth with `requireOrg(ctx, req)`.

| Route | Body | Answer |
|---|---|---|
| `POST /api/uploads` | JSON `{}` (or none) | 201 `GameUploadDto` |
| `POST /api/uploads/:id/files?name=<file name>[&path=<relative path>]` | raw bytes | 200 `GameUploadDto` (new summary); 422 `game_upload_refused` + sentence; 404 |
| `GET /api/uploads/:id` | | 200 `GameUploadDto`; 404 |
| `DELETE /api/uploads/:id` | | 204; 404 |

`path ?? name` is the part's path (the web helper already sends `name=`; a folder file adds `path=`). This is APP-4's
"`POST /api/uploads`, one file per request" made concrete. No route serves the bytes back in this card (nothing needs
it; card 2 adds the runner route of APP-4 4.3). Nothing here calls the runner, the plan draft, a project, a card or a
repository.

## 5. Web

### 5.1 Files

| File | What |
|---|---|
| `apps/web/src/api/queries/game-uploads.ts` | `createGameUpload()` (`post('/uploads', {})`), `sendGameFile(id, file, relPath?)` via the existing `upload()` helper (`/uploads/${id}/files` + `?path=` when the file came from a folder), `useGameUpload(id)` (`get`, queryKey `['game-upload', id]`), `useDeleteGameUpload()`. |
| `apps/web/src/pages/new-project/game-files.ts` | collect files with their relative paths: from `<input>` (`webkitRelativePath` or name) and from a drop (`DataTransferItem.webkitGetAsEntry()`, walk folders, call `readEntries` until it returns nothing, path = `entry.fullPath` without the leading `/`); pre-check `> 20 MB` with the shared `file_too_large` sentence. |
| `apps/web/src/pages/new-project/GameDrop.tsx` | S2. |
| `apps/web/src/pages/new-project/GameSummary.tsx` | S3. |
| `apps/web/src/pages/new-project/game-words.ts` | every word of S1-S3 (pattern of `bring-in-words.ts`). |
| `apps/web/src/pages/new-project/NewProject.tsx` | the tile and the state. |

No change to `router.tsx`: S2/S3 are in-place states of `/new`, as Bring in and Start from a stack are. The upload id is
kept in the address (`/new?upload=<id>`, `useSearchParams`) so a reload or a phone switching apps comes back to S3.

### 5.2 S1: the tile (`Describe` in `NewProject.tsx`)

A first tile in `plan-tiles`, `data-testid="plan-tile-web-game"`, upload icon (`lucide-react` `Upload`), label **"I already
have it as a web page"**, line *"A game or page you made, as one HTML file, a folder or a zip."*, `col-span-2 sm:col-span-1`
(full width on a phone). `PlanFlow` gets `const [gameUpload, setGameUpload] = useState(false)` and reads `?upload=`; when
either is set the body is `<GameDrop>` / `<GameSummary>` (before the draft states, like `bringing`).

### 5.3 S2: `GameDrop` (`data-testid="game-drop"`)

- Heading **"Drop your game here"**, line *"One HTML file, a folder, or a zip. Pictures, sounds, scripts and styles are all
  fine. Up to 20 MB per file."* (see deviation D1).
- A dashed drop box (`game-drop-zone`) as in `AttachmentsPanel`.
- **Choose files**: `<input type="file" multiple accept={GAME_UPLOAD_ACCEPT}>` (`game-file-input`), a visible `Button`
  opens it. Works on iPhone (Files) and Android for an `.html` and a `.zip`.
- **Choose a folder**: a second `<input type="file" webkitdirectory multiple>` (`game-folder-input`); its button is
  `hidden sm:inline-flex` (a phone browser cannot pick folders). Under the box, `sm:hidden`: *"On iPhone: in Files, press
  and hold the folder, tap Compress, then pick the zip."*
- Sending: create the upload on the first file, then send files **one by one** (as `uploadAll`). One row per file
  (`game-file-row`, `data-state` `waiting|sending|done|refused`), the refusal sentence in the row. A failed file never
  stops the others. Then *"Looking at your files…"* (`Spinner`) and `setSearchParams({ upload: id })`.
- If no file was kept at all, stay on S2 with the sentences and a **Try again** button (delete the empty upload).
- **Back** (`game-back`) returns to the tiles.

### 5.4 S3: `GameSummary` (`data-testid="game-summary"`)

- Top card: the game name (`games[0].title` or the page name), *"from {page}"*. With 2+ games: *"We found {n} games"* and the
  list (the Start 2 projects choice is card 2). No preview (card 2). Name not editable yet (it matters only when a
  project is made, card 2).
- **Found** (`game-found`): *"{n} pictures · {n} sounds · {n} scripts · {n} style sheets · {size}"* (skip zero groups, use
  `formatBytes`), and *"Remembers progress on the device"* when `saves`.
- **Needs a look** (`game-needs-look`, warning tone, only when `notices` is not empty): one `<li>` per notice sentence.
- **Left out** (`game-left-out`, neutral, folded in a `<details>`): *"{sentence}"* per entry; system files grouped as
  *"{n} system files your computer adds"* with the names inside.
- **What comes next** (`game-next`): *"Nothing has been created yet. Next, Guildwise will turn these files into a project
  and an app for iPhone, iPad and Android. That step is coming soon. Your files are kept privately for 14 days; only you
  can see them."*
- Buttons: **Add more files** (back to S2 with the same upload id: files go into the same upload), **Start over**
  (`DELETE`, clears `?upload=`), **Save and close** (existing link).
- At 390 px everything stacks in one column; no horizontal scroll (long file names `break-all`).

## 6. Card attachments picker (R7)

In `packages/shared/src/attachments/index.ts`:

```ts
/** The file picker's `accept` for card attachments: exactly ATTACHMENT_KINDS, as extensions and (for pictures and
 *  binary kinds) their MIME types. One list for the server check and every picker, so they cannot drift apart. */
export const ATTACHMENT_ACCEPT = [
  ...Object.keys(ATTACHMENT_KINDS).map((e) => `.${e}`),
  ...new Set(Object.values(ATTACHMENT_KINDS).filter((k) => !k.text || k.image).map((k) => k.contentType)),
].join(',');
```

(Text kinds are all served as `text/plain`, html included, so only their extensions go in; no `/*` wildcards.) Use it in
`AttachmentsPanel.tsx` L64, `NewCardFiles.tsx` L30 (same server route, same bug) and `Documents.tsx` L67 (replace the local
`ACCEPT`; documents use the same `checkAttachment`). Phones still offer the camera: `image/jpeg` and `image/png` are in the
list. `mobile.test.tsx` L259 then checks `toContain('image/jpeg')` instead of `image/*` (a unit test the builder updates).
Card attachments themselves are not widened.

## 7. Tests (builder: unit and web tests; tester: the new e2e spec)

Fixture helpers, reusable by server tests and by the tester:

- `packages/shared/test/helpers/zip.ts`: `makeZip(entries, tweak?)` writes zip bytes by hand (local headers, central
  directory, end record; CRC-32 from a small table; deflate with `node:zlib` `deflateRawSync`). Per-entry options: raw name
  bytes, UTF-8 flag, `externalAttrs`, encryption flag, method, a lying size, and a `sharedData` option that builds
  overlapping entries. No binary zips committed.
- `packages/shared/test/helpers/game-fixtures.ts`: `EXAMPLE_GAME` (index.html with `<title>Farm Memory</title>`, viewport,
  canvas, `game.js`, `style.css`, 3 png, 2 mp3, 1 ogg, `localStorage` in game.js), `BROKEN_GAME` (same, with
  `images/cow.png` referenced but absent and `<script src="https://cdn.jsdelivr.net/npm/phaser@3/dist/phaser.min.js">`),
  `EXAMPLE_HTML` (one self-contained page), and `THREATS`: one small fixture per code of 3.3 with the expected code.

| Test file | Covers |
|---|---|
| `packages/shared/test/game-upload-reader.test.ts` | Every `THREATS` fixture → its code and its sentence (`it.each`). All sentences distinct. The same `EXAMPLE_GAME` as one HTML + files (folder parts with `FarmMemory/` paths), as a zip, and a single `EXAMPLE_HTML` through `readGameUpload` → accepted. `entry_too_large` / `expanded_too_large` with injected small limits; `too_many_files` (2,001 stored entries), ratio bomb (2 MB of zeros) and path limits with the real limits. **Nothing on disk:** the reader modules import no `fs`, `node:fs`, `path`, `node:path`, `child_process` (read the module files' import lines in the test), and for the traversal and absolute fixtures whose names carry a unique marker (`../../<marker>.txt`, `/tmp/<marker>.txt`) the test asserts `existsSync` is false for the marker resolved against `process.cwd()`, its parents and `os.tmpdir()`. |
| `packages/shared/test/game-upload-summary.test.ts` | `EXAMPLE_GAME` → 1 game "Farm Memory" from `index.html`, 3 pictures, 3 sounds, 1 script, 1 style, `saves`, empty `missing`, `external`, `notices`, `leftOut`. `BROKEN_GAME` → notices name `images/cow.png` (missing) and Phaser (external library). Folder root stripping, two games, `no_start_page`, cross-part duplicate, JS literal resolution. |
| `packages/shared/test/attachments-accept.test.ts` (or in the existing attachments test) | `ATTACHMENT_ACCEPT` has every `ATTACHMENT_KINDS` extension, no `audio/`, `video/`, no `/*`; every MIME in it belongs to a kind. |
| `apps/server/test/game-uploads.test.ts` | Create + send the example game files and the zip → summary. Each part refusal → 422 with its sentence. Another user of the **same org** (an Admin, via `addMember`) and a user of another org → 404 on GET, POST files, DELETE. A Member cannot create (403). `pruneGameUploads` after moving the clock 15 days removes the upload and its parts; a 13-day-old one stays; one with `project_id` set stays. Counts of `projects`, `cards`, `repos`, `bootstrap_jobs`, `project_plan_drafts` rows of the org unchanged after the whole flow, and `max(seq)` of `events` unchanged (no event at all) (AC 7). |
| `apps/web/src/test/game-upload.test.tsx` | The tile on `/new`; picking files sends them one by one (mock fetch); a refused file shows its sentence and the rest goes on; S3 renders Found / Needs a look / Left out / What comes next from a mocked DTO; Needs a look hidden when empty; the folder button has `sm:inline-flex hidden`; no call to `/api/project-plan`. |
| `apps/web/src/test/attachments.test.tsx` | `attachment-input` and `new-card-file-input` `accept` === `ATTACHMENT_ACCEPT`, no `audio/`/`video/`. |
| `apps/web/src/test/mobile.test.tsx` | L259 updated as in 6. |
| **Tester** `e2e/tests/game-upload.spec.ts` (new spec, the tester's normal work; next to `project-plan.spec.ts`) | Desktop and 390x844: tile → Choose files → example zip → S3; the example HTML → S3; a threat zip (e.g. traversal or `.git`) → its sentence. Screenshots of S2 and S3 at both widths attached to the card. Fixtures can be built at test time with `packages/shared/test/helpers/zip.ts` and `game-fixtures.ts`. |

Existing suites to run: shared, server (`card-attachments`, `project-plan*`), web (`attachments`, `new-project-plan`,
`bring-in-existing-code`, `mobile`). No existing e2e spec needs a change.

## 8. Acceptance criteria → design

| AC | Where |
|---|---|
| 1. A fixture per threat/limit of 3.4, own sentence, nothing on disk | 3.3 table, 3.4, 3.5; `THREATS`; reader test "nothing on disk" |
| 2. HTML file, folder and zip through one code path, in memory | `readGameUpload` → `scanGamePart` → `summarizeGameScans` (3.5/3.6); yauzl `fromBuffer` |
| 3. Example game → correct Found, nothing wrong elsewhere | 3.6; summary test; S3 |
| 4. Missing picture and internet library under Needs a look, named | `notices` `missing` and `external_library` (3.6) |
| 5. Only the uploader; same-org refused; unused removed (test) | 4.2 owner-scoped queries, 404; `pruneGameUploads` + scheduler; server test |
| 6. Tile; HTML or zip at 390 px and desktop | 5.2, 5.3 (`accept`, phone help line, folder button hidden on phones); e2e |
| 7. S3 groups + what comes next; nothing created (test) | 5.4; server test row counts; web test no plan call |
| 8. Picker: no audio/video, exactly the server's types, one shared list | 6 `ATTACHMENT_ACCEPT` in shared, used by 3 pickers; tests |
| 9. Playwright S2/S3 at two widths + screenshots | tester, 7 |
| 10. Existing tests pass | 7 last paragraph |

## 9. Deviations from APP-4 (recorded on the card)

- **D1. "Up to 100 MB" in S2 becomes "Up to 20 MB per file".** APP-4 section 12 puts 5 MB parts (needed for a 100 MB zip)
  in card 5 and gives card 1 one file per request at 20 MB. The whole upload may still hold 100 MB across files.
- **D2. Unused-upload removal is built here, not in card 5.** APP-16 R3 and its acceptance criteria ask for it; the rule is
  APP-4 3.3 (14 days). Card 5 keeps only the 5 MB parts.
- **D3. S3 shows no preview, no editable name, no plan and no Start button.** Those are card 2 (preview, plan source
  `upload`, start). S3 says instead what comes next (R6).
- **D4. S2 shows a per-file state, not a byte progress bar.** `fetch` has no upload progress; with 20 MB per file the state
  is enough. A real bar comes with the 5 MB parts (card 5).
- **D5. Part-level vs file-level refusal** is fixed per code in 3.3 (APP-4 says "the entry or the upload").
- **D6. Also fixed: `NewCardFiles.tsx`** had the same audio/video picker as `AttachmentsPanel.tsx`; both use the shared list.

## 10. Risks

| Risk | Mitigation |
|---|---|
| A crafted zip passes | Two passes: every name, type, count and overlap is checked before any data is read; bytes counted while read; part refused on any yauzl error. Fixture per threat. The runner re-runs the same reader in card 2. |
| Server memory (20 MB body + streamed entries) | Only text files are held whole (≤ 20 MB each, released after the scan); binary entries keep 4 KB. The scan runs outside the DB transaction. |
| ReDoS in the reference patterns | Linear patterns only (no nested quantifiers); a test with a 5 MB page of `<<<<` must finish quickly. |
| yauzl API differences between versions | Pin `^3.4`; the reader wraps yauzl callbacks in one small promise helper so a change stays in one place. |
| Children's material kept | Owner-only, no events, no serving route, 14-day removal, cascade on user/org deletion. |
| iPhone picker greys out files | `accept` holds both extensions and MIME types (`text/html`, `application/zip`); checked in the e2e at 390 px (WebKit not needed: this is a browser-native dialog; the tester checks the input's `accept`). |
