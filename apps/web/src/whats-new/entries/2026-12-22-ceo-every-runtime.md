---
title: The CEO on every runtime
date: 2026-12-22
audience: owner
help: /help/your-ceo#runtimes
---
The CEO can now run on opencode, the Gemini CLI, Codex in the runner's sandbox, direct API models and Claude Code on a gateway (a local model too), Bedrock or Vertex AI. On each it acts only through `aom ceo ...`, with the same checks Guildwise applies on Claude Code; on a direct model the chat is no longer "Conversation only": the CEO acts through its `aom` tool. Where it still cannot do something, the text names what is missing:

- **Codex in its own sandbox (macOS):** refused, because it cannot give **a shell limited to aom**.
- **Full power** (your own turns and standing orders with full power): needs Claude Code on a Claude model. Elsewhere your turn runs restricted and says so, and an order turn is refused, naming **the full-power profile**.
