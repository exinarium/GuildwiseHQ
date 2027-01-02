# GWP-832: plain words in Help, the glossary and help search

Design for part 1 of 7 of "Plain words everywhere" (parent GWP-792). Base: `development` at 360eca71d.

## 1. The question

Rewrite everything a person reads in the in-app Help with the agreed words:

| Old word | New word |
|---|---|
| workstation | computer |
| runner, installer | the Guildwise app |
| sandbox, dedicated user, distro | private space |
| Agents (the group, the page) | Team (one agent stays "agent") |
| CEO agent | Ada, or the name the customer gave the CEO |
| Standard (and Strict) profile | Balanced and Strict |

Help search must still find the right page when someone types an old word. This must work through search data, not by leaving the old word in the visible text. The glossary explains each old word once.

Three things needed a decision: where the "Computers", "Guildwise app" and "Private space" pages are, how search ranks them for old words, and how the glossary names an old word "once".

## 2. Findings

### 2.1 What is in scope, and how much

Lines that hold an old word (case-insensitive, `workstation|runner|installer|sandbox|dedicated user|distro|agents|ceo agent|standard`). The count includes plural "agents", which mostly stays, and code names, which stay:

| File | Lines |
|---|---|
| `apps/web/src/help/articles/workstations-and-installer.md` | 143 |
| `apps/web/src/help/page-help-content.ts` (88 routes) | 141 |
| `articles/troubleshooting.md` | 57 |
| `articles/devops-and-hygiene.md` | 32 |
| `articles/install-troubleshooting.md` | 30 |
| `articles/agents.md` | 28 |
| `apps/web/src/help/glossary.ts` | 23 |
| `ledger-and-vaults`, `projects`, `phases`, `cloud-workstations`, `ai-runtimes` | 16 to 20 each |
| 30 other articles | 1 to 13 each |
| `writing-to-us`, `whats-new`, `two-factor`, `phones-and-watches`, `bring-in-existing-code` | 0 |

Outside `help/`:
- `components/help/GettingStartedVideo.tsx:171` has a visible "a workstation". Line 149 is a code comment and stays.
- `pages/Help.tsx` and `components/blog/HelpBlog.tsx` have only plural "agents" ("AI agents and automation"), which is fine.
- `PageHelpPanel.tsx` and `HelpHint.tsx` have no old words.
- `help/pageHelp.ts` matches only in code comments and route keys (`/workstations`). Those are code and stay.
- `help/types.ts` has no visible text. It gets the new data fields (section 4.1).
- The cloud extension's page help (`guildwise-cloud/web/src/extension.tsx`, merged through `ext.pageHelp`) has no old words.

### 2.2 How search works today (`apps/web/src/help/articles.ts`, `searchHelp`)

- Every query word must match somewhere in an entry. The match is a substring match: a match at the start of a word scores the full weight, a match inside a word scores half. Repeats add a bonus of at most 3.
- Article hit weights: title 12, `keywords` 8, summary 4, intro 1, then +5. Section hit weights: section title 9, section text 1, article title and keywords 1.
- Glossary hit weights: term 14, `aka` 8, definition 2, then +3.
- Ties sort by title, alphabetically.

Consequence: today `workstation` is a keyword of five articles (`workstations-and-installer`, `agents`, `cloud-workstations`, `install-troubleshooting`, `troubleshooting`). Once the old word leaves every visible text, all five score the same 13 points. The alphabetical tie-break then puts "Agents" (to be "Team") and "Cloud …" before "Computers …". Keywords alone therefore cannot guarantee the "top three" acceptance.

### 2.3 The glossary shows `aka`

`pages/Help.tsx:452-455` renders `aka` visibly ("also: machine, computer, host"). Old words put in `aka` would show on screen, which breaks AC1. So `aka` is not the place for old words.

### 2.4 Anchors and ids are safe

