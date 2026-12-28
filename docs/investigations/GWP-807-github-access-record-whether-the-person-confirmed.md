# GWP-807: GitHub access record says whether the person confirmed the two answers. Design

Part 1 of 3 of UAT card 204. GWP-808 (web) and GWP-809 (terminal and installer) build on the flag added here.

## 1. The question

Every GitHub sign-in outside the GitHub access card (installer, terminal, Integrations page) stores the safe default without asking: "Only repositories Guildwise creates", new repositories in the personal account. Nothing records whether the person chose this or it was picked for them. The card adds a `confirmed` state to the access record, carried through the shared types, the runner record and the data the server returns to the web app. It also asks where the state is stored: on the runner, on the server or in both.

## 2. Findings (code read on `development` at 717ded846)

| Area | Where | What it does today |
|---|---|---|
| Runner record | `apps/runner/src/forge/github-access.ts` | `<dataDir>/github-access.json`, `version: 1`, one `HostAccess` per host. Zod `z.object` (non-strict), so unknown keys are stripped and missing optional keys parse. `updateHost` spreads the current entry, so fields it does not name survive. |
| Sign-in | `recordSignIn` (same file), called only from `GitHubIntegration.beginPrivate().finish` (`apps/runner/src/integrations/github.ts:222`) | New host: `emptyHost()` gives `limit {created, []}`. `defaultOwner` is kept when the sign-in can still see it, otherwise it becomes the account login. An existing host keeps `limit` (spread). The installer, the terminal (`git-connect github`) and the Integrations page all reach this one path. The token-paste `connect()` and the non-github.com `begin()` do not write the record (legacy mode, out of scope). |
| Disconnect | `recordDisconnect` | `connected: false`, the limit goes back to the default, `defaultOwner` and `account` are cleared, and `created` is kept. |
| Set access | `applyAccessChange`, called from the runner command `github.access` (`apps/runner/src/runner.ts:7699`) | Applies `limit` and/or `defaultOwner`. It refuses when the host is not connected or the owner is not visible. After the change the runner sends a forced `git.report`. |
| Facts | `accessFacts` (same file), put into each github connection in `reportGit` (`runner.ts:3982`) | `{ limit, createdCount, defaultOwner?, owners, commitAs?, connectedVia }`. |
| Shared types | `packages/shared/src/forge/index.ts:253-297` | `GitHubAccessFactsSchema`, `GitHubAccessPayloadSchema` (`host?`, `limit?`, `defaultOwner?`), `GitConnectionSchema.access`. |
| Server in | `applyGitReport` (`apps/server/src/commands/forges.ts:30`) | `GitConnectionsSchema.safeParse(connections)`. **On any parse failure the whole report is dropped** (`if (!parsed.success) return`). Otherwise `parsed.data` is stored in `workstations.git_connections` (jsonb). |
| Server out | `apps/server/src/queries/misc.ts:947` | The workstation DTO returns `git: { connections: w.git_connections ?? [] }` raw, and the web app reads `connection.access` from it. |
| Server set | `requestGitHubAccess` (`apps/server/src/commands/repo-access.ts:97`), route `POST /api/workstations/:id/github-access` (`routes/workstations.ts:211`, body `GitHubAccessPayloadSchema`) | Enqueues `github.access` as given. Nothing is stored on the server. |
| Web set | `GitHubAccessCard.tsx:113` via `useSetGitHubAccess` | Always sends `limit` and `defaultOwner` together (`owner` falls back to `owners[0]`, which is always the login after a sign-in). |

GWP-247 section 4.3 (`docs/investigations/GWP-247-2-0-a9-git-host-sign-in-with-no-keys.md`) is the reference for the record. It names the runner file as the only copy. The server only mirrors facts through `git.report`.

## 3. Options compared

### 3.1 Where the state lives

