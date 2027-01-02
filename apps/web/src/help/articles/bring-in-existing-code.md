---
title: Bring in existing code
summary: Start a project from a repository you already have. The DevOps engineer reads it on your computer and says what it is built with and which tools it needs.
keywords: [existing code, repository, bring in, stack, built with, not recognised, tools, installed, git address, clone]
order: 41
---

If you already have code, pick the **I already have code** tile on the new-project page instead of writing a sentence. You get the same plan screen as a project from one sentence, filled in from what is found in your repository.

## What is read {#what-is-read}

The DevOps engineer on your computer reads the file names of the repository, down to three folders, and only the files the stack catalogue's rules look at: the manifest files that say what it uses (such as `package.json`, `requirements.txt`, `pyproject.toml`, `Gemfile`, `composer.json` and `go.mod`) and the files that pin a version (such as `.nvmrc` or `.python-version`). No code leaves your computer.

You can pick a repository in two ways: a clone that is already on your computer, or the address of a repository you paste.

## It runs on your computer {#on-your-computer}

The reading happens on your own computer, with your own git access. A pasted address is cloned there into a temporary folder (only the latest version, no history) and removed again when the DevOps engineer has read it. Guildwise never sees a password, a token or a key, and an address with a user name or password in it is refused.

## What you get {#what-you-get}

The plan screen shows **Built with**, filled in from what was found (for example *Next.js web app*, with **Found in your repository: Node.js**, or *Django web app* with *Python*), and the tools that stack needs. Each tool is marked **Installed** or **Not installed** on your computer. Nothing is installed, changed or pushed while the DevOps engineer reads. Missing tools are installed only when you press **Start the project**.

## When the DevOps engineer does not recognise it {#not-recognised}

If no rule in the stack catalogue matches, the plan screen says so plainly: the DevOps engineer did not recognise what this is built with. **Built with** stays empty and nothing is guessed. Choose the stack yourself with **I know what I want**, or start and let the team find out. A repository that only has a Dockerfile or an end-to-end test setup counts as not recognised, because that does not say what the product is built with.

## When it cannot read the repository {#cannot-read}

You see that the DevOps engineer **could not read** the repository with one plain reason: it does not exist or your computer cannot see it, your computer has no access, the repository is empty, the folder is no longer on your computer, your computer is offline, the Guildwise app on your computer is too old for this (it updates itself), or getting the code stopped before it finished. Nothing is changed in any of these cases. Choose **Try again** or **Back**.
