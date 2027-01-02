# Trusted tool list

The runner installs the tools a starter needs into its own private folder (`<home>/.local/share/guildwise/toolchains`), never system-wide, never with sudo or a package manager. The tool manager (`apps/runner/src/toolbox/`) does this on top of the existing user-space installer: it turns an entry of the trusted list into an install plan with the pinned url and sha256 and hands it to the installer, which downloads, verifies the checksum, unpacks and links the tool. A download whose checksum does not match is rejected and nothing is installed.

The list is `apps/runner/src/toolbox/trusted-list.ts`. It is kept small on purpose: it holds only the tools the twelve starters in `packages/shared/src/stacks/catalogue.ts` declare, at the exact versions they declare. `apps/runner/test/trusted-list.test.ts` checks this both ways (every starter tool is on the list, every list entry is declared by a starter) and checks that each platform has a pinned https file with a 64-hex sha256, or a reason why not. `apps/runner/test/tool-versions-agree.test.ts` keeps one version per tool: the starters, this list, the table below and the runner's own pins (`UV_VERSION`) must name the same version. The runner's own bundled Node.js in `scripts/node-runtime.json` is left out of this check: it runs the runner itself and is not a tool a project installs. Every Node.js starter also writes an exact `.nvmrc` with that version, and "Install the tools" installs exactly the starter's version (a system Node.js does not count).

## What is on the list

Revision `2026-12-a` (`TRUSTED_LIST_REVISION`), 9 entries:

| id | Label | Version |
| --- | --- | --- |
| `node` | Node.js 22 | 22.23.5 |
| `python` | Python 3.13 | 3.13.9 |
| `python-uv` | uv | 0.13.9 |
| `ruby` | Ruby 3.4 | 3.4.7 |
| `bundler` | Bundler | 2.6.9 |
| `php` | PHP 8.4 | 8.4.15 |
| `composer` | Composer | 2.9.2 |
| `dotnet-sdk` | .NET SDK 10 | 10.0.100 |
| `go` | Go 1.25 | 1.25.5 |

No platform file is pinned yet: every entry gives each platform the reason "No checksum is pinned for this platform yet." Until a file is pinned, a trusted tool that the policy lets through is installed by that tool's own checksum-verified installer (see [RUNNER.md](RUNNER.md), "Stack tools"), as before the list existed. A tool whose installer needs a system package (Ruby, PHP, Composer) is still reported as failed with the command for the machine owner. With no pinned file, a relayed Desk yes on a Strict computer is not enough: such a request needs a passkey or a local yes.

An entry serves a project only by id and version: the version the project needs (for example from `.nvmrc`, `engines` or `go.mod`) must be the entry's exact version or its leading segments (`22` and `22.23` match `22.23.5`; `24` does not). A project that needs another version of a listed tool is treated as off the list, so it is asked for on the Desk. A tool that was installed earlier but no longer passes the runner's check (wrong version, missing files) is not taken as installed: it goes through the policy and the install again.

## Who may install

The organization has a tool policy: `trusted` (install from the trusted list, ask for the rest), `ask` (always ask) or `never`. The runner applies the stricter of that policy and its own level (Balanced is the Standard profile, Strict is Strict):

| Computer | trusted | ask | never |
| --- | --- | --- | --- |
| Balanced | on list: install; off list: ask | ask | refuse |
| Strict or not set up | ask | ask | refuse |

A request outside the policy is a Desk item of kind `tool`. Owners and Admins change the policy in **Settings, Tools** (`PUT /api/tools/policy`); until one of them chooses, the policy is `trusted`.

## Adding a tool

1. Open a GWP card that names the starter that needs the tool.
2. Add the tool to that starter in `catalogue.ts` with its exact version, and add the entry to `TRUSTED_TOOLS` with the same id (a runner `TOOLS` id) and version.
3. Pin every platform file (`linux-x64`, `linux-arm64`, `darwin-x64`, `darwin-arm64`) with `aom fetch-pinned --url <file> --sig <signature url>` (or `--checksums <vendor sums url>`). Copy the sha256 it prints. Never type a hash by hand and never commit a placeholder. If a platform has no vendor build, give it an `unsupported` reason.
4. Bump `TRUSTED_LIST_REVISION`.
5. Run `pnpm --filter @aom/runner exec vitest run test/trusted-list.test.ts test/toolbox-manager.test.ts`.

## Bumping a version

Same card flow. Change the starter's pin and the list entry together, pin the new files, bump `TRUSTED_LIST_REVISION`. The old version stays installed until no project uses it.

## Checking the checksum (reviewer)

Run `aom fetch-pinned` again on each changed url and compare the sha256 with the one in the diff. Every changed file must match.

See also [STACK-CATALOGUE.md](STACK-CATALOGUE.md).
