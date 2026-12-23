# GWP-559: Vertex, path-limited sessions use the multi-region host for `us` and `eu`

Design report. Base read: `development` at 57e1688d9, plus the unlanded GWP-522 branch
(`guildwise/gwp-522-devops-on-the-vertex-ai-backend-runner-m`), read through `git show`. The card builds only after
GWP-522 has merged.

## 1. Question

A path-limited (architect, writer and other path-limited roles) Claude Code session on Vertex AI runs the whole `claude`
process in the runner's harness sandbox. Its egress proxy lets the process reach only the hosts the runner lists. For
the multi-regions `us` and `eu` the runner lists the wrong host, so the session cannot reach its model. What has to change
so that the listed host is the one Claude Code really calls, derived from GWP-522's helper, without a second mapping and
without any credential entering the box?

## 2. Findings

### 2.1 Where the path-limited Vertex host is built today

`apps/runner/src/adapters/claude-scoped-box.ts`, `backendModelAccess` (lines 117-124, the same on the GWP-522 branch):

```ts
const region = i.env.CLOUD_ML_REGION ?? 'global';
hosts.push(
  region === 'global' ? 'aiplatform.googleapis.com' : `${region}-aiplatform.googleapis.com`,
  'oauth2.googleapis.com',
);
hostOf(i.env.ANTHROPIC_VERTEX_BASE_URL);
```

For `us` this gives `us-aiplatform.googleapis.com` and for `eu` it gives `eu-aiplatform.googleapis.com`. Neither host is
used by Claude Code.

This is the **only** place in the path-limited route that names the Vertex host. The result is `access.cliHosts`.
`ClaudeCodeAdapter.spawnScoped` (claude-code.ts, around line 2674 on the GWP-522 branch) passes it to
`launchInHarnessSandbox`, which uses it as the egress proxy's `allowedHosts`
(`[...l.cliHosts, ...SHELL_DOMAINS, ...extraHosts]`, harness-session.ts line 143). `hostAllowed` matches entries
**exactly**, unless an entry starts with `*.`. So the box reaches only the host strings listed here.

### 2.2 Who picks the request target in a path-limited session

The runner does not route a path-limited Vertex session's model calls. `backendModelAccess` returns `routes: []` for
Bedrock and Vertex. Claude Code reaches Vertex itself with CONNECT, using `CLOUD_ML_REGION`, `ANTHROPIC_VERTEX_PROJECT_ID`
and the key file named by `GOOGLE_APPLICATION_CREDENTIALS`. All three are set by `backendProcessEnv` in
claude-backend.ts. So "sends its model requests to `aiplatform.us.rep.googleapis.com`" means:

1. Claude Code picks that host for `CLOUD_ML_REGION=us`. This is confirmed below.
2. The box's allow-list admits it. This is the bug.

The Vertex client's default base URL (`anthropic-sdk-typescript`, `packages/vertex-sdk/src/client.ts`, read on
2026-12-23) is used when `ANTHROPIC_VERTEX_BASE_URL` is not set:

| region | base URL |
|---|---|
| `global` | `https://aiplatform.googleapis.com/v1` |
| `us` | `https://aiplatform.us.rep.googleapis.com/v1` |
| `eu` | `https://aiplatform.eu.rep.googleapis.com/v1` |
| any other region | `https://<region>-aiplatform.googleapis.com/v1` |

The GWP-522 report (section "What Claude Code expects in front of Vertex") records the same mapping.

### 2.3 The GWP-522 helper

GWP-522 adds this to `apps/runner/src/box/launch.ts`:

```ts
/** GWP-522: the Vertex AI endpoint of a region, as Claude Code picks it, or the backend's own endpoint. */
export function vertexUpstream(region: string, baseUrl?: string): string {
  if (baseUrl?.trim()) return baseUrl.trim().replace(/\/+$/, '');
  const r = region || 'global';
  if (r === 'global') return 'https://aiplatform.googleapis.com/v1';
  if (r === 'us' || r === 'eu') return `https://aiplatform.${r}.rep.googleapis.com/v1`;
  return `https://${r}-aiplatform.googleapis.com/v1`;
}
```

It returns a **URL**, not a host. The DevOps box's Vertex route (`vertexProxyPlan`) uses it as the route upstream.
`vertex-route.test.ts` already tests it for `global`, `''`, `us`, `eu`, `us-east5` and an own endpoint. GWP-522's own
report (section "Follow-ups") names this card's bug and says `vertexUpstream` "can be reused there". GWP-522 leaves
`claude-scoped-box.ts` unchanged on purpose (its AC 8: other roles keep their Vertex behaviour).

### 2.4 `MODEL_API_HOSTS` / `isModelApiHost` are not the path-limited allow-list

The planning note and the current Card Brief say to add the rep hosts to `MODEL_API_HOSTS`. **That is not needed and
would be wrong for this card:**

- `MODEL_API_HOSTS` and `isModelApiHost` form a **deny** list. They are used only as `refuseHost` of a **DevOps** box
  (`devopsBoxRefuseHost`, harness-session.ts line 129, and `launchMacBox`), so that a DevOps box reaches a model only
  through its route. A path-limited session has `sandbox.devopsBox` unset, so `refuseHost` is not passed and this list
  does not apply to it.
- GWP-522 already extends `isModelApiHost` with
  `/^aiplatform\.[a-z0-9-]+\.rep\.googleapis\.com$/` and `/^[a-z0-9-]+-aiplatform\.googleapis\.com$/`. A DevOps box
  therefore already refuses the rep hosts by CONNECT. Adding them to `MODEL_API_HOSTS` would change nothing.
- These regexes classify hosts. They do not map a region to a host, so they are not a "second region-to-host mapping"
  in the sense of AC 4. Leave them alone.

### 2.5 Other places that could hold a Vertex host

On the GWP-522 branch, `git grep "googleapis\|CLOUD_ML_REGION"` over `apps/runner/src` and `packages/shared/src` finds:

- `claude-backend.ts:87`, which sets `CLOUD_ML_REGION`. This is the input, not a host.
- `claude-scoped-box.ts:118-121`, the bug.
- `launch.ts`, with `vertexUpstream`, `isModelApiHost` and `MODEL_API_HOSTS`.
- Unrelated Gemini, Sheets and Drive hosts.

Unboxed Vertex sessions build no host list. Claude Code's own sandbox has no runner-written Vertex allow-list. So the
only change to behaviour is in `backendModelAccess`.

### 2.6 Region input validation

`validateBackendFields` (packages/shared `models/backends.ts:273`) accepts a Vertex region only if it matches
`/^[a-z0-9-]{2,40}$/`. `vertexModelCredential` checks `/^[a-z0-9-]+$/` again. `backendModelAccess` reads the region
from the session env and does not check it. Today a strange value only produces a strange literal host string. When the
host comes from `new URL(vertexUpstream(region)).hostname`, a value such as `x/y` would become host `x`, so the builder
must guard the region before calling the helper (see 4.1).

## 3. Options

| Option | What | For | Against |
|---|---|---|---|
| **A. `backendModelAccess` takes the host from `vertexUpstream(region)`** (recommended) | Replace the inline ternary with the hostname of `vertexUpstream(region)`. Keep `oauth2.googleapis.com` and the `ANTHROPIC_VERTEX_BASE_URL` host as they are. | One mapping, which is also the one the DevOps route uses. A 3-line change. The allow-list then holds exactly the host Claude Code calls. | none |
| B. Call `vertexUpstream(region, ANTHROPIC_VERTEX_BASE_URL)` | Let the helper choose between the endpoint and the region host. | Also one call. | Narrows today's list: with an own endpoint set, the region host is dropped. The card says not to change behaviour beyond the host fix. |
| C. A new `vertexHost(region)` helper in launch.ts, used by `vertexUpstream` and the scoped box | Refactor GWP-522's helper so it returns a host. | A host-level API. | Edits GWP-522's tested helper for no gain. A one-line `new URL(...).hostname` does the same. |
| D. Add the rep hosts to `MODEL_API_HOSTS` (current brief, item 2) | | | Wrong list (a deny list for DevOps boxes, see 2.4). GWP-522 already covers it with a regex. Does not fix the path-limited allow-list. |

## 4. Design (option A)

### 4.1 `apps/runner/src/adapters/claude-scoped-box.ts`

Import `vertexUpstream` from `../box/launch.ts`. The file already imports `boxedClaudeEnv`, `MODEL_PATHS` and
`ModelProxyPlan` from there, so no new dependency direction is added. Replace the Vertex branch of `backendModelAccess`:

```ts
} else {
  // GWP-559: the host Claude Code calls for the region (global, the multi-regions us/eu, or a region), from the one
  // region-to-host mapping (GWP-522's `vertexUpstream`); a region that is not a plain name gets no host
  const region = i.env.CLOUD_ML_REGION || 'global';
  if (/^[a-z0-9-]+$/.test(region)) hostOf(vertexUpstream(region));
  hosts.push('oauth2.googleapis.com');
  hostOf(i.env.ANTHROPIC_VERTEX_BASE_URL);
}
```

Notes for the builder:

- Use the existing `hostOf` closure: it already does `new URL(u).hostname` and ignores a value that is not a URL.
- Call `vertexUpstream(region)` **without** the base URL (not option B). The own endpoint's host is still added by the
  existing `hostOf(i.env.ANTHROPIC_VERTEX_BASE_URL)`.
- Keep the order: the region host first, then `oauth2.googleapis.com`. The existing test asserts
  `['us-east5-aiplatform.googleapis.com', 'oauth2.googleapis.com']` with `toEqual`.
- `??` becomes `||`, so an empty `CLOUD_ML_REGION` also means `global`, as `vertexUpstream` already treats `''`.
  `backendProcessEnv` never sets it empty (`|| 'global'`), so nothing changes in practice.
- The region guard fails closed. A malformed region adds no model host, so the session cannot reach Vertex. It does not
  add a wrong host. The guard uses the same pattern as `vertexModelCredential`.
- Update the doc comment of `backendModelAccess` ("only the backend's own hosts are reachable") only if it is needed.
  It stays true.
- Do **not** touch `hiddenFiles`, `unsetForShell`, `BACKEND_SECRET_VARS`, `writeVertexKey` or `backendProcessEnv`. The
  key-file handling of path-limited sessions is unchanged, and this card adds no credential to the box (AC 6).

### 4.2 No changes

- `box/launch.ts`: `vertexUpstream`, `isModelApiHost`, `MODEL_API_HOSTS` and `vertexProxyPlan` stay as GWP-522 lands
  them (see 2.4).
- `claude-code.ts` (`spawnScoped`, `backendSession`): it already passes `access.cliHosts` to the launch.
- Unboxed Vertex sessions and the DevOps Vertex box: no change.

### 4.3 Tests (`apps/runner/test/claude-scoped-box.test.ts`)

1. **Table-driven address test (AC 1, 2, 3, 5)**, next to the existing "Bedrock and Vertex: only their hosts" test:

   ```ts
   it.each([
     ['us', 'aiplatform.us.rep.googleapis.com'],
     ['eu', 'aiplatform.eu.rep.googleapis.com'],
     ['europe-west1', 'europe-west1-aiplatform.googleapis.com'],
     ['global', 'aiplatform.googleapis.com'],
   ])('Vertex %s: the box may reach %s, the host Claude Code calls for that region', (region, host) => {
     const v = backendModelAccess({
       backend: 'vertex', source: 'workstation', bridgePort: 1,
       env: { CLOUD_ML_REGION: region, GOOGLE_APPLICATION_CREDENTIALS: '/s/k.json' },
     });
     expect(v.cliHosts).toEqual([host, 'oauth2.googleapis.com']);
     expect(new URL(vertexUpstream(region)).hostname).toBe(host); // the same mapping as the DevOps route
     expect(hostAllowed(host, v.cliHosts)).toBe(true);            // what the egress proxy checks
     expect(v.hiddenFiles).toEqual(['/s/k.json']);
     expect(v.routes).toEqual([]);
   });
   ```

   Also assert that the old hosts are gone: `us-aiplatform.googleapis.com` is not in the `us` row's `cliHosts`, and
   `eu-aiplatform.googleapis.com` is not in the `eu` row's. `hostAllowed` is exported from
   `src/sandbox/egress-proxy.ts`.
2. **Edge cases**: an own endpoint keeps both hosts (`CLOUD_ML_REGION: 'us'` plus
   `ANTHROPIC_VERTEX_BASE_URL: 'https://vx.example.com/v1'` gives
   `['aiplatform.us.rep.googleapis.com', 'oauth2.googleapis.com', 'vx.example.com']`). A malformed region (`'us/x'`)
   gives no aiplatform host and no host `us`. A missing `CLOUD_ML_REGION` gives `aiplatform.googleapis.com`.
3. **Adapter-level allow-list (recommended, the card's "assert the box route allow-list contains the same host")**: the
   `scopedAdapter` fixture in the same file (around line 240) already seals a gateway credential into a `ProviderStore`
   and records every `HarnessLaunch`. Add an option that seals a Vertex credential (`projectId`, `region: 'eu'`, a
   generated service-account JSON as in `vertex-route.test.ts`). Start an architect or writer shift on
   `vertex:<model>` and assert:
   - `launches[0].cliHosts` contains `aiplatform.eu.rep.googleapis.com`;
   - `launches[0].cliHosts` does not contain `eu-aiplatform.googleapis.com`;
   - `launches[0].hiddenFromShell` holds the key file;
   - `launches[0].unsetForShell` includes `GOOGLE_APPLICATION_CREDENTIALS`.

   If the fixture cannot start a backend session without more plumbing than about 30 lines, drop this test and say so
   in the handoff. Tests 1 and 2 already cover the AC.
4. **Regression**: the existing `claude-scoped-box.test.ts` `us-east5` assertion passes unchanged. Run
   `claude-scoped-box.test.ts`, `claude-backends.test.ts`, `vertex-route.test.ts`, `vertex-box-guard.test.ts`,
   `model-route.test.ts`, `bedrock-route.test.ts` and `devops-guard-matrix.test.ts`, with
   `pnpm --filter @aom/runner exec vitest run <files>`.

Do not run in the build shift; leave these for the tester or devbox: tests that need real bubblewrap and a Unix socket
(the `*-real.test.ts` opt-ins) and a manual boxed session against a real Vertex project in `us` or `eu`. Name them in
the handoff.

### 4.4 Docs

`docs/RUNNER.md`, "Path-limited edit" list, around line 2068 on the GWP-522 branch ("Bedrock and Vertex by their own
hosts ..."). Add one short clause: Vertex's host is the one Claude Code picks for the region:
`aiplatform.googleapis.com` for `global`, `aiplatform.us.rep.googleapis.com` / `aiplatform.eu.rep.googleapis.com` for
the multi-regions, `<region>-aiplatform.googleapis.com` for a region, plus `oauth2.googleapis.com` and an own endpoint.
The section "Claude Code on Bedrock, Vertex AI or a gateway" names no host, so it needs no change. Add a CHANGELOG or
what's-new line only if the repository's conventions ask for one for a runner bug fix. Check how GWP-521 and GWP-522
did it.

### 4.5 Size and risk

About 10 changed lines of product code and 40-80 lines of tests. Not large.

Risks:

- **Merge conflicts** with GWP-560 and GWP-561, which edit Bedrock code in `claude-scoped-box.ts` and `launch.ts`.
  Different functions, so the conflicts are textual only.
- **A region Claude Code maps differently in a future SDK version.** `vertexUpstream` is then the one place to change,
  and `vertex-route.test.ts` plus the new table test catch any divergence between the two routes.
- **Security**: the allow-list changes from one wrong `*-aiplatform` host to one right `aiplatform.<mr>.rep` host. No
  widening beyond the host Claude Code needs; still exact entries, no wildcard.

## 5. Acceptance criteria mapping

| AC | Design | Test |
|---|---|---|
| 1 `us` sends to `aiplatform.us.rep.googleapis.com` | 4.1: allow-list host from `vertexUpstream('us')`. Claude Code picks that host itself (2.2). | 4.3.1 row `us`; 4.3.3 (eu variant) |
| 2 `eu` sends to `aiplatform.eu.rep.googleapis.com` | same | 4.3.1 row `eu`; 4.3.3 |
| 3 a single region keeps its regional host | `vertexUpstream` keeps `<region>-aiplatform.googleapis.com` | 4.3.1 row `europe-west1`; existing `us-east5` test |
| 4 the host comes from the GWP-522 helper; no second mapping | the inline ternary is removed; `vertexUpstream` is the only mapping (`isModelApiHost` regexes classify, they do not map; 2.4) | 4.3.1 asserts equality with `vertexUpstream`; reviewer greps `aiplatform` in `apps/runner/src` |
| 5 an automated address test covers us, eu and one region | 4.3.1 | itself |
| 6 no Vertex credential in the box from this change | `hiddenFiles`, `unsetForShell`, `writeVertexKey` and `backendProcessEnv` untouched | 4.3.1 asserts `hiddenFiles` and no routes; 4.3.3 asserts `hiddenFromShell` and `unsetForShell` |

## 6. Assumptions about unlanded dependencies (GWP-522)

1. GWP-522 lands `export function vertexUpstream(region: string, baseUrl?: string): string` in
   `apps/runner/src/box/launch.ts`. It returns a URL (`https://<host>/v1`) and maps `global`/`''`, `us`, `eu` and other
   regions as in 2.3. *If it is renamed, moved or returns a host:* import it from its new place, and drop the
   `new URL(...).hostname` step if it already returns a host. The design is otherwise the same.
2. GWP-522 leaves `backendModelAccess` in `claude-scoped-box.ts` as it is today: inline ternary, `hostOf` closure and
   order region host then `oauth2.googleapis.com`. *If GWP-522 already fixed it:* this card shrinks to the tests and the
   docs line.
3. GWP-522 extends `isModelApiHost` with the rep and regional regexes, and `MODEL_API_HOSTS` is used only for the DevOps
   box's `refuseHost`. *If the regexes did not land:* add the rep hosts to the DevOps deny list as a separate, small
   follow-up. They do not affect the path-limited allow-list.
4. Path-limited sessions still reach Vertex by CONNECT with the key file hidden from the shell (`routes: []`), not
   through GWP-522's token route. *If GWP-522 moved path-limited sessions onto the `/vertex` route:* the host is then the
   route upstream, which already comes from `vertexUpstream`. This card only needs the test against
   `modelProxyPlan(...).route.upstream`, and the `cliHosts` change does not apply.

## 7. Recommendation

Build option A: about three lines in `backendModelAccess`, a table test, an optional adapter-level allow-list test and
one docs clause. Correct the Card Brief: do **not** touch `MODEL_API_HOSTS`.
