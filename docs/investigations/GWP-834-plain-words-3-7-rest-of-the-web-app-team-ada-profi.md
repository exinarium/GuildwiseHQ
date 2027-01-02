# GWP-834: plain words in the rest of the web app (Team, Ada, profiles, all other pages)

Status: design, ready to build. Base commit `0cde6cfa4`.

## 1. The question

The 2.0 word table (vault `gw2-01-spec.md` section 4) renames five product words. Only the new pages use the new words. This card rewrites every text a person can read in the web app, **except** Help (GWP-832) and the Computers area (GWP-833). It also covers the shared texts that the web shows. The new words are:

| Old word (technical name) | New word in the product |
| --- | --- |
| workstation | computer |
| runner, installer | the Guildwise app |
| sandbox, dedicated user, distro | private space |
| Agents (the group, as a name or label) | Team |
| CEO agent ("the CEO", "your CEO") | the CEO's own name, or **Ada** when no name is set |
| Standard profile | Balanced (Strict stays Strict) |

How the card has to be done:
- Only the texts change. Behaviour, routes, identifiers, API fields, database values, command names, flag names and file names do not.
- Each sentence is rewritten so it reads naturally. A blind find-and-replace is not acceptable.

## 2. Findings

### 2.1 How big the change is

I wrote a read-only scanner using the TypeScript compiler API (Appendix A). It lists every string literal, template piece and JSX text that contains an old word and reads like prose. It skips imports, keys, paths, `help/`, `components/workstations/`, tests and mocks.

| Area | Texts with an old word | Notes |
| --- | --- | --- |
| `apps/web/src` (excluding help, components/workstations, tests) | **827** in ~230 files | Mostly "workstation" and "runner". Some hits are commands (`guildwise-runner …`) that stay. |
| `apps/web/src/whats-new/entries/*.md` | **~240 occurrences in 73 entries** | 86 workstation, 55 runner, 20 installer, 11 sandbox, 16 "the CEO", 9 "Agents" |
| `packages/shared/src` (people-facing parts only) | ~150 of 330 hits | The rest are prompts and texts for agents. Those are out of scope. |
| Web unit tests that mention an old word | 216 files | Many hits are only ids or fixtures. The failing ones show which tests need new texts. |
| E2E specs with an old word in a visible-text assertion | 37 candidate specs | See section 6.6 |

The files with the most hits:
- `lib/tour.ts` (24), `pages/Agents.tsx` (22), `pages/WorkstationApprovals.tsx` (21), `lib/installer-guide.ts` (16), `components/environments/ReleaseSigning.tsx` (16).
- `capabilities/HirePackTeamDialog.tsx` (15), `GitConnections.tsx` (14), `pages/OrgProviders.tsx` (14), `capabilities/PacksTab.tsx` (14), `integrations/AiRuntimeSection.tsx` (13).
- `capabilities/MyCapabilitiesTab.tsx` (12), `platform/SecuritySettingsPanel.tsx` (11), `ClaudeAccountPanel.tsx` (11).
- `pages/Integrations.tsx`, `lib/storage.ts`, `lib/schedules.ts`, `ceo/AuthorityTab.tsx` (10 each).
- In shared: `integrations/registry.ts` (44, the Integrations page texts), `models/runtimes.ts` (22), `security/local-steps.ts` (12), `ceo/policy.ts` (part), `preflight/fixes.ts`, `setup/office.ts`, `safety.ts`, `desk/choices.ts`, `api/push.ts`, `devops/switch-places.ts`, `forms/offline.ts`, `api/agents.ts`.

This is a large card: more than 1,000 texts and roughly 2,000 to 3,000 changed lines, including tests. It is recorded as large risk.

### 2.2 What is already done

- **Navigation.** `components/shell/nav-config.ts` already says **Team** (`/team`) and **Computers** (`/settings/computers`). The old words stay only in `aliases` (search terms, not visible), which is correct. The one left over is the `CEO` entry (line ~200, `label: 'CEO'`).
- **Team page.** `pages/Team.tsx` uses `components/team/words.ts`, with `TEAM_TITLE = 'Team'` and `MANAGE = 'Manage the team'`. The old `/agents` page still has the title **"Agents"** (`pages/Agents.tsx:149`).
- **Standard profile.** No visible "Standard profile" is left in the web. The `standard` hits are a research depth (`ResearchThisDialog`) and "Standard picture" (blog), which are plain English. `packages/shared/src/safety.ts` already says Balanced and Strict. Nothing changes here, but the test (section 6.5) checks it.
- **Service worker.** `apps/web/public/sw.js` has no old word. Its own texts are Desk and decision words, and the notification title and body come from the server push, which is GWP-835. Nothing changes; it is only checked.
- **Public form.** In `public-form/messages.ts`, `runner_online` and `runner_offline` are error **codes** (they stay). The sentences are already plain. Nothing changes.

