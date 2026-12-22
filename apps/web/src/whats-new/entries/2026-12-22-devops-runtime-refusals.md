---
title: DevOps on opencode and on a Claude Code gateway
date: 2026-12-22
audience: owner
help: /help/devops-and-hygiene#devops-engineer
---
The DevOps engineer can now run on Claude Code through a gateway (a local model behind one included) and, on Linux, on opencode: its work runs in the runner's safety box, and the gateway's token or the model key is added outside the box, so the box never holds it. Where it still cannot work, the hire dialog and the runner name which of its three guarantees (**approval ceiling**, **worktree protection**, **grant folders**) cannot be held, and the runner refuses that work before you are asked to approve anything:

- **Gemini CLI and Codex:** all three, because the safety box does not run these CLIs yet.
- **Claude Code on Bedrock or Vertex AI:** all three, because the box cannot carry their credentials yet and a credential never goes into the box.
- **opencode:** work outside the inner box (an approved job, a request asking to leave the box) and release prep are refused for the approval ceiling; read-only repository scans for all three.
- **A gateway model:** DevOps chats, release prep and read-only repository scans are refused for all three, because they would run outside the box.
