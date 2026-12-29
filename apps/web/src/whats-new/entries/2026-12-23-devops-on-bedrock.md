---
title: DevOps on Claude Code with Amazon Bedrock
date: 2026-12-23
audience: owner
help: /help/devops-and-hygiene#devops-engineer
---
The DevOps engineer can now run on Claude Code through Amazon Bedrock. Its work runs in the safety box of the Guildwise app, as on a gateway: the box talks to the Guildwise app on this computer, which checks each model request and signs it outside the box with your AWS key (or adds your Bedrock API key), so no AWS credential is ever in the box. A key or session token you save again during a shift is used from the next request on, without restarting the work, so temporary AWS credentials keep working. As on a gateway, DevOps chats, release prep and read-only repository scans stay refused, because they would run outside the box. Vertex AI is still refused for DevOps.
