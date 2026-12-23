---
title: DevOps on opencode can now use Docker and install tools after your yes
date: 2026-12-23
audience: owner
help: /help/devops-and-hygiene#devops-engineer
---
On Linux, an approved DevOps job on opencode that needs Docker or a new tool no longer needs Claude Code. In the outer box, Docker is reached only through the runner's Docker gatekeeper (when Docker is on for the request), and new tools are installed only in the DevOps tools folder (with "download tools" on); approved tool versions stay read-only. Where Docker or the tool folder is not available on the computer, the job is told why, as on Claude Code.
