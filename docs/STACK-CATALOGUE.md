# Stack catalogue

The list of starters a new project can begin from. It lives in one place, `packages/shared/src/stacks/`, and the server,
the web app and the runner all import it. Nothing is copied. The catalogue holds facts and words only: no sign-in, no
secret. The runner creates and starts a starter on the user's computer; the server never does.

The twelve starters, in order: Next.js (`nextjs`), Astro (`astro`), Vite + React (`vite-react`), SvelteKit (`sveltekit`),
Expo (`expo`), Django (`django`), FastAPI (`fastapi`), Rails (`rails`), Laravel (`laravel`), .NET web API
(`dotnet-webapi`), Go (`go`) and the empty repository (`empty`).

## How it relates to the toolchain

The catalogue sits one level above the runner's toolchain table (`apps/runner/src/toolchain/stacks.ts`) and feeds it; it
does not replace it. A starter is a framework on a runtime.

- `tools[].tool` is a key of the runner's `TOOLS`; `identify.runtime` is an id of `STACKS`. A runner test fails when one
  does not exist.
- The runner still detects runtimes (`detectStacks`) and still installs dependencies from `StackSpec.deps`. A created
  starter is installed with those same steps.
- `identifyStarters(view)` (`toolchain/detect.ts`) tells which starter a repository was made from, with the declarative
  `identify` rules. It adds to `detectStacks`; it changes nothing there.
- Bringing in existing code (`repo.inspect`, see `RUNNER.md`) uses only these two: `detectStacks` for the runtimes and
  `identifyStarters` for the framework name, accepted only when the starter's `identify.runtime` was also detected. A
  stack added here or in `stacks.ts` is recognised there without other changes. A `StackSpec` with `role: 'support'`
  (Docker, Playwright) adds tools but never makes a repository recognised on its own.
- The tool pins here are the versions the starter was verified with. Where `pins.ts` names the same tool (uv), a runner
  test requires the two to be equal.

## Fields of a starter

| Field | Meaning |
| --- | --- |
| `id` | Stable kebab-case id, unique. One of `STARTER_IDS`. |
| `name`, `tag` | The words on the screen: the name and one line. Use the screen words of GW2-01-SPEC section 4. |
| `why`, `whenNot` | Plain language: when to choose it, when not to. |
| `parts` | What the project consists of, one short line each. |
| `tools` | `{ tool, name, version }`: the runner tool id, the shown name and an exact version (`22.23.5`; no range, no `latest`). Empty only for `empty`. |
| `create.steps` | Argument lists, never a shell string. `run` steps (`argv`, `cwd`: `parent` or `project`, optional `env`) and `write` steps (a file in the project). Placeholders: `{name}` the project folder, `{port}`. Every prompt is answered by flags. |
| `create.pins` | The package versions the steps pin; each must appear in the command (`pkg@1.2.3`, `pkg==1.2.3`, `pkg=1.2.3` or `-v 1.2.3`). |
| `identify` | `runtime` (a `STACKS` id) and `allOf` rules: `file` (glob; a pattern without `/` matches the file name up to three folders down), `contains` (a file with a text), `dependency` (a name in `package.json`, `pyproject.toml`, `Gemfile`, `composer.json` or `go.mod`; a `pyproject.toml` rule also holds when the name is in `requirements.txt`), `empty`. All rules must hold. |
| `start` | `http` (command, `{port}`, path, status 200, seconds to wait), `process` (still alive after N seconds) or `none` (the empty repository). |

`commandText(steps)` writes the create command for a person to read; it is derived from the steps and never stored twice.

## Adding a starter

1. Add the id to `STARTER_IDS` and one object to `STARTERS` in `packages/shared/src/stacks/catalogue.ts`. The order of the two lists must match; the schema checks every entry when the package loads.
2. Use only commands that never wait: `npx --yes`, `npm create --yes`, flags for every question, no install inside the create step when the creator offers a way to skip it (the runner installs dependencies afterwards).
3. Pin every tool and package. Make `identify` rules that match only this starter: the unit tests identify a fixture of every starter and require that no other starter matches.
4. Add a fixture to `packages/shared/test/stack-catalogue.test.ts` and `apps/runner/test/stack-catalogue-runner.test.ts`.
5. If the starter needs a tool or runtime the runner does not know, add it to `stacks.ts` first.
6. Run the real test (below) for the new id.

## Re-verifying

The unit tests (`pnpm --filter @aom/shared test`, `pnpm --filter @aom/runner test`) check the schema, the pins, the
order and the identify rules. They do not create anything.

The real test creates and starts every starter in the runner's deps box (stdin closed, a timeout per step, the network
open), checks that the created project is identified as that starter and no other, installs its dependencies, starts it
and waits for its start condition. It needs bubblewrap, the pinned tools (exact versions) and these hosts: the npm,
PyPI, RubyGems, Packagist, NuGet and Go registries, `nodejs.org`, `go.dev`, `github.com` downloads, `releases.astral.sh`.

```
AOM_STARTERS_REAL=1 pnpm --filter @aom/runner exec vitest run test/starters-real.test.ts
AOM_STARTERS_ONLY=go,django   # only these ids
AOM_STARTERS_ROOTS=/a:/b      # tool folders (default: the user-space toolchains folder)
```

A failure names the starter id, the phase (tools, create step, identify, deps, start), the command and the last 8 KiB of
output. When a tool version drifts, install the new version, run the test, then change the pin and the create command
together. Astro's creator looks up `github.com` and only works where name resolution works, as it does in the deps box.

## Verification status

The real create-and-start test (`AOM_STARTERS_REAL=1 pnpm --filter @aom/runner exec vitest run test/starters-real.test.ts`) has not been run for this change. It needs network access, the deps box and the pinned tools on one machine.

- Commands taken from the verified design list: Next.js, Vite and React, SvelteKit, Expo, Django, FastAPI.
- Astro needs real DNS for its creator, so it only passes in the deps box.
- Rails, Laravel, .NET web API and Go are unverified. Their tool pins (ruby, bundler, php, composer, dotnet, go, laravel/laravel, python) are placeholders: run the real test, then set the pins and commands to what passes.
- The .NET `dotnet new globaljson --sdk-version` step and the Go `go mod edit -go=` step from the design were left out: the SDK and Go versions are pinned through the tool pins, so the extra steps were not needed.
