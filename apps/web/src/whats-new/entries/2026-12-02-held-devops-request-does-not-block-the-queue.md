---
title: A DevOps request waiting for your yes no longer blocks the others
date: 2026-12-02
audience: admin
help: /help/devops-and-hygiene#devops-queue
release: 1.10.1
---
A DevOps request that waits for your yes on the computer no longer takes the engineer's slot or a place in the workstation's shift limit, so an unrelated request (for example a browser install for the testers) runs meanwhile. Only a request of the same card waits for it, and the card names the request it waits for. A runner that reconnects keeps its held request instead of asking for it again.
