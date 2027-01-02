# GWP-659: the response gate test must not use real DNS

## Question

`apps/runner/test/egress-response-gate.test.ts`, case "after a refusal the next request is refused by the latch (403), and
the upstream is not asked again", fails in the core CI job "Runner tests" (run 51670545075: 12,643 passed, this one failed).
Why, and what is the smallest test-only fix? Do the other tests from the same change have the same problem?

## Findings

### Cause

The case starts `startEgressProxy` with one route whose upstream is `http://up.test:<port>` (the local test upstream listens
on 127.0.0.1). On a routed request the proxy picks the address with `publicAddress` (`apps/runner/src/sandbox/egress-proxy.ts:259`):

```ts
const ip = isIP(host) ? host : await (o.resolve ?? (async (h) => (await lookup(h)).address))(host);
```

No `resolve` option is passed, so the proxy calls `dns.lookup('up.test')`. `.test` is a reserved TLD, the lookup fails and
the request handler answers `502 name does not resolve` (`egress-proxy.ts:799-801`). The first response body then has no
`response.failed`, and the first assertion fails.

Where Unix sockets are refused (EPERM, as in this design sandbox) the case skips itself, which is why the build did not see
it. Reproduced the skip here: `vitest run test/egress-response-gate.test.ts` gives 13 passed, 6 skipped.

### The existing option is enough (no proxy change)

`EgressProxyOptions.resolve?: (host: string) => Promise<string>` ("Test hook: resolve names", `egress-proxy.ts:198-199`)
replaces the lookup. With `resolve: async () => '127.0.0.1'`:

- the route sets `privateOk = route.allowPrivateUpstream === true && route.orgSourced !== true` → true (the test route has
  `allowPrivateUpstream: true`, no `orgSourced`), and `routeHit = true` (`egress-proxy.ts:735-736`);
- `publicAddress(..., viaRoute = routeHit && privateOk)` returns `127.0.0.1` through
  `if (viaRoute && (ip === '::1' || ip.startsWith('127.'))) return ip;` (`egress-proxy.ts:270`);
- the proxy connects to `127.0.0.1:<up.port>` with `host: up.test` as header: the local upstream answers.
- `allowedHosts: ['up.test']` still passes the route host check (`egress-proxy.ts:712`).

The second request never reaches `publicAddress`: the request filter sees the latch and answers 403 first
(`egress-proxy.ts:745-750`), so the "upstream asked once" check stays meaningful.

This is the established pattern in the suite: `egress-hardening.test.ts:162,215`, `egress-test-services.test.ts:200,229,260`
and `harness-sandbox.test.ts:115` all pass `resolve: async () => '127.0.0.1'` for `*.test` hosts. The Codex adapter does
the same in its test path (`adapters/codex.ts:1402,1998`, `proxyTest: { allowPrivate, resolve: async () => '127.0.0.1' }`).

### A second place in the same file: the `codexRoute` helper

