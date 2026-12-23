---
title: DevOps on opencode can now run read-only scans in the safety box
date: 2026-12-23
audience: owner
help: /help/devops-and-hygiene#devops-engineer
---
**Scan with DevOps** now works for a DevOps engineer on opencode (Linux, WSL2). The scan runs in the runner's inner safety box: the project's clones are read-only, it gets no write folders, no Docker and no push, and the guard shell checks and logs each command against the same read-only list as on Claude Code. When the safety box or the guard shell cannot start on that computer, the scan is refused with the reason and nothing runs outside the box. Release prep is still refused on opencode.
