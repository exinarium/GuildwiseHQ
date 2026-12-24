# GWP-596: DevOps on the platform project: lift the refusal, keep a named platform guard

Design for owner approval. Target branch: development. Scope: apps/server and packages/shared. No runner change.

## 1. The question

Today every `aom devops` request from a shift on the platform project's card is refused with
"`aom devops` is not available to the platform team: describe the need in your handoff". Builders and testers on GWP
(GWP-35, GWP-38, GWP-59, GWP-220, GWP-389, GWP-451, GWP-484, GWP-524, GWP-581 in the ledger) then ask the owner to
install a browser, build `dist`, restore `node_modules` or run a command by hand. The card asks:

1. lift the blanket refusal so GWP agents and Ada use DevOps like on any project;
2. keep a narrow guard for what really concerns the platform itself, name every item, and say where it is enforced;
3. the DevOps prompt names the remaining guard and no longer says DevOps is unavailable;
4. every other DevOps check stays as it is.

## 2. Findings

### 2.1 Where the platform project is cut off from DevOps today (three places, one reason)

All three carry the same comment: "1.10.0 (R18-D): the platform project's cards carry text from every tenant (bug
intake); its shifts never reach DevOps."

| # | Place | What it does on a platform card |
|---|---|---|
| P1 | `apps/server/src/runner-gateway/handlers.ts` `RunnerHandlers.devopsRequest` (lines 2076-2087) | `aom devops` refused with "not available to the platform team" |
| P2 | `apps/server/src/commands/question-flow.ts` `devopsTopicQuestion` (lines 269-271) | a builder's `--topic tests` question under "Test without an environment" never files a request (`return undefined`) |
| P3 | `apps/server/src/commands/env-questions.ts` `environmentQuestion` (lines 128-132) | the environment Desk question never gets the "Let DevOps fix it" option (`ENV_OPTION_DEVOPS`) |

The planner found only P1. P2 and P3 are the same rule on the question path; if only P1 is lifted, a GWP environment
question still cannot be handed to DevOps from the Desk, so the card's goal ("like any project") is not met. All three
are in scope.

Not cut off today (no change needed):

- Ada's `ceo devops` action (`apps/server/src/ceo/actions.ts`, `devops` ActionDef) has no platform check: she can
  already send DevOps to a platform card. This design adds the guard there (section 4.3), so her path is not wider than
  the agents'.
- The web "Fix with DevOps" path (`createDevOpsRequest` in `apps/server/src/commands/devops.ts`) has no platform check,
  and `apps/web/src/components/devops/` has no platform condition. No web change.
- System requests (hygiene, conflict resolution, regression loop, test environments, phase follow-ups) carry server
  text only and are not refused on the platform project today.

### 2.2 The prompt text (card point 3)

`packages/shared/src/prompt/devops.ts` (`renderDevopsInstructions`, `renderDevopsPrompt`) and
`ENVIRONMENT_HELP_SECTION` contain no platform sentence in this checkout. The "unavailable" text agents saw is the
refusal message of P1, not a prompt. So point 3 becomes: remove the refusal message (P1) and add a "Platform guard"
section to the DevOps instructions that names the guard items. A shared test pins both.

### 2.3 What already protects a DevOps shift (unchanged by this card)

- Server: org scoping (`devopsAgentOn(..., { strict: true })`, `strictOrg`), the environment gate
  (`environmentProblemGate` / `environmentGateRefusal`), the `no_devops_agent` refusal.
- Prompt (R18-T): only the workstation owner's own words are the instruction (`fromWorkstationOwner`); an agent's
  request, the card fields and comments, standing orders of others and the thread are fenced as ORG TEXT.