`codexRoute` (`egress-response-gate.test.ts:~281-326`, added later with the GWP-650 work in merge 97a4968f3) starts the
proxy the same way (`allowedHosts: ['up.test']`, upstream `http://up.test:${upPort}`, no `resolve`). It is used by the
"GWP-650: startEgressProxy with a gated route" cases (`it.for([400, 403, 429, 500])` and "the gate gets the request as
sent ..."). Without DNS each would get 502 instead of the expected status / 200. CI run 51670545075 most likely ran before
that merge, which is why only one case failed there; after it these cases fail the same way on a machine with Unix sockets.
Fix it in the same way.

### Tests that came with GWP-622 (merge 44dec306d) and the GWP-650 follow-up (merge 97a4968f3)

Test files changed by the GWP-622 merge (`git diff --stat 44dec306d^1 44dec306d -- apps/runner/test`):

| File | Network / host names | Change needed |
|---|---|---|
| `egress-response-gate.test.ts` | `up.test` in the latch case and in `codexRoute` (no `resolve`) | **yes, both** |
| `codex-exec-gate.test.ts` | none (pure gate unit tests on strings/buffers) | no |
| `codex-model-filter.test.ts` | `baseUrl: 'https://api.openai.com'` at line ~269, a plan string passed to `modelProxyPlan`; nothing connects | no |
| `codex-model-ledger.test.ts` | none | no |
| `harness-devops-box.test.ts` | none | no |
| `harness-devops-model-ledger.test.ts` | none | no |
| `codex-devops-guard-real.test.ts` | `http://fake.test:<port>` as the model upstream; predates GWP-622, owner-only (skips unless `AOM_CODEX_REAL_BIN` is set), and the adapter already passes `resolve: async () => '127.0.0.1'` when `upstream.allowPrivate` is set (`adapters/codex.ts:1402,1998`) | no |

The GWP-650 merge also touched `codex-exec-gate`, `codex-model-filter`, `devops-box-messages`, `devops-guard-matrix`,
`devops-parity-records`, `harness-devops-box`, `harness-devops-runner` and `helpers/fake-codex-bin.ts`; none of them starts
an egress proxy with a name host.

## Options

1. **Pass `resolve: async () => '127.0.0.1'` in the two `startEgressProxy` calls of the test file** (recommended).
   Uses the existing test hook, matches the suite's convention, no production change, keeps the host-allow and
   private-route paths under test.
2. Change the upstream to `http://127.0.0.1:<port>`. Also works (IP needs no lookup), but `allowedHosts` would have to
   list `127.0.0.1` and the test would no longer cover the named-host route; the card asks for the resolve option.
3. Mock `dns.lookup` or edit `/etc/hosts`: excluded by the card.

## Recommendation and design

Option 1. Test-only, one file: `apps/runner/test/egress-response-gate.test.ts`.

1. Latch case (`describe('startEgressProxy with a responseGate route')`, ~line 182): add to the options object

   ```ts
   return await startEgressProxy({
     socketPath,
     allowedHosts: ['up.test'],
     resolve: async () => '127.0.0.1', // up.test is the local upstream: no DNS in the test
     routes: [ /* unchanged */ ],
   });
   ```

2. `codexRoute` helper (~line 287): the same `resolve: async () => '127.0.0.1'` line.

Nothing else changes: the EPERM catch and `ctx.skip()` stay; the three assertions (`first.body` contains
`response.failed`, `second.status === 403`, `up.state.requests === 1`) stay as they are. No file under `apps/runner/src`
changes.

Optional, only if the builder wants to prove the hook was used: let the resolver record the names it was asked
(`const looked: string[] = []; resolve: async (h) => (looked.push(h), '127.0.0.1')`) and assert
`looked` equals `['up.test']` in the latch case. Not required by the card.

### Verifying offline

In this design sandbox Unix sockets are refused, so the cases skip. The builder (or tester) must run where Unix sockets
work but DNS does not, for example `unshare -rn` (user + network namespace, loopback only after `ip link set lo up`) or a
container with `--network none`:

```
pnpm --dir apps/runner exec vitest run test/egress-response-gate.test.ts
```

Expect 19 run, 0 skipped. Before the fix the latch case and the GWP-650 route cases fail with 502 there; after it they pass.
Then run the whole runner unit suite once (`pnpm --dir apps/runner test`, with a time limit).

### Risks

- None for production: no source change.
- If the namespace has no loopback up, the local upstream cannot listen; bring `lo` up first. That is an environment detail,
  not a test change.

### Acceptance criteria → design

| Criterion | How it is met |
|---|---|
| Latch case passes with no network/DNS (Unix sockets available) | `resolve` maps `up.test` to 127.0.0.1; no `dns.lookup` call remains |
| Still asserts refusal, 403, one upstream request | assertions untouched; the 403 comes from the request filter before any connect |
| Other GWP-622 tests checked, fixed via resolve where needed | table above; only `codexRoute` in the same file needs it |
| No file under `apps/runner/src` changed | diff is the one test file |
| Core CI "Runner tests" on development has no failure from these files | follows from the above; check the first CI run after merge |