| Option | For | Against |
|---|---|---|
| **A. Runner record only; the server mirrors it in `git.report` facts** | Same place as the limit and the default owner it describes. Works for every surface: the terminal and the installer have no server session. No migration, no new table. Disconnect and sign-in on the computer update it atomically with the scope. | The web app learns the state only after the next report. This already happens today for the limit (the mutation refreshes three times). |
| B. Server column on `workstations` | Readable without a report. | A second copy that can disagree with the record. The terminal and installer paths would need a server call. A token-refresh sign-in on the runner could not keep it in step. |
| C. Both | None beyond A. | Two sources of truth. |

**Choice: A.** The runner record is the single source. The server stores the reported facts, as it does for the limit.

### 3.2 How "both answers saved" is decided

| Option | For | Against |
|---|---|---|
| **A. Derived on the runner: a `github.access` change that carries both `limit` and `defaultOwner` confirms** | Matches "the existing set-access path". The current GitHub access card already sends both, so it confirms with no web change. An older web build still confirms. No payload change, no protocol bump. | A client that sends both only to change one value also confirms. That is acceptable because the person saw and sent both. |
| B. Explicit `confirm: true` in `GitHubAccessPayload` | Intent is explicit. | The current card does not confirm until GWP-808 ships. An older runner strips the unknown key, so it does nothing there. It is a second rule to keep in step with A. |

**Choice: A.** A change that carries only one of the two never confirms. It also never un-confirms: a later change from Settings to just the limit keeps `confirmed: true`.

### 3.3 Optional or defaulted field

- **Runner `HostAccessSchema`:** `confirmed: z.boolean().optional()`. A missing field means not confirmed. Old files load unchanged and nothing is rewritten. The `HostAccess` type does not change, so existing literals in tests still type-check. A downgraded runner strips the key on its next write, which reads as not confirmed (safe direction).
- **Shared `GitHubAccessFactsSchema`:** `confirmed: z.boolean().optional()`. It **must** be optional, not required. A new server parses reports from runners that are not updated yet. A required field would make `applyGitReport` drop the whole `git.report` (finding above), and every connection of those workstations would freeze. Old rows in `workstations.git_connections` also lack the field. Readers treat anything other than `true` as not confirmed. The new runner always sends a boolean.
- **`GitHubAccessPayloadSchema`:** unchanged (option 3.2 A).

## 4. Design

### 4.1 Shared types: `packages/shared/src/forge/index.ts`

```ts
export const GitHubAccessFactsSchema = z.object({
  ...
  connectedVia: z.enum(['private', 'legacy']),
  /**
   * The person answered both questions: where the team may work (the limit) and where new repositories go (the default
   * owner). Absent (an older computer, or a report stored before this field) means not confirmed.
   */
  confirmed: z.boolean().optional(),
});
```

Optionally export a small helper next to it so GWP-808 and the server share one reading:

```ts
/** True only when the computer said the person confirmed the GitHub access answers. */
export const githubAccessConfirmed = (a: GitHubAccessFacts | undefined): boolean => a?.confirmed === true;
```

### 4.2 Runner record: `apps/runner/src/forge/github-access.ts`

```ts
export const HostAccessSchema = z.object({
  ...
  /** The person answered both questions (limit and default owner). Absent: not confirmed (records before GWP-807). */
  confirmed: z.boolean().optional(),
  updatedAt: z.string(),
});
```

- `emptyHost(now)`: add `confirmed: false`, so a new host is explicitly unconfirmed.
- `recordSignIn`: keep the spread. Compute `confirmed` explicitly so a re-sign-in keeps it only while the answers still hold:

  ```ts
  return updateHost(store, host, (h) => {
    const keepOwner = !!h.defaultOwner && owners.some((o) => o.toLowerCase() === h.defaultOwner?.toLowerCase());
    const sameAccount = !h.account || h.account.id === account.id;
    return {
      ...h,
      connected: true,
      account,
      owners,
      defaultOwner: keepOwner ? h.defaultOwner : account.login,
      // a token refresh or reconnect keeps the person's answers; another account, or an owner the sign-in no longer
      // sees, means the stored answers are not theirs any more
      confirmed: h.confirmed === true && keepOwner && sameAccount,
      ...(commitAs ...unchanged),
    };
  });
  ```

  The limit is never touched here (unchanged behaviour). A new host keeps `{created, []}` and the login as owner, with `confirmed: false`.
