---
title: Reinstall the Guildwise app when Guildwise asks
date: 2026-11-21
audience: all
help: /help/workstations-and-installer#reinstall
release: 1.10.0
---
Where **Only a signed Guildwise app** is on (always on Guildwise Cloud), versions of the Guildwise app from before 1.10.0 are refused and the computer shows **Reinstall required**. Open **Computers > Add a computer** and run the setup on that machine: it stops the old Guildwise app and quarantines its files, so remove nothing by hand and never reuse those files. If you gave the old Guildwise app sudo, change your computer password. On a server with the setting off, nothing is needed: the Guildwise app updates itself.
