# GWP-331: assistant knowledge pack over its limits

## Question

Two cases in `apps/server/test/assistant-pack.test.ts` fail in "Server tests (Postgres 18)" on development `26b946bfe`.
Which two, why, and how do we bring the pack back within its limits by content edits only, without raising a limit or
loosening a test?

## Findings

Measured on `26b946bfe` with the real builder (`buildIndexPack`, `buildTopicFiles`, `loadTopics`, `approxTokens` =
`ceil(chars / 4)`):

| Measure | Now | Limit (test) |
| --- | --- | --- |
| `SYSTEM_RULES` | 811 tokens (3243 chars) | - |
| `buildIndexPack()` (facts + topic index) | 5976 tokens (23903 chars) | > 3000 |
| always-on = rules + index | **6787** | > 4096 and **< 6500** |
| topic chunks (`pack/topics/*.md`) | **44** | `toHaveLength(41)` |
| largest chunk | **1220** (workstations-and-installer), **1198** (install-troubleshooting), 1075 (troubleshooting), 984 (projects) | < `budgetTokens / 2` = **1100** |
| `packDrift()` | `[]` (committed pack is up to date) | `[]` |

So the two failing cases are:

1. **"keeps the always-on text small"**: 6787 is not below 6500. Every help article adds one index line (about 35-40
   tokens), and the facts grew; the margin is gone.
2. **"keeps every chunk small enough to attach"**: it fails first on `toHaveLength(41)`: three articles were added
   since 1.10.0 (`tools.md` 2026-12-16, `phones-and-watches.md` and `integrations.md` 2026-12-17) and the count was
   not updated. Behind that assertion, two chunks are over the per-chunk cap of 1100 tokens.

"Is up to date" and the runner's assistant-pack check pass today (no drift); they will keep passing as long as the pack
is regenerated and committed with the source edits.

The always-on facts by section (chars of `docs/assistant/product-facts.md` after the maintainer notes):

| Section | Chars | ≈ tokens |
| --- | --- | --- |
| What it is | 1213 | 304 |
| Who it is for | 645 | 162 |
| How it works | 406 | 102 |
| Where the agents run | 1348 | 337 |
| Git hosts | 803 | 201 |
| What you get | 5461 | 1366 |
| Security and hosting (say only this) | 933 | 234 |
| Open source and self-hosting (say only this) | 1361 | 341 |
| Cost (say only this) | 1043 | 261 |
| **Security (1.10.0)** | **3161** | **791** |
| How to get access / The blog / What the assistant does not do | 1386 | 347 |
| `<help_topics>` block (44 lines) | 6097 | 1524 |

A chunk is the article's title, summary and, per `##` section, the **first paragraph** clipped to 290 chars
(`SECTION_CHARS`). The `keywords:` front matter is not used by the pack or by topic matching.

## Options

### Always-on text (need at least -288 tokens; aim for about -700 so the next articles fit)

| Option | Saves | Facts kept? | Verdict |
| --- | --- | --- | --- |
| A. Move `## Security (1.10.0)` to a new assistant-only topic `docs/assistant/topics/security.md` (attached by relevance), keep one line in the always-on facts | about 760 | All, in the topic; the key trust line stays always-on | **Recommended** |
| B. Move the same bullets into sections of the in-app `account-security.md` / `workstations-and-installer.md` help articles | about 790 | Partly: those articles already make the workstations chunk too big, and the in-app help is the wrong place for a curated summary | No |
| C. Trim "What you get" and other sections by wording | 200-400 realistically | Risk of losing facts the tests and users rely on | Only as a fallback |
| D. Lower `SUMMARY_IN_INDEX` or `SECTION_CHARS` in `pack-builder.ts` | any | - | Rejected: the card forbids changing the limits in the build script |

`docs/assistant/topics/` is the existing place for "topics only the assistant has" (`pricing.md` is there), it is a
declared pack input (`ASSISTANT_PACK_INPUTS`), and it does not show in a self-hosted server's Help centre.

### Oversize chunks (need -485 chars on workstations-and-installer, -395 on install-troubleshooting)