- Every `##`/`###` heading that holds an old word (25 of them) has an explicit `{#id}`. The heading text can change while every anchor and link stays.
- No code or test links a glossary anchor (`/help/glossary#term-…`), so renaming the terms "Workstation", "Runner" and "Cloud workstation" breaks nothing.
- Slugs (`workstations-and-installer`, `cloud-workstations`, `agents`) stay, as the card asks. They are URLs, which are an allowed exception.

### 2.5 Help blog posts are server data

`HelpBlog` shows published posts from the API (`usePublishedPosts`). Their bodies live in the database and on the public blog, and no post text is in the repository (`data-migrations/blog-launch.ts` and `blog-cite-cleanup.ts` contain no old word). The card's constraints keep database values out of scope. So this card changes only the static text around the blog in Help, which already has no old word. A follow-up for published posts goes to the backlog (section 8).

### 2.6 The help videos

`page-help-content.ts` entries can carry `video`. The narration texts are in `e2e/video/narration/*.ts`; 14 files say "workstation", and `help.ts` says "from allow-list to workstation". They are E2E files, which builders may not edit, and changing them means recording the videos again. That is out of reach for this card, so it goes on the backlog (section 8).

### 2.7 The CEO's name

- `components/ceo/useCeoName.ts` gives the configured name only to Owners and Admins (the status call is admin-only), and falls back to "your CEO".
- Help articles are static markdown that everyone can read.
- The drawn 2.0 words (`components/team/words.ts`) use "Ada" and "she".

The card forbids a hard-coded "Ada" wherever a name is set. Static help cannot know the name, so it should say "your CEO". "Ada" appears only where the help explains that Ada is the starting name.

### 2.8 Words already settled by the 2.0 pages

These pages already use the new words, and the help should match them:
- "Computers", "Add a computer", "Connect this computer", "Guildwise app", "Agents’ private space" (`components/health/words.ts`)
- "Team", "Hire", "Hire an agent", "Ada suggests", "Chief of staff" (`components/team/words.ts`)
- "Balanced" and "Strict" (`components/workstations/SafetyChoice.tsx`)
- "Guildwise app" (`desktop-app-words.ts`, `uninstall-words.ts`)

Plural "agents" in running text is normal 2.0 wording ("Where your agents work", "Agents need one to work on"). Only the name of the group, the page or the nav entry becomes **Team**.

### 2.9 Tests and specs that read help text

Unit tests:
- `apps/web/src/test/help.test.tsx`:
  - The glossary term list asserts `'runner'` and `'workstation'`.
  - The uninstall section asserts the Windows task name `Guildwise HQ runner` and the command names.
  - Page help for `/settings/computers` points to `workstations-and-installer#uninstalling`.
  - It counts the article list as `ARTICLES.length + 2`.
- `help-release-prep.test.tsx`, `business-terms-walk.test.tsx`, `section-videos.test.tsx` and `whats-new.test.tsx` contain no old word in help text. Only their API stubs (`/api/workstations`) match, and those stay.
- `computers-redirects.test.tsx` checks links to `/workstations` and `docs/RUNNER.md`. These are unaffected as long as no help link points to `/workstations`.

E2E specs that need a text change (recorded for the tester, section 6):
- `e2e/tests/tour.spec.ts:218` expects the glossary to contain `'Workstation'`.
- `e2e/tests/devops-runtimes.spec.ts:193` expects `devops-and-hygiene` to say `'Codex in its own sandbox'`.

E2E specs that must keep passing unchanged, so the builder must keep their texts:
- `e2e/tests/desktop-app.spec.ts:571-573`: the heading "The Guildwise app" and the words "Fix all", "Try again as administrator", "Set up this computer" and "Pairing code" in `workstations-and-installer`.
- `computers-uninstall.spec.ts:116`: the URL `/help/workstations-and-installer#uninstalling`.
- `tour.spec.ts:205-217`: `allow-list` search, and "Allow-list" in the glossary.

## 3. Options

### 3.1 Where old words go for search

