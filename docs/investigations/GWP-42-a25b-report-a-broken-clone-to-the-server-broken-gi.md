# A25b. Report a broken clone to the server instead of silently dropping it

## Question

When git cannot run in a clone under the repoRoots (the incident: an empty, read-only `.git/commondir` left by the
sandbox), the runner's repo scan leaves the clone out of what it reports. The server then removes the workstation's
`workstation_repos` row, and every card shows the generic "Waiting: no workstation with an eligible builder holds repo
GuildwiseHQ", with nothing pointing at the real cause.

The fix: the runner reports the clone as broken, with git's error. The server stores that state, names it in the card's
workability reason, and raises a Desk item that resolves itself once the clone is healthy again. All of this must stay
backward compatible in both directions. This card only **detects and reports**. Cleaning the leftovers belongs to
GWP-41 (A25a).

## Findings

### Runner: where the clone gets lost

`apps/runner/src/git/repo-scan.ts`

- `isRepo` only checks that `.git` is a directory. The broken clone **is** found by `walk`.
- `scanAllRepos` runs `git remote get-url origin`. With an empty `commondir`, every git command exits 128:

  ```
  $ : > .git/commondir; chmod 444 .git/commondir
  $ git remote get-url origin      -> fatal: failed to read /abs/path/.git/commondir: No such file or directory (exit 128)
  $ git rev-parse --git-dir        -> same, exit 128
  $ git -C / config -f /abs/path/.git/config --get remote.origin.url  -> https://...  (exit 0)
  ```

  (I reproduced this in a scratch dir.) As a result `remoteUrl` is `null`, so `withRemote` drops the clone. The server
  never hears of it.
- A healthy clone without an origin gets exit **2** ("error: No such remote 'origin'"), not 128.
- `.git/config` stays readable in the incident: the placeholder was `config.lock`, not `config`. So the clone's
  origin can still be read **without running git in the clone**, by reading `.git/config` as a file.

Callers of the scan:

| Caller | Uses | Notes |
|---|---|---|
| `Runner.scan` (`runner.ts` ~2869) | `scanAllRepos` → `this.repos = withRemote(all)`, `this.catalog = all…` | `this.repos` feeds `findRepo` (local operations) and the `repos` array of `hello` / `repos.report` (3 send sites: ~1867, ~2367, ~2475). |
| `read-repos.ts` `resolveOrgFolderRepos` | `scanAllRepos` | Already includes broken clones (no `withRemote`). Read-only folders need no git. No change. |
| `cli.ts` `doctor` (~746) | `scanRepos` | Prints only a count. |
| `cli.ts` `reposList` (~991) | `scanRepos` | Prints path, remote, branch. |
| tests (`repo-clone`, `empty-repo`, `ssh`, `worktrees`, `reference-repos`) | `scanRepos` / `scanAllRepos` / `withRemote` | Must keep working unchanged. |

The rescan runs every 10 minutes (`runner.ts` ~1843), after a clone, and on `repos.rescan`. The hello at start-up
carries a fresh scan.

`git()` in `git.ts` returns a synthetic exit 128 with `stderr` starting `refusing to run git:` for its own policy
refusals: a `.git` pointer problem, or a clone inside a folder opened for DevOps to write. These refusals are not a
broken clone. They are temporary policy states, and today they are dropped silently. They must keep today's behaviour,
or they would raise false Desk items.

### Protocol (`packages/shared/src/protocol/runner.ts`)