### 2.3 The CEO name: how the web gets it today, and the gap

- `components/ceo/useCeoName.ts` reads `GET /api/ceo/status`. That is an **Owner/Admin-only** endpoint, so it is enabled only for those roles. It falls back to **`'your CEO'`**.
- Other places have their own fallbacks:
  - `'The CEO'`: `DeskCeo.ceoName`, `lib/discovery.ts`, `DiscoverySession.tsx`, `DiscoveryConversation.tsx`, `QuestionCard.tsx`.
  - `'the CEO'` / `'CEO'`: `CeoDecisions.tsx`.
  - `'your CEO'`: `pages/CeoChat.tsx`.
- Some data already carries the name: `DeskItemDto.ceo.agentName`, `ceoDecision.ceoName`, `DiscoveryStateDto.ceoName` and the CEO chat state `agentName`.
- **Gap.** A Member has no source for the name, but members do read CEO texts: the tour, What's new, desk notes, the palette and hire dialogs. The card says "always the configured name, never a hard-coded 'Ada' where a name is set". Today a member in an organization whose CEO is called "Max" would see "Ada".
- `packages/shared/src/ceo/decided-for-you.ts` already sets the convention: **write the text with "Ada" and swap in the real name with `withCeoName(text, name)`**. It uses `s.replaceAll('Ada', name)`, which also hits words that *contain* "Ada" (for example "Adapter", "Adaptive"). The function must match the whole word only.
- `packages/shared/src/ceo/involvement-words.ts` has `INVOLVEMENT_PAGE_TITLE = 'Ada'` and `noCeo: 'Your CEO is being set up.'`.
- The server's own fallback is `'Ada'` (`ceo/report.ts`, `ceo/key-chat.ts`), so the web should use the same fallback.

### 2.4 Boundary with the sibling cards

| Card | Owns | Relation to this card |
| --- | --- | --- |
| GWP-832 (same group) | `apps/web/src/help/**`, `components/help/**`, glossary, help search | It already **depends on GWP-834** (its facts list 834), so it builds after this one. Use the same new words. Do not touch help files. |
| GWP-833 | Computers area: `components/workstations/**`, the computer setup, pickers and cloud computers | Has no dependencies. **This card now depends on GWP-833** (recorded): it merges first, and then this card cleans everything that is left outside help. This removes the file-ownership question for pages such as `pages/settings/SettingsComputers.tsx`, `pages/WorkstationApprovals.tsx`, `pages/WorkstationDevopsLog.tsx`, `pages/SetupHub.tsx`, `lib/installer-guide.ts`, `components/session/WorkstationPicker.tsx` and `components/WorkstationSignIns.tsx`. |
| GWP-835 | Server e-mails, push and installer output | Push titles and bodies are written by the server. This card does not touch `apps/server` texts (one small field addition only, section 4.2). |
| GWP-836 / GWP-837 | Messages of the Guildwise app (runner) and the desktop app | **Shared texts in `packages/shared` that the web shows are owned by this card.** Where the desktop or runner shows the same constant (for example `involvement-words.ts`, `safety.ts`), this card's change is what they show, and 836/837 must not reword those constants again. |
| GWP-838 | The automatic check | Takes its allowed-exception list from section 5. |

**Gap found, not in this card or any sibling.** Texts that the **server** writes and the web only displays are not covered. Examples are Desk item titles and API error messages (about 26 `title:`/`message:` literals in `apps/server/src` contain "workstation"). This is suggested on the backlog (see the handoff). It is outside this card's scope ("web app texts").

## 3. Options

**A. Word swap with sed.** This is rejected by acceptance criterion 3, and it would break commands, file names, codes and ids.

**B. Rewrite by hand, file by file, with the scanner as the checklist (chosen).** Each batch is one commit with its tests passing. Texts are rewritten where they are written today, and no new central words file is created. This follows the repository's convention: words live in the component, or in a local `words.ts` where one already exists (`team/words.ts`, `crew/words.ts`, `health/words.ts`, `ai-capacity/words.ts`, `new-project/words.ts`, `ai-signin/words.ts`). A central file for 800 texts would be a large refactor that the card does not ask for.