| | A. Old words in `keywords` only | B. New `formerly` list (recommended) |
|---|---|---|
| What | Add or keep the old words in article `keywords` and glossary `aka`. | A new frontmatter list `formerly:` on the one article that owns the concept, and a `formerly` field on the one glossary entry that explains it. Search weighs it like a title (12). The glossary shows it once as "earlier called …". |
| Top three | Not guaranteed: five articles tie at 13 for "workstation", and the alphabetical tie-break decides (2.2). We would have to remove the word from other articles' keywords, which makes them harder to find. | Guaranteed: the owning article scores 12 + 8 + 5 = 25 when the word is also a keyword, against 13 for the others and 15 for the glossary entry. |
| "Named once" in the glossary | `aka` is visible, so the old word would show twice or in the wrong entry (2.3). | Structural: the old word lives in one field of one entry, and a test checks that no two entries share it. |
| GWP-838 check | Must tell old words in `keywords` and `aka` (data) apart from the rest. | Has one clear allow-list: frontmatter `keywords`/`formerly` and glossary `formerly`. |
| Code | None. | About 20 lines in `markdown.ts`, `articles.ts`, `types.ts` and `Help.tsx`. |

### 3.2 Which page is "the Computers page", "the Guildwise app page" and "the Private space page"

| | C1. Retitle, plus one new article (recommended) | C2. Split into new articles |
|---|---|---|
| What | `workstations-and-installer` becomes **Computers and the Guildwise app** (slug and anchors unchanged). It owns `workstation`, `runner` and `installer`. A new short article `private-space.md` owns `sandbox`, `dedicated user`, `distro` and `Standard profile`. | Move `#desktop-app`, `#runner-updates` and the other runner sections into a new `guildwise-app.md`. |
| Risk | Low: no anchor moves, and every existing link and E2E URL still works. | Anchors move. `desktop-app.spec.ts`, `computers-uninstall.spec.ts`, page help `article` refs and `HelpHint`s would need changes. Higher churn. |

There is no Private space page today: the facts are spread over `workstations-and-installer` (lines 16, 55, 133-141, 256-288) and `install-troubleshooting#sandbox`. A small concept page is the honest target for "sandbox" and does not move existing anchors.

### 3.3 The CEO's name in help

| | D1. "your CEO" in help, "Ada" only in the glossary (recommended) | D2. A `{ceo}` placeholder filled at render |
|---|---|---|
| What | Say "your CEO". The glossary entry **Ada** explains that Ada is the starting name and that a name you give replaces it. | Markdown, page help and the glossary replace `{ceo}` with `useCeoName()`. |
| Problem | None. | The name loads only for Owners and Admins, search would index `{ceo}`, and it adds code for little gain. |

## 4. Design (recommended: B + C1 + D1)

### 4.1 Data model and code (small)

`apps/web/src/help/markdown.ts`: `Frontmatter` gets `formerly: string[]`, parsed exactly like `keywords`. Reuse the list parser and give it a default of `[]`.

```ts
export interface Frontmatter { title: string; summary: string; keywords: string[];
  /** Earlier names of what this article explains (search data, never shown). */
  formerly: string[]; order: number }
const list = (v?: string) => (v ?? '').replace(/^\[|\]$/g, '').split(',').map((k) => k.trim()).filter(Boolean);
// meta: { …, keywords: list(raw.keywords), formerly: list(raw.formerly), … }
```

`apps/web/src/help/types.ts`, in `GlossaryEntry`:

```ts
/** The old word(s) this term replaces. Shown once as "earlier called …" and searched; one entry per old word. */
formerly?: string[];
```

`apps/web/src/help/articles.ts`, in `searchHelp`:
- Article head parts: add `{ text: a.formerly.join(' '), weight: 12 }`, right after the title.
- Glossary parts: add `{ text: (g.formerly ?? []).join(' '), weight: 12 }`.
- Do not add `formerly` to section hits. Sections then do not flood the results.

`apps/web/src/pages/Help.tsx`, in `Glossary`: after the `aka` span in the `<dt>`, render the old words once.

