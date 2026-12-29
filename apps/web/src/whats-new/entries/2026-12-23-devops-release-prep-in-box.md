---
title: Release prep by DevOps now runs in the safety box
date: 2026-12-23
audience: owner
help: /help/devops-and-hygiene#devops-engineer
---
Release prep by the DevOps engineer now runs in the safety box of the Guildwise app, on Claude Code (on Linux and WSL2, also on a gateway, Bedrock or Vertex AI) and on opencode. The release work is the only folder it can write, the project's clone is read-only, and it gets no git credentials, no Docker, no tool folder and no network besides the model. The release branch is frozen and every push is refused: the Guildwise app commits the files and pushes the release work itself, as before. Where the safety box cannot start on a computer, release prep is refused with the reason instead of running outside the box. On the Gemini CLI and Codex release prep is still refused.
