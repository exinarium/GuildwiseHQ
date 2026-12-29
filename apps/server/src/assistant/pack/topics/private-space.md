### Private space
Where agents work on each computer: what the private space keeps away from them, what each system needs, and the Balanced and Strict choices.
- What the private space is: Every agent except the DevOps engineer works in the private space. The Guildwise app runs as its own user and works only in its own clones, never in your folders; you get its work through git.…
- On each system: - Linux and WSL2 need bubblewrap and socat. On Ubuntu 24.04 and newer an AppArmor setting can block bubblewrap; see the private space check is not ready. - macOS needs nothing. - Windows: the Guildwise app gets its own Linux inside WSL2, named guildwise-runner.…
- Balanced and Strict: Each computer has one of two choices of how careful to be. Balanced: agents may install tools from a trusted list and run tests in containers, and anything that reaches outside the private space asks you first. Strict: agents ask first for every tool install and every network destination.
- When it is not ready: Until the private space check on the Computers page says it is ready, agents are not scheduled on that computer. See The private space check is not ready.
Earlier called: sandbox, sandboxes, dedicated user, distro, wsl distribution, standard profile
