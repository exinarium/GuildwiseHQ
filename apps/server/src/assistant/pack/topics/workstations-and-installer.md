### Computers and the Guildwise app
What a computer is, the Add a computer wizard, setting up by hand, Claude sign-in, Windows and where to connect code hosts.
- What is a computer: A computer is your own machine: a laptop, desktop or server. It holds your git repositories and is where agents run their work. You can have one computer or many. Each agent is assigned to one computer and only that one.
- Add a computer: First choose where your agents should run: My computer (below), A VPS (SSH) or GitHub Codespaces. The last two are explained in Cloud computers.
- Claude sign-in: Setup asks how agents should use Claude:
- Setting up by hand: Only needed when the guided setup is not an option:
- Health checks: While setup runs, this page lists the health checks as they finish: Node, git, Claude, the private space, Docker, yt-dlp, your repositories and server connectivity.
- The Guildwise app: The Guildwise app has a window on Windows, macOS and Linux that sets up and looks after your computer, without a terminal.
- Shifts at once: Open a computer and set Shifts at once: the Guildwise app's own value, a number or Unlimited.
- Local model endpoints: A model server on this computer or your private network (llama-server, Ollama, LM Studio, vLLM) is listed under Model providers → Local model endpoints with its context window, as the server reports it or as you enter it.…
- Shared package caches: Agents of one computer share its package caches (NuGet, npm, pnpm, pip, Gradle, Maven, Go), kept in the Guildwise app's data folder, so each package is downloaded once.
- Agent toolchains: Agents use the tools found under your home (several .NET SDKs, Node, Go, Python, Java) and any the DevOps engineer registers.
- Windows: Default: WSL2 (recommended). Install the Guildwise app inside a WSL2 Ubuntu distribution and follow the Linux instructions. Setup turns on WSL2 for you; you just follow the steps.…
- Git hosts: Each repository of a project has a git host: GitHub, GitLab, Bitbucket Cloud, Azure DevOps, or a plain git server.
- Keep the code on this computer: You do not need a GitHub account to start.
- Guildwise app updates: The Guildwise app on a computer keeps itself up to date.
- Works for: A computer works only for the organizations you own when you pair it.
- Reinstalling the Guildwise app: Reinstalling means running the Add a computer command from your own server again.
- Setting local permissions: In the Guildwise app, one choice. Setup in the app asks one question, Choose how careful to be, with two buttons: Balanced and Strict. Neither is selected for you, and you cannot continue until you click one.…
- Browser for end-to-end tests: Setup line 11 (opt-in) pre-installs Playwright Chromium for E2E tests.
- The Guildwise app command: Each install of the Guildwise app has its own short command: guildwise-runner for a single install, guildwise-runner-<name> for a named install (for example guildwise-runner-uat).
- Approvals on the computer: The commands below use the short command; see The Guildwise app command for a named install or a computer not updated yet.
- Passkey approvals: On the computer itself, the approval passkey created during setup in the Guildwise app (Windows Hello, Touch ID or a security key) signs you in to Approvals on this computer at http://localhost:<port> and approves or refuses each held item with one touch. It stays on that computer.…
- Signed releases: A signed Guildwise app release carries a signature (minisign) over its manifest, and the Guildwise app checks it before every update.
- Run every agent on one backend: Under Computers → Model providers, the computer's owner can turn on Run every agent on this computer on one backend and model and pick a backend that is set up there (a gateway, Bedrock or Vertex AI) and a model.…
- Unpairing: If a computer goes away (you sold the computer, decommissioned a server), go to Computers and click Unpair on its card, then confirm.
- Uninstalling: Unpairing or retiring a computer here does not remove Guildwise from it. One command on the computer removes the Guildwise app and everything it owns: its own user and home folder, its service, its private Docker, its certificate copy, its group and its root-owned tools.…
- Retiring a computer: Owners and Admins can click Retire on a computer's card to hand its agents over before it goes.
Earlier called: workstation, workstations, runner, runners, installer
