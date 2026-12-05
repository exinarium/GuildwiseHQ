# Release signing: a form for the target's key, a Desk item while a release waits for its signature, and prepare at a tag

## The question

Release signing per deploy target (R30) works end to end through the API, but three parts are missing:

1. The Owner can only set a target's signing key with `PUT /api/deploy-targets/:id/signing`. There is no form.
2. Nothing tells the Owner that a release is waiting for the signature from their Mac.
3. `release.prepare` packages the runner from the release *commit* of whatever repository shipped the release. For
   guildwise-cloud, which holds the core as a submodule at `core/`, the runner source is in the submodule. The checkout
   leaves that folder empty, so packaging fails with "the release has no scripts/package-runner.sh".

Constraints: the secret key never reaches the server, an agent or the browser. The existing API keeps working as it is.

## Findings

### Server (`apps/server/src/release/signing.ts`, `routes/release-signing.ts`)

- `setTargetSigning` (line 91) already checks that the caller is the project Owner (`p.my_role === 'owner'`). The route
  calls `requireStepUp`. Changing the public key voids any `release.prepare` or `release.sign` still in flight.
  `apps/server/test/release-signing.test.ts:548` already proves that a stale session gets `step_up_required`.
- **`waiting_signature` is computed, not stored.** `targetState()` derives it (line 238) from these facts: a
  `release_artefacts` row exists, there is no `release_signatures` row for `(keyId, artefactSha256)`, and no
  `release.sign` command is open or failed. No event marks the moment a release *enters* that state. The real
  transitions are these event appends:
  - `ReleaseArtefactPrepared`, in `applyArtefactPrepared` (inbox transaction). This is the only way into `waiting_signature`.
  - `ReleaseArtefactSigned`, in `appendSigned`, called by the upload route and by `applyReleaseSignResult`. This is the way out.
  - `DeployTargetSigningSet`: a new key, signing removed or not required. The waiting artefact no longer counts.
  - `DeployTargetRemoved`, in `removeDeployTarget`, `commands/deploy-targets.ts:336`.
  - `ReleaseFailed`, `release/ship.ts:519`: the ship becomes `failed`, so `releaseForCommit` no longer sees it as a
    shipped release. Dismissing that alert abandons the release (`dismissReleaseShipIn`). This is the card's "the
    release is dropped".
- A wrong-key upload is refused by `checkSignature`, with 422 `signature_wrong_key` thrown inside the upload
  transaction. Nothing is appended, so a Desk item would stay open for free.
- The deploy target DTOs do **not** carry `signing`: neither `toTargetDto` (`commands/deploy-targets.ts:20`) nor
  `SetupTargetDtoSchema` (`packages/shared/src/setup/deploy-api.ts:34`). Today the web cannot show the current key.

### Desk

- `apps/server/src/delivery/notices.ts` has `raiseDeskNotice` and `closeDeskNotice`: one open item per `subjectKey`.
  Both use `ctx.pool`, outside any transaction, and the "is one open?" check is not under the append lock, so two
  concurrent raises can create two items. For **exactly one**, the check and the append must run in the caller's
  transaction after `pg_advisory_xact_lock(APPEND_LOCK_ID)`. `PgEventStore.append` takes that lock and runs projections
  inline in the same transaction (`eventstore/pg-event-store.ts:60,113`). The lock is re-entrant within a transaction.
- Project-level items (no card) are visible to every active project member (`DESK_VISIBLE`). Only the project Owner can
  answer them (`canAnswerItem`: `if (r.project_id) return isProjectOwner(role)`). That matches "a Desk item for the
  project Owner" without an addressee.
- `queries/desk.ts:189-260` passes `data` through to the browser only for an allow-list of shapes. A new subkind
  needs its own branch to expose link data. The row already has `p.key AS project_key`.
- A non-blocking `alert` sends no push (`push/notifier.ts`, `decision = blocking || question || approval`). The
  delivery notices behave the same way today.
- Overlaps: GWP-48 edits `queries/desk.ts` and `routes/desk.ts`; GWP-63 edits `delivery/notices.ts`. This design adds
  one small branch to `queries/desk.ts` and **does not touch `notices.ts`**.