- `recordDisconnect`: add `confirmed: false`. Disconnect already resets the limit to the default and clears the owner, which throws the person's answers away. Keeping `confirmed: true` would then claim a choice the record no longer holds. "Reconnect keeps confirmed" (requirement 6) therefore means signing in again while connected (token refresh, re-running the sign-in). After an explicit disconnect the person is asked again, as GWP-808 and GWP-809 do after every sign-in. See section 7.
- `applyAccessChange`: after the existing checks, inside the `updateHost` change:

  ```ts
  const answersBoth = !!change.limit && !!change.defaultOwner;
  return {
    ...cur,
    ...(limit ? { limit } : {}),
    ...(change.defaultOwner ? { defaultOwner: change.defaultOwner } : {}),
    ...(answersBoth ? { confirmed: true } : {}),
  };
  ```

  Saving the same answers again sets `true` again. A refused change (not connected, owner not visible) writes nothing, so it does not confirm.
- `accessFacts`: add `confirmed: h.confirmed === true` (always a boolean on the wire from a new runner).
- `recordCreated`, `readGuardLimit`, `repo-limit.ts`, `git-credential.ts` and `devops/guard.ts`: no change. They parse the same schema, and the optional key does not affect the limit decision.

### 4.3 Runner sign-in path: `apps/runner/src/integrations/github.ts`

No logic change is needed. `beginPrivate().finish` already calls `recordSignIn`, which now stores `confirmed: false` for a new host and keeps the default `created` plus the personal account. `scopeOf()` stays `'machine'`, and the scopes requested from GitHub (`ghLoginArgs`) are untouched (constraint). The `github.access` handler in `runner.ts:7699` needs no change: it passes `limit` and `defaultOwner` through to `applyAccessChange`.

### 4.4 Server

- `apps/server/src/commands/repo-access.ts` (`requestGitHubAccess`): no change. It already passes the payload through, and nothing is stored there.
- `apps/server/src/commands/forges.ts` (`applyGitReport`): no change. `GitConnectionsSchema` now keeps `access.confirmed`, and `parsed.data` is stored with it.
- `apps/server/src/queries/misc.ts:947`: no change. The raw stored connections, `access.confirmed` included, reach the web app in the workstation DTO (`ws.git.connections[i].access.confirmed`).
- `apps/server/src/commands/integrations.ts` `needsAttention`: **not** changed in this card. It works on `IntegrationStatus` state, and "Choose where the team may work" is GWP-808's line. Folding it into `needsAttention` would turn the Integrations badge red for every older connection. GWP-808 decides that.
- `setup-hub.ts` copies only whitelisted labels from `git_connections`. If GWP-808 needs the flag on the setup page it adds it there. It is not needed for this card's criteria.

### 4.5 Data model summary

| Where | Field | Missing means |
|---|---|---|
| `github-access.json` `hosts[host].confirmed` | `boolean?` | not confirmed |
| `GitHubAccessFacts.confirmed` (git.report, `workstations.git_connections`, workstation DTO) | `boolean?` | not confirmed |
| `GitHubAccessPayload` | unchanged | (confirm = both `limit` and `defaultOwner` present) |

No migration: no SQL change, and the record stays `version: 1`.

## 5. Acceptance criteria → design → tests