**C. A central dictionary, with `t('workstation')`-style keys.** This is rejected. It is an i18n refactor, it changes far more code, and it cannot produce sentences that read naturally (articles, plurals, verbs).

For the CEO name:

**CEO-1. Keep the admin-only status and use 'Ada' for members.** No server change, but members in a renamed organization see the wrong name. That breaks AC2.

**CEO-2. Add `ceoName` to the active organization in `GET /api/auth/me` (chosen).**
- What it is: one additive, nullable, read-only field, filled by a single query in the server.
- Why it is safe: members already see every agent's name, the CEO included, on Team and the Org chart, so the field exposes nothing new.
- What it gives: one source for every role, already loaded on every page and cached.
- How it fits the card's rule that behaviour does not change: no route, field or value is renamed. This is the smallest addition that makes AC2 hold for every role.

## 4. Design

### 4.1 The phrasing guide (apply it per sentence)

**General rules**
- Rewrite the sentence and do not just swap the word. Fix the articles ("an unsandboxed workstation" becomes "a computer without a private space"), plurals and verbs.
- Keep the text short and plain. Do not add new information.
- Never change what is inside a command, flag, file name, path, environment variable, error **code**, id, route or query key. Text inside a `<code>`, a `LocalCommand` or other copy box, or `backticks` stays as it is, for example `guildwise-runner git-connect github`, `RUNNER.md`, `~/.claude-gw-work`, `secrets/claude.json` and `/usr/bin/sandbox-exec`.
- Data stays as it is: agent names, role names from the database (the built-in role called "CEO" in Roles & workflows), and names the user typed.
- A third-party product's own words stay, because they mean something else: "GitHub Actions runner" / "self-hosted runner", "test runner", "Homebrew, the standard tool installer for Macs", "Windows Installer", a provider's "sandbox" environment.
- `aliases` in `nav-config.ts` and the palette search keywords **keep** the old words, so that searching "workstation", "runner" or "agents" still finds the page. They are not visible text (they match acceptance criterion 4 of the parent card).

**Per word, with real examples from the code**

| Today | Rewritten |
| --- | --- |
| "This workstation was not found, or it is not yours." | "This computer was not found, or it is not yours." |
| "The workstation is offline. Start its runner and try again." | "The computer is offline. Start the Guildwise app on it and try again." |
| "This runner is too old to do that from here. Update it, or use the terminal command." | "The Guildwise app on this computer is too old to do that from here. Update it, or use the terminal command." |
| "Runner too old: update it to 0.1.58 or later to use this account." | "The Guildwise app is too old: update it to 0.1.58 or later to use this account." |
| "Update the runner on this workstation to 0.1.58 or later to use accounts." | "Update the Guildwise app on this computer to 0.1.58 or later to use accounts." |
| "Workstation default" / "Main account (each workstation's own)" | "Computer's default" / "Main account (each computer's own)" |
| "Add a workstation" / "You have no workstation yet, and agents need one to run." | "Add a computer" / "You have no computer yet, and your team needs one to work." |
| "secrets/git-tokens.json, sealed (encrypted) with the runner key, this workstation only." | "secrets/git-tokens.json, sealed (encrypted) with the Guildwise app's key, on this computer only." |
| "Warning: no OS sandbox." | "Warning: no private space." |
| "Run the runner in WSL2 to sandbox it." (`lib/sandbox.ts`) | "Run the Guildwise app in WSL2 to give it a private space." |
| "Confirm below that you accept hiring onto an unsandboxed workstation." | "Confirm below that you accept hiring onto a computer without a private space." |
| "That workstation cannot sandbox agents, so nothing was hired. Pick another workstation." | "That computer cannot give agents a private space, so nothing was hired. Pick another computer." |
| "The agent is retired, its sandbox is wiped and its record is kept." | "The agent is retired, its private space is wiped and its record is kept." |
| "Writable paths outside the agent sandbox (one per line)" | "Writable paths outside the agents' private space (one per line)" |
| "The installer uses apt to add git, bubblewrap and socat." | "The Guildwise app uses apt to add git, bubblewrap and socat." |
| `PageHeader title="Agents"` (`pages/Agents.tsx`) | `title={MANAGE}` ("Manage the team", the same words as the link on `/team`) |
| "Discuss this with your CEO" / "Paused by the CEO" / "Manage on the CEO page" | "Discuss this with Ada" / "Paused by Ada" / "Manage on Ada's page" (written with "Ada" and passed through `withCeoName`) |
| "The CEO is still answering. Wait for the reply, …" | "Ada is still answering. Wait for the reply, …" (through `withCeoName`) |
| Nav entry `label: 'CEO'` | the CEO's name (`opts.ceoName ?? 'Ada'`), with `aliases: ['CEO']` |
| "CEO decision · {name}" (`CeoDecisions.tsx`) | "Decided by {name}" |
| "Platform → Runners" (platform tour, `PlatformRunners.tsx`) | "Guildwise apps" ("Guildwise apps check this server once a day and update themselves.") |