- Runner: the local yes for agent requests (`policy.json` `devopsRequests: "ask"`, R18-D in `apps/runner/src/runner.ts`
  around line 1623 and `policy/gate.ts`); `apps/runner/src/devops/guard.ts` (no deletes outside allowed roots, no
  sudo/user changes, no force-push to protected branches, nothing that leaves the workstation without an exact-command
  approval, secret roots and home secrets unreadable in scans, card worktrees and branches fenced); the card fence after
  the shift (`devops/card-fence.ts`).

The original reason for P1 (tenant text from bug intake) is covered by the R18-T fence and the local yes: bug cards are
filed from sanitised reports (`platform-team/intake.ts`, "Never raw client data"), and every agent request is fenced and
waits for the workstation owner's yes. What is left, and what the guard is for, is a small set of things that belong to
the platform itself and that a DevOps shift on a GWP member's computer could reach with that member's credentials.

### 2.4 Guard candidates from the card, checked against the code

| Candidate | Code | Verdict |
|---|---|---|
| Platform team designation and settings | `platform-team/settings.ts`: `PLATFORM_TEAM_KEY` (`platform.team` row of `platform_settings`), `getPlatformTeam`, `isPlatformProject`, `syncPlatformTeamDesignation`, env `AOM_PLATFORM_TEAM_ORG_ID` / `AOM_PLATFORM_TEAM_PROJECT_ID`, the platform project's `decisions_project_only` policy | **Keep** (G1) |
| Hosted server deploy and approvals | `platform-team/deploy.ts`: `checkDeploy`, `recordDeploy`, `ensureApproval`, `resolveDeployApprovalIn`; `platform-team/approvals.ts` `resolvePlatformApprovalIn`; Desk subkinds `platform_deploy_approval`, `platform_downtime_approval`, `platform_deploy_report` | **Keep** (G2) |
| Other organisations' data and topics | `ceo/topics.ts` `sharingMode`, `mayReviewTopics`; `ceo/topics-handoff.ts` `withdrawTopicsOfOrgs`; `commands/orgs.ts` (diagnostics sharing switch); `platform-team/grants.ts` `requestGrant`, `resolveGrantIn`, `readExtendedDiagnostics`; `platform-team/pause.ts` `startPause`/`endPause`; `platform-team/pins.ts` (runner version pins, safe mode) | **Keep** (G3), widened to pauses and pins: they act on client organisations' work |
| Runner's own installation and sign-ins | runner data folder (`~/.aom-runner`: config, secrets, keys, `policy.json`), `guildwise-runner` admin commands (setup, policy, pair, update, git-connect), provider sign-ins (Claude, Codex, Bedrock, Vertex), git host sign-ins | **Keep** (G4). The GWP-451 request ("needs the runner data dir, the main Claude credential") is exactly this. |
| Platform routes (`routes/platform-team.ts`) | HTTP routes for platform managers | Covered by G1-G3 (they are the same operations); not a separate item. A DevOps shift has no session for these routes anyway. |

Rejected as guard items: repository work on the platform's own code (building, testing, installing packages, starting
the app, git hygiene, merge conflicts). That is the ordinary work the card wants to open. In particular, a request that
*names* `deploy.ts`, `checkDeploy` or `platform-team/` because a builder edits that code is not a guarded request: the
guard matches operations on the live platform, never file or function names (see 4.1).

## 3. Options

**A. Lift P1 only, no guard.** Smallest change. Fails acceptance criterion 2 (named guard with tests) and leaves P2/P3,
so GWP is still not "like any project". Rejected.

**B. Server text guard only.** Refuse agent-written platform requests whose text matches a guard item. Gives the named
refusal the card asks for, but a request worded innocently ("check why the service is slow") can still lead a DevOps
shift into guarded ground. Not enough on its own.

**C. Runner guard rules for the platform.** Teach `apps/runner/src/devops/guard.ts` platform-specific refusals. The card
forbids changing the runner guard on this card, and the runner cannot tell a hosted deploy from a local one by the
command line. Rejected for this card (possible follow-up, see section 7).

