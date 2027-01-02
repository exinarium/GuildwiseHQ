# GWP-887: last old words in the messages people read (runner, server, shared)

Design for the follow-up that GWP-876 asked for (its Appendix A lists about 150 texts in about 60 files). This card also closes backlog item 597f518e, the follow-up to GWP-836.

Base: `development` at `eb4d265b5`. All counts below come from running the real checker read-only on that commit: `node scripts/check-plain-words.mjs <paths>`. With explicit paths it scans the whole file, unless the file has a SCOPE `only` entry.

## 1. Question

Which visible texts still use the old words, and how should they be reworded and guarded with the one shared word list? Wording only: no change to behaviour, codes, command names or compared values, and older Guildwise apps must keep working with the server.

## 2. Findings

### 2.1 The checker already exists; most of these files are simply not in its scope

- `packages/shared/src/plain-words/words.ts`: `PLAIN_WORDS`, `TEXT_EXCEPTIONS`, `findOldWords`.
- `extract.ts`: `humanTexts(ts, file, code, rules)`, where `rules.only` limits a mixed file to named functions.
- `core-scope.ts`: `SCOPE` (the files that are scanned, optionally with `only`) and `ALLOW` (file + text + reason, which must still be used).
- `scripts/check-plain-words.mjs` runs all of this in `pnpm lint` and in CI.

Of the 33 files the card lists, only `integrations/poll.ts`, `repo/create.ts` and part of `external/jira.ts` are in SCOPE. Adding the rest to SCOPE is what makes the lint guard them. The tests in §4.5 make that guard visible as a unit test, which is what the card asks for.

The three existing vitest guards each use their own regex-based reader:

- `apps/runner/test/plain-words.test.ts`: `sentencesOf` + `oldWordsIn`, over 20 PEOPLE_FILES.
- `apps/server/test/plain-words-notices.test.ts`: an error-helper scan over every server file.
- `packages/shared/test/people-texts-plain-words.test.ts`: checks a fixed set of constants.

The server error-helper scan already passes. So the server hits that remain are texts stored in rows (command results, desk items, run history), not `badRequest(...)` messages.

### 2.2 Hits on `eb4d265b5`

| Area | Raw hits | Notes |
|---|---|---|
| R1, the 23 smaller runner files | 110 in 19 files | Almost all for people (the list is in GWP-876 Appendix A). `poll.ts`, `repo/create.ts`, `jira.ts` and `forge/github.ts` have **no hits left**. |
| R1, `runner.ts`, `shifts/supervisor.ts`, the 8 adapters | 163 in 10 files | Mixed: about 40 are tool answers for agents (mostly `supervisor.ts`). |
| Rest of `apps/runner/src` | 544 raw | Mostly agent-facing (`aom/aom-cli.ts` 50, `devops/guard.ts` 19, `devops/rights.ts` 19, `chat/chat.ts` 16, …). People-facing files to add are listed in §4.3.3. |
| `apps/server/src` | 398 in 116 files | About 170 sit in agent folders (`assistant/pack`, `ceo/brief/gateway/actions*/diagnostics`, `runner-gateway`, `data-migrations`, `blog`, `simulation`), and about 40 are SQL fragments the extractor misreads (§4.2). The rest, about 150 in about 45 files, are for people (§4.4). |
| `packages/shared/src` | 260 raw | About 200 are agent prompts (`prompt/*`, `roles/builtin.ts`), plus the word list itself. About 45 in about 15 files are for people (§4.4). |

### 2.3 Where the server or web compares a text the Guildwise app sends (R5)

I searched `apps/server/src`, `apps/web/src` and `packages/shared/src` for `includes` / `startsWith` / regex `.test` on error, reason and detail fields, and for runner phrases:

| Place | Compares | Runner side | Action |
|---|---|---|---|
| `apps/server/src/sessions/turns.ts:64` `isTransientTurnError` | `error.startsWith('workstation offline') \|\| error === 'runner stopped'` | `runner.ts:2098` `chat.cancelAll('workstation offline: the connection to the server dropped')` and `runner.ts:2987` `chat.cancelAll('runner stopped')`. They become the turn error (`stopReason`), and the person sees them in chat when retries run out. | **Reword the runner texts and accept both on the server** (§4.6). |
| `apps/server/src/commands/devops-park.ts:22,58` `GRANT_TEXT` | `detail.startsWith('DevOps is not granted to this agent on this workstation')` | `policy/gate.ts:692` already says "on this computer" (since f38ea36d5). The text match is only the fallback for runners without the structured `devopsBlocked` field. `devopsBlocked` dates from a460d3dd2, before the rewording, so every runner that sends the new text also sends the field. | **Accept both anyway** (one constant list, test both). It costs nothing and covers any runner that drops the field. No runner change. |
| `apps/server/src/commands/test-environments.ts:918` | `/offline\|no worktree yet\|no workstation yet/.test(started.skip)` | Server's own `skip` texts (line 455 now says `'the card has no computer yet'`) | **Existing regression**: an earlier rewording broke the match, so a card with no computer yet raises a Desk item instead of waiting quietly. Fix the regex to accept both (`no (?:computer\|workstation) yet`) and add a test. It is the same kind of fault this card prevents. Name it in the handoff as a fix of an earlier rewording. |
| `apps/web/src/lib/sandbox.ts:13–15` | `/override/i`, `/\bwindows\b/i`, `/bwrap\|socat/i` on the private-space reason | `adapters/claude-policy.ts` reasons | **No change**, but any new wording must keep the words `Windows`, `bubblewrap`/`bwrap`, `socat` and `override` where they are today. A test in §4.5 pins this. |
| `apps/server/src/commands/safety.ts:108` | `/expired\|in time\|24 h/i` on a held item's error | runner hold texts | No old word involved. Keep those words if a nearby text is touched. |
| `apps/server/src/commands/shifts.ts:1952,2065,2084,2087`, `sessions/discovery.ts:128` | Code prefixes (`account_missing:`, `runner_too_old`, …) | — | Codes stay as they are. Only the text after `code: ` may change (for example `claude_not_signed_in: this workstation …`). |
| `packages/shared/src/protocol/runner.ts:255` `UNPAIRED_CLOSE_REASON = 'workstation unpaired'` | WebSocket close reason the runner compares | — | **Do not change** (protocol value). It is not in SCOPE, so nothing flags it. |

The web app compares no other runner text. I found no other server comparison.

### 2.4 The word list against what the card wants

| Old | List today | Card | Change |
|---|---|---|---|
| installer | use `the Guildwise app (or "setup")` | setup | use → `setup (the Guildwise app when it means the program)`, why → `Installer becomes setup` |
| distro | use `private space` | Linux version | use → `Linux version`, why → `Distro becomes Linux version` |
| box | missing | private space | **new entry, narrow pattern** (§4.1) |
| Standard profile | `Balanced` | the setting's name as the page shows it | Already right: the web's trust step and the runner's setup both show `Balanced`. Keep. |

A plain `\bbox\b` cannot go in the list: about 20 web texts use "box" for UI parts ("message box", "copy-paste box", "search box", "time box", "code box", "drawn as boxes and arrows"). The entry must only name the private space.

## 3. Options compared

**A. How the texts are guarded**

| Option | Pro | Con |
|---|---|---|
| A1. Add the files to `core-scope.ts` SCOPE (with `only` where a file mixes agent and people texts), and add a shared `scanSource` helper that both the lint and the vitest guards call (recommended) | One word list, one extractor, one scope, one ALLOW list. CI lint and unit tests agree. Every new text in those files is guarded too. | The lint's `textsOf`/`entryFor` move into a small pure module (a refactor, no behaviour change) |
| A2. Extend each test's own regex reader (`sentencesOf`, `errorMessages`) with the new files | Small diff | That is a second extractor next to `humanTexts`, against R3. The lint still would not cover the files. |
| A3. Only add to SCOPE, no new unit test | Smallest | Fails AC3 (a test must list the texts and fail) |

**B. Mixed files (agent and people texts in one file)**

| Option | Pro | Con |
|---|---|---|
| B1. `only` lists naming the functions or methods with people texts, plus whole-file entries where a file is almost all people texts, with a few ALLOW entries (recommended) | Existing mechanism, already used for `release/docs-prep.ts` and `jira.ts`. Short ALLOW list. | The `only` lists must be kept up to date when a people text moves to a new function |
| B2. Whole files, with every agent text in ALLOW | Guards everything | About 40 ALLOW entries, against "keep it short" |
| B3. Reword the agent texts too | No exceptions | Against R4 (agent texts stay); agents' own instructions still say "runner" |

**C. Compared texts:** C1, the runner sends new words and the server accepts both, is recommended, because the server is deployed before the runner releases it serves. C2 keeps the old words as compared values: the person keeps reading "runner stopped", which is the thing the card wants gone.

## 4. Design

### 4.1 `packages/shared/src/plain-words/words.ts` (the one list; R3)

