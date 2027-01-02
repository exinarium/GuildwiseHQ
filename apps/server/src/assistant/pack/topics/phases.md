### Phases and follow-ups
Creating phases, adding cards, when a phase is done, follow-ups, deploy and regression.
- Setting up: To set up what can happen after a phase is done, open the project's Environments page (in the sidebar, under the board). Where your app runs is set up there, in one place: see Environments. The phase-specific parts are:
- Creating a phase: To create a phase:
- Phase done: A phase is done when:
- The "phase done" desk item: When all cards are done, your BA writes a report and the desk shows a Phase done item titled like "PH-1 Autosave is done: approve 2 follow-ups?".
- What runs after you approve: Once you approve, the follow-ups are locked and run one at a time in order:
- Environments: where your app runs: The Environments page of a project (sidebar, under the board) has one place for everything about running your app:
- CI checks: The CI checks block on the Environments page holds your repositories' own CI steps, so Guildwise can run them before a gated release. It has one section per repository of the project: a hosting repository and the core repository it carries as a submodule each get their own.
- Releases: Releases (sidebar, Organization) is where a ready version waits for you: Waiting for you, What is live (the version on every site, readable by everyone), History (with the rules that held and who released; you can filter it) and Rules.…
- Signing the Guildwise app per environment: A deploy target can require a signed Guildwise app. Each environment has its own key: for example a test key for the test site and your offline key for the live site. The secret key never reaches the server or an agent.…
- Release prep: Release prep is optional and off by default. The project Owner, or an organization Owner or Admin, switches it on under Project settings > Release prep (docs and videos) and ticks the steps: Analyse changes, Update user guide, Update Help articles, Regenerate assistant knowledge, Write…