**"Agents" means Team only as a group name.** A title, nav entry, section heading, tab or "your agents" that names the group becomes "Team" or "your team". A plural of individual agents stays: "3 agents", "Agents read the ledger before they ask", "Move all agents from this computer", "No agents hired yet". When in doubt, ask whether the word could be replaced by "the team" without changing the meaning. If it can, use "the team".

**Pronouns.** Where you touch a sentence that refers to the CEO as "she" or "her", repeat the name instead. The customer's CEO may have another name. Example (`DECIDED_FOR_YOU.cantUndoLead`): "…and she will do that next time" becomes "…and Ada will do that next time".

### 4.2 CEO name: one source, one fallback

1. **`packages/shared/src/ceo/decided-for-you.ts`**
   - Add `export const DEFAULT_CEO_NAME = 'Ada';`. The server's `'Ada'` fallbacks may adopt it later; that is GWP-835's choice and not required here.
   - Make `withCeoName` match the whole word only:
   ```ts
   export const withCeoName = (s: string, name: string): string => (name ? s.replace(/\bAda\b/g, name) : s);
   ```
   - Unit test: "Adapter" is unchanged, "Ada's note" becomes "Max's note", and an empty name returns the text unchanged.
2. **`packages/shared/src/api/orgs.ts`**: add to `ActiveOrgSchema`, after `simulation`:
   ```ts
   /** The name of the organization's CEO agent (Ada by default); null when none is hired. Shown in texts. */
   ceoName: z.string().nullable().default(null),
   ```
   `.default(null)` keeps older servers, the MSW mocks and every existing fixture valid.
3. **`apps/server/src/orgs/summary.ts` `activeOrgDto`**: fill it with one query, reusing the join that `push/ceo-name.ts` already uses:
   ```sql
   SELECT a.name FROM ceo_settings cs JOIN agents a ON a.id = cs.agent_id WHERE cs.org_id = $1
   ```
   Give it to every role. Add a server unit test: a member's `me` carries the name, and an organization without a CEO gives `null`.
4. **`apps/web/src/components/ceo/useCeoName.ts`**: read `useMe().data?.activeOrg?.ceoName ?? DEFAULT_CEO_NAME`.
   - Keep the `enabled` parameter, so the callers do not change, but it no longer gates a request. Remove it only if every caller is updated in the same commit.
   - Callers: ChatPanel, DevOpsPanel, AskDevOps, DeskCeo.
   - Remove the `'your CEO'` fallback.
5. Replace the local fallbacks with `DEFAULT_CEO_NAME`, and prefer the DTO name where the DTO has one:
   - `DeskCeo.ceoName`, `lib/discovery.ts`, `DiscoverySession.tsx`, `DiscoveryConversation.tsx`, `QuestionCard.tsx`
   - `CeoDecisions.tsx` (`'the CEO'`, `'CEO'`)
   - `pages/CeoChat.tsx` (`'your CEO'`), `MobileTabBar.tsx` ("Ask or tell your CEO something." becomes "Ask or tell {name} something.")
