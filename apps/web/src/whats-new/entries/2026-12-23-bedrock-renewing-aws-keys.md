---
title: Bedrock keys that renew themselves
date: 2026-12-23
audience: owner
help: /help/devops-and-hygiene#devops-engineer
---
An Amazon Bedrock credential can now name an AWS profile of this computer (AWS SSO, an assumed role or any profile the AWS CLI v2 can export), or an IAM role the Guildwise app assumes with your access key. The Guildwise app gets the temporary keys itself and renews them before they expire, so a DevOps session that runs longer than one key lifetime keeps getting replies without new keys being pasted. Keys, profile files and the SSO cache never enter the safety box. When the source cannot give keys, for example after the SSO login expired, the session says which source failed and what to do. Existing access keys and Bedrock API keys work as before.
