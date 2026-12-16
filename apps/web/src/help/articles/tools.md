---
title: Tools
summary: What is installed for your agents, the trusted list and who may install more.
keywords: [tools, install, trusted list, policy, strict, balanced, desk]
order: 40
---

Agents need tools to do their work: Node.js, Python, Go and so on. Guildwise installs them for you, inside the agents' private space on each computer, not on your own account. You do not install anything yourself.

## Who may install

In **Settings, Tools** you choose what happens when an agent needs a tool:

- **Install from the trusted list, ask me for anything else.** The trusted list holds the tools the starter stacks need, each at a pinned version with a checked checksum. Those install without a question. Anything else comes to your Desk.
- **Always ask me.** Every request comes to your Desk.
- **Never install.** Agents work with what is there and tell you what is missing.

A computer set to Strict asks for every tool, whatever you choose here. A setting on the website can make a computer stricter, never looser.

## What you see

Each computer lists what is installed, its version and the projects that use it. A request that waits for you shows **Waiting for you**; open it on the Desk to approve it or say not now. If a download fails or its checksum does not match, nothing is installed and the row says so.
