---
title: Longer handoff checks for large suites
date: 2026-12-06
audience: owner
help: /help/board-and-cards#checks
---
The checks and unit tests at a handoff now get the sum of their own time limits instead of a fixed 8 minutes, up to a cap you set under Environments (Handoff budget cap, default 20 minutes, 8 to 60). The page shows the resulting total and updates it when you change a suite's limit or the cap. A suite still stops at its own limit, and a failing test still refuses the handoff.