6. **Refresh after a rename or hire.** The CEO rename or hire (PersonaTab / the CEO hire mutations in `api/queries/ceo.ts`) must also invalidate the `me` query, so the new name shows at once. Check which mutation renames the agent and add the `me` key to its `onSuccess` invalidation.
7. **Static texts in `.ts` files** (for example `lib/tour.ts` and `ceo/policy.ts` people texts): write "Ada" in the text and pass it through `withCeoName(text, ceoName)` where it is rendered.
8. **Static markdown (What's new entries).**
   - Write "Ada" in the entry.
   - In the What's new renderer (`components/whatsnew/**`), pass the entry's text blocks through `withCeoName` with `useCeoName()` before they render: one place, every entry.
   - Check that the `body` used in tests and the release page stays raw. Swap only at render time.
   - The release page (`release` field, public) has no organization, so it shows "Ada".
9. **The nav `CEO` entry.** Add `ceoName?: string` to `NavOptions`, use `label: opts.ceoName ?? 'Ada'` and `aliases: ['CEO']`. Pass it in from `useNav.ts` (the same hook that already passes `canManage` and the terms).

### 4.3 Shared texts: which ones change

**These change** (in `packages/shared/src`, when the web renders them):
- `integrations/registry.ts` (Integrations page), `models/runtimes.ts`, `models/backends.ts`, `models/direct.ts`, `models/private-endpoints.ts`
- `security/local-steps.ts`, `preflight/fixes.ts`, `setup/office.ts`, `setup/windows.ts`, `safety.ts`, `desk/choices.ts`, `desk/owner-word.ts`
- `api/push.ts` (labels of the push settings), `api/agents.ts`, `api/cloud.ts`, `api/board.ts`
- `devops/switch-places.ts`, `forms/offline.ts`, `ceo/involvement-words.ts` (`noCeo` becomes "Ada is being set up." through `withCeoName`), `ceo/policy.ts` (**only the labels shown on the CEO policy page**)
- `governance/index.ts`, `orgs/plans.ts`, `capabilities/*` labels, `stacks/catalogue.ts`, `cloud/cost.ts`, `bootstrap/words.ts`, `apps/index.ts`, `forge/index.ts`, `repo/*` labels shown in settings, `runs/*` and `delivery/*` texts that the web shows as labels or reasons

Before changing a shared constant, the builder checks with `aom graph impact <symbol>` or `grep` whether the web imports it. If only the runner, server or desktop imports it, leave it for GWP-835/836/837.

**These stay: texts written for agents.** That means `prompt/**`, `roles/builtin.ts` instructions, `discovery/prompt.ts`, `boardroom/prompt.ts`, `review/*`, `release/*-task.ts`, `release/docs-prep*.ts`, `cards/lean-*`, `platform/devops-guard.ts`, and the agent-facing parts of `ceo/policy.ts` ("Tell the owner…", "…is never delegated to the CEO…").

### 4.4 Build order (one commit per batch, the web suite passes after each)

0. Wait for GWP-833 to merge (dependency recorded), then run `aom git merge-main`. Re-run the scanner (Appendix A) to get the current list.
1. **CEO name plumbing.**
   - Shared `DEFAULT_CEO_NAME`, `withCeoName` whole-word match, `ActiveOrg.ceoName`, the server `activeOrgDto`, `useCeoName`, the fallbacks and the nav entry.
   - Tests: shared (`withCeoName`), server (`me` for a member and with no CEO), web (`useCeoName` with and without a name; nav label).
2. **Shell, nav, palette, tour, Home, Desk.** Files: `nav-config.ts`, `CommandPalette.tsx`, `OrgBanner.tsx`, `MobileTabBar.tsx`, `RelayOfflineCallout.tsx`, `lib/tour.ts`, `pages/Desk.tsx`, `ApprovalDeskItem.tsx`, `WorkstationHoldDeskItem.tsx` (the texts only, not the name), `PhaseDeskItem.tsx` and others.
3. **Team, Agents and hiring.**
   - `pages/Agents.tsx` (title "Manage the team")
   - `components/agents/**`, `components/team/**`, `components/crew/**`, `orgchart/**`, `capabilities/Hire*`, `SandboxWarning.tsx`, `lib/sandbox.ts`, `lib/orgChart.ts`
4. **The CEO pages.**
   - `pages/Ceo.tsx`, `pages/CeoChat.tsx`, `components/ceo/**` (including the `WorkstationsTab` texts; the file name stays)
   - `DecidedForYou`/`DeskCeo`, `GoWithAda`, `FullPowerControl` (`fullPowerText`: "Add a computer to talk to Ada.")
5. **Projects, cards and settings.**
   - `pages/ProjectSettings.tsx`, `components/*` project panels (GitConnections, RepoAccessControl, ReviewSettingsPanel, RepoSync, CommitAsPanel, ConvertProjectDialog and so on)
   - `pages/Settings.tsx`, `pages/settings/*` that 833 left, `components/settings/**`, `orgsettings/**`
6. **Integrations, accounts and models.**
   - `pages/Integrations.tsx`, `pages/OrgProviders.tsx`, `integrations/**`, `ClaudeAccountPanel.tsx`, `ProviderAccountPanel.tsx`, `McpServersPanel.tsx`, `github/**`
   - Shared `integrations/registry.ts` and `models/*`
7. **Runs, environments, delivery, storage, schedules, forms, blog, boardroom, discovery, journeys, platform pages.** The remaining components and `lib/*`, plus the remaining shared texts listed in 4.3.
8. **What's new entries.** All 73 files. Rewrite the `title:` and the body; **the file name (id) stays**, because the server remembers seen entries by id. Plus the `withCeoName` render step from 4.2.
9. **Final scan.** It must show only the allowed exceptions of section 5. Run the full web unit suite, `pnpm -r typecheck` and the shared and server tests.

### 4.5 Risks

- **Changing a code by mistake.** The risk is editing an error code, enum, query key, test id, route or `data-testid` while rewriting nearby text. Only strings that a person reads may change. `data-testid` values with "workstation" or "agents" in them stay as they are.
- **Fixtures and mocks** (`apps/web/src/mocks`, `test/`) often contain server texts. Change them only where the unit test asserts a web text that this card rewrote.
- **Conflicts.** This card touches about 250 files. Build it late (its dependency on 833 helps), and merge main before each batch.
- **Pronouns and capitals.** "computer" is lower case inside a sentence, and capitalized only as a title or label start ("Computers", "Computer default"). Write "the Guildwise app" with "the", except in a label ("Guildwise app too old").
- **Search.** Removing an old word from a visible label must not remove it from search. Keep it in `aliases` or the palette keywords.

## 5. Allowed exceptions (for this card's final scan, and for GWP-838)

An old word may remain only in these places:
1. **Commands, flags, file names, paths and environment variables** shown to a person: `guildwise-runner …`, `--choose-folders`, `RUNNER.md`, `~/.claude-gw-work`, `/usr/bin/sandbox-exec`, `secrets/*.json`, `AOM_*`. Usually these are inside `<code>`, a `LocalCommand` or other copy box, or `backticks`.
2. **Search-only words**: `aliases` in `nav-config.ts`, the palette keywords and the help search synonyms (GWP-832).
3. **Third-party product terms**: "GitHub Actions runner", "self-hosted runner", "test runner", "Windows Installer", "Homebrew … installer", a provider's "sandbox" environment, a payment-provider sandbox.
4. **Data**: names and values that come from the server or database (agent names, role names such as the built-in "CEO" role, computer names the user typed).
5. **Plain English "standard"** that does not mean the safety profile ("Standard picture", the research depth "Standard").
6. **The glossary entry** that explains the old words once (GWP-832).
7. **Identifiers**: ids, codes, keys, routes, `data-testid`, query keys and enum values. The scanner already ignores most of them.

## 6. How each acceptance criterion maps to the design

| # | Acceptance criterion | Design | Proof |
| --- | --- | --- | --- |
| 1 | No old word outside Help and the Computers area, except command or file names | 4.1 phrasing guide, 4.4 batches 2–8, 4.3 shared texts | The Appendix A scanner run in the final batch lists only section 5 exceptions. The builder pastes the final count and the remaining lines in the handoff. A small web unit test asserts the key titles: `/agents` page title "Manage the team", the nav CEO label, `SandboxWarning` text, `lib/sandbox.ts` texts. |
| 2 | The CEO's chosen name, or Ada | 4.2 (`ActiveOrg.ceoName`, `useCeoName`, `withCeoName` whole-word match, fallbacks, nav, What's new render) | Tests: `withCeoName` (shared); `me` returns `ceoName` for a member and null without a CEO (server); `useCeoName` gives the name and gives "Ada" when null; nav label; `DeskCeo`/`CeoDecisions` render the DTO name or "Ada"; a What's new entry with "Ada" renders "Max" when the name is Max. |
| 3 | Sentences read naturally | 4.1 rules and examples; no find-and-replace | Review reads the diff. The examples in 4.1 are the standard. |
| 4 | Unit tests and E2E specs updated and passing | The builder updates the unit tests that the new texts break (keeping them as strict). The tester updates the E2E specs listed in 6.6 (recorded with `aom e2e-change`). | Web, shared and server unit suites pass. The tester runs the E2E areas. |