### Web

- The release sheet (`components/environments/ReleaseSheet.tsx`) opens from local state in `EnvironmentCard`
  (`releasing`). There is no deep link. `ProjectEnvironments.tsx:112` already deep-links one Desk item
  (`?dialog=answer&proposal=`), so a `?release=<env>&commit=<sha>` link fits the existing pattern.
- "The deploy target editor": `EnvironmentDialog` is the environment wizard, not a target editor. The per-target
  actions (Check, Reconnect, Remove, the keys list) are in `PlacesPanel.tsx`, one `<li>` per place. `s.canEdit` there
  is `p.my_role === 'owner'` (`delivery/setup.ts:197`), the same rule `setTargetSigning` applies.
- The API client retries a request automatically after **Confirm it's you**: `api()` in `api/client.ts` catches 403
  `step_up_required`, calls the registered `StepUpDialog` handler and sends the request once more. A `put()` to the
  signing route gets step-up for free.
- `parseMinisignPublicKey` is in `@aom/shared` and is browser-safe (`atob`). `publicKeyLine`, which takes the
  `RW…` line out of a pasted `.pub` file, is server-only (`release/minisign.ts:23`).

### "Auto-sign"

`autoSign` exists today only as a **runner-local** setting of a registered key (`guildwise-runner signing add-key
--auto-sign`, typed confirmation, refused for passphrase keys; `policy/gate.ts:238`). It decides whether a
`release.sign` that arrives on that workstation runs unattended or waits for a local yes. The server cannot and must
not override that. So the form's switch can only mean **"ask for the signature automatically"**: once the runner is
packaged for this target, the server queues `release.sign` on the workstation that packaged it. Whether it then signs
unattended is still the workstation's own decision. This fits UAT, where the deploying workstation holds the test key.
For prod, where the key is on the Owner's Mac, the switch stays off and the Desk item asks the Owner to sign.

### Runner (`release.prepare`)

- **The card names the wrong file.** `apps/runner/src/delivery/prepare.ts` is `deploy.prepare`, which sets up a
  server (Docker, folders, Caddy). Release packaging is in **`apps/runner/src/signing/release-prepare.ts`**
  (`prepareRelease`, 111 lines), called from `runner.ts:4749` (`releasePrepare`).
- `prepareRelease` does `git worktree add --detach <dir> <payload.commit>` and expects
  `<dir>/scripts/package-runner.sh`. It has no tag handling and no submodule fill.
- `fillDeploySubmodules(checkout, repoPath, findRepo)` (`delivery/submodules.ts`) fills every submodule at its pinned
  commit, from the local clone when one exists. `delivery/exec.ts:274` already uses it for deploy checkouts, and
  `test/deploy-submodules.test.ts` has the two-repository fixture (`makeRepo`, `twoRepos`, `pinD`).
- The server knows the tag: `ReleaseTagged.targetSha` is projected into `release_ships.tag_sha` and the tag name into
  `tag_name`. `releaseForCommit` already reads `tag_sha` but does not return it. `ReleasePreparePayload` has no tag.
- The manifest (`scripts/runner-manifest.mjs`) does not record the source commit. `RunnerReleaseManifestSchema` is a
  plain (non-strict) `z.object`, so an extra optional field is ignored by older runners and older servers. The
  signature covers the raw bytes, so nothing gets re-serialised.

## Options compared

