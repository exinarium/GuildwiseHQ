---
title: DevOps on the Gemini CLI and Codex
date: 2026-12-23
audience: owner
help: /help/devops-and-hygiene#devops-engineer
---
On Linux and WSL2 the DevOps engineer can now run on the Gemini CLI and on Codex (in the runner's own sandbox), in the same safety box as on opencode: requests and chats in the inner box and, after your yes, approved work in the outer box, where the runner's guard shell checks every command against your approvals and records it, with the same refusals as on Claude Code and opencode.

- **A key, never your login.** DevOps on these CLIs uses the Google Gemini or OpenAI key under Model providers (for Codex also `runtimes.codex.apiKey`). The runner adds it outside the box. Without a key the request waits and says so.
- **Codex in its own sandbox** (as on macOS, or `sandbox: native`) stays refused for DevOps, naming all three guarantees: the runner cannot put its safety box and command guard around it. Switch the runner to its own sandbox for Codex or pick another runtime.
- **Codex's outer box** also needs bash as the runner user's login shell. Until the runner has checked that every command Codex starts goes through the guard shell, Codex's outer work is refused with that reason; its inner box runs.
- **Still on Claude Code:** release prep, read-only repository scans, and outer jobs that need Docker or a new tool in the tool folder.