### 6.5 Tests to add or keep (standing orders)

- **Shared**: `ceo/decided-for-you.test.ts` covers `withCeoName` whole-word matching and `DEFAULT_CEO_NAME`.
- **Server**: the `queries/me` / `orgs/summary` test covers `activeOrg.ceoName` for an owner and a member, and null without a CEO.
- **Web**:
  - `useCeoName` test (name; "Ada" fallback; no admin gating).
  - `nav-config` test (CEO entry label equals the name; `aliases` contains "CEO", "Agents", "Workstations").
  - Agents page title.
  - `fullPowerText` texts.
  - What's new CEO-name render.
  - A regression test that `safety.ts` labels are "Balanced" and "Strict".
- **Existing behaviour.** Every existing web test keeps its strictness. Only the expected strings change (ledger 7ffc02f0 set the same rule for an earlier text change).

### 6.6 E2E specs

These are candidates; the tester changes only the assertions on texts that this card rewrote:
- polish, owner-word, devops-runtimes, boardroom, office-only, storage-vault, storage-direct, storage, tour, sharing, hr, org-designer, org-chart
- safety-choice, local-code, workstation-retire, deploy-setup-journey, correct-compensation, toolbox, ceo-chat, desk-chat
- schedules, test-env-limit-wait, involvement-setup, business-card-types, settings-health, installer, sandbox
- computers-redirect, guide-screenshots, interests, desk-first-time-notice, environments, desktop-link, desktop-release, computers-uninstall, and `e2e/support/env.ts`