1. `installer`: change `use` and `why` as in §2.4. The pattern stays.
2. `distro`: `use: 'Linux version'`, `why: 'Distro becomes Linux version'`.
3. New entry, placed after `dedicated user`:
   ```ts
   {
     old: 'box',
     pattern:
       /\b(?:safety|harness|read|check|test|DevOps|Seatbelt|bubblewrap|runner(?:'s)?|agents?'s?|its|the OS) box(?:es)?\b|\b(?:in|inside|outside|into|out of) the box\b(?! (?:above|below))/gi,
     use: 'private space',
     why: 'Box (where agents work) becomes Private space',
   },
   ```
   The pattern is a starting point. The builder tunes it against the unit test (below), keeping it narrow: UI boxes must not match.
4. `TEXT_EXCEPTIONS`: widen the runtime's-own-sandbox entry. Today it allows "its own sandbox", "Codex's own sandbox" and "Claude Code sandboxing". Add `\bthe (?:Claude Code|Codex|Gemini CLI|opencode) sandbox\b`, with reason "A runtime's own sandbox, named as that product names it". `claude-code.ts:1058`, `claude-policy.ts:1544/1609`, `codex.ts:1164/1274/1277/1701/2239`, `gemini.ts:1707` and `opencode.ts:920` name that product feature. Before relying on it, the builder checks each place really means the runtime's own sandbox and not the Guildwise private space (for example `harness-session.ts:289` "the sandbox of the Gemini CLI and opencode runtimes uses bubblewrap" is **ours**, so it is reworded).
5. Shared unit tests (`packages/shared/test/plain-words.test.ts`, test plan item 2):
   - Each old word is flagged once: workstation, runner, sandbox, `the safety box`, `the runner's harness box`, dedicated user, installer, distro, Standard profile.
   - Each `TEXT_EXCEPTIONS.example` is not flagged. The existing test probably covers this; extend it to the new entry.
   - "message box", "copy-paste box", "search box", "time box", "a code box" and "drawn as boxes and arrows" are **not** flagged.

Impact: `PLAIN_WORDS` is also used by Guildwise-Cloud (GWP-793) through `@aom/shared`. The new `box` entry reaches Cloud when it bumps core. Say so in the handoff. After the change, run the lint over the whole existing SCOPE and fix any new `box` hit in web or desktop texts. I expect very few: `apps/web/src/components/runs/AgentTestRuns.tsx:112` "the sealed test box" is one.

### 4.2 `extract.ts`: SQL fragments (false alarms)

The SQL skip today only looks at the start of a template (`/^(?:SELECT|INSERT|UPDATE|DELETE|WITH)\s/`). Fragments such as `EXISTS (SELECT 1 FROM workstations …`, `workstation_id IN (SELECT id FROM workstations)` and `CREATE TEMP TABLE` are read as prose. That gives about 40 false hits in `dispatcher/candidates.ts`, `projections/rebuild.ts`, `pr-size-status.ts`, `computer-removed.ts`, `routes/shifts.ts`, `workstation-setup.ts`, `ship-stuck.ts` and `dispatcher/ba-agent-sql.ts`.

Widen the skip:

```ts
const SQL = /^(?:SELECT|INSERT|UPDATE|DELETE|WITH|CREATE)\s|\bSELECT\b[\s\S]*\bFROM\b|\bJOIN\s+\w+\s+\w+\s+ON\b|\b\w+_id\s+(?:IN|=)\s/;
```

It applies to the template as a whole (the `whole` variable), as it does today. Add a case to the "skips code contexts" test in `packages/shared/test/plain-words.test.ts`. Most of these files are not added to SCOPE anyway; this keeps the server files that are added (for example `pr-size-status.ts`) free of false alarms without ALLOW entries.

### 4.3 Runner (R1)

#### 4.3.1 Rewording rules (the same for every file)

| Old (in a text for people) | New |
|---|---|
| this/the workstation, on the workstation | this/the computer, on the computer |
| this runner, the runner (the product) | the Guildwise app (at the start of a sentence: "The Guildwise app …"); "this runner version" → "this version of the Guildwise app" |
| the runner config, the runner data folder | the Guildwise app's settings (`config.json` in backticks if the file is named), the Guildwise app's data folder |
| the runner user / dedicated runner user | the user the Guildwise app runs as |
| sandbox / box / safety box / harness box (ours) | private space ("outside the private space", "the private space cannot start here") |
| installer | setup ("reinstall with the setup from the Computers page") |
| distro | Linux version |
| update the runner | update the Guildwise app |

