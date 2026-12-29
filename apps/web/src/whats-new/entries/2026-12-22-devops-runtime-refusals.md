---
title: DevOps on opencode and on a Claude Code gateway
date: 2026-12-22
audience: owner
help: /help/devops-and-hygiene#devops-engineer
---
The DevOps engineer can now run on Claude Code through a gateway (a local model behind one included) and, on Linux, on opencode: its work runs in the safety box of the Guildwise app, and the gateway's token or the model key is added outside the box, so the box never holds it. Where it still cannot work, the hire dialog and the Guildwise app name which of its three guarantees (**approval ceiling**, **worktree protection**, **grant folders**) cannot be held, and the Guildwise app refuses that work before you are asked to approve anything:

- **Gemini CLI and Codex:** they now run DevOps in the safety box too (see "DevOps on the Gemini CLI and Codex"); Codex in its own sandbox stays refused for all three.
- **Claude Code on Bedrock or Vertex AI:** all three, because the box cannot carry their credentials yet and a credential never goes into the box.
- **opencode:** work outside the inner box (an approved job, a request asking to leave the box) now runs through the guard shell of the Guildwise app, which checks and logs each command against the three guarantees; it is refused only on a computer where the guard shell cannot start. Read-only repository scans run in the safety box too (see "DevOps on opencode can now run read-only scans"). Release prep is still refused for the approval ceiling.
- **A gateway model:** DevOps chats, release prep and read-only repository scans are refused for all three, because they would run outside the box.