They are recorded for the tester with `aom e2e-change`. The builder does not edit E2E files.

## 7. Out of scope (stays)

- `apps/web/src/help/**`, `components/help/**` (GWP-832)
- `components/workstations/**` and the Computers pages (GWP-833)
- Server-written texts, push and e-mail (GWP-835)
- The Guildwise app and desktop (GWP-836/837)
- The automatic check (GWP-838)
- All identifiers, file and component names (`Agents.tsx`, `WorkstationsTab.tsx`), routes (`/agents`), API fields, DB values, `docs/`, READMEs and texts for agents

## Appendix A: the read-only scanner

Run it from a scratch folder (not committed):

```
node scan.cjs <repo>/node_modules/typescript/lib/typescript.js <repo>/apps/web/src
node scan.cjs <repo>/node_modules/typescript/lib/typescript.js <repo>/packages/shared/src
```

```js
const ts = require(process.argv[2]);
const fs = require('fs');
const path = require('path');
const OLD = /\b(workstations?|runners?|installers?|sandbox(es|ed)?|dedicated users?|distros?|ceo agent|standard profile|standard)\b|\bAgents\b|\bthe CEO\b|\byour CEO\b/i;
const skipDir = (p) => /\/(help|workstations|test|mocks|node_modules|__tests__)(\/|$)/.test(p);
function walk(d, out) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) { if (!skipDir(p + '/')) walk(p, out); }
    else if (/\.(ts|tsx)$/.test(e.name) && !/\.(test|spec)\.tsx?$/.test(e.name) && !/\.d\.ts$/.test(e.name)) out.push(p);
  }
  return out;
}
const prose = (s) => /\s/.test(s.trim()) || /^[A-Z][a-z]/.test(s.trim());
for (const root of process.argv.slice(3)) for (const f of walk(root, [])) {
  const sf = ts.createSourceFile(f, fs.readFileSync(f, 'utf8'), ts.ScriptTarget.Latest, true, f.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const visit = (n) => {
    if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) return;
    let text = null;
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) {
      text = ts.isPropertyAssignment(n.parent) && n.parent.name === n ? null : n.text;
    } else if (ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n) || ts.isJsxText(n)) text = n.text;
    if (text && OLD.test(text) && prose(text) && !/^[\/.@]/.test(text.trim()) && !/^[a-z0-9_.:\/-]+$/.test(text.trim())) {
      const { line } = sf.getLineAndCharacterOfPosition(n.getStart(sf));
      console.log(`${f}:${line + 1}\t${text.replace(/\s+/g, ' ').trim().slice(0, 200)}`);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
}
```

For the What's new markdown, use `grep -n -i -E "workstation|runner|installer|sandbox|\bAgents\b|the CEO|your CEO" apps/web/src/whats-new/entries/*.md`.