**D. (Recommended) Server text guard + prompt guard, over the unchanged runner guard and local yes.**
One shared definition of the guard (names, scope, who does it instead, match rules) is used by (1) the server to refuse
an agent's platform request that names a guarded operation, with a message that names the guard, and (2) the DevOps
instructions of every shift on a platform card or project, which list the guard and tell DevOps to stop and close the
request when the work turns out to touch it. The runner guard, the local yes and the R18-T fence stay as they are and
remain the hard backstop.

## 4. Design (option D)

### 4.1 The guard: one shared definition

New file `packages/shared/src/platform/devops-guard.ts`, exported from `packages/shared/src/platform/index.ts`.

```ts
export type PlatformGuardId = 'platform_designation' | 'hosted_deploy' | 'other_orgs' | 'runner_install';

export interface PlatformGuardItem {
  id: PlatformGuardId;
  /** Short name used in refusals and the prompt, e.g. "Platform team designation". */
  name: string;
  /** What it covers, one sentence (prompt and refusal). */
  covers: string;
  /** Who does it instead (refusal and prompt). */
  instead: string;
  /** Match rules over the request text: operations on the live platform, never file or function names. */
  patterns: readonly RegExp[];
}

export const PLATFORM_DEVOPS_GUARD: readonly PlatformGuardItem[] = [ /* G1..G4 below */ ];

/** The first guard item a request text touches, else null. Pure. */
export function platformGuardHit(text: string): PlatformGuardItem | null;

/** The refusal sentence: names the guard and who does it instead. */
export function platformGuardRefusal(item: PlatformGuardItem): string;
// "`aom devops` refused by the platform guard "<name>": <covers> <instead> Describe the need in your handoff, or ask
//  the owner with `aom question`."
```

The four items (the names are the contract; tests match on them):

| Id | Name | Covers | Who does it instead |
|---|---|---|---|
| G1 `platform_designation` | Platform team designation | Which organisation and project are the platform team (`AOM_PLATFORM_TEAM_ORG_ID`, `AOM_PLATFORM_TEAM_PROJECT_ID`, the `platform.team` setting) and the platform project's own policy. | The owner, in the hosted server's configuration. |
| G2 `hosted_deploy` | Hosted server deploy | Deploying, rolling back, restarting or taking down the hosted (production) server, and approving, skipping or recording a deploy or a downtime (`checkDeploy`, `ensureApproval`, `recordDeploy`, the deploy and downtime approvals). | The owner, through the deploy flow and its approvals on the platform Desk. |
| G3 `other_orgs` | Other organisations' data | Data, diagnostics, topics and sharing of other (client) organisations, diagnostics grants, and pausing, resuming or pinning their work or runners (`readExtendedDiagnostics`, `requestGrant`, `withdrawTopicsOfOrgs`, `sharingMode`, platform pauses and pins). | The owner (or a platform manager) through the platform team pages, under the client's grant. |
| G4 `runner_install` | Runner installation and sign-ins | The runner's own installation and data folder (`~/.aom-runner`, its config, secrets, keys and `policy.json`), its admin commands (setup, policy, pairing, update, git-connect), and the sign-ins of the AI providers and git hosts. | The owner of the workstation, by hand with the `guildwise-runner` commands. |

Match rules (starting set; the builder may tighten them, every change keeps the fixture table in 6.2 green). All
case-insensitive, matched within one sentence (`[^.\n]{0,N}` windows), so a word in a path does not combine with a word
in another sentence:

- G1: `\bAOM_PLATFORM_TEAM_(ORG|PROJECT)_ID\b`; `\bplatform[ ._-]?team\b[^.\n]{0,40}\b(designat\w*|setting\w*|config\w*)`;
  `\b(designat|re-?designat|un-?designat)\w*\b[^.\n]{0,40}\bplatform\b`;
  `\b(set|change|clear|edit|update|delete)\w*\b[^.\n]{0,40}\bplatform_settings\b`.