| Topic | Option | Verdict |
|---|---|---|
| Desk trigger | A. Raise and close at each event site, with ad hoc code | Easy to miss a site; "exactly one" depends on every caller |
| | **B. One `reconcileSignatureItem(tx, releaseId, targetId)` that computes the desired state and opens or closes the item, called after each relevant append** | **Chosen**: idempotent, one rule, safe under the append lock |
| | C. A projection that raises items | Projections must stay replay-safe and must not append events: no |
| Item key | per release, per target, per (release, target) | **`release_signature:<targetId>:<releaseId>`**: one item per pair; target first so all items of a target are found by prefix |
| Superseded release | keep old items open / close them | **Close** (dismissed) when a newer release is packaged for the same target: the Owner signs what will deploy |
| Auto-sign | runner-local only (read-only in the form) / **server "request signature on packaging" flag** | **Server flag `autoSign`** on `DeployTargetSigning`; the runner's local key policy stays the authority |
| Form place | inside `EnvironmentDialog` wizard / **a "Runner signing" dialog per server in `PlacesPanel`** / ReleaseSheet | **PlacesPanel**: it is where per-target settings live, gated by `s.canEdit` (= Owner) |
| Runner source in a superproject | payload names the folder / **find the one submodule holding `scripts/package-runner.sh` + `apps/runner/src/version.ts`** | **Discover**: no new configuration; the core repository itself (script at the root) keeps working |
| Provenance proof | test only / **manifest carries `source.commit`, the runner checks it** | **Both**: the manifest says which core commit was built, the runner refuses a mismatch, and the test proves it |

## Recommendation and design

### 1. Shared (`packages/shared`)

- `security/index.ts`, `DeployTargetSigningSchema`: add `autoSign: z.boolean().optional()`. Optional, not
  `.default(false)`, so replaying old `DeployTargetSigningSet` events and old rows parse unchanged. Read it as
  `s.autoSign === true`.
- `security/index.ts`, `RunnerReleaseManifestSchema`: add
  `source: z.object({ commit: z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/) }).optional()`.
- `delivery/release-signing.ts`, `SetDeployTargetSigningRequestSchema.signing`: add `autoSign: z.boolean().optional()`.
  The request stays the same for existing callers.
- `protocol/security.ts`, `ReleasePreparePayloadSchema`: add the following.
  ```ts
  /** The release tag and the commit it points at (`release_ships.tag_name` / `tag_sha`): the runner packages AT the tag. */
  tag: z.string().regex(/^(?!-)(?!.*\.\.)[A-Za-z0-9._\/-]{1,100}$/).optional(),
  tagCommit: z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/).optional(),
  ```
- `api/phases.ts`, `DeployTargetDtoSchema`, and `setup/deploy-api.ts`, `SetupTargetDtoSchema`: add
  `signing: DeployTargetSigningSchema.nullable().optional()` (public data). Fill it in `toTargetDto` and in
  `delivery/setup.ts` `targetDtos` with `targetSigning(t)`.
- A shared helper `minisignPublicKeyLine(text)`: move `publicKeyLine` from `apps/server/src/release/minisign.ts` to
  `packages/shared/src/security/index.ts` and re-export it from the server, so the form previews the key id exactly the
  way the server parses it.
- Desk subkind constant `RELEASE_SIGNATURE_SUBKIND = 'release_signature'`, next to the other Desk subkinds in shared
  (or in `DESK_SUBKIND`).

### 2. Server

**`release/signing.ts`**
- `setTargetSigning`: store `autoSign: req.signing.autoSign === true` only when it is true, so the stored JSON of
  existing targets does not change. After the append, call `reconcileTargetItems(ctx, tx, targetId)`. A new key, signing
  removed or required turned off then closes the target's open items.
- `prepareReleaseArtefact`: when the ship is tagged (`tag_sha` set), send `tag: tag_name ?? tag`,
  `tagCommit: tag_sha` and **`commit: tag_sha`**, so that even an older runner that ignores `tag` builds the tagged
  code. Otherwise keep today's payload. Extend `ShippedRelease` and `releaseForCommit` (`delivery/signing-gate.ts`) to
  return `tagName` and `tagSha`. The SELECT already reads `tag_sha`; add `tag_name`.
- `applyArtefactPrepared`: select `name` too. After the append:
  - if `s.autoSign`, queue `release.sign` for this workstation with `enqueueRunnerCommand(tx, …)`. Factor the payload
    and enqueue part of `requestWorkstationSignature` into `queueSign(ctx, tx, t, s, a, wsId, projectName)` and reuse
    it in both places. `deliverPending` must run **after** the inbox transaction commits. Return the workstation id or
    use `setImmediate`, otherwise the command row is not visible yet.
  - `await reconcileSignatureItem(ctx, tx, msg.releaseId, msg.targetId)`.
