---
title: DevOps on Vertex AI
date: 2026-12-23
audience: owner
help: /help/devops-and-hygiene#devops-engineer
---
The DevOps engineer can now run on Claude Code through Google Vertex AI. Its work runs in the safety box of the Guildwise app, as on a gateway or Bedrock: the box talks to the Guildwise app on this computer, which checks each model request and adds a short-lived access token it mints from your service account outside the box. The Guildwise app renews the token before it expires, so a job longer than an hour keeps working without a restart. The service account key, the token and any key file never enter the box. As on a gateway and Bedrock, DevOps chats, release prep and read-only repository scans stay refused, because they would run outside the box.