Rewrite each sentence so it reads naturally; do not do a blind swap. Leave these as they are: anything in backticks, codes before a `:` (`claude_not_signed_in:`, `codex_role_refused:`), `config.json` keys (`sandbox`, `allowUnsandboxed`, `runtimes["claude-code"]`), program names (`sandbox-exec`, `bubblewrap`, `Seatbelt`) and doc anchors (`docs/RUNNER.md, "Windows: run the runner inside WSL2"`).

The doc anchor is a section title of a developer document. Either put it in backticks or add one ALLOW entry ("title of a developer document section, shown as it is"). The runner's `ADMIN_NOT_PRINTED` already treats the RUNNER.md title the same way.

Keep the words `Windows`, `bubblewrap`/`bwrap` and `socat` in the `claude-policy.ts` private-space reasons, because the web matches on them (§2.3).

#### 4.3.2 SCOPE entries for the R1 files (`core-scope.ts`, runner block)

Whole file: no agent texts found, or only ones the builder rewords harmlessly.

```
apps/runner/src/git/release-facts.ts          apps/runner/src/git/sync-service.ts
apps/runner/src/git/release-format.ts         apps/runner/src/git/release-docs-prep-exec.ts
apps/runner/src/vaults/manager.ts             apps/runner/src/checks/agent-test-run.ts
apps/runner/src/sandbox/path-limited.ts       apps/runner/src/health/role-smoke.ts
apps/runner/src/ceo/turn-files.ts             apps/runner/src/browser/status.ts
apps/runner/src/capabilities/packs.ts         apps/runner/src/external/github.ts
apps/runner/src/repo/access.ts                apps/runner/src/forge/github.ts
apps/runner/src/review/pr-review-commands.ts  apps/runner/src/sessions/registry.ts
apps/runner/src/integrations/claude-code.ts   apps/runner/src/integrations/login-runtimes.ts
apps/runner/src/integrations/mcp.ts           apps/runner/src/integrations/jira.ts
apps/runner/src/adapters/claude-account-provision.ts
apps/runner/src/adapters/harness-box.ts       apps/runner/src/adapters/harness-session.ts
apps/runner/src/adapters/gemini.ts            apps/runner/src/adapters/opencode.ts
apps/runner/src/adapters/claude-policy.ts
```

`external/jira.ts` stays as its existing `only` entry. `integrations/poll.ts` and `repo/create.ts` are already in.

Mixed files, each one entry:

- `apps/runner/src/runner.ts`: whole file, with ALLOW for the agent tool answers at `2328` and `2357` ("… is not on this workstation", in the vault/attachment RPC), `5400` (`WARNING: the recipe could not be read on this workstation`, written into an agent's brief) and `7869` (`ssh is not available on this runner`, a tool answer). Reword everything else: `1371`, `1459`, `2098`, `2541`, `2987`, `3725`, `4708`, `4712`, `4758`, `5686`, `5917`, `6309`, `7261`, `8035`. **Builder check first:** confirm each of the four ALLOW lines is only read by an agent (follow where the string goes). If any of them reaches a card comment or the Desk, reword it instead.
- `apps/runner/src/shifts/supervisor.ts`: `only` with the methods whose texts reach a Desk item, a card comment or the card's progress:
  `['ShiftSupervisor.run', 'leftoversCommit', 'dropLocalOnlyAtHandoff', 'restoreRepoAtEnd', 'undoOtherBranches', 'failRestore', 'rollBack', 'undoHistoryRewrite', 'applyConflictFfSafe', 'conflictPreMoveChecks', 'runHygieneShift']`.
  - Reword in those methods: `2613`, `2614`, `2669`, `4259` (auth_expired reasons), `3113`/`3114` (progress), `3166` (environment_not_ready), `3639` (progress), `4074` (card note), `5717`, `5878`, `6243`, `6309`, `6375`, `6644`, `7393`, `7428`, `8528`, `8743`.
  - ALLOW (2): `run()` also writes agent instructions at `3299` (`The runner … left in this worktree`, appended to `texts.instructions`) and `3544` (`this runner does not provide the browser tool`, the reason in the agent's browser brief).
  - Not in `only`, so not changed: the IPC handlers (`handlerFor`, `shiftControl`, `*Rpc`, `devopsGit`, `devopsInstall`, `publishNote`, `handoffChecks`, `grantedFolderText`, `submitOnce`, `refusedReport`, `startRegressionUnits`, `runnerRefusals`). These are `aom` answers to agents (GWP-876 Appendix B). The builder checks `runnerRefusals` (9039) and `startRegressionUnits` (8379): if their text reaches a card comment, add the method to `only` and reword.
- `apps/runner/src/runs/manager.ts`: whole file, with ALLOW for `624` and `2811` (agent tool answers, GWP-876 Appendix B). Reword the rest (`224`, `230`, `318–339`, `444`, `534`, `623`, `1123`, `1342`, `1359`, `1400`, `1528`, `1912`, `2452`, `2890`).
- `apps/runner/src/adapters/codex.ts`: whole file. `1646`, `2283` and `2469` are code-prefixed refusals (`codex_role_refused: …`). The code stays, and the text after it is reworded ("needs the private space"). It reaches the owner as the shift failure reason, so it is people text. No ALLOW.
- `apps/runner/src/adapters/claude-code.ts`: whole file. `2625` and `3099` `WARN sandbox:` are `say`-style log prefixes. If they reach only the shift log, put them in a `log.*` call or ALLOW them with "log prefix of the shift transcript". Otherwise reword to `WARN private space:`.

Rough count for the R1 files after the exceptions: about 225 texts to reword.

#### 4.3.3 Rest of `apps/runner/src` (the R1 re-search)

Add to SCOPE and reword. These files are people-facing (Desk, card, Computers page, chat) per GWP-876 Appendix A and my scan:

- `storage/local.ts`, `storage/errors.ts`, `storage/service.ts`, `storage/vault.ts`
- `capabilities/registry.ts`, `capabilities/pack-credentials.ts`
- `direct/store.ts`, `direct/backend-cli.ts`, `direct/office-key.ts`, `secrets/targets.ts`
- `adapters/claude-main-swap.ts`, `adapters/login-accounts.ts`
- `repo/clone.ts`, `repo/local.ts`
- `git/empty-repo.ts`, `git/ci-sources.ts`
- `forge/commit-status.ts`
- `delivery/exec.ts`, `delivery/commit-probe.ts`
- `review/run.ts`, `review/post.ts`
- `toolchain/extras.ts`, `toolchain/registry.ts`, `toolchain/playwright.ts`
- `transcript/fetch.ts`, `box/bwrap.ts`
- `delegate/delegate.ts`: `only` on the function holding line 998
- `relay/config.ts`, `external/outbound.ts`
- `integrations/index.ts`, `integrations/github.ts`
- `checks/post-merge-images.ts`, `host.ts`: `only` on the updater text

The builder runs `node scripts/check-plain-words.mjs <file>` on each one before adding it. If a file turns out to be mixed, use `only`.

`pair-request.ts` and `cli.ts` belong to GWP-886 (same group). Build after GWP-886 has merged and keep its wording.

**Not changed (agent-facing):** `aom/aom-cli.ts` (its texts speak to the agent: "agents never push", "tell the owner"; its usage lines are command names such as `aom runner restart` and `aom ceo diag workstation`), `devops/guard.ts`, `devops/rights.ts`, `devops/requests.ts`, `chat/chat.ts`, `ceo/guard-hook.ts`, `shifts/guard.ts`, `git/*` merge and verdict helpers, and `box/*` guards. The card names "aom commands" as a place people see texts. The one aom output a *person* meets outside a shift is the connection failure: `aom cannot reach the runner from this shell …`, `cannot reach the runner at …` and `the workstation has not answered in 40 seconds`. Reword those three, add `aom/aom-cli.ts` to SCOPE with `only` on the functions that print them, and say in the handoff that the rest of aom's output is agent-facing and unchanged.

### 4.4 Server and shared (R2)

**Server SCOPE additions** (whole file unless noted). Reword with the §4.3.1 rules ("the workstation could not …" → "the computer could not …"; "the runner" → "the Guildwise app"; "Workstations page" → "Computers page"; "installer" → "setup"):

```
commands/agent-test-runs.ts  commands/integrations.ts     commands/storage-connections.ts
commands/pack-hire.ts        commands/pack-holders.ts     commands/pack-authoring.ts
commands/provider-keys.ts    commands/org-provider-keys.ts commands/pr-replays.ts
commands/pr-size-check.ts    commands/pr-size-status.ts   commands/pr-review-runs.ts
commands/schedule-triggers.ts commands/forges.ts           commands/release-pr.ts
commands/suite-jobs.ts       commands/devops-retire.ts    commands/devops-refusal.ts
commands/devops-follow.ts    commands/devops-cancel.ts    commands/phase-followups.ts
commands/repo-create.ts      commands/update-check.ts     commands/stack.ts
commands/org-folders.ts      commands/agent-mentions.ts   commands/drafts.ts
commands/outbox.ts           commands/finalize.ts         commands/sharing.ts
commands/workstations.ts     commands/dependency-decisions.ts commands/passkeys.ts
storage-relay/hub.ts         storage-relay/direct.ts
delivery/ci-runs.ts          delivery/ci-checks.ts        delivery/recipes.ts
delivery/commit-probe.ts     delivery/runs.ts             delivery/setup.ts
release/signing.ts           queries/misc.ts              queries/provider-accounts.ts
queries/ceo.ts               provider-keys/caps.ts        provider-keys/live-usage.ts
chat/ceo-turns.ts            chat/relay.ts                dispatcher/shift-wait.ts
dispatcher/devops.ts         dispatcher/bottleneck.ts     projections/journey-waits.ts
projections/platform-audit.ts governance/offboarding.ts   sessions/turns.ts (only the people texts; see below)
routes/installer.ts          (only up to the "legacy update paths" marker, as the server test does)
```

Server exceptions and agent-facing parts (not changed):

- `sessions/turns.ts:511/547`: `runner_too_old: update the runner on this workstation …`. The code stays and the text after it is reworded.
- `routes/card-attachments.ts:67` `this workstation was unpaired`: the server test's KEPT list (an /api/runner answer). Not in SCOPE.
- `commands/shifts.ts`, `commands/conflict-attempts.ts`, `commands/conflict-result.ts`, `commands/ba-finalize.ts`, `commands/research.ts`, `commands/question-flow.ts`, `commands/test-environments.ts:1297`, `ceo/*`, `sessions/playbooks.ts`, `sessions/delegate.ts`, `sessions/discovery.ts`, `cloud/bootstrap.ts` (a shell script), `cloud/github.ts:123` (the GitHub App name, a stored external name): agent texts or names. Not changed.
- Borderline: `commands/shifts.ts:698/744/1243/1291` and `verdict-binding.ts:35/38`. These are refusals the agent receives, and the owner also sees them on the card when the handoff is refused. Reword the parts that tell a person to update ("update the Guildwise app on this computer"), using `only` on the helpers that build them (`verdictHeadMissing…`, `lapse`). If a helper's text is clearly only an agent's tool answer, leave it.
- `devops-park.ts:22` `GRANT_TEXT`: compared, see §4.6. Not in SCOPE.

**Shared SCOPE additions:**

```
delivery/ci-import-github.ts  delivery/ci.ts  delivery/recipe.ts  delivery/setup.ts
journeys/steps-validate.ts    review/replay.ts  review/pr-review.ts
release/docs-prep-task.ts     release/docs-prep.ts (only the step texts)  release/docs-prep-videos.ts
roles/explain.ts  roles/validate.ts  capabilities/parse.ts  phases/index.ts  forge/index.ts (only line 317's function)
```

- `delivery/setup-compile.ts`: the `say "…"` lines of the generated deploy script are shown in the deploy log, so they are people texts ("signed runner release" → "signed release of the Guildwise app"). The `# …` comment lines of the script are not. Add `only` on the functions that build the `say`/`fail` texts, or reword and check that the extractor reads `# …` lines inside a template as prose. If it does, use one ALLOW entry ("comment lines of the generated script").
- `server delivery/setup.ts:654` says "Turn on Runner signing for it under Places". The web no longer shows a label "Runner signing": `BuildSettings.tsx:58` says "Copy the signed Guildwise app release into the build context", and `SignedRunners.tsx` says "accepts only signed releases of the Guildwise app". Find the label of the place's signed-only switch on the Places page and quote it exactly as the page shows it (R4: the name of the setting as the page shows it). The internal key (`requireSignedRunners` and similar) stays.

Not changed (agent prompts, protocol, ids): `prompt/*`, `roles/builtin.ts`, `hygiene/index.ts`, `external/index.ts`, `sessions/tools.ts`, `platform/devops-guard.ts`, `protocol/runner.ts`, `ids.ts`, `security/runner-command.ts`, `runs/handoff-guards.ts`, `video/style.ts`, `release/user-guide.ts` and `public-api/never-list.ts` (codes in backticks).

### 4.5 One scan for the lint and the tests (R3, R6)

New pure module `packages/shared/src/plain-words/scan.ts`, exported from `index.ts`. It moves `entryFor` and `textsOf` out of `scripts/check-plain-words.mjs`:

```ts
export function scopeEntryFor(rel: string, scope: Scope): ScopeEntry | undefined;
export function textsOfFile(ts: typeof TS, rel: string, code: string, scope: Scope): HumanText[];
export interface Finding { rel: string; line: number; column: number; text: string; hit: OldWordHit }
/** Old words in one file of the scope; ALLOW entries of that file are applied and reported as used. */
export function scanFile(ts: typeof TS, rel: string, code: string, scope: Scope, allow: readonly AllowEntry[]):
  { findings: Finding[]; usedAllow: number[] };
```

- `scripts/check-plain-words.mjs` calls `scanFile`. Its output and exit code stay exactly the same, and `scripts/check-plain-words.test.mjs` must pass unchanged.
- `apps/runner/test/plain-words.test.ts`, new `describe('plain words: the message texts of the Guildwise app')`:
  - `MESSAGE_FILES`: the R1 list plus the §4.3.3 additions.
  - Test 1: every file has a SCOPE entry (`scopeEntryFor` is not undefined), so CI's lint guards it.
  - Test 2 (`it.each(MESSAGE_FILES)`): `scanFile(ts, rel, readFileSync(...), SCOPE, ALLOW).findings` equals `[]`.
  - Test 3, mutation: run `scanFile` on the real source of `vaults/manager.ts` with one reworded text put back to `on this workstation`. Expect one finding.
  - Do **not** delete the existing `sentencesOf` / PEOPLE_FILES tests; they guard other files.
- `apps/server/test/plain-words-notices.test.ts`, new `describe('server texts people read (status, run history, desk)')`: the same pattern for the §4.4 server list. The existing error-helper scan stays.
- `packages/shared/test/people-texts-plain-words.test.ts`: the same for the §4.4 shared list, plus the §4.1 word list unit tests in `plain-words.test.ts`.
- `packages/shared/test/plain-words.test.ts` already checks that every SCOPE path exists and that ALLOW entries are used, so it covers the new entries.

**Exception list (ALLOW), expected size about 8.** Each entry has a reason:

| File | Text | Reason |
|---|---|---|
| `apps/runner/src/runner.ts` | `is not on this workstation` (×2, 2328/2357) | Answer to an agent's `aom` call; agent texts keep the agents' words |
| `apps/runner/src/runner.ts` | `WARNING: the recipe could not be read on this workstation` | Written into the agent's brief |
| `apps/runner/src/runner.ts` | `ssh is not available on this runner` | Answer to an agent's `aom` call |
| `apps/runner/src/shifts/supervisor.ts` | `The runner ` (3299) | Part of the agent's shift instructions |
| `apps/runner/src/shifts/supervisor.ts` | `this runner does not provide the browser tool` | Reason in the agent's browser brief |
| `apps/runner/src/runs/manager.ts` | the texts at 624 and 2811 | Answers to an agent's `aom env` call |
| `apps/runner/src/adapters/claude-policy.ts` | `Windows: run the runner inside WSL2` | Title of a developer document section, quoted as it is (only if not put in backticks) |

TEXT_EXCEPTIONS gets one widened entry: the runtime's own sandbox (§4.1).

### 4.6 Compatibility changes (R5)

1. `apps/server/src/sessions/turns.ts`:
   ```ts
   /** What a Guildwise app sends when it drops a turn because it or its connection went away (older apps: the old words). */
   const TRANSIENT_TURN_PREFIXES = ['computer offline', 'workstation offline'] as const;
   const TRANSIENT_TURN_ERRORS = ['the Guildwise app stopped', 'runner stopped'] as const;
   export function isTransientTurnError(error: string): boolean {
     return TRANSIENT_TURN_PREFIXES.some((p) => error.startsWith(p)) || (TRANSIENT_TURN_ERRORS as readonly string[]).includes(error);
   }
   ```
   Runner: `runner.ts:2098` becomes `'computer offline: the connection to the server dropped'` and `runner.ts:2987` becomes `'the Guildwise app stopped'`. Both strings also become the session stop label (`chat.${reason}`). Check that nothing reads `chat.runner stopped` (grep: nothing does on `eb4d265b5`). Put the two new strings in one exported const in `packages/shared` (for example `TURN_DROPPED = { offline: 'computer offline', stopped: 'the Guildwise app stopped' }`), so runner and server cannot drift. The old strings stay only on the server, in the accept list.
   Test (`apps/server/test/…turns…`): `isTransientTurnError` is true for `'workstation offline: the connection to the server dropped'`, `'runner stopped'`, `'computer offline: the connection to the server dropped'` and `'the Guildwise app stopped'`, and false for `'agent failed'`. If a test already drives a dropped turn through the handler, add the old-wording case there too.
2. `apps/server/src/commands/devops-park.ts`: `GRANT_TEXTS = ['DevOps is not granted to this agent on this computer', 'DevOps is not granted to this agent on this workstation']` with `startsWith` on either. The test of `classifyDevopsRejection` (find it with `grep -rn classifyDevopsRejection apps/server/test`) gets both wordings with `reason: 'internal'` and no `devopsBlocked`. Expect `cause: 'grant'` for both.
3. `apps/server/src/commands/test-environments.ts:918`: `/offline|no worktree yet|no (?:computer|workstation) yet/`. Better, compare on the `skip` text constants: export the two texts from that file and compare with them. Test: a card with no computer yet waits (returns null, no Desk item).
4. Web `lib/sandbox.ts`: no change. Add one case to its test: a reworded `claude-policy.ts` native-Windows reason still maps to the WSL2 hint.

### 4.7 Tests that assert old texts (R7)

Find them with:

```
grep -rnE "workstation|runner|sandbox|installer|distro|Standard profile" apps/runner/test apps/server/test packages/shared/test apps/web/src --include=*.test.ts --include=*.test.tsx
```

Narrow it to the reworded texts. Known so far: the release tests (`release-facts`, `release-forged-refs`, `release-private-reads`, `release-publish`) for `release-facts.ts:376`, the vault manager tests, the integrations tests (claude-code, login-runtimes, mcp), `packs` tests, `journey-webhook-calls`, and storage relay tests. Change each expectation to the new text and keep the assertion as strict as before.

E2E specs that assert old texts are for the tester. The builder lists them in the handoff. The architect records the known ones with `aom e2e-change`.

### 4.8 Acceptance criteria to design

| AC | Covered by |
|---|---|
| AC1, R1 runner texts | §4.3.1–4.3.3 rewording; SCOPE entries; runner `scanFile` test (§4.5) |
| AC2, server and shared texts | §4.4; server and shared `scanFile` tests |
| AC3, test lists texts and fails on an old word; short exception list with reasons | `scan.ts` + the three new describe blocks + mutation test; ALLOW about 8 entries (§4.5); word list unit tests (§4.1) |
| AC4, names, codes, keys, logs, comments, agent texts unchanged | §4.3.1 "leave" list; `only`/ALLOW for agent texts; code prefixes kept; protocol value kept (§2.3) |
| AC5, server/web accept old and new wording, with a test | §4.6 items 1–3, each with an old-wording test; item 4 pins the web match |
| AC6, old-text tests updated; suites, lint, `runner-command-texts` pass | §4.7; run the runner, server and shared unit suites, `pnpm check:plain-words`, `pnpm test:plain-words` and `apps/runner/test/runner-command-texts.test.ts` |
| AC7, handoff lists files, exceptions, comparisons | Handoff note: files changed, the ALLOW and TEXT_EXCEPTIONS entries with reasons, the three server comparisons of §4.6, and the `test-environments.ts:918` regression fix |

## 5. Risks

- **Size.** About 225 runner, 150 server and 45 shared texts, in about 110 files. Work file by file, re-running `node scripts/check-plain-words.mjs <file>` after each. Commit per area (runner integrations, runner git/vault/packs, adapters, supervisor/runs, server commands, storage relay, delivery, shared) so review can follow.
- **Agent or person?** The line between them is a judgement. The rule: a text that reaches a Desk item, a card comment, card progress, a web page, a notification or a person's terminal is for people. A text returned only to an `aom` call or written into a brief is for agents. When a text reaches both, reword it; that is harmless for agents.
- **Version skew.** §4.6 assumes the server is deployed before the Guildwise app release it serves (runner updates come from the server). A new app talking to an old server would make dropped chat turns fail instead of retrying until that server is deployed. That is acceptable and short-lived; say it in the handoff.
- **New `box` entry.** It reaches Guildwise-Cloud's check (GWP-793) when Cloud bumps core. The pattern is narrow and unit-tested.
- **GWP-886 overlap.** `pair-request.ts` and `cli.ts`: build after GWP-886 merges and keep its texts.
- **Stored rows** (old run history, old errors) keep their old words. No migration (same ruling as GWP-876).
- **Hard-coded matches in E2E specs.** The tester handles them; the builder lists every spec that greps a changed text (`grep -rn "<old phrase>" e2e`).
