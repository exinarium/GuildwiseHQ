# GWP-621: Codex harness test, login case: reach the fake API as a declared test service

Scope: `apps/runner/test/codex-harness-real.test.ts` only. Test-only change; the product is not at fault and no file under
`apps/runner/src` or `packages/shared/src` changes.

## 1. The question

The login case of `codex-harness-real.test.ts` cannot reach its fake Responses API from inside the harness box. How do we
make the test set-up reach it through the existing test-service declaration (the GWP-571 path), without a new allow rule,
without widening any host, port or protocol check, and while still showing that an undeclared plain-http host is refused?

## 2. Findings

### 2.1 Why the login case is refused today

- `setup()` serves the fake API on `127.0.0.1:<random port>` and gives the adapter `upstream: { url: 'http://fake.test:<port>' }`
  in both modes. In login mode it also passes `-c openai_base_url="http://fake.test:<port>/v1"`.
- `CodexAdapter.runHarnessIn` (`src/adapters/codex.ts` ~1857) then puts `fake.test` into `cliHosts` and sets the test hook
  `proxyTest: { allowPrivate: true, resolve: () => '127.0.0.1' }`. A login session has no route (routes are only for
  `sel.via === 'key'`).
- In login mode Codex therefore sends a **plain** absolute-form request `POST http://fake.test:<port>/v1/responses` to the
  box's proxy (`HTTP_PROXY=http://127.0.0.1:3128`). In `src/sandbox/egress-proxy.ts` (~669-683) the plain path accepts an
  allowed host only when `portOk(port)` is true, and the default allowed ports are 80 and 443. The random port fails, so
  the proxy returns `403 host not allowed`. This is the refusal the owner saw on devbox (ledger aa1498fc: "The runner's proxy
  answers 403 'host not allowed' for fake.test").
- Key mode is not affected: Codex talks to the route on the box's bridge port (`http://127.0.0.1:3128/openai/v1`), and the
  route's upstream is not subject to `portOk`.
- `devopsBoxRefuseHost` plays no part. It is set only for a DevOps box (`l.sandbox.devopsBox`), and this test runs a
  builder.

### 2.2 The plain GWP-571 recipe is not enough: proven on devbox

GWP-571 did this in `codex-browser-mcp-real.test.ts` (commit ac51f2ed7, since reverted in 30c694627 with the rest of the
Codex browser wiring): no `upstream`, `openai_base_url="http://127.0.0.1:<port>/v1"`, and
`testServiceDomains: ['127.0.0.1:<port>']` in the start input. The owner's devbox run (ledger 2f9dc1b0, Codex 0.163.0 and
0.180.0) gave: **"Codex gets 'Connection refused' on http://127.0.0.1:<port>/v1, so the fake API cannot be reached from
inside the harness box."**

The code explains why:

1. The harness box has its own network namespace (`--unshare-net`, `src/sandbox/harness-sandbox.ts:164`).
2. The CLI's environment always ends with `proxyEnv(BRIDGE_PORT)` (`src/adapters/harness-session.ts:220`, applied **after**
   `l.cmd.env`), which sets `NO_PROXY=127.0.0.1,localhost,::1`.
3. Every accepted test-service host is a loopback name (`127.0.0.1`, `::1`, `localhost`; `isTestServiceHost`), so all of
   them are in `NO_PROXY`. Codex connects straight to `127.0.0.1:<port>` inside the box, and nothing listens there.
4. In production, nothing listens there for the CLI either. A declared test service is reached by the **shell**
   (`aom-env`, or `BASH_ENV=aom-bridges.sh` for a tester). The shell's `TEST_SERVICE_BRIDGE` (`src/shims.ts`) starts
   `socat TCP-LISTEN:<port>,bind=127.0.0.1 … PROXY:<proxy>:<host>:<port>,proxyport=<proxy port>`: a loopback listener in
   the command's namespace that CONNECTs through the egress proxy, where only `testServiceListed` lets it through. The CLI
   process never gets such a listener, because the product never needs the CLI to reach a test service.

So declaring the service is necessary (it is the only thing that makes the proxy accept `127.0.0.1:<port>`), but the CLI
also needs the in-box listener that the product gives a shell.