The help articles keep all their text: only the **lead paragraph** of a few long sections is split in two (a blank
line after the first sentence), so the chunk carries a one-sentence lead and the rest stays in the article below it.
Nothing is deleted from the in-app help; anchors and headings do not change.

### Topic count

The count is an exact equality. Updating 41 to the real number (45 with the new topic) is not a loosening: it stays
exact, and the parent card treats stale expectations after an intended change the same way (item 5, ci-audit).

## Recommendation and design

Content edits in four sources, one count in the test, then regenerate the pack. No code change.

### 1. `docs/assistant/product-facts.md`

- Delete the whole `## Security (1.10.0)` section (its bullets move to the new topic, below).
- In `## Security and hosting (say only this)` add one bullet, so the trust fact visitors ask most ("can you see my
  data?") stays always-on:

  ```md
  - Platform administrators cannot read an organization's projects, cards, workstations, secrets or vaults. Sign-in locks, Confirm it's you, two-factor recovery and workstation approvals are in the "Security and safety settings" help topic.
  ```

### 2. New `docs/assistant/topics/security.md` (assistant-only topic)

Every fact of the old section, one per `##` section, each lead paragraph under 290 chars so the builder does not clip
it (check: no line of `pack/topics/security.md` ends with `…`). No "two-factor" in the title or the headings, so it
does not outrank the `two-factor` article for setup questions (the selection tests check that).

```md
---
title: Security and safety settings
summary: Security since 1.10.0: the server security settings, the upgrade, sign-in locks, Confirm it's you, email recovery, what platform administrators cannot do, and the safety choices and approvals on a workstation.
keywords: [security, safety, 1.10.0, upgrade, sign-in lock, confirm it's you, recovery, platform administrator, signed runners, approvals, passkey, balanced, strict]
order: 5
---

## Server security settings {#settings}

Two server settings, "Only signed runners" and "Require two-factor login", are off by default on self-hosted installs and locked on in Guildwise Cloud. A platform administrator changes them on Platform > Security > Security settings.

## Upgrading to 1.10.0 {#upgrade}

Upgrading a self-hosted install to 1.10.0 locks nobody out with the defaults. Old runners keep working and update themselves, normally within about a day. It is announced as a breaking change for self-hosted installs.

## Guildwise Cloud sign-up {#cloud-sign-up}

Every Guildwise Cloud sign-up sets up two-factor login before anything else.

## Sign-in lock {#sign-in-lock}

5 wrong answers on an account pause sign-in for 15 minutes, doubling up to 60. A browser that signed in within 30 days still works. Resetting a password on a two-factor account needs a code or a recovery code.

## Confirm it's you {#confirm}

Sensitive actions ask "Confirm it's you" (an authenticator or recovery code, or the password without two-factor login); the answer counts for 10 minutes.

## Lost authenticator and recovery codes {#lost-codes}

Recovery is by email with a 24 hour wait, which the user can stop (a normal sign-in or the cancel link); the Owners of the user's organizations are mailed. Platform administrators cannot reset other users' two-factor login.

## What platform administrators cannot see {#platform-admins}

Platform administrators cannot read an organization's projects, cards, workstations, secrets or vaults.

## Choices at the end of the installer {#installer-choices}

The installer ends with one screen of choices, named after your organizations and projects, with the safe answer filled in: DevOps helpers outside the safety box, whether website tasks ask first, Docker, publishing, install scripts, yt-dlp video transcripts. Enter accepts them.

## Approvals on this computer {#approvals-page}

Each workstation has a private page, "Approvals on this computer", reachable only on that computer: it shows what the computer allows, lets the owner tick those choices and approve waiting items one at a time. A browser is paired once with a short code typed as a command on that computer.

## Waiting for a yes {#waiting}

Anything waiting for a yes shows one sentence, the exact command and a Copy button; the website itself never approves.

## Safety choice {#safety-choice}

Setup in the Guildwise app asks one question, "Choose how careful to be": Balanced (the terminal's Standard) or Strict. Neither is preselected, Continue waits for a click, and there is no sentence to type. "See the 12 settings behind this choice" shows what each sets.

## Changing the safety choice later {#change-choice}

Later changes of the choice or of the twelve settings (Settings, Computers, or the computer's Approvals page) need a touch of that computer's approval passkey, or guildwise-runner setup in its terminal.

## Runners decide locally {#runners}

A runner decides locally. Deploy scripts, DevOps work not started on the machine and install scripts need a yes on the workstation; the runner never has sudo.

## Passkey approvals {#passkeys}

Passkeys approve only routine items (redeploy, recipe change, test-services internet, a checksum-only environment check, or a group of these), each bound to that workstation and that exact request (same request code on the Desk and the machine).

## Signed runners {#signed-runners}

With "Only signed runners" on, older or unsigned runners are unlinked and must be reinstalled from the server's own installer. Signing is optional for self-hosters, who sign with their own key.
```

### 3. `apps/web/src/help/articles/workstations-and-installer.md` (split lead paragraphs, no text removed)

Insert a blank line after the first sentence of the lead paragraph in these five sections. The lead becomes:

| Section | Lead paragraph (rest follows as the next paragraph) |
| --- | --- |
| Health checks | "While the installer runs, this page lists the health checks as they finish: Node, git, Claude, the sandbox, Docker, yt-dlp, your repositories and server connectivity." |
| Shared package caches | "Agents of one workstation share its package caches (NuGet, npm, pnpm, pip, Gradle, Maven, Go), kept in the runner's data folder, so each package is downloaded once." |
| Git hosts | "Each repository of a project has a git host: GitHub, GitLab, Bitbucket Cloud, Azure DevOps, or a plain git server." |
| Unpairing | "If a workstation goes away (you sold the computer, decommissioned a server), go to **Workstations** and click **Unpair** on its card, then confirm." |
| Retiring a workstation | "Owners and Admins can click **Retire** on a workstation's card to hand its agents over before it goes." |

Simulated chunk: 1220 → **1054** tokens.

### 4. `apps/web/src/help/articles/install-troubleshooting.md` (same technique)

Split after the first sentence in four sections (chosen so the lead still answers the heading; "link has expired" and
"Waiting for you to run the command" are left alone because their fix is in the second sentence):

| Section | Lead paragraph |
| --- | --- |
| Windows asked me to restart | "With the Guildwise app: Windows asks for permission once, only to turn on one Windows feature, and needs at most one restart." |
| It says virtualization is off in the BIOS/UEFI (Windows) | "WSL2 runs Ubuntu in a small virtual machine, so the PC must have virtualization turned on in its firmware." |
| git is too old | "The runner needs git 2.40 or newer." |
| Approvals page could not start: another program uses port N | "Stop the other program, or run `guildwise-runner approvals port <new number>` on that computer and pair the browser again." |

Simulated chunk: 1198 → **1016** tokens.

Recommended for headroom (same commit): `apps/web/src/help/articles/troubleshooting.md` is at 1075 of 1100; split the leads of
"Main branch merge was skipped or conflicted" (lead ends "...before a card's work starts (on by default).") and
"A project says "Paused until ..."" (lead "The Claude subscription behind the project reached its session or weekly usage
limit."). Simulated: 1075 → **1010**.

Where the article text uses a list or a colon right after the first sentence, keep the list attached to the second
paragraph; the point is only that the **first** paragraph under the `##` heading is the one-sentence lead.

### 5. `apps/server/test/assistant-pack.test.ts`

Only the count, kept exact:

```ts
expect(loadTopics()).toHaveLength(45); // 1.10.0 added account-security; tools, integrations, phones-and-watches and the assistant-only security topic followed
```

The `< 6500`, `> 4096`, `> 3000`, `< budgetTokens / 2` and `> 8000` bounds stay as they are. `TOPIC_LIMITS`,
`SUMMARY_IN_INDEX` and `SECTION_CHARS` stay as they are.

### 6. Regenerate and commit

`pnpm --filter @aom/server assistant:pack`, then commit `apps/server/src/assistant/pack/index.md` and the
`pack/topics/*.md` files (one new: `security.md`) with the source edits, in one commit on the card branch.

## Expected result (simulated in design with the real builder and selector)

The draft topic above and the lead splits were run through `parseArticle`, `buildTopicChunk`, `parseChunk` and
`selectTopics` (with the new chunk added to the 44 committed ones), outside the test runner:

| Measure | Before | After | Limit |
| --- | --- | --- | --- |
| always-on (rules + index) | 6787 | **≈ 6117** (index ≈ 5306) | > 4096, < 6500 |
| new `security` chunk | - | 908, no clipped line | < 1100 |
| workstations-and-installer | 1220 | 1054 | < 1100 |
| install-troubleshooting | 1198 | 1016 | < 1100 |
| troubleshooting (optional) | 1075 | 1010 | < 1100 |
| topic count | 44 | 45 | `toHaveLength(45)` |
| sum of chunks | 20316 | ≈ 20700 | > 8000 |

Selection, with the new chunk: all 14 "puts the right article first" cases still pick the expected slug first (for
example two-factor setup → `two-factor`, then troubleshooting, account-security); the installer question keeps
`workstations-and-installer` first; "without paying" still includes `open-source-and-self-hosting`; the recovery-codes
follow-up still includes `two-factor`; weather / hello / hello on /pricing attach nothing; /pricing still lifts
`pricing`; the two "everything" questions stay at 3 topics within 2200 tokens. The new topic is picked for "What changed
in 1.10.0?", "How does the safety choice Balanced or Strict work?", "What are signed runners?" and the lock-out and
admin-reset questions. "Can your admins see my data?" matches no topic; the always-on bullet answers it. None of the
banned price/trial/licence/seat patterns appear in the new chunk.

The builder re-measures after editing (the numbers move a little with the final wording).

## Risks

- **Topic ranking.** A new chunk changes the inverse-document-frequency of every term, so the selection cases in the
  same test file (`puts the right article first for ...`, the installer, follow-up and page cases) must still pass.
  The draft keeps "two-factor", "installer pair" and "audit" out of the title and headings for that reason. The
  simulation below runs those cases against the draft.
- **Facts the tests look for** are untouched: "does not include backups", "organization of AI agents", "set up for
  software delivery by default", "customization and setup support", the cost answer, the repository address (open
  source on), no banned price/plan words (the new topic has none: no `$`, "trial", "seat", "per month").
- **The assistant loses the detail behind the split leads** (for example what happens to cards after unpairing). That
  detail was already clipped away (`…`) in most of those lines; the full article stays in the app.
- **Future growth.** Each new help article costs about 35-40 always-on tokens. After this change the margin is about
  450-500 tokens, roughly a dozen articles. A follow-up could make the index lines shorter, but that is a builder-code
  change (out of scope here).
- The server unit suite needs Postgres (`test/global-setup.ts`), so the test file cannot run in a sandbox without it;
  the numbers above come from calling the builder directly. CI ("Server tests (Postgres 18)") is the final check.
  To measure without Postgres, import `pack-builder.ts`, `prompt.ts` and `topics.ts` with
  `node --experimental-strip-types` and print `approxTokens(SYSTEM_RULES) + approxTokens(buildIndexPack())`, the
  per-chunk `approxTokens` of `loadTopics()` and `packDrift()`.

## Acceptance criteria mapping

| Criterion | Where |
| --- | --- |
| Both failing cases pass; pack ≤ 6500, always-on within its limit | Steps 1-2 (always-on ≈ 6000), steps 3-5 (chunk cap and count) |
| Limits in the test and the build script unchanged | Step 5 changes only the exact topic count; no bound or constant changes |
| The card lists what was shortened or moved | "Moved / shortened" list below (the builder copies it to the handoff) |
| No test removed, skipped or loosened; own commit | One commit; count stays an exact equality |

### Moved / shortened

- Moved out of the always-on facts: the whole `## Security (1.10.0)` section (11 bullets) into the assistant-only topic
  `docs/assistant/topics/security.md` ("Security and safety settings"); two long bullets split into two sections each.
- Kept always-on: "Platform administrators cannot read an organization's projects, cards, workstations, secrets or
  vaults", plus a pointer to the topic, in "Security and hosting (say only this)".
- Shortened in the topic chunks only (help articles keep the text): the lead paragraphs of 5 sections of
  workstations-and-installer, 4 of install-troubleshooting and 2 of troubleshooting.
