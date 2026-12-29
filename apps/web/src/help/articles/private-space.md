---
title: Private space
summary: Where agents work on each computer: what the private space keeps away from them, what each system needs, and the Balanced and Strict choices.
keywords: [private space, isolation, bubblewrap, wsl2, ssh keys, safety, safety settings, balanced, strict, profile, careful by default]
formerly: [sandbox, sandboxes, dedicated user, distro, wsl distribution, standard profile]
order: 18
---

Agents work inside the Guildwise app's **private space** on each computer. From there they cannot read your SSH keys, your own folders or other projects.

## What the private space is {#what}

Every agent except the DevOps engineer works in the private space. The Guildwise app runs as its own user and works only in its own clones, never in your folders; you get its work through git. The DevOps engineer is the exception: it works as you, outside the private space (see [DevOps and repository hygiene](/help/devops-and-hygiene#devops-engineer)).

## On each system {#systems}

- **Linux and WSL2** need bubblewrap and socat. On Ubuntu 24.04 and newer an AppArmor setting can block bubblewrap; see [the private space check is not ready](/help/install-troubleshooting#sandbox).
- **macOS** needs nothing.
- **Windows**: the Guildwise app gets its own Linux inside WSL2, named `guildwise-runner`. Your own Linux installs are left alone.
- **Native Windows** has no private space: agents could read your SSH keys, and the computer shows a warning (`"sandbox": "best_effort"` in the config).
- On Linux and macOS the Guildwise app's own user is `guildwise-runner`.

## Balanced and Strict {#balanced-and-strict}

Each computer has one of two choices of how careful to be. **Balanced**: agents may install tools from a trusted list and run tests in containers, and anything that reaches outside the private space asks you first. **Strict**: agents ask first for every tool install and every network destination.

Setup in the Guildwise app asks for the choice; terminal setup offers the same two (it shows Balanced as `Standard`). To change it later, or to see the twelve settings behind it, see [Setting local permissions](/help/workstations-and-installer#local-permissions) and [Tools](/help/tools).

## When it is not ready {#not-ready}

Until the private space check on the Computers page says it is ready, agents are not scheduled on that computer. See [The private space check is not ready](/help/install-troubleshooting#sandbox).