- `appendSigned`: after the append, `reconcileSignatureItem(ctx, tx, a.release_id, t.id)`. This closes the item for
  both routes, the upload and the workstation.
- `applyReleaseSignResult`, failure paths: run the reconcile in a small `withAppendTx`. With `autoSign`, the item
  opens only once the automatic sign failed.

**New `release/signing-desk.ts`** (keeps `delivery/notices.ts` untouched, because of GWP-63):

```ts
export const subjectKey = (targetId: string, releaseId: string) => `release_signature:${targetId}:${releaseId}`;

/** Opens or closes the one Desk item of (release, target) so it matches the facts. Call inside the append transaction. */
export async function reconcileSignatureItem(ctx: Ctx, tx: Tx, releaseId: string, targetId: string): Promise<void> {
  await tx.query('SELECT pg_advisory_xact_lock($1)', [APPEND_LOCK_ID]); // the check and the append are one step
  const want = await wantsItem(tx, releaseId, targetId); // null, or { t, ship, a, env } (see below)
  const open = await one(tx, `SELECT id FROM desk_items WHERE subject_key=$1 AND status='open'`, [subjectKey(targetId, releaseId)]);
  if (want && !open) await create(ctx, tx, want);       // DeskItemCreated (alert, pinned, subkind release_signature)
  if (!want && open) await resolve(ctx, tx, open.id, …); // DeskItemResolved
  if (want) await closeOthersOfTarget(ctx, tx, targetId, releaseId, 'dismissed'); // a newer release supersedes
}
export async function reconcileTargetItems(ctx, tx, targetId)   // every open release_signature:<targetId>:%
export async function reconcileReleaseItems(ctx, tx, releaseId) // every open release_signature:%:<releaseId>
```

`wantsItem` is true when **all** of these hold:
- the target is live and `signing.required`;
- `release_ships.status IN ('committed','tagged','published')`;
- a `release_artefacts` row exists and it is the newest `prepared_at` for this target;
- there is no `signatureFor(release, target, keyId, artefact_sha256)`;
- `autoSign` is off, or the latest `release.sign` for this artefact has `status='failed'`.

The item:
- `kind: 'alert'`, `subkind: 'release_signature'`, `pinned: true`, `projectId`, `askedBy: { kind: 'system' }`.
- `title: "Sign release <version> for <target name> on your Mac"`.
- `body`: one or two plain sentences. It says what to do: open the release sheet, Download manifest.json, sign it with
  `minisign -S -s <key> -m manifest.json`, then Upload signature. It names the key id the target trusts.
- `data: { releaseId, targetId, version, targetName, env, commit }`. `env` is the first environment of the approved
  recipe whose `targets` include the target name (the reverse of `envTargetRows`), or absent. `commit` is
  `tag_sha ?? merge_sha ?? commit_sha`, which `releaseForCommit` matches.
- `subjectKey: release_signature:<targetId>:<releaseId>`.

Resolution: `acknowledged` when a valid signature was stored (`by` the uploading user, or system for the workstation
route). `dismissed` for dropped or superseded releases (system).

**Other call sites** (one line each, inside their existing transactions):
- `release/ship.ts:519`, where `ReleaseFailed` is appended: `reconcileReleaseItems(ctx, tx, ship.id)`.
- `commands/deploy-targets.ts` `removeDeployTarget`: after `DeployTargetRemoved`, `reconcileTargetItems(ctx, tx, targetId)`.

**`queries/desk.ts`**: add a pass-through branch for `r.subkind === 'release_signature'` that copies only the string
fields `releaseId, targetId, version, targetName, env, commit` and `projectKey: r.project_key`. Coordinate with GWP-48
(a small, separate hunk).

### 3. Web

