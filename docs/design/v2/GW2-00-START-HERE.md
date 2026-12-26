---
title: "GW2-00-START-HERE"
kind: file
status: approved
version: 1
document_id: fadeffe1-f899-4552-a67a-a7ca1a27d379
approved_at: 2026-12-16T08:04:39.514Z
tags: ["gw2"]
---
# Guildwise 2.0, design round 2: start here

Date: 2026-12-15. Status: designed by the devbox session; the owner answered the eight open decisions the same day (spec, section 8).

**What this is.** The design for the next major version's first experience: setup with no terminal, a project from one sentence (stack, team, tools), and decisions from computer, phone or watch.

| Read | For |
| --- | --- |
| GW2-01-SPEC | The requirements, numbered, each tied to screens and cards. Start here. |
| GW2-02-SCREENS | Every screen: route, state, exact words, actions. |
| GW2-03-DESIGN-NOTES | Why, what today looks like, what changed from round 1, open decisions. |
| GW2-04-BUILD-CARDS | The work as cards, in order, with sizes and dependencies. |
| GW2-05-DESIGN-SYSTEM | Colours, type, components, writing rules. |
| GW2-06-ADA-POLICY-SCREENS | Settings > Ada: what Ada may do, her limits and what only you decide. Design for review, with open questions. Boards in GW2-06-ada-policy-boards.html. |
| GW2-prototype.html | The running prototype. Download and open in a browser. |
| GW2-boards-1 to 5 (PDF) | Pictures of all 81 boards, one per page, named as in SCREENS. |
| GW2-boards-png.zip | The same boards as separate images. |
| GW2-prototype-source.zip | The prototype's source (plain JavaScript and CSS) and its click-through test. |
| GW2-round1-boards-corrected.zip | The 76 earlier boards with corrections, for the screens this round did not redraw. |

**Rules for anyone building from this.**
1. The runner does the work on the user's computer. The server never calls a model for an organization and never stores a git, AI or database sign-in.
2. Use the words on the screens as written.
3. Build the empty, waiting and failed states that are drawn, not only the happy one.
4. Follow the owner's decisions in GW2-01-SPEC, section 8. The one parked card (C6) does not start.
5. The prototype is a picture of behaviour, not code to copy into the product. It has no server and fakes every wait.
