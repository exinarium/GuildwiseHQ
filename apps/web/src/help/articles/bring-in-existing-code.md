---
title: Bring in existing code
summary: Start a project from a repository you already have. Atlas reads it on your computer and says what it is built with and which tools it needs.
keywords: [existing code, repository, bring in, stack, built with, not recognised, tools, installed, git address, clone]
order: 41
---

If you already have code, pick the **I already have code** tile on the new-project page instead of writing a sentence. You get the same plan screen as a project from one sentence, filled in from what is found in your repository.

## What is read {#what-is-read}

Atlas, the DevOps engineer on your computer, reads the file names of the repository, down to three folders, and the manifest files that say what it uses: `package.json`, `requirements.txt`, `pyproject.toml`, `Gemfile`, `composer.json` and `go.mod`. Nothing else is opened and no code leaves your computer.

You can pick a repository in three ways: one of your repositories on GitHub (from the sign-in already on your computer), a clone that is already on your computer, or the address of a repository you paste.

## It runs on your computer {#on-your-computer}

The reading happens on your own computer, with your own git access. A pasted address is cloned there into a temporary folder (only the latest version, no history) and removed again when Atlas has read it. Guildwise never sees a password, a token or a key, and an address with a user name or password in it is refused.

## What you get {#what-you-get}

The plan screen shows **Built with**, filled in from what was found (for example *Next.js web app · Node.js* or *Django web app · Python*), and the tools that stack needs. Each tool is marked **Installed** or listed as a tool to install on your computer. Nothing is installed, changed or pushed while Atlas reads. Missing tools are installed only when you press **Start the project**.

## When Atlas does not recognise it {#not-recognised}

If no rule in the stack catalogue matches, the plan screen says so plainly: Atlas did not recognise what this is built with. **Built with** stays empty and nothing is guessed. Choose the stack yourself with **I know what I want**, or start and let the team find out. A repository that only has a Dockerfile or an end-to-end test setup counts as not recognised, because that does not say what the product is built with.

## When it cannot read the repository {#cannot-read}

You see **Atlas could not read** the repository with one plain reason: it does not exist or your computer cannot see it, your computer has no access, the repository is empty, the folder is no longer on your computer, or your computer is offline. Choose **Try again** or **Back**.