| Criterion | Design | Test (builder) |
|---|---|---|
| Record carries a confirmed flag in shared types, runner record and server payload | 4.1, 4.2 (`HostAccessSchema`, `accessFacts`), 4.4 (stored and returned as is) | Shared: `GitConnectionSchema` parses a connection with `access.confirmed: true` and one without it (both succeed). |
| A sign-in that skips the questions stores `created` and the personal account with confirmed = false | 4.2 `emptyHost`, `recordSignIn` | Runner `repo-limit.test.ts` "the access record": a new sign-in gives `limit.mode 'created'`, `defaultOwner = login`, `confirmed false`, and `accessFacts(...).confirmed === false`. |
| Saving both answers through set-access stores them and sets confirmed = true | 4.2 `applyAccessChange` | Runner `github-identity.test.ts`: both → `confirmed true`. Same answers again → still `true`. Limit only (unconfirmed host) → stays `false`. Owner only → stays `false`. Refused change → stays `false`. Limit only on a confirmed host → stays `true`. **Update** the existing `toEqual` at `github-identity.test.ts:161` to include `confirmed: true`. |
| A record stored before this change reads as confirmed = false and keeps its scope and owner | 3.3, 4.2 (optional field) | Runner: `parseAccess(JSON of a v1 record without confirmed, limit 'chosen' + repos, defaultOwner 'acme')` → `ok`, the limit and owner equal the input, `accessFacts().confirmed === false`. Also through `fileAccessStore` on a temp dir, and `recordSignIn` on that host keeps the limit and owner and stays unconfirmed. |
| Reconnect or token refresh keeps an earlier confirmed choice | 4.2 `recordSignIn` | Runner: sign in → apply both → `recordSignIn` again (same account, owner still visible) → the limit, owner and `confirmed true` are kept. Edge cases: another account id → `false`. The owner is no longer visible → owner falls back to the login and `false`. Disconnect → `false` and the limit is back to the default (existing behaviour). |
| Confirmed state is returned to the web app with the connection data | 4.4 | Server `apps/server/test/forges.test.ts` "git connections reported by the workstation": send `git.report` with one github connection carrying `access {..., confirmed: true}` and check `ws.git.connections[0].access.confirmed === true`. Send it again with `confirmed: false` and check `false`. Send one with `access` lacking `confirmed` (older runner) and check the report is **stored** (not dropped) and `access.confirmed` is undefined. |

Suites to run: `apps/runner` (github-identity, repo-limit, git-credential, integrations-service), `apps/server` forges.test, the `packages/shared` tests, and the web `github-connect.test.tsx`. The web fixture has no `confirmed`; it must still pass because the field is optional. No E2E spec is touched.

## 6. Risks

- **The whole report is dropped if the facts field is required** (3.3). This is the main trap. Keep it `.optional()`.
- **Widening:** no path sets a wider limit than today. `confirmed` is metadata only. `repo-limit.ts` and the guard ignore it.
- **Mixed versions:** a new server with an old runner gets no `confirmed`, which reads as not confirmed (GWP-808 then asks, which is correct). An old server with a new runner strips the key (z.object), which is harmless. A new web app with an old runner shows unconfirmed, and saving through the card confirms nothing there because the old runner ignores the rule. GWP-808 should note that the line goes away once the computer is updated.
- **Deriving confirm from "both fields present"** ties the meaning to the payload shape. GWP-808 and GWP-809 must always send both answers when the person confirms. The current card already does this, and the terminal calls `applyAccessChange` with both.

## 7. Decisions made in this design (for the card thread)

1. The state is stored on the runner record only. The server mirrors it through `git.report` (3.1).
2. Confirm = one `github.access` change carrying both `limit` and `defaultOwner`. No payload field is added (3.2).
3. Disconnect clears `confirmed`, because it already resets the answers. A re-sign-in while connected keeps it, unless the account changed or the stored owner is no longer visible (4.2).

## 8. Files to change

- `packages/shared/src/forge/index.ts`: `GitHubAccessFactsSchema.confirmed` (optional), and optionally the `githubAccessConfirmed` helper.
- `apps/runner/src/forge/github-access.ts`: `HostAccessSchema.confirmed`, `emptyHost`, `recordSignIn`, `recordDisconnect`, `applyAccessChange`, `accessFacts`.
- Tests: `apps/runner/test/github-identity.test.ts`, `apps/runner/test/repo-limit.test.ts`, `apps/server/test/forges.test.ts`, `packages/shared/test/github-access.test.ts` (facts parse with and without `confirmed`; the existing "no token key" check still passes).
- No change: `apps/runner/src/integrations/github.ts`, `runner.ts`, `apps/server/src/commands/repo-access.ts`, `forges.ts`, `misc.ts`, `integrations.ts`.
