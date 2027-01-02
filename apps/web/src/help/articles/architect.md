---
title: The architect: investigate and design
summary: The optional design step before build, investigation-only cards, size estimates, where reports go, the main branch merge, and what the architect may touch.
keywords: [architect, investigate, design, investigation, report, spike, comparison, design step, size estimate, size budget, verdict, needs split, merge main, main branch, conflict, organization source folder, hire architect]
order: 11
---

The **architect** is a senior agent (the most capable model) that thinks before the builder builds. It reads the card's code and the organization's other repositories, searches the web for best practice and writes a report: a **design** for the builder, or the **answer** to a question. It never builds the change itself. The step is **off by default**, so nothing changes until a project's owner turns it on, and every card can still say otherwise.

## Turning it on {#turning-it-on}

1. **Hire an architect** (Team, Hire agent, role Architect). It costs more per shift than a builder.
2. Open the project's settings, **Architect**, tick **Investigate & design before build on new cards** and **Save**. Without an architect the page and your desk warn you: cards would wait in the **Design** column.

On a card, **Investigate & design before build** overrides the project: off for a typo, on when the approach is uncertain. A card can be changed until its investigation has started.

## Investigation-only cards {#investigation-only}

Tick **Investigation only** for an answer, not a change (a comparison, "how should we ...", a spike). Nothing is built: the architect writes the report, the BA records the result in the ledger and in the project's `PROJECT.md`, and the card is done. It needs only a title, context, requirements and a repository. The card page shows the report with a link to the file when the git host is known.

## Tests-only cards {#tests-only}

When a card only needs tests, the architect hands it to build with `aom design --tests-only`. The Build stage is then worked by the **tester**, not a builder (builders may not edit E2E specs), and the tester needs no test environment for it. The project needs an active tester: without one the card waits and says to hire a tester. A tests-only card cannot also be investigation-only.

## Size estimate and verdict {#size}

When the project has a **size unit** (Project settings, **Review settings**), the architect records an estimate in that unit with its design, plus the folders or files the change touches and a risk class. The server then gives the verdict against the project's **size budget**; the architect does not decide it.

- **Within budget**: the card goes on to build as usual.
- **Over budget**: the architect names at least two places where the card could be split, with their folders, and asks: **split it** (back to the business analyst once, along those places) or **build it as designed**. The CEO decides first when one is active and can look at it; otherwise the question waits on the owner's Desk. The card goes back to the business analyst at most once; after that the owner decides.
- A **high risk class alone** never asks for a split. Designs that touch high-risk paths stop at the design gate instead (see [Projects](/help/projects)).

Without a size unit nothing is estimated and no verdict is given. See [the size budget](/help/projects#pr-only-repositories).

## Where the report goes {#report-location}

By default a markdown file in the repository, `docs/investigations/<ref>-<title>.md`, merged with the card. In the **Architect** settings you can change the folder or choose the **knowledge vault** instead (nothing is committed; the card finishes without a merge). A card can name its own **Report path**, or `vault:<path>`. The Guildwise app refuses a report that contains a secret.

## Merge the latest main branch first {#merge-main}

When a repository has a main branch and a different working branch, the Guildwise app merges main into the working branch before work starts (on by default; a project or card can switch it off). If the working branch is protected or changed meanwhile, the card branch takes the merge. A **conflict** is resolved by the architect; on a card without one the merge is skipped with a note on the card and your desk. At the start of a shift a conflicted file joins what the architect may change, so it can resolve it. A conflict in a path it cannot change, or a merge it starts later with `aom git merge-main` that conflicts outside its write scope, is undone: the worktree is left as it was, the paths are named on the card, and the merge is tried again at the next architect shift.

## What the architect may touch {#access}

- It **writes** only documentation and its report; the Guildwise app checks this after each shift.
- It **reads** the card's repository and every repository of the organization's projects cloned on its computer, read-only, secret files blocked. The computer's owner can also set an **organisation source folder** (see below): every git repository under it is readable too.
- It **never pushes** itself: the Guildwise app publishes the card branch for it.
- It may design a card before the cards it depends on have *landed* (merged into the working branch, even while they wait in Manual QA): it works in a read-only copy of the working branch, writes down its assumptions, and reviews them in a short follow-up shift once the dependencies have landed. Only then does the card go to build.

### Waits between cards {#dependency-kinds}

Every dependency has a kind, shown on the card's **Depends on** panel. **Needs the code** (the default, and every dependency recorded before kinds existed): the card needs the other card's code, so only planning and design run until that card has landed. **Only the order**: the card only has to land after the other one, so it is planned, designed, built, reviewed and tested at once and waits in Finalize until the other card has landed; it then continues on its own. If the other card landed with code after this card was reviewed, this card first goes back to Build to take the working branch, and its checks, review and tests run again before it merges, so nothing lands untested. Building ahead needs a workflow whose reviews rebase the card onto the working branch and that has a Finalize stage (the lean team flow, `code` version 6 and later); on any other workflow, such as the classic `code` versions 1 to 5, **only the order** waits like **needs the code**, while the panel still shows the kind that was set. The BA, planner or architect sets the kind with `aom block --on dependency <card> --kind code|order` and changes it by running the command again with the other kind. A card with a pull request counts as landed once it is done, even if its pull request is not merged yet on the code host.

## Organisation source folder {#source-folder}

Open **Computers**, expand your computer and find the row **Organisation source folder** (only the computer's owner sees it; it is set per organization, for the one you are working in). The architect may read every repository in the folder, read-only; secret files stay blocked.

- Pick one of the folders the computer offers, or type a path, then press **Set folder**. **Clear** removes it.
- The row shows the folder (or "not set"), how many repositories it holds and whether it is **ok** or **invalid**, with the reason.
- The computer checks the folder itself and can refuse it: it must sit inside one of its repository folders (not be that folder), and never be your home folder, the Guildwise app's own folder or a credentials folder such as `~/.ssh`.
- The same can be done on the machine with `guildwise-runner org-folder set|clear|list`.