- `RepoReportSchema` (line ~278) is used in `hello.repos` and `repos.report.repos`. `remoteUrl` is a required string.
- `msg()` builds plain `z.object`s (zod's default strips unknown keys). So an old server silently ignores a new
  top-level field. A new server must accept a missing field with `.optional()`, and must survive a bad one with
  `.catch(undefined)`: if `hello` fails to parse, the runner never connects. `setupOffers` already uses that pattern.
- **Trap:** if broken clones were sent **inside `repos`** (for example with a `broken` flag on `RepoReport`), an old
  server would strip the flag and count the broken clone as a holder. That breaks "a broken clone must never be
  treated as eligible". Broken clones must therefore travel in a **separate** optional array.
- `RepoSyncReason` is not the right carrier. Repo sync only runs for rows in `workstation_repos` (`seedRepoSync`), and
  a broken clone is never there. No new reason value is needed.

### Server

- `handlers.ts` `matchRepos(conn)` (~1564) deletes and re-inserts the workstation's `workstation_repos` rows from
  `conn.lastRepos` (set in `hello` ~1145 and `repos.report` ~288; `gateway.ts` ~351 initialises it, ~470/~486
  re-match on membership and repo events). It matches by `normalizeRemoteUrl` against `project_repos` the user is an
  active member of.
- `workstation_repos` is read by about 30 server modules (the dispatcher's `repo` clause, release, PR posting, hygiene,
  brief, graph...). Each of them treats a row as "this workstation holds a usable clone".
- `queries/workability.ts` `placementReason` returns `no workstation with an eligible <role> holds repo <name>.` when
  `repo_ok` fails for every free agent (from the dispatcher clause in `dispatcher/candidates.ts` ~115).
- Desk patterns:
  - `commands/workstation-setup.ts` `syncEmptyRepoNotices` / `resolveDeskItem`: project-scoped, one item per repo.
    Hand-written open/resolve.
  - `commands/workstation-notices.ts` `reconcile(ctx, tx, ws, subkind, keyPrefix, wanted)`: the generic
    "a workstation raises a notice about itself" helper. It addresses the workstation owner, keeps one open item per
    (key, org), raises what is wanted and not open, resolves open items no longer wanted ("Fixed: this no longer needs
    attention."), replaces an item whose text changed (no second mail), and returns the mails to send once. It is used
    by the Claude-login and usage notices from `hello`. This is exactly the life cycle this card needs.
- `apps/web/src/pages/Desk.tsx` renders any alert's title and body generically. A new subkind needs no web change.
- `projections/rebuild.ts` lists operational (non-event) tables to keep across a rebuild. `projections/projects.ts`
  ~190 deletes `workstation_repos` rows when a project is removed.

### Placeholder timing (why the Desk item is debounced)

Each sandboxed command creates the placeholder files while it runs. A25a removes the cause, but until it ships (and as
a safety net afterwards) a scan can hit a clone **while** a command is running and see it broken for a few minutes.
Eligibility in that window is already lost today, because the clone is dropped, so nothing gets worse there. A Desk
item and mail for every such hit would be noise, though. The design below raises the Desk item only after the clone has
stayed broken for a few minutes. The workability reason shows the real cause at once.

## Options compared

### A. Where the broken state travels on the wire

| Option | Old server + new runner | New server + old runner | Verdict |
|---|---|---|---|
| A1. `broken?: string` on `RepoReport` inside `repos` | Old server strips the flag and **counts the clone as a holder** (unsafe) | fine | Rejected |
| A2. New `RepoSyncReason` value | Wrong channel (sync is per project repo and only for held clones) | — | Rejected |
| **A3. New optional top-level `brokenRepos` array on `hello` and `repos.report`** | Stripped: same as today (clone dropped) | Absent: no broken info, same as today | **Chosen** |

### B. Where the server stores it

| Option | Risk | Verdict |
|---|---|---|
| B1. `broken` column on `workstation_repos` | Every one of about 30 readers must add `AND NOT broken`. Missing one makes a broken clone eligible somewhere (release, PR posting, hygiene...) | Rejected |
| **B2. New operational table `workstation_broken_repos`** | Broken clones never enter `workstation_repos`, so every existing reader keeps treating them as absent. Only workability and the Desk sync read the new table | **Chosen** |

### C. Desk item pattern

| Option | Verdict |
|---|---|
| C1. Project-scoped item like `syncEmptyRepoNotices` | One item per project repo (the same clone in two projects gives two items). Open/resolve is hand-written |
| **C2. `reconcile()` from `workstation-notices.ts`** | One item per clone and org, addressed to the workstation owner, auto-resolve, change-replace, mail once. Already proven by the Claude notices. **Chosen** |

### D. Getting the remote of a broken clone

| Option | Verdict |
|---|---|
| D1. None (`remoteUrl: null`) | The server cannot tell which project repo is affected, so neither the reason nor the Desk item can name it. Rejected |
| D2. `git -C / config -f <clone>/.git/config --get remote.origin.url` | Works (verified), but git outside the `git()` wrapper's guards |
| **D3. Read `.git/config` as text with a tiny parser (no git process)** | No git and no guard questions. Chosen. Only the `[remote "origin"]` `url` key is needed |

## Recommendation and design

### 1. Shared protocol (`packages/shared/src/protocol/runner.ts`)

```ts
/** Max length of a broken clone's git error on the wire (the runner trims to this; longer is cut, never refused). */
export const BROKEN_REPO_ERROR_MAX = 300;

/**
 * A clone under the repoRoots where git fails (for example an empty `.git/commondir`): never a holder of the repository.
 * `remoteUrlNormalized` is read from `.git/config` without git (null: unreadable or no origin). `error` is git's first
 * line, trimmed, with the clone's own path removed and credentials redacted.
 */
export const BrokenRepoReportSchema = z.object({
  remoteUrlNormalized: z.string().max(500).nullable(),
  localPath: z.string().max(1000),
  error: z.string().max(BROKEN_REPO_ERROR_MAX),
});
export type BrokenRepoReport = z.infer<typeof BrokenRepoReportSchema>;
```

Add the same field to **both** `HelloSchema` and `ReposReportSchema`:

```ts
/** Clones where git fails (A25b). Absent from older runners; never part of `repos`. A malformed list is dropped, not fatal. */
brokenRepos: z.array(BrokenRepoReportSchema).max(200).optional().catch(undefined),
```

- `repos` (`RepoReportSchema`) is **unchanged**, so healthy clones are reported exactly as before.
- The runner sends the **normalized** remote (`normalizeRemoteUrl`), so no userinfo or token ever leaves the machine
  for a broken clone.
- Add `DESK_SUBKIND.brokenClone = 'broken_clone'` in `packages/shared/src/testing/index.ts`, with a doc comment like
  the others.

### 2. Runner scan (`apps/runner/src/git/repo-scan.ts`)

```ts
export interface ScannedRepo {
  // ...unchanged fields...
  /** git fails in this clone: its first error line (short, path-relative, redacted). null: healthy. */
  broken: string | null;
}
```

In `scanAllRepos`, per clone:

1. Run `git remote get-url origin`, as today.
2. **Exit 0** → healthy, exactly as today (no extra git call for healthy clones with an origin). Set `broken: null`.
3. **Non-zero** → probe with `git rev-parse --git-dir`:
   - probe exit 0 → a healthy clone without origin (today's behaviour, `broken: null`);
   - probe fails and stderr starts with `refusing to run git:` (the wrapper's own policy refusal) → today's behaviour
     (`broken: null`, `remoteUrl: null`), so it is still left out of `repos` and is not reported as broken;
   - otherwise → **broken**: `broken = brokenCloneError(stderr || stdout, localPath, exitCode)`,
     `remoteUrl = originFromConfigFile(join(localPath, '.git', 'config'))`, `headBranch: null`, `identity: null`.
     Skip `currentBranch` and `repoLevelIdentity`: they would fail too, and skipping them keeps the scan fast.

Helpers (same file, or `git/broken-clone.ts`):

```ts
/** git's first error line for a report: the clone's own path and home shortened, `fatal:`/`error:` dropped, secrets redacted. */
export function brokenCloneError(raw: string, localPath: string, exitCode: number, home = homedir()): string {
  const first = raw.split('\n').map((l) => l.trim()).find(Boolean) ?? `git exited with code ${exitCode}`;
  const rel = first
    .split(`${localPath}/`).join('')          // "/abs/clone/.git/commondir" -> ".git/commondir"
    .split(home).join('~')
    .replace(/^(fatal|error):\s*/i, '');
  return redactGitError(rel).slice(0, BROKEN_REPO_ERROR_MAX); // url userinfo + redactSecrets (submodule-fill.ts)
}

/** `[remote "origin"] url` from a git config file, read as text (no git process); null when unreadable or absent. */
export function originFromConfigFile(path: string): string | null { /* small line parser:
   track the current section; section header `[remote "origin"]` (case-insensitive section name, exact subsection);
   key `url` (case-insensitive) `=` value, trimmed, surrounding quotes removed; first match wins; any read error -> null */ }
```

With the incident's file this yields exactly `failed to read .git/commondir: No such file or directory`, which matches
the acceptance text.

- Reuse `redactGitError` from `git/submodule-fill.ts`. Move it to a shared runner module (for example `git/git-error.ts`)
  if importing from `submodule-fill.ts` feels wrong. Do not write a second redactor.
- `withRemote(all)` additionally skips `r.broken` entries, so `repos` and `this.repos` never contain a broken clone.
  (In practice a broken clone has no git-read remote anyway, but it now has a config-read one, so the filter is
  required.)
- New `brokenRepos(all: ScannedRepo[]): BrokenRepoReport[]` maps broken entries to
  `{ remoteUrlNormalized: remoteUrl ? normalizeRemoteUrl(remoteUrl) : null, localPath, error: broken }`.
- `scanRepos(roots)` keeps its signature and result (healthy repos with remote), so existing tests and callers are
  unchanged.
- The catalog (`this.catalog`, reference repos picker) still lists broken clones as today. They now carry the
  config-read remote instead of `null`. That is acceptable (a better picker name), and `read-repos.ts` needs no change.

### 3. Runner callers

- `runner.ts`:
  - add a `private brokenRepos: BrokenRepoReport[] = []` field;
  - in `scan()`, after the grant-folder filter, set `this.brokenRepos = brokenRepos(all)` next to
    `this.repos = withRemote(all)`. Log each broken clone once per change at warn level: `the clone <path> is broken:
    <error>`. Do not log on every rescan when nothing changed;
  - add a small helper `reposPayload()` returning `{ repos: this.reposWithReviewerToken(), repoCatalog:
    this.repoCatalog(), brokenRepos: this.brokenRepos }` and use it at the three send sites (`repos.report` ~1867 and
    ~2475, `hello` ~2367).
- `cli.ts`:
  - `doctor`: replace `scanRepos` with `scanAllRepos`. The `repos` line counts `withRemote(all)` as today. Then add one
    line per broken clone: `line(false, 'repo', `${localPath} is broken: ${broken} (remove the empty placeholder files
    in its .git, or re-clone it)`)`. `false` makes `doctor` exit 1, which is right: work cannot use that clone.
  - `reposList`: same scan, print healthy repos as today. Then print each broken one as
    `${localPath}\tBROKEN\t${broken}`. Keep "No repositories found" only when there are neither.

### 4. Server storage

Migration `apps/server/migrations/3028_workstation_broken_repos.sql` (next free number at build time):

```sql
-- Clones where git fails on a workstation (A25b), as reported in hello / repos.report `brokenRepos` (operational,
-- replaced on each report). Never a holder: these clones are not in workstation_repos. `broken_since` survives
-- re-reports, so a clone that only flickered (a sandboxed command was running) raises no Desk item.
CREATE TABLE IF NOT EXISTS workstation_broken_repos (
  workstation_id  uuid NOT NULL REFERENCES workstations(id),
  project_repo_id uuid NOT NULL REFERENCES project_repos(id),
  local_path      text NOT NULL,
  error           text NOT NULL,
  broken_since    timestamptz NOT NULL,
  reported_at     timestamptz NOT NULL,
  PRIMARY KEY (workstation_id, project_repo_id, local_path)
);
```

- `projections/rebuild.ts`: add `{ table: 'workstation_broken_repos', restoreWhere: 'workstation_id IN (SELECT id FROM
  workstations) AND project_repo_id IN (SELECT id FROM project_repos)' }` next to `workstation_repos`.
- `projections/projects.ts` ~190: also delete this table's rows of the removed project's repos.
- `runner-gateway/registry.ts`: add `lastBrokenRepos: BrokenRepoReport[]` to `RunnerConn`, initialised to `[]` in
  `gateway.ts` ~351. In `hello` and `repos.report`, set `conn.lastBrokenRepos = msg.brokenRepos ?? []`.
  - An older runner sends nothing, which counts as "nothing broken": its rows are cleared and any open notice resolves.
    That only happens after a downgrade, and the generic reason still shows.

`handlers.ts` `matchRepos`, inside the same `withAppendTx`, after the `workstation_repos` loop:

```ts
const brokenMatched: Array<{ repoId: string; repoName: string; projectId: string; projectName: string; orgId: string;
                             localPath: string; error: string; brokenSince: Date }> = [];
for (const b of conn.lastBrokenRepos) {
  if (!b.remoteUrlNormalized) continue;              // cannot be tied to a project repo: doctor/repos list still show it
  const matches = /* same membership query as for repos, also selecting pr.name, p.id, p.name, p.org_id */;
  for (const m of matches) /* upsert */
    `INSERT INTO workstation_broken_repos (workstation_id, project_repo_id, local_path, error, broken_since, reported_at)
     VALUES ($1,$2,$3,$4,$5,$5)
     ON CONFLICT (workstation_id, project_repo_id, local_path) DO UPDATE
       SET error=EXCLUDED.error, reported_at=EXCLUDED.reported_at
     RETURNING broken_since`;
}
// then delete this workstation's rows that were not reported now
`DELETE FROM workstation_broken_repos WHERE workstation_id=$1 AND reported_at <> $2`
```

Run `normalizeRemoteUrl(b.remoteUrlNormalized)` again on the server: never trust the runner's normalization. After the
transaction, call `syncBrokenCloneNotices(ctx, conn, brokenMatched, now)` with `.catch(log.warn)`, like the other
notice syncs. A notice failure must never fail the repo match.

### 5. Desk item (`commands/workstation-notices.ts`, new `syncBrokenCloneNotices`)

- Use `reconcile(ctx, tx, ws, DESK_SUBKIND.brokenClone, `broken_clone:${ws.id}:`, wanted)` inside `withAppendTx`, then
  `sendMails`.
- Group `brokenMatched` by `localPath`, so one notice covers one clone. Key: `broken_clone:${ws.id}:${sha256(localPath)
  .slice(0, 16)}`.
- A clone is **wanted** only when `now - brokenSince >= BROKEN_CLONE_NOTICE_AFTER_MS` (5 minutes, exported for tests).
  This is the debounce described above. A clone no longer reported broken drops out of `wanted`, so `reconcile`
  resolves its item ("Fixed: this no longer needs attention.").
- `orgIds`: the distinct `orgId` of the matched projects. This is not `agentOrgs`: the notice concerns projects, and an
  org with a project but no agent on this workstation still wants it.
- `affectedCardIds`: the open (queued, unclaimed) cards whose `repo_id` is one of the clone's matched repos, capped at
  50. This is optional. If it complicates `reconcile`'s change-replace logic (the body must stay stable), leave it out.
- `data`: `{ localPath, error, repoIds }` (`reconcile` adds `key` and `workstationId`).
- `mail`: yes, once, because a broken clone can stop a whole project. Subject = title.
- Text (keep it stable between reports, so `reconcile` does not replace the item every scan; the error only changes
  when git's message changes):

```
title: `The clone of ${repoNames} on ${wsName} is broken`
body:  `Git cannot read the clone at ${localPath} on ${wsName}: ${error}.

Cards of ${projectNames} that need ${repoNames} cannot start on ${wsName} until the clone works again.

How to fix it on ${wsName}: if the .git folder holds empty files left by an interrupted command (for example
commondir, MERGE_HEAD, config.lock, or files named *.claude-sandbox-quarantine-*), move the empty ones aside.
\`find ${localPath}/.git -maxdepth 1 -type f -empty\` lists them. Never delete a file that is not empty. If git
still fails, clone the repository again. This notice closes by itself once the runner finds the clone healthy again
(it re-checks every 10 minutes, and at every start).`
```

Use the existing `nameList` style for names. `DeskItemCreated.body` has no length limit (`events/desk.ts`), but the
error is already capped at 300 characters.

### 6. Workability (`queries/workability.ts` `placementReason`)

In the `allFail('repo_ok')` branch, before the generic text:

```ts
const broken = await rows(ctx.pool,
  `SELECT w.name, b.error FROM workstation_broken_repos b JOIN workstations w ON w.id = b.workstation_id
    WHERE b.project_repo_id = $1 AND b.workstation_id = ANY($2::uuid[])
    ORDER BY b.reported_at DESC`,
  [c.repo_id, free.map((a) => a.workstation_id)]);
if (broken[0]) {
  const more = new Set(broken.map((b) => b.name)).size - 1;
  return `the clone of ${repo?.name ?? 'the repository'} on ${broken[0].name} is broken: ${broken[0].error}${
    more > 0 ? ` (and on ${more} more workstation${more === 1 ? '' : 's'})` : ''}.`;
}
```

- The result reads `Waiting: the clone of GuildwiseHQ on <ws> is broken: failed to read .git/commondir: No such file or
  directory.`
- Only the workstations of the free (eligible) agents count, so a broken clone on an unrelated machine never changes
  a card's reason.
- If any eligible workstation holds a healthy clone, `repo_ok` passes there, so this branch is never reached and the
  card stays workable. That covers the second half of acceptance criterion 2 without extra code.
- Eligibility itself (`dispatcher/candidates.ts`) is **not touched**: a broken clone is never in `workstation_repos`.

### 7. Web

No change required: the Desk renders the alert generically. `RepoSync.tsx` is not involved (broken clones are not
synced). Optional, not in scope: show `data.error` in a code block.

## Acceptance criteria → design

| Criterion | Where |
|---|---|
| Empty read-only `.git/commondir` → reported as broken with `failed to read .git/commondir` | §2 probe + `brokenCloneError` (path made relative) + `brokenRepos`; §3 send sites |
| Workability names the broken clone when it is the only holder; stays workable with another healthy eligible clone | §6 (`placementReason` reached only when no eligible workstation holds a healthy clone) |
| Desk item with workstation, path, error, fix; resolves when healthy | §5 `reconcile` (title/body/data; resolution when no longer wanted) |
| `aom doctor` and repos list show the broken repo and error | §3 `cli.ts` |
| Old runner ↔ new server, new runner ↔ old server | §1: separate optional `brokenRepos`, `repos` unchanged, `.optional().catch(undefined)`; §4 `?? []` |
| Tests | below |

## Tests (for the builder)

Runner (`apps/runner/test/repo-scan-broken.test.ts`, new; or extend `reference-repos.test.ts`):

- Temp clone with origin `https://user:secret@example.com/acme/demo.git`. Empty `.git/commondir`, `chmod 0o444`.
  `scanAllRepos` gives an entry with `broken` containing `failed to read .git/commondir` and **not** the absolute path.
  `withRemote` excludes it. `brokenRepos` gives `remoteUrlNormalized: 'example.com/acme/demo'` with no `secret`
  anywhere in the entry. `scanRepos` excludes it.
- A healthy clone with origin and a healthy clone without origin next to it: same `ScannedRepo` values as before
  (`broken: null`).
- A wrapper refusal (clone inside a DevOps-written folder, if a helper exists in the tests; otherwise unit-test the
  classification function) is not reported as broken.
- `brokenCloneError`: `fatal:` stripped, home becomes `~`, `https://u:p@h/x` redacted, multi-line keeps the first line,
  cut to 300.
- `originFromConfigFile`: quoted value, other remotes ignored, missing file → null.
- Existing `repo-clone`, `empty-repo`, `ssh`, `worktrees`, `reference-repos` tests pass unchanged.

Shared (`packages/shared/test/protocol.test.ts`):

- `hello` and `repos.report` parse with and without `brokenRepos`.
- A malformed `brokenRepos` (for example a number for `error`) leaves the message **valid** with
  `brokenRepos === undefined`.
- A plain old hello fixture (no field) still parses.

Server:

- `workability.test.ts`: delete the workstation's `workstation_repos` row and insert a `workstation_broken_repos` row →
  reason `Waiting: the clone of <repo> on <ws> is broken: failed to read .git/commondir…`. With a second workstation
  holding a healthy clone with an eligible builder → ok. With the broken row on a workstation without an eligible agent
  → the generic reason.
- New `broken-clone.test.ts` (world + fake runner):
  - a `repos.report` with `brokenRepos` matching a project repo stores the row and **no** `workstation_repos` row;
  - no Desk item yet; advance the clock ≥ 5 min and report again → one `broken_clone` item (title, path, error and fix
    in the body; addressed to the owner, in the project's org);
  - a third report → still one item;
  - a report without the broken entry → item resolved, row gone;
  - a `hello` / `repos.report` **without** the `brokenRepos` key (old runner) is accepted and matches repos as before.
- If the fake runner helper builds hellos from a fixed object, add the field there only for the new tests.

Do not run the e2e suites. No UI is changed.

## Risks and notes

- **Merge hazard with GWP-41 (A25a):** A25a owns `adapters/sandbox-placeholders.ts`, `box/bwrap.ts` and the cleanup.
  This card must not touch those. If A25a also edits `repo-scan.ts` (unlikely), resolve keeping both. Worth adding in
  A25a: call `rescan()` after its start-up and shift-end cleanup removed something, so the Desk item resolves at once
  instead of within 10 minutes. Note it for whoever builds A25a; it is not part of this card.
- **No auto-repair from the server:** the server only stores, reasons and notifies. The fix text tells a person what to
  do and never deletes non-empty files.
- **Secrets:** the runner sends only the normalized remote and a redacted, path-relative first line. The server stores
  that and nothing more.
- **Healthy repos:** no extra git call when `remote get-url origin` succeeds. `repos` is byte-for-byte the same.
- **Transient flicker:** the workability reason can flip during a long sandboxed command until A25a lands. Eligibility
  already flips today, so this is not a regression, and the Desk item is debounced.
- **Branch:** the planner's open point about `development` vs `main` is settled. The card branch is based on origin's
  `development` (`85e1d859`), as the runner set it up. No action for the builder.
- **UAT:** after emptying a clone's commondir, the reason shows after the next scan (restart the runner to force it).
  The Desk item appears on the first report at least 5 minutes later (a second restart or the 10-minute rescan).
  After restoring, the item resolves on the next report.
