---
title: DevOps on opencode and a Claude Code gateway, and refusals that name the guarantee
date: 2026-12-22
audience: owner
help: /help/devops-and-hygiene#devops-engineer
---
When the DevOps engineer cannot be hired on a runtime or a model backend, the hire dialog now says which of its three guarantees cannot be held there (approval ceiling, worktree protection, grant folders) and why, instead of a general "needs full workstation access". The runner gives the same reason when it is handed a DevOps session it cannot put into its safety box. The DevOps engineer can now also run on Claude Code through a gateway, a local model behind one included: its requests run in the same safety box, and the runner adds the gateway's token outside the box, so the box never holds it. On Linux the DevOps engineer can also be hired on opencode: its requests and chats run in the runner's inner safety box, with the model key added outside the box; work that needs the outer box stays on Claude Code. Bedrock, Vertex AI, the Gemini CLI and Codex are still refused, with the reason.