**New `components/environments/TargetSigningDialog.tsx`**, opened from a **Runner signing** button per server and per
computer in `PlacesPanel.tsx`. The button sits inside the existing `s.canEdit &&` block, so a non-owner never sees it.
A short read-only line under the place (for example "Runner: signed releases only, key 0403EF6C…") may show for
everyone. Fields:
- **Public key**: a textarea that also accepts a dropped or chosen `.pub` file. It shows the parsed key id live
  (`parseMinisignPublicKey(minisignPublicKeyLine(text))`).
  - **Secret-key guard, done in the browser before anything is sent**: refuse and never submit text that contains
    `secret key` in an `untrusted comment:` line, or any line starting `RW` that is longer than 56 characters (a
    minisign secret key line is about 212). The message: "That is a secret key. Paste the .pub file only; the secret
    key never leaves your Mac." This is the only way to keep the constraint, because a pasted secret key would
    otherwise reach the server in the request body before the server rejects it.
- **Only deploy a signed runner** (`required`, switch).
- **Ask for the signature as soon as it is packaged** (`autoSign`, switch). Help text: "The computer that packages it
  signs without asking only if its key was added with --auto-sign; otherwise it asks there. Leave it off when the key
  is on your Mac: you get a Desk item instead."
- **Remove signing**, which sends `{ signing: null }` after a confirm.
- **Save** sends `put('/deploy-targets/:id/signing', { signing: { publicKey, required, autoSign, keyId? } })` through
  a new `useSetTargetSigning(projectId)` in `api/queries/release-signing.ts`. On success it invalidates
  `['setup-state', projectId]`, `['deploy-targets', projectId]` and `['release-signing', projectId]`. Step-up happens
  automatically through `api()` and the mounted `StepUpDialog`. If the person cancels, the error box shows "Confirm
  it's you to save the signing key." Show the server's 422 messages (`bad_public_key`, `key_id_mismatch`) as they are.
- Prefill from `target.signing` (the new DTO field). Changing the key of a target with a release in flight says
  beforehand: "Packaging and signing in progress for <target> are cancelled; package again after saving."

**Deep link to the release sheet**
- `pages/Desk.tsx`: for `item.subkind === 'release_signature'` with `data.projectKey`, render
  `<Link to={`/p/${projectKey}/environments?release=${env}&commit=${commit}`}>Open the release sheet</Link>`. Without
  `env`, link to `/p/${projectKey}/environments#places`.
- `pages/ProjectEnvironments.tsx` (next to the `dialog=answer` effect) passes `releaseEnv` and `releaseCommit` from the
  search params to the matching `EnvironmentCard`, then removes them from the URL (`replace: true`).
- `EnvironmentCard.tsx`: a new optional `openRelease?: { commit: string }` prop sets `releasing` on mount and passes
  `initialCommit` to `ReleaseSheet`.
- `ReleaseSheet.tsx`: a new optional `initialCommit` prop seeds `typed` (`useState(initialCommit ?? '')`). When a run
  waits for release, the sheet keeps today's behaviour, because `releasePath` wins.

### 4. Runner (`apps/runner/src/signing/release-prepare.ts`; `delivery/prepare.ts` is not touched)

`prepareRelease` gets an optional `findRepo?: FindRepo`. `runner.ts:4756` passes `(n) => this.findRepo(n)`. The steps:

1. **Resolve the code to build.** If `p.tag` is set:
   - `git rev-parse --verify refs/tags/<tag>^{commit}` in the clone. When the tag is missing, run
     `git fetch origin refs/tags/<tag>:refs/tags/<tag>` (an explicit refspec with no `+`, so a local tag at another
     commit makes the fetch fail rather than being overwritten), then resolve again.
   - If the tag resolves to something other than `p.tagCommit`, throw: `the tag <tag> points at <x>, not the released
     commit <y>: it was moved; nothing was packaged`.
   - The ref to check out is `p.tagCommit`.

   Without `p.tag`, keep today's commit path.
2. `worktree add --detach <dir> <ref>`, as today. The cleanup of an old `<dir>` already handles worktrees with
   submodules: `remove` fails on them, so the folder is deleted and `prune` runs.
3. **Fill the submodules**: if `<dir>/.gitmodules` exists, run
   `const err = await fillDeploySubmodules(dir, o.repoPath, o.findRepo ?? (async () => undefined))` and throw
   `could not fill the submodules of <tag|commit>: <err>` if it fails.