```tsx
{g.formerly?.length ? (
  <span className="ml-2 text-sm font-normal text-subtle" data-testid="glossary-formerly">
    earlier called {orList(g.formerly)}
  </span>
) : null}
```

`orList(['sandbox','dedicated user','distro'])` gives "sandbox, dedicated user or distro". Keep it local to `Help.tsx`, or reuse a list joiner if one already exists in `lib/`. The definition then never repeats the old word.

No other behaviour changes: no routes, slugs, anchors, ids, API or test ids.

### 4.2 Articles: titles, `formerly` and the main rewrites

| Slug (unchanged) | New title | `formerly:` | Notes |
|---|---|---|---|
| `workstations-and-installer` | Computers and the Guildwise app | `[workstation, workstations, runner, runners, installer]` | Keep the old words in `keywords` too. Headings change, ids stay, for example: "What is a computer {#what-is-a-workstation}", "Add a computer {#add-a-workstation}", "Setting up by hand {#installing-by-hand}", "Updates of the Guildwise app {#runner-updates}", "Reinstalling the Guildwise app {#reinstall}", "Approvals on the computer {#approvals}", "Retiring a computer {#retiring}". Keep the heading "The Guildwise app {#desktop-app}" exactly (E2E). |
| `cloud-workstations` | Cloud computers (VPS and Codespaces) | `[cloud workstation, cloud workstations]` | |
| `install-troubleshooting` | Setting up a computer: if something goes wrong | `[installer troubleshooting]` | The `#sandbox` heading becomes "The private space check is not ready" (id stays `sandbox`). Use the exact check name and state that the Computers page shows once GWP-833/836 have merged. |
| `agents` | Team | `[agents, agents page]` | "The Agents page {#hr-board}" becomes "The Team page {#hr-board}". **Agents** in nav steps becomes **Team**. "Hire agent" follows the current button label (**Hire**). |
| `your-ceo` | Your CEO (unchanged) | `[ceo agent]` | Add one sentence to the intro: "Your CEO starts out as Ada; if you give her another name, Guildwise uses that name everywhere." Everywhere else, say "your CEO". |
| `simulation` | (unchanged) | none | The summary "A safe sandbox for tests and demos" becomes "A safe practice space for tests and demos". "simulated workstation" becomes "simulated computer". Keep `sandbox` in its `keywords` (it scores 13, below Private space at 17 or more). |
| **new** `private-space.md` | Private space | `[sandbox, sandboxes, dedicated user, distro, wsl distribution, standard profile]` | Order next to `workstations-and-installer` (for example `order: 19`, after checking other orders). `keywords: [isolation, bubblewrap, wsl2, ssh keys, safety, safety settings, balanced, strict, profile]`. Summary of 160 characters or fewer. At least 2 sections (test). |
| all others | as is, unless the title has an old word | none | Rewrite sentences per the phrasebook (4.5). |

Content of `private-space.md`. Restate only facts that are already in the help; add no new claims. Sections:

1. **What the private space is {#what}**: Agents work inside the Guildwise app's private space on each computer. They cannot read your SSH keys, your own folders or other projects. The DevOps engineer is the exception: it works as you (link `devops-and-hygiene#devops-engineer`).
2. **On each system {#systems}**:
   - Linux and WSL2 need bubblewrap and socat. The AppArmor note is in install-troubleshooting.
   - macOS needs nothing.
   - On Windows, the Guildwise app gets its own Linux inside WSL2, named `guildwise-runner`, which is shown as a name. Your own Linux installs are left alone.
   - Native Windows has no private space. Keep the `"sandbox": "best_effort"` config line in code, since it is a file setting.
   - Mention the app's own user `guildwise-runner` on Linux and macOS as a name in code.
3. **Balanced and Strict {#balanced-and-strict}**: two sentences on each, as in `#local-permissions`, plus a link there for the twelve settings. One sentence says the terminal setup offers the same two choices. Show any CLI value such as `standard` only in code, and only if the terminal still prints it after GWP-836.
4. **When it is not ready {#not-ready}**: agents are not scheduled on that computer until the check is ready. Link `install-troubleshooting#sandbox`.

Link to the new article from `workstations-and-installer#what-is-a-workstation` (the bullet "Sandboxes agents …"), from `#windows`, from `#local-permissions` and from `tools.md`.

### 4.3 Glossary (`apps/web/src/help/glossary.ts`)

| Term | `aka` (visible, no old words) | `formerly` (named once) | `article` | Definition (plain, no old word) |
|---|---|---|---|---|
| **Computer** (replaces Workstation) | machine, host | workstation | `workstations-and-installer#what-is-a-workstation` | The computer your agents work on: one of yours, a server you rent (VPS) or a GitHub Codespace. Nothing runs until you add one with Add a computer. |
| **Cloud computer** (replaces Cloud workstation) | vps, codespace, codespaces, server | none (the old word is explained under Computer) | `cloud-workstations` | A computer that is not your own … (rewrite of the current text). |
| **Guildwise app** (replaces Runner) | desktop app | runner, installer | `workstations-and-installer#desktop-app` | The program on each computer that connects it to Guildwise HQ, sets it up and starts agents when there is work. It has a window, and it keeps working in the background when the window is closed. |
| **Private space** (new) | isolation | sandbox, dedicated user, distro | `private-space` | The part of a computer where agents work. They cannot reach your keys, your own folders or other projects from there. |
| **Team** (new) | crew | Agents | `agents#hr-board` | All the agents of your organization: their roles, limits and work. You hire, change and retire them on the Team page. |
| **Ada** (new) | CEO, chief of staff | CEO agent | `your-ceo` | Your CEO: she leads the team, plans the week and brings you what only you can decide. Ada is the name she starts with; if you give her another name, Guildwise uses that one. |
| **Balanced and Strict** (new) | safety settings, profile | Standard profile | `private-space#balanced-and-strict` | The two choices of how careful a computer is. Balanced lets agents install tools from a trusted list and asks before anything leaves the private space; Strict asks first for every tool and every network destination. |

Other entries:
- Agent: "and run on a workstation" becomes "and work on a computer".
- DevOps engineer: "looks after one computer … outside the private space".
- Vault: "synced to your computers".
- Git host: "the computer connects to it".
- Drop `aom-runner` from the old Runner's `aka`: it is a command name, and the article's `keywords` keep it.

Alphabetical order is done by `Help.tsx`, so the position in the array does not matter.

### 4.4 Page help (`apps/web/src/help/page-help-content.ts`)

- Rewrite the `title`, `intro`, `controls[].name`, `controls[].text` and `tips` of all 88 routes with the phrasebook.
- `controls[].name` must match the label as it is on screen after GWP-833/834. Read each label from the component at build time; do not guess.
- `/agents` and `/hr` page help: title **Team**. The tip "Press g then a to go to agents" stays only if the shortcut still says that; check `navigation`.
- `/org/ceo`: "Your organization has a built-in CEO agent …" becomes "Your organization has a CEO who …", with no hard-coded name.
- `/platform/runners`: this is a platform-admin page whose route is `/platform/runners`. Its title follows the page title after GWP-834, for example "Guildwise apps" or "Computers' Guildwise apps". Use whatever the page shows.
- Keep every `article` ref. They are slugs and anchors, which are unchanged.

### 4.5 Phrasebook (rewrite, do not replace blindly)

| Old | New, as it reads naturally |
|---|---|
| a workstation / the workstation / workstations | a computer / the computer / computers |
| Add a workstation (button) | **Add a computer** |
| Workstations page / sidebar Workstations | **Computers** page (Settings › Computers) |
| the runner (the program) | the Guildwise app |
| the runner on a workstation | the Guildwise app on a computer |
| runner version | version of the Guildwise app (on the computer card: "app version" if that is the label) |
| Runner updates / Reinstalling a runner | Updates of the Guildwise app / Reinstalling the Guildwise app |
| the installer / the terminal installer | setup / setting up from the terminal (the Guildwise app sets the computer up) |
| Installer log | the label the Computers page shows after GWP-833 |
| the runner still does the work; the app only shows … | The Guildwise app keeps working in the background; its window shows what it needs and runs its fixes. |
| sandbox / sandboxed / OS sandbox | private space / inside the private space / no private space |
| outside the sandbox | outside the private space |
| the runner's safety box | the private space |
| dedicated user / runner user | the Guildwise app's own user `guildwise-runner` (name in code) |
| WSL distribution / distro | its own Linux inside WSL2 (`guildwise-runner` in code) |
| Agents (page, nav, tab) | Team |
| on the Agents page | on the Team page |
| CEO agent | your CEO (Ada only in the glossary and the `your-ceo` intro) |
| Standard profile / what the terminal calls Standard | Balanced (the terminal offers the same two choices) |
| Codex in its own sandbox (`sandbox: native`) | Codex with its own isolation (`sandbox: native`) |
| Codex in the runner's sandbox | Codex inside the private space |

Keep as they are:
- Plural "agents" in sentences ("your agents work on cards").
- "agent" for one agent.
- Every command, flag, file, path, config key or value and URL, as a code span or link target: `guildwise-runner`, `aom-runner`, `"sandbox": "best_effort"`, `runtimes.codex.sandbox`, `AOM_RUNNER_AUTO_UPDATE`, `/help/cloud-workstations`.
- The Windows task name `Guildwise HQ runner`. It is a real name the system shows, so put it in a code span. `help.test.tsx` checks the text contains it, and `inlineText` includes code text.

Allowed places for an old word after this card (the rule GWP-838 can reuse):
1. Inside a code span or code block.
2. Inside a link target (`href`), heading id `{#…}` or article slug.
3. Frontmatter `keywords:` and `formerly:`.
4. Glossary `formerly`.
5. Plain words that only contain the letters, such as "standard" in "standard pack layout", "Standard depth" or "the standard rule". The banned phrase is "Standard profile" or Standard as a profile name.

### 4.6 Tests (builder)

`apps/web/src/test/help.test.tsx`:
- **Glossary terms**: replace `'runner'` and `'workstation'` with `'computer'`, `'guildwise app'`, `'private space'`, `'team'`, `'ada'` and `'balanced and strict'` (covers AC2). Add: every `formerly` word belongs to exactly one glossary entry, and the entries Computer, Guildwise app, Private space, Team, Ada and Balanced and Strict each have a non-empty `formerly` (AC2).
- **Search per old word** (AC3, test plan):

  ```ts
  const top = (q: string, n = 3) => searchHelp(q).slice(0, n).map((h) => h.to);
  it.each([
    ['workstation', '/help/workstations-and-installer'],
    ['runner', '/help/workstations-and-installer'],
    ['installer', '/help/workstations-and-installer'],
    ['sandbox', '/help/private-space'],
    ['distro', '/help/private-space'],
    ['dedicated user', '/help/private-space'],
    ['Standard profile', '/help/private-space'],
    ['agents', '/help/agents'],
    ['CEO agent', '/help/your-ceo'],
  ])('%s finds %s in the first three', (q, to) => expect(top(q)).toContain(to));
  ```

  Also test that `buildArticle` reads `formerly` and that a `formerly` word ranks above an equal keyword (use a synthetic article pair, as in the "works on any article text" test).
- **No old word in visible help text** (AC1), as a guard until GWP-838 lands:
  - Walk `ARTICLES`: `title`, `summary` and every block, collecting the `Inline` nodes `text`, `strong`, `em` and link children. Skip `code` nodes, code blocks, link `href`s and heading ids.
  - Walk `PAGE_HELP`: title, intro, control names and texts, tips.
  - Walk `GLOSSARY`: term, aka, definition.
  - Assert no match for `/\b(workstations?|runners?|installers?|sandbox(es|ed)?|dedicated user|distros?|ceo agent|standard profile)\b/i`, and that "Agents" is not used as a page name: `/\b(Agents page|\*\*Agents\*\*|title: 'Agents')/`.
  - Keep a short allow-list array for any proven exception, each with a reason.
  - Do not scan `aka`/`formerly` for the old words themselves: `formerly` is excluded by design, and `aka` must not contain them.
- Keep the uninstall test's expected strings. They are command names, file names and the task name.
- **Glossary render** (test plan "glossary renders the new entries"): render `<Help />` at `/help/glossary` and expect `Computer` together with "earlier called workstation", and `Private space` together with "earlier called sandbox, dedicated user or distro".

Also check `GettingStartedVideo` tests (`video-screens`, `getting-started-video`, if present) for the changed sentence at line 171.

Run the whole web unit suite: `pnpm --filter web test` (or the repository's script), with a hang limit.

### 4.7 Order and the group

- The card says to build it after the other cards of the round, because help quotes the labels, installer lines, runner messages and desktop window texts that GWP-833 to GWP-837 rename. I recorded dependencies on GWP-833, 834, 835, 836 and 837, so the builder starts with final labels. GWP-838 already depends on this card.
- Split with GWP-834 (same group): GWP-832 owns `apps/web/src/help/**`, `pages/Help.tsx`, `components/help/**` and `components/blog/HelpBlog.tsx`. GWP-834 owns everything else in `apps/web` (tour, nav, whats-new list, ceo components, team pages). If GWP-834 already touched a help file, keep its change and do not redo it.

## 5. Risks

- **Labels quoted in help drift from the UI.** Mitigation: the order above. Read each label from code at build time, not from this report.
- **Meaning drift in a dense rewrite** (`workstations-and-installer` alone is about 400 lines). Mitigation: rewrite section by section, and read every changed paragraph whole (AC4). Do not add or drop facts. A large diff is expected (estimate: 700 to 900 changed lines, mostly text).
- **"runner" vs "Guildwise app" collapse.** Some sentences contrast the desktop window with the background program. Use "the Guildwise app's window" vs "the Guildwise app in the background", not two names.
- **Gendered pronoun for a renamed CEO.** Help says "your CEO" and avoids pronouns where it can. The glossary follows the drawn words ("she").
- **Search for the plural "agents"** is crowded ("Chat with agents" scores high). The test asks only for the top three, and the Team article plus the Team glossary entry both rank there.

## 6. E2E spec changes for the tester (recorded with `aom e2e-change`)

- `e2e/tests/tour.spec.ts:218`: expect the glossary to contain `Computer` (and optionally `earlier called workstation`) instead of `Workstation`.
- `e2e/tests/devops-runtimes.spec.ts:193`: expect `Codex with its own isolation` instead of `Codex in its own sandbox`. If the builder chooses other wording, the tester uses the text that is in `devops-and-hygiene.md`.

## 7. Acceptance criteria → design

| AC | Covered by |
|---|---|
| 1. No old word in help, page help or glossary, except commands, files and the one glossary entry | 4.2 to 4.5 rewrites. Allowed places in 4.5. Guard test in 4.6. GWP-838 enforces it later. |
| 2. Glossary entries for Computer, Guildwise app, Private space, Team, Ada, Balanced and Strict, each naming the old word once | 4.3 with `formerly` rendered once (4.1). Uniqueness and render tests in 4.6. |
| 3. "workstation" gives the Computers page in the top three; "runner" and "installer" give the Guildwise app page; "sandbox" gives the Private space page | `formerly` weight 12 on the owning article (4.1, 4.2). Score margin in 3.1. Parametrised test in 4.6. |
| 4. Sentences read naturally | Phrasebook 4.5. Reviewer reads every changed paragraph. |
| 5. Unit and E2E tests updated and passing | 4.6 (unit, builder) and section 6 (E2E, tester). |

## 8. Out of scope, recorded as follow-ups

- Published blog posts (database content) that use old words: an editorial pass, or a rule in the blog writer's style guide.
- Help video narrations (`e2e/video/narration/*.ts`) and the recorded videos: new narration and recording with the new words.