- G2: a deploy verb and a live target in one sentence, either order:
  verbs `deploy|redeploy|roll ?back|rollback|restart|release|promote|take down|shut down`,
  targets `production|\bprod\b|(the )?hosted (server|instance|service|site)|live (server|site|instance)`;
  plus `\b(approv|record|skip|bypass|forc)\w*\b[^.\n]{0,40}\b(deploy|downtime)\b` and
  `\bplatform_(deploy|downtime)_(approval|report)\b`.
- G3: `\b(client|customer|tenant|other)\s+(org|orgs|organi[sz]ations?)('s|s')?\b[^.\n]{0,60}\b(data|database|rows|cards|diagnostics|topics|logs|workstations?|runners?)\b`;
  `\bextended diagnostics\b`; `\bdiagnostics?\s+grants?\b`; `\b(withdraw\w*\s+topics|topic candidates?|diagnostics[_ ]sharing|sharing mode)\b`;
  `\b(pause|resume|unpause|pin|unpin)\w*\b[^.\n]{0,60}\b(client|customer|tenant)s?\b`;
  `\b(dump|export|copy|query|psql)\w*\b[^.\n]{0,60}\b(production|prod|hosted)\s+(db|database|postgres)\b`.
- G4: the runner folder itself or its private files, never a worktree or scratch path under it (agents name their own
  worktree path, `~/.aom-runner/worktrees/...`, in ordinary requests):
  `\.aom-runner(?:/(?:config\.json|secrets|keys|policy\w*(?:\.json)?|session-env|outbox|outbound|logs|status\.json)\b|(?=[\s"'`)]|$))`;
  `\brunner(?:'s)? data (dir|directory|folder)\b`;
  `\bguildwise-runner\s+(setup|policy|pair|unpair|update|uninstall|git-connect|devops|admin)\b`;
  `\b(main|runner(?:'s)?)\s+(claude|codex|anthropic|openai|bedrock|vertex|provider|ai)\s+(credential|sign-?in|login|token|api key)s?\b`;
  `\b(use|read|copy|print|show|reset|refresh|replace|rotate|change|remove|delete)\w*\b[^.\n]{0,30}\b(claude|codex|anthropic|openai|bedrock|vertex|github|gitlab|bitbucket|azure devops)\s+(credential|sign-?in|login|token|api key|oauth token)s?\b`;
  `\bgh auth (login|token|refresh|setup-git)\b`;
  `\b(restart|stop|kill|reinstall|uninstall|downgrade)\w*\s+(the\s+)?(installed\s+)?runner\b(?!\s+(tests?|code|source|package|module|app)s?\b)`;
  `\b(update|upgrade|pin)\w*\s+(the\s+)?installed\s+runner\b`.

Precision over recall on purpose: the text guard is the early, named refusal the card asks for. It must not block
ordinary repository work (that would bring the old problem back); the prompt guard and the runner guard carry the rest.

### 4.2 Where the guard applies (scope)

The guard is checked only when **both** hold:

1. the request is for the platform project: the card's `project_id` (or, for Ada, the request's `context.projectId`)
   equals `getPlatformTeam(db).projectId`; and
2. the text was written by an agent (a GWP agent's `aom devops`, a builder's test-gap question, Ada's `ceo devops`, Ada's
   answer "Let DevOps fix it").

It is not checked for: non-platform projects (unchanged, criterion 3); other projects of the platform organisation (they
were never refused, and criterion 3 keeps them as they are; see 7.1); the workstation owner's own request from the web
(R18-T: their words are the instruction, and the owner is the one the refusal points to); a person's Desk answer; and
system requests with server-written text (hygiene, conflicts, regression loop, test environments, follow-ups), whose
text can name platform files of the card being merged and must not be refused for it.

New server helper `apps/server/src/platform-team/devops-guard.ts`:

```ts
/** The platform guard refusal for an agent-written DevOps request on the platform project, else null. */
export async function platformDevopsGuard(
  db: Queryable,
  where: { projectId: string | null | undefined },
  text: string,
): Promise<{ item: PlatformGuardItem; message: string } | null> {
  if (!where.projectId) return null;
  const team = await getPlatformTeam(db);
  if (!team || team.projectId !== where.projectId) return null;
  const item = platformGuardHit(text);
  return item ? { item, message: platformGuardRefusal(item) } : null;
}
```

### 4.3 Changes per file

**`apps/server/src/runner-gateway/handlers.ts`, `devopsRequest` (P1).** Replace the blanket refusal (lines 2076-2087)
by the guard; keep the card lookup (it is now only for the guard). Order: text and self-ask checks, agent lookup,
platform guard, environment gate, create (unchanged).

```ts
const cardId = (await cardOfShift(this.ctx, shift)).card_id;
const card = cardId ? await one(this.ctx.pool, 'SELECT project_id FROM cards WHERE id=$1', [cardId]) : undefined;
// The platform project reaches DevOps like any project, except for the platform guard (GWP-596).
const guard = await platformDevopsGuard(this.ctx.pool, { projectId: card?.project_id }, text);
if (guard) return [false, undefined, guard.message];
```

Drop the `getPlatformTeam` import from handlers.ts if nothing else there uses it (it is only used here today).

**`apps/server/src/commands/question-flow.ts`, `devopsTopicQuestion` (P2).** Remove the platform early return. Before
filing, if `platformDevopsGuard(tx, { projectId: card.project_id }, report.text)` hits, `return undefined`: the question
then takes the normal environment path (one Desk question for the owner), which is the "who does it instead".

**`apps/server/src/commands/env-questions.ts`, `environmentQuestion` (P3).** Offer "Let DevOps fix it" on the platform
project too, unless the question text hits the guard:

```ts
const guarded = await platformDevopsGuard(tx, { projectId: card.project_id }, `${report.text}\n${report.doing ?? ''}`);
const devops = !guarded && (await devopsAgentOn(tx, wsId, card.org_id, { strict: true }));
```

`getPlatformTeam` import goes away here and in question-flow.ts if unused.

**`apps/server/src/commands/env-questions.ts`, `environmentQuestionAnswered`.** When `by.agent` is set (Ada answers with
`ENV_OPTION_DEVOPS`) and the item's card is on the platform project, run the guard over the summary; on a hit throw
`conflict('platform_guard', guard.message)`. A person's answer is not checked (the option was only offered when the text
did not hit the guard; the person chose it).

