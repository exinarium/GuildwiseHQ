---
title: Handoff unit tests of different packages now run at the same time
date: 2026-12-08
audience: owner
help: /help/board-and-cards#checks
---
At a builder's handoff, the unit tests of independent packages (for example the server, the web app and the shared package) now run in parallel, up to half the workstation's CPUs and one after another on 2 CPUs or fewer, so a slow suite no longer leaves the others waiting until the deadline. Each run still stops at its own limit, and the report is the same as before. A unit suite has a new field on the Environments page, "Never at the same time as": suites naming the same resource there never run together.