4. **Find the runner source**: use `<dir>` if `<dir>/scripts/package-runner.sh` exists (the core repository).
   Otherwise read the submodule paths (`git config -f .gitmodules --get-regexp '^submodule\..*\.path$'`) and keep
   those with both `<path>/scripts/package-runner.sh` and `<path>/apps/runner/src/version.ts`, each checked to be
   inside `<dir>` with `insideRoot`. Zero found keeps today's error. More than one: `several submodules hold a runner
   (…): cannot tell which to package`.
5. Run `bash <pkgDir>/scripts/package-runner.sh --pubkey <pub> --out <abs out>` with `cwd: pkgDir`. `--out` stays the
   absolute folder under `<dir>`, so the artefact path and `release.sign` are unchanged.
6. **Check where the build came from**: `const built = git rev-parse HEAD` in `pkgDir`. Parse the manifest. If
   `manifest.source?.commit` is present and differs from `built`, throw `the package step reports source <x>, but the
   runner source is at <built>`. Return `sourceCommit: built` with the result. This is optional, but useful for the log
   line and the test.

**`scripts/package-runner.sh`**: after `cd "$(dirname "$0")/.."`, set
`SOURCE_COMMIT="$(git -C "$ROOT" rev-parse HEAD 2>/dev/null || true)"` and pass it to the manifest step as
`AOM_RUNNER_SOURCE_COMMIT="$SOURCE_COMMIT" node "$ROOT/scripts/runner-manifest.mjs" …`.

**`scripts/runner-manifest.mjs`**: if `process.env.AOM_RUNNER_SOURCE_COMMIT` matches `/^[0-9a-f]{40}([0-9a-f]{24})?$/`,
add `source: { commit }` after `dockerRootless`. Otherwise add nothing, so builds outside git stay as today.

Old core tags (1.10.x) have no `source` in their manifest. The runner accepts that and only refuses a mismatch.

### 5. Docs

- `docs/USER-GUIDE.md`, the "Runner signing per environment" paragraph (line 1663): replace "through the API for now
  (`PUT /api/deploy-targets/:id/signing`); there is no form in the editor yet" with the form. On the Environments page,
  under Places, press **Runner signing** on the server, paste the `.pub` file (never the secret key), and choose **Only
  deploy a signed runner** and, if wanted, **Ask for the signature as soon as it is packaged**. Saving asks **Confirm
  it's you**. Add the Desk item ("Sign release <version> for <target> on your Mac", which opens the release sheet and
  closes by itself once a valid signature is stored or the release is dropped). Add that a release is packaged at its
  tag with the core submodule at its pinned commit. Do not mention the API any more; it still works.
- `apps/web/src/help/articles/phases.md:116`: the same change. It has the same "no form ... yet" sentence.
- `docs/guide/guide.html` is generated from the user guide (`docs/guide/build-guide.mjs`). Rebuild it if that is the
  convention when the guide changes, otherwise leave it to release docs prep.

## Acceptance criteria → design

| AC | Covered by | Test |
|---|---|---|
| 1. The Owner sets and changes the key in the UI; a stale session confirms; a non-owner sees no form | `TargetSigningDialog` behind `s.canEdit` in `PlacesPanel`; `put` through `api()` with step-up retry; the server checks are unchanged | **web** `apps/web/src/test/target-signing-form.test.tsx`: Owner sees **Runner signing**, non-owner (`canEdit:false`) does not; key id preview; secret-key text is refused with **no** request sent; first PUT answers 403 `step_up_required` → the registered step-up handler is called → second PUT succeeds with `{publicKey, required, autoSign}`; prefill from `target.signing`. **server** (exists, `release-signing.test.ts:548`) plus a new case: `autoSign` round-trips and an old request without it stores no `autoSign` |
| 2. Exactly one Desk item on entering `waiting_signature`; a valid signature resolves it; a wrong-key signature is refused and the item stays open | `reconcileSignatureItem` under the append lock, called from `applyArtefactPrepared` and `appendSigned` | **server** `apps/server/test/release-signing-desk.test.ts`: prepare and report → 1 open `release_signature` item with the exact title and `data`; report again (repackage) and reconcile twice → still 1; upload signed by another key → 422 `signature_wrong_key`, item open; valid upload → item answered, state `signed`; workstation route closes it too; `ReleaseFailed`, a key change, `required:false` and target removal each close it (dismissed); a newer release packaged for the same target closes the older one's item; `autoSign:true` → `release.sign` queued and **no** item, then a failed sign result → item opens; the Desk list returns `data.projectKey/env/commit` for the item |
| 3. Prepare at a tag builds the runner from the tagged core commit | Tag resolve and verify, submodule fill, runner-source discovery, `source.commit` in the manifest and the runner check | **runner** `apps/runner/test/release-prepare-tag.test.ts`, using the `deploy-submodules.test.ts` fixture: core X has a stub `scripts/package-runner.sh` (writes `<out>/manifest.json` with `version` and `source.commit = $(git -C "$ROOT" rev-parse HEAD)`) and `apps/runner/src/version.ts`; cloud D pins X at `sha1` and is tagged `v1.2.3`; then X main moves to `sha2` and D main pins `sha2` (so neither HEAD is the tag). `prepareRelease({tag:'v1.2.3', tagCommit, commit: tagCommit}, findRepo→X)` with the **real** exec → `manifest.source.commit === sha1`, the version matches; a moved tag (`tagCommit` ≠ tag) is refused; a missing local tag is fetched; a stub reporting a wrong `source.commit` is refused. Plus `runner-release-scripts.test.ts`: `runner-manifest.mjs` adds `source.commit` only when the env var is a full sha |
| 4. The user guide describes the form | Docs section above | review |

Run unit tests only. Server tests need the per-card Postgres database (see CLAUDE.md). Run the touched files per file:
`release-signing`, `release-signing-desk`, `desk*` (the desk query), the web form test, the existing
`release-signing.test.tsx`, and the runner `release-prepare-tag`, `runner-release-signing`, `deploy-submodules` and
`runner-release-scripts` tests. Typecheck with `pnpm -r typecheck`.

## Risks and traps

- **"Exactly one" depends on the lock.** Take `pg_advisory_xact_lock(APPEND_LOCK_ID)` *before* the open-item SELECT.
  The inbox transaction of `applyArtefactPrepared` is not a `withAppendTx`. Do not use `raiseDeskNotice`, which runs
  on the pool outside the transaction.
- **Never send a pasted secret key.** The browser check must come before any request. The server's
  `parseMinisignPublicKey` refusal only comes after the text has already arrived.
- **`autoSign` is a request, not a bypass.** The server only queues `release.sign`. The runner's local key policy
  decides whether it is held. Do not touch the runner's `autoSign` gate or `policy/*`.
- **Keep `autoSign` optional** in `DeployTargetSigningSchema`. `.default(false)` would change how old events replay
  and rewrite stored JSON on the next save.
- `deliverPending` after the auto-sign enqueue must run after the commit, or the workstation finds nothing to deliver.
- `prepareReleaseArtefact` sending `commit = tag_sha` changes what an older runner builds for a tagged release. It now
  builds the tagged code, which is what the card wants. Deploy matching is unaffected, because signatures are keyed by
  release id and artefact sha.
- A tag fetch with an explicit refspec and no `+` refuses to overwrite a different local tag. That is the safe failure:
  say "the tag differs locally from the origin".
- `git worktree remove` fails for worktrees with submodules. The existing cleanup already falls back to deleting the
  folder and pruning. Keep it that way.
- Desk overlaps: GWP-48 (`queries/desk.ts`) and GWP-63 (`notices.ts`, not touched here). Keep the `queries/desk.ts`
  hunk small and separate.
- Out of scope (owner decision 2026-11-28): no publishing to the GitHub release; self-hosters sign their own runner.
  The official own-key build key (`0403EF6CE164E7D8`, `apps/runner/release-key/guildwise-runner-release.pub`) is not
  changed.
- A pinned non-blocking alert sends no push, the same as the other delivery notices. Making it push would mean a
  notifier change, so it is left out of this card.