### 2.3 What the test can control without touching product code

- `CodexAdapter`'s host options already take `launch?: (l: HarnessLaunch) => Promise<LaunchedHarness>`
  (`codex.ts:736`). A test may wrap the real `launchInHarnessSandbox`; `bedrock-box-guard.test.ts` does the same.
- Overriding `NO_PROXY` through `l.cmd.env` does nothing, because `proxyEnv` is applied after it (point 2 above). That
  option is out.
- Adding `allowedPorts` through `proxyTest` would only work by leaking an untyped key through the `...(l.proxyTest ?? {})`
  spread, and it would be an allow rule, not a test-service declaration. That option is out.
- The start input is cast `as never`, so `testServiceDomains` passes through to `harnessTestServices(input, 'builder',
  false)`. Builder is in `TEST_SERVICE_ROLES` and the session is not a chat, so the proxy receives `testServices`.

## 3. Options

| # | Set-up | Reaches the fake? | Allowed only by the declaration? | Verdict |
|---|---|---|---|---|
| A | GWP-571 as written: declare `127.0.0.1:<port>`, base URL `127.0.0.1`, no upstream | **No**: proven "Connection refused" (NO_PROXY, own netns) | n/a | rejected |
| B | A plus a test-only in-box loopback listener for the CLI, made like `TEST_SERVICE_BRIDGE` (socat → CONNECT through the box's proxy) | Yes: either directly to the listener (NO_PROXY), or, if the client ignored NO_PROXY, as a plain request to `127.0.0.1:<port>`; both are `testServiceListed` paths | Yes: no `upstream`, so no `allowPrivate` hook; the proxy opens `127.0.0.1:<port>` only because of `testServices` | **recommended** |
| C | Keep `fake.test` and the upstream hook, add `allowedPorts` through the `proxyTest` spread | Yes | No: a port allow rule plus the private-address hook | rejected (card constraint) |
| D | Add a route to the login launch through the hook; base URL at the bridge route | Yes | No: a route is a new allow path, and it changes what login mode means | rejected |
| E | Override the CLI's `NO_PROXY` through the hook | No: `proxyEnv` is applied after `l.cmd.env` | n/a | rejected |

## 4. Recommendation and design (option B)

All changes are in `apps/runner/test/codex-harness-real.test.ts`.

### 4.1 Login-mode set-up

In `setup()`, for `mode === 'login'` only:

1. **No `upstream`.** Pass `upstream: { url: api.url }` only in key mode. Login mode then has no `fake.test` in `cliHosts`
   and no `proxyTest` hook. Its proxy is the product's own configuration for a builder login shift plus the declared
   service.
2. **Base URL on loopback:** `extraArgs: ['-c', \`openai_base_url="http://127.0.0.1:${api.port}/v1"\`]`. Keep
   `fakeApi()` returning `url: http://fake.test:<port>` (key mode and the resume case still use it) and its `port`.
3. **Declare the test service** in the start input: `testServiceDomains: [\`127.0.0.1:${api.port}\`]` (login only, via
   a `run()` option or a closure flag; the key and resume runs do not get it).
4. **The CLI's loopback listener**, through the adapter's `launch` hook (login only):

```ts
import { BRIDGE_PORT, type HarnessLaunch, launchInHarnessSandbox, type LaunchedHarness } from '../src/adapters/harness-session.ts';
import { REAL_SHELL_IN_BOX } from '../src/sandbox/harness-sandbox.ts';

/**
 * In the product, only the shell reaches a declared test service, through a loopback listener that CONNECTs through the
 * box's proxy (aom-env / aom-bridges.sh). The CLI never needs one, so this test gives the CLI the same kind of listener for
 * the fake API: socat on 127.0.0.1:<port> inside the box, CONNECT 127.0.0.1:<port> through the proxy, where only the
 * session's testServices entry lets it through.
 */
function withTestServiceListener(l: HarnessLaunch, port: number): HarnessLaunch {
  const hex = port.toString(16).toUpperCase().padStart(4, '0');
  const listen =
    `socat TCP-LISTEN:${port},bind=127.0.0.1,fork,reuseaddr PROXY:127.0.0.1:127.0.0.1:${port},proxyport=${BRIDGE_PORT} ` +
    '</dev/null >/dev/null 2>&1 &';
  const wait = `for _ in $(seq 1 50); do grep -qi "0100007F:${hex} 0*:0000 0A" /proc/net/tcp && break; sleep 0.1; done;`;
  return {
    ...l,
    cmd: {
      ...l.cmd,
      // the box's bash is the masking shim (it would hide the login file from the CLI too): start through the real shell
      bin: REAL_SHELL_IN_BOX,
      args: ['-c', `${listen} ${wait} exec "$@"`, 'sh', l.cmd.bin, ...l.cmd.args],
    },
  };
}
```

and in the adapter's host options:

```ts
let launched: LaunchedHarness | undefined;
...(mode === 'login'
  ? {
      launch: async (l: HarnessLaunch) => {
        expect(l.replaceShell).toBe(true); // REAL_SHELL_IN_BOX exists only then
        expect(l.testServices).toEqual([`127.0.0.1:${api.port}`]); // the declaration reached the launch
        launched = await launchInHarnessSandbox(withTestServiceListener(l, api.port));
        return launched;
      },
    }
  : {}),
```

Expose `launched` (or `launched.proxy`) from `setup()`/`run()` so the case can read `proxy.asked()` and
`proxy.denied()` afterwards. Both are in-memory lists and can still be read after cleanup closes the proxy.

Notes for the builder:
- `wrapInHarnessSandbox` runs `<real bash> -c '<bridge socat>; sleep 0.2; exec "$@"' sh <bin> <args>`. Our `bin` becomes
  `$1`, so the product's bridge to the proxy (port 3128) is up first, and our listener is a second process in the same
  namespace. The listener connects to the proxy lazily on each connection (`fork`), so the start order does not matter.
- Do not use `/bin/bash` or `bash` for the wrapper. With `replaceShell` they are the masking shim, which hides
  `auth.json`, and Codex would lose its login. `REAL_SHELL_IN_BOX` (`/run/aom-real-bash`) is the real bash that the
  launcher itself uses.
- The test fails if the random port equals `BRIDGE_PORT` (3128). That is practically impossible, but
  `expect(api.port).not.toBe(BRIDGE_PORT)` costs nothing.
- `socat` with the `PROXY:` address is already used inside this box by the product's own `TEST_SERVICE_BRIDGE`, so no new
  tool is needed.

### 4.2 Login-case assertions

Keep every existing assertion of the login case, and add:

- **The model call went through the declaration:** `expect(r.api.seen[0]?.url).toBe('/v1/responses')` and
  `expect(r.api.seen.length).toBeGreaterThanOrEqual(2)` (the exec call, then the answer).
  `expect(launched?.proxy.asked()).toContain('127.0.0.1')`.
- **An undeclared plain-http host is still refused (AC4)**, from the agent's own shell, forced through the proxy. Add
  extra probe lines **to the login case only** (give `script()` an optional `extra: string[]` parameter, so the key and
  resume probes are byte-identical to today):

  ```sh
  echo "UNDECLARED_NAME=$(curl -s -m 5 --noproxy '' -o /dev/null -w %{http_code} http://fake.test:<port>/v1/models)"
  echo "UNDECLARED_PORT=$(curl -s -m 5 --noproxy '' -o /dev/null -w %{http_code} http://127.0.0.1:<port+1>/v1/models)"
  ```

  Expect `403` for both. `--noproxy ''` overrides the box's `NO_PROXY` (curl ≥ 7.53), so the request really reaches the
  proxy. The proxy then refuses an undeclared name on the declared port, and the declared loopback address on an
  undeclared port. Also `expect(launched?.proxy.denied()).toEqual(expect.arrayContaining(['fake.test']))`. Mind the
  quoting: the lines are JSON-encoded into the JS `exec` script, as the existing `script()` does. Use
  `"$(... --noproxy \"\" ...)"` or single quotes carefully, and check the generated string in a quick local run of
  `script()`.
- Add no other "declared host reachable from the shell" probe. The shell shares the box's network namespace, so it would
  find the test listener and prove nothing about the product.

### 4.3 Header comment

Line 19 says `codex-cli 0.164.0`. Align it with the card: "codex-cli 0.163.0 or later (also run with 0.180.0)". Add one
sentence: in login mode the fake API is reached as a declared local test service of the shift (`testServiceDomains`),
with a test-only loopback listener for the CLI, because the product gives such a listener only to the shell.

### 4.4 Unchanged

- The key case and the resume case: same `setup('…', 'key', …)` path, `upstream` kept, same `script()` output (no extra
  lines), same assertions.
- No file under `apps/runner/src` or `packages/shared/src`. No docs change is needed. `docs/RUNNER.md` already describes
  test services as reached by the shell through the proxy.

## 5. Acceptance criteria → design

| AC | How it is met |
|---|---|
| 1. The login case reaches its fake host and passes with the real Codex binary on devbox (0.163.0; 0.180.0 if installed) | §4.1 (declaration plus CLI listener) and §4.2 (`seen[0].url === '/v1/responses'`, `exit 0`). Proof: owner/devbox run (§6). |
| 2. Allowed only through the test's own test-service declaration; no product host/protocol check changes | Login mode has no `upstream`, so no `allowPrivate`/`resolve` hook and no `fake.test` in the allow-list. The proxy opens `127.0.0.1:<port>` only via `testServices` (`testServiceListed`). The `launch` hook asserts `l.testServices` equals the declaration. The diff touches only the test file. |
| 3. The other cases give the same results as before | Key and resume set-ups and their probe scripts are unchanged (§4.4). Compare a devbox run of the base commit with one of the branch. |
| 4. An undeclared plain-http host is still refused | §4.2: `UNDECLARED_NAME` and `UNDECLARED_PORT` are `403`, and `proxy.denied()` contains `fake.test`. The existing unit test `egress-test-services.test.ts` ("plain HTTP: a declared host:port reaches the service; another port is refused") stays green. |

## 6. Test plan for the builder

1. Locally (no bwrap needed, the real-binary suite skips): `pnpm --dir apps/runner typecheck`, the repository's
   lint/format check, and `pnpm --dir apps/runner exec vitest run
   test/codex-harness-real.test.ts test/egress-test-services.test.ts`. The first file is skipped without
   `AOM_CODEX_REAL_BIN`, and the second must pass. Then the runner unit suite as usual.
2. Devbox (needs bwrap, so the owner or DevOps runs it outside any agent sandbox; ask with `aom question`, as on GWP-571 and
   GWP-560), from `apps/runner` in the card worktree:
   - `AOM_CODEX_REAL_BIN=/data/gw-codex/pkg163/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex pnpm exec vitest run test/codex-harness-real.test.ts --reporter=verbose`
   - the same with `/data/gw-codex/pkg/...` (0.180.0);
   - for AC3, the same file at the base commit with 0.163.0 (or the owner's last known result for the key and resume
     cases), so that "same results as before" is a comparison, not an assumption.
3. Paste the outputs in the handoff. If the login case fails, print `launched.proxy.asked()` and `denied()` in the failure
   message, so one devbox run tells "never reached the proxy" (listener or socat problem) apart from "refused by the
   proxy" (declaration problem).

## 7. Risks

- **Codex rejects or retries on the tunnel:** low. The tunnel is plain TCP to an HTTP/1.1 SSE server, the same as the key
  route. If Codex ignores `NO_PROXY` instead, its plain request `http://127.0.0.1:<port>` still hits the `testServiceListed`
  plain path, so it works either way.
- **`/run/aom-real-bash` missing:** it exists only when `replaceShell` is set and the shim folder is made. The hook asserts
  `replaceShell`. Codex harness launches always set it, and they always hide the login file in login mode, so the shim
  folder exists.
- **Groups:** GWP-622 (same group) changes the Codex model route/ledger in product code and may touch the same fake-API
  shape in `codex-devops-guard-real.test.ts`. This card touches neither, so there is no ordering constraint beyond the
  group order.
- **Diverges from the "same as GWP-571" wording:** the declaration path is the same (`testServiceDomains` → proxy
  `testServices`). The extra listener is needed because the GWP-571 recipe was itself proven not to reach the fake from
  the box. It is test-only and mirrors what the product gives a shell.