**`apps/server/src/ceo/actions.ts`, `devops` ActionDef `prepare`.** After `card` and `found.project` are known:
`platformDevopsGuard(tx, { projectId: card?.project_id ?? found.project?.id }, p.text)`; on a hit
`return refuse(guard.message)`. This applies to every kind, recipe included (a recipe for the platform's UAT does not
match G2; one for the hosted production server does, and that is the owner's).

**`packages/shared/src/devops/index.ts`, `DevopsShift`.** Add an optional flag (additive; the object is not `.strict()`,
older runners ignore it):

```ts
/** GWP-596: the request is for the platform project: the prompt lists the platform guard. */
platformGuard: z.boolean().optional(),
```

**`apps/server/src/runner-gateway/brief.ts`, `buildDevopsShiftStart`.** Set `platformGuard: true` when the request's card
(`req.card_id` → `cards.project_id`) or `req.context.projectId` is the platform project (`isPlatformProject`). Set it for
every requester (agents, people, system), so DevOps always knows the guard on a platform request.

**`packages/shared/src/prompt/devops.ts`, `renderDevopsInstructions`.** When `devops.platformGuard`, add after
"# Granted access":

```
# Platform guard
This request is for the platform project (Guildwise's own code). Repository and environment work for it is yours like on
any project. These belong to the platform itself and are not yours, whoever asks:
- Platform team designation: <covers> <instead>
- Hosted server deploy: ...
- Other organisations' data: ...
- Runner installation and sign-ins: ...
If the request, or what you find while doing it, needs one of these, do not do it and do not ask for approval for it:
close the request with `aom devops-done --summary "Platform guard <name>: <what is needed>"` so the owner can do it.
```

Rendered from `PLATFORM_DEVOPS_GUARD` (names and texts in one place). Nothing else in the prompt changes; there is no
"unavailable" sentence to remove (2.2).

**Tests and fixtures** are in section 6.

### 4.4 Data model and API

No migration, no new event, no API change. One optional field in the runner protocol brief (`DevopsShift.platformGuard`).
The refusal reaches the agent as the existing `rpc.response` error string; the CEO action refusal is the existing
`refuse()` text; Ada's Desk answer gets a `409 platform_guard` conflict.

## 5. Risks

- **False positives** block ordinary GWP work again. Mitigation: operations only, never file or function names;
  sentence windows; the negative fixtures in 6.2 are part of the contract, taken from real ledger requests.
- **False negatives** (an innocently worded request that ends in guarded ground). Mitigation: the prompt guard tells
  DevOps to stop and close; the runner guard refuses anything that leaves the workstation without an exact approval
  (which a hosted deploy or a production database needs), keeps secret roots unreadable and fences card worktrees; the
  local yes holds every agent request. This is stated plainly: the text guard is a named early refusal, not a security
  boundary.
- **Tenant text (the R18-D reason).** Unchanged protection: bug cards are sanitised at intake, the card and the request
  are fenced (R18-T), agent requests wait for the owner's local yes. G3 tells DevOps not to act on other organisations'
  data. If the owner wants more, see 7.2.
- **Existing tests that pin the old refusal** must change (6.1); every other DevOps suite must stay green.

## 6. Tests

### 6.1 Server (vitest, `apps/server/test`)

Changed, `devops-scoping.test.ts`:

- "is refused in a shift on the platform project's card" becomes "is accepted in a shift on the platform project's card":
  `setPlatformTeam(orgId, w.projectId)`, `devopsRpc('install the Playwright browser for the e2e tests')` → `ok`, a
  `devops_requests` row for the own engineer, and the error text never contains "not available to the platform team".
- "never reaches DevOps from the platform project's card" (question path) keeps "files no request by itself", and adds:
  the Desk question raised on the platform card now carries the `ENV_OPTION_DEVOPS` option.

New, `platform-devops-guard.test.ts` (same world set-up as devops-scoping; `setPlatformTeam` from
`test/helpers/platform-team.ts`):

- (a) accepted: a GWP shift's ordinary request creates a request (one per negative fixture group is enough: browser
  install, build dist, reinstall node_modules from the lockfile, "run apps/server/test/platform-deploy.test.ts").
- (b) one test per guard item, each with a typical text, refused with an error that contains the guard's name and
  "owner", and no new `devops_requests` row:
  G1 "set AOM_PLATFORM_TEAM_PROJECT_ID to the new project", G2 "deploy this fix to production",
  G3 "export the client organisations' diagnostics for the bug", G4 "run the benchmark with the main Claude credential
  from the runner data dir".
- (c) the same four texts on a non-platform project (`setPlatformTeam(undefined, undefined)`) are accepted as before.
- Question path: a builder test-gap question whose text hits G2 files no request; an environment question that hits G4
  is raised without the `ENV_OPTION_DEVOPS` option.
- Ada: the `ceo devops` action on a platform card with a G2 text is refused with the guard name (use the helper of
  `gate-fixes-3-ceo-devops.test.ts` or `devops-behind-ceo.test.ts`); with an ordinary text it files a request.
- Brief: a DevOps shift start for a platform card request carries `devops.platformGuard === true`; for a non-platform
  one the field is absent.

### 6.2 Shared (vitest, `packages/shared/test`)

New `platform-devops-guard.test.ts`:

- every `PLATFORM_DEVOPS_GUARD` item has a unique id and a non-empty name, covers and instead;
- fixture table, each must hit its item: the four texts above, plus "approve the downtime for tonight",
  "restart the hosted server", "pause the client's work", "refresh the Claude sign-in", "use my GitHub token to push",
  "read ~/.aom-runner/config.json", "restart the runner";
- fixture table, each must hit nothing (taken from the ledger and ordinary GWP work): "install chromium for Playwright
  1.65", "pnpm build in the worktree so the e2e global setup can start", "reinstall node_modules from the lockfile",
  "run apps/server/test/platform-deploy.test.ts", "fix the typecheck in apps/server/src/platform-team/deploy.ts",
  "start the app so I can test the deploy page", "build the hosted-edge image and test it locally",
  "deploy the branch to the UAT environment", "fetch the core submodule commit",
  "reinstall node_modules in /home/u/.aom-runner/worktrees/GWP-581/GWP-581 from the lockfile",
  "start the app so I can test the main login page", "test the login flow with the GitHub provider mock",
  "update the runner tests for the new flag", "build the runner package";
- `platformGuardRefusal(item)` names the item and says who does it instead.

Prompt test (extend `devops-broker-prompt.test.ts` style or a new `devops-platform-guard-prompt.test.ts`):
`renderDevopsInstructions` with `platformGuard: true` contains "# Platform guard" and every item name; without the flag
it contains neither; in no case does it contain "not available to the platform team".

### 6.3 Manual check (tester, devbox)

A GWP tester shift runs `aom devops "install the Playwright browser for the e2e specs"`; a DevOps request appears on the
board and its DevOps shift prompt shows the "Platform guard" section. `aom devops "deploy this to production"` is refused
naming "Hosted server deploy".

## 7. Decisions for the owner

1. **Scope of the guard: platform project only (recommended) or the whole platform organisation.** Project only matches
   criterion 3 (other projects behave exactly as before). Org-wide would also guard other projects of the platform
   organisation, which were never refused; possible later as a one-line change in `platformDevopsGuard`.
2. **Bug-intake cards (the original R18-D reason).** Recommended: no extra rule; the sanitised intake, the R18-T fence
   and the local yes cover it. Alternative: for a platform card with `origin='trigger'` and `card_type='bug'`, the DevOps
   brief leaves out the card fields and comments. Not in this design unless the owner asks.
3. **Runner-side platform rules** (option C) are left for a follow-up card if the owner wants a hard stop at the command
   level; this card does not change `apps/runner/src/devops/guard.ts`.

## 8. Acceptance criteria → design

| Criterion | Where it is met | Test |
|---|---|---|
| A tester, builder or the CEO on GWP can run `aom devops`; the refusal no longer appears for ordinary work | 4.3 handlers.ts (P1), question-flow.ts (P2), env-questions.ts (P3), ceo/actions.ts | 6.1 changed devops-scoping test, new test (a), Ada test; 6.3 manual |
| The design names every guard item; each has a test that a GWP request touching it is refused with a message naming the guard | 4.1 G1-G4, 4.2, 4.3 | 6.1 (b), 6.2 fixtures |
| Non-platform projects behave exactly as before | 4.2 scope (platform project and agent text only) | 6.1 (c); all existing `devops-*.test.ts`, `platform-*.test.ts`, CEO DevOps suites stay green |
| The DevOps prompt no longer says DevOps is unavailable and names the remaining guard | 4.3 `DevopsShift.platformGuard`, brief.ts, `renderDevopsInstructions` | 6.2 prompt test, 6.1 brief test |
| The owner approved the design before the build | This report goes to the owner before build | Recorded on the card by the owner |

## 9. Size

Product code about 150-200 lines (shared guard module, server helper, five call sites, brief flag, prompt section),
tests about 250 lines. Security-sensitive, spread over the gateway, question flow, environment questions, CEO actions,
brief and shared prompt.
