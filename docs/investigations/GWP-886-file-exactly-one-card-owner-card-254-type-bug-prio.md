# Pairing by hand with a private CA, a plain pair error, and three texts on Settings > Computers

Base: `fafd220f1` (origin `development`). Bug, normal priority, one card.

## The question

Five findings from UAT on a clean Ubuntu 24.04 computer installed with `--ca-file`:

- R1. `pair` run by hand stops with only `fetch failed` because only the service unit has `NODE_EXTRA_CA_CERTS`. The same
  applies to the other commands a person runs by hand that call the Guildwise server.
- R2. A failed pair must say which server could not be reached and why, that nothing was changed and that the code can
  still be used.
- R3. The offline hint for a computer whose command is not known shows `` `<runner command> doctor` `` and points at the
  page the reader is already on.
- R4. During the first install the card says "Being set up", but the dot next to it says "Offline".
- R5. After a successful pair on a computer that already runs the service, the next step says `repos add` and `start`.
  Both are wrong there.

## Findings

### Which hand-run commands call the Guildwise server

| Command | Code | Transport | Instance CA today |
|---|---|---|---|
| `pair` | `cli.ts` `pair()` → `pair-request.ts` `pairWithServer()` | global `fetch` POST `/api/runner/pair` | no |
| `up` (pairing step) | `cli.ts` `up()` → `up.ts` `preparePairing()` → `post()` | global `fetch` POST `/api/runner/pair` or `/api/runner/enroll` | no |
| `up` / `start` (the runner it then runs) | `cli.ts` `start()` → `RunnerHost` → `Runner` | WebSocket (`connection/client.ts` `RunnerClient.connect`), `ServerHttp` (attachments, `runner.ts` `serverFetch` seam), `CopyDialer` WebSocket (`runs/copy-dial.ts`), `Updater` fetch (`cli.ts` ~692, `update/apply.ts`) | no |
| `rotate-token` | `cli.ts` `rotateToken()` → `connection/rotate.ts` `requestRotatedToken()` | WebSocket | no |
| `leave` | `leave-command.ts` → `connection/leave.ts` | WebSocket, `ca` option | yes (the pattern) |
| `doctor` | `doctor/legacy.ts` ~466 → `health/instance-ca.ts` `healthFetch()` | undici fetch with a per-request `Agent` | yes (the pattern) |
| `pairing-proof`, `repos`, `auth`, `status`, `pairings`, `unpair` | local files only | none | n/a |
| `integrations`, `accounts`, `ceo`, `apps`, `machine-admin`, `approve` and similar | the local app API of the running runner, or a code host / AI provider, not the Guildwise server | n/a | n/a |
| app API `POST pair` (desktop app) | `app-api/pair.ts` `pairForApp()` → `pairWithServer()` | runs inside the running runner process | inherits the fix |

The service unit runs `start` with `Environment=NODE_EXTRA_CA_CERTS=<ca.pem>` (`apps/runner/admin/guildwise-admin.cjs`
605–606, 670–671, launchd 715). In that process `loadInstanceCa()` returns `kind: 'env'`, so it trusts the CA through
Node's own handling and does not need a per-request one. The fix below only adds the CA where `loadInstanceCa()` says
`kind: 'ok'`, which is a hand run. The service therefore behaves exactly as before.

`up` is pairing followed by `start` in the foreground. So for `up` to work by hand against a private-CA server, the
runner it starts must trust the instance CA on its own connections to the server too. Without that, pairing succeeds
and the WebSocket then fails with a certificate error in a loop. I include this in the card (R1c below). It is plumbing
of one PEM string into four places that already have an option or a seam for it.

### The existing pattern (reuse, do not duplicate)

`health/instance-ca.ts`:

- `loadInstanceCa()` finds and judges the file: no link, owner, not writable by others, parents, size, certificates
  only. It returns `env | missing | ok | refused`.
- `healthFetch(url, pem)` uses undici `fetch` with `new Agent({ connect: { ca: [...rootCertificates, pem] } })` for one
  request and closes the agent after.
- `caLine(ca)` and `tlsHint(err, ca)` give the doctor wording.
- `connection/leave.ts` adds `ca: [...rootCertificates, opts.ca]` to the `ws` options. `leave-command.ts` loads the CA
  through an injectable `instanceCa?: () => InstanceCa` dependency, which is the test seam to copy.

### The error today (R2)

`pairWithServer` awaits `fetch` with no try/catch and no timeout. undici rejects with `TypeError('fetch failed')` and
`cause` set to the real error (`code` `ENOTFOUND`, `EAI_AGAIN`, `ECONNREFUSED`, `UND_ERR_CONNECT_TIMEOUT`, `ETIMEDOUT`,
or a TLS code such as `UNABLE_TO_VERIFY_LEAF_SIGNATURE`, `SELF_SIGNED_CERT_IN_CHAIN`, `DEPTH_ZERO_SELF_SIGNED_CERT`,
`UNABLE_TO_GET_ISSUER_CERT_LOCALLY`, `ERR_TLS_CERT_ALTNAME_INVALID`, `CERT_HAS_EXPIRED`). The CLI's top-level handler
(`cli.ts` near the end, `console.error(err.message)`) prints only `fetch failed`.

The doctor has no plain-words classifier. It prints the raw message through `tlsHint`. No other classifier for these
codes exists in `apps/runner/src` (I searched for `ENOTFOUND`). So the classifier is new, and it goes next to
`tlsHint` in `instance-ca.ts` so the doctor can use it later.

Nothing is written before the POST succeeds: `addPairing` runs after a 2xx answer, and `writeOffers` runs after that.
"Nothing was changed" is therefore true. One exception: with `--previous-file` (installer-only, the hand-over from
office work only), `readPairingProof` deletes the hand-over file before the request, which it does by design. That is
not the person's configuration, pairing or service, so the sentence stays true for what it is about. Do not change
that deletion.

### R3: where the text comes from

The text the reader saw is not built by `unknownRunnerHint` / `runnerCommandHint`. It is
`apps/web/src/lib/workstations.ts` `offlineNotice()`:

```
On the computer, run `${runnerCommandString(w, 'doctor')}` to see why; restarting the computer also restarts the app.${runnerCommandHelp(w)}
```

`runnerCommandHelp` appends `RUNNER_COMMAND_HELP` ("... Settings › Computers shows the exact command of each
computer."). `offlineNotice` is shown in `WorkstationCard.tsx` (Settings > Computers) and counted in
`components/shell/useShellHealth.ts`.

`unknownRunnerHint`, `runnerCommandHint` and `RUNNER_COMMAND_HELP` are also used in agent prompts
(`prompt/devops.ts`, `prompt/chat.ts`), preflight fixes, the integrations registry, server notices and about fifteen
web panels on other pages. There, "Settings › Computers shows the exact command" is a correct pointer.
`e2e/tests/safety-choice.spec.ts` asserts that sentence. Changing them globally would rewrite agent prompts and break
an E2E spec for no gain.

Constraint from `apps/runner/test/runner-command-texts.test.ts` (rule 2): product code under `apps/web/src` may not
hand-write `guildwise-runner <verb>`. Such texts must come from `packages/shared/src/security/runner-command.ts`, which
is excluded as "the builder". So the new two-form text lives in `runner-command.ts`.

### R4: which dot

`SettingsComputers.tsx` `ComputerCard` (another member's computer) already shows the "Being set up" badge. The dot the
reader saw is in `components/workstations/WorkstationCard.tsx` line ~251: `<ConnectionDot connected={w.connected} />`.
Its label falls back to `'Offline'` (`components/ui.tsx` `ConnectionDot`). The panel under it uses
`isSettingUp(health)` (`components/health/lines.ts` 102: `!c.connected && c.lastSeenAt === null`) and shows
`SettingUpPanel`. `ConnectionDot` already takes a `label`. `StatusDot.tsx` is not used on this card.

### R5: is a service running

- `update/layout.ts` `detectLayout(process.argv[1])` finds the install root when this process runs from
  `<root>/<version>/aom-runner` with `current` pointing at it. That is the case for the `guildwise-runner[-name]`
  command.
- `update/apply.ts` `detectServiceMode(layout, env)` reads `<root>/service-mode`, which the installer writes
  (`apps/server/src/installer/templates/common.sh` `record_service_mode`): `systemd | launchd | background`.
- systemd and launchd restart the runner by themselves (`Restart=always`, `RestartSec=10`; `KeepAlive`). A runner that
  had no pairing exits ("Run pair first") and is started again within about 10 s. It then finds the new pairing. A
  running host also reloads `pairings.json` every 5 s (`host.ts`).
- `background` has no supervisor. A runner that exited for lack of a pairing is not started again.
- `cli.ts` `runnerAlive(statusFile)` tells whether a pairing's runner process is alive.

## Options compared

### R1 transport

| Option | Verdict |
|---|---|
| A. Set `NODE_EXTRA_CA_CERTS` or re-exec with it | Forbidden (process-wide). |
| B. `setGlobalDispatcher(new Agent({ca}))` | Forbidden (process-wide, also reaches code hosts and AI providers). |
| C. Per-request undici `Agent` for the Guildwise server only, `ws` `ca` option for its sockets, loaded through `loadInstanceCa()` only when `kind === 'ok'` | **Chosen.** Same as `healthFetch` and `leave`. TLS checks stay on, with system roots plus the instance CA. |

### R1 scope of `up`

| Option | Verdict |
|---|---|
| Pairing step of `up` only | `up` would pair and then fail to connect in a loop. AC4 ("up works against the private-CA server") is not met. |
| Pairing step plus the runner's four server channels, CA passed in by `start` when `kind === 'ok'` | **Chosen.** About 30 lines of plumbing. The service path (`kind: 'env'`) is untouched. |

### R3 placement

| Option | Verdict |
|---|---|
| Rewrite `RUNNER_COMMAND_HELP` / `unknownRunnerHint` globally | Changes agent prompts and fifteen panels on other pages, and breaks `safety-choice.spec.ts`. Rejected. |
| New helper in `runner-command.ts`, used by `offlineNotice` | **Chosen.** It is the text the card is about, it passes rule 2 of the command-text guard, and the other surfaces keep their correct pointer. |

**Deviation, stated plainly:** the card names `unknownRunnerHint` / `runnerCommandHint` as the place for R3, and test
plan item 7 tests them. The text the reader saw does not come from them. This design leaves both functions and
`RUNNER_COMMAND_HELP` unchanged and adds `runnerCommandForms()` next to them in the same module. Test 7 applies to
`runnerCommandForms` and to `offlineNotice`.

## Design

### R1a: a server fetch that trusts the instance CA (`apps/runner/src/health/instance-ca.ts`)

Add next to `healthFetch`, reusing the same agent construction:

```ts
/** The CA options for one connection to the Guildwise server: system roots plus the instance CA; {} without one. */
export function serverCaOptions(pem: string | undefined): { ca?: string[] } {
  return pem ? { ca: [...rootCertificates, pem] } : {};
}

/**
 * A fetch for requests to the Guildwise server that trusts the system roots plus `pem` for those requests only (its own
 * undici Agent, never the global dispatcher). Without `pem` it is the global fetch. `close()` ends the agent.
 */
export function serverFetch(pem: string | undefined): { fetch: typeof fetch; close: () => Promise<void> } {
  if (!pem) return { fetch: globalThis.fetch, close: async () => undefined };
  const agent = new Agent({ connect: serverCaOptions(pem) });
  const f = ((url: string | URL, init?: RequestInit) =>
    undiciFetch(url, { ...(init as object), dispatcher: agent })) as unknown as typeof fetch;
  return { fetch: f, close: () => agent.close().catch(() => undefined) };
}

/** The PEM to pass, or undefined: only a safe file found by a hand run ('env' means Node already trusts it). */
export const caPem = (ca: InstanceCa): string | undefined => (ca.kind === 'ok' ? ca.pem : undefined);
```

`healthFetch` may be rewritten on top of `serverFetch`, but that is not required. If you do it, keep its behaviour and
its tests unchanged. Callers pass only string URLs and plain `init` objects to this fetch, never a global `Request`,
because npm undici and Node's bundled undici have different `Request` classes.

When `loadInstanceCa()` returns `refused`, the hand-run command prints `caLine(ca).detail` once on stderr, prefixed
with "Server certificate: ", and goes on without the CA. That is the same as the doctor line, and the TLS error then
explains itself.

### R1b: `pair` (`apps/runner/src/pair-request.ts`)

- `PairInput` gets `instanceCa?: () => InstanceCa`, with `loadInstanceCa` as the default. This is the same seam as
  `LeaveCommandDeps.instanceCa`.
- In `pairWithServer`: when `input.fetch` is given (tests, unchanged), use it as is. Otherwise
  `const sf = serverFetch(caPem(ca))` and use `sf.fetch`, in `try { ... } finally { await sf.close() }`, so the agent is
  closed after the text is read.
- Add `signal: AbortSignal.timeout(PAIR_TIMEOUT_MS)` with `PAIR_TIMEOUT_MS = 30_000`, so "timeout" can happen at all.
  Today the request has no limit.
- Wrap only the network part (`fetch` and `res.text()`) in try/catch and throw `ServerUnreachableError` (R2). HTTP
  answers (401/403/409/other) keep their current handling.
- `pairForApp` needs no change. It inherits the CA (a no-op in the service, `kind: 'env'`), and its `pairing_failed`
  detail becomes the plain message.

### R1c: `up` (`apps/runner/src/up.ts`, `cli.ts` `start`, `host.ts`, `runner.ts`, `connection/client.ts`, `runs/copy-dial.ts`)

- `UpOptions` gets `instanceCa?: () => InstanceCa` (default `loadInstanceCa`). `preparePairing` builds `serverFetch`
  only when it really pairs (no entry yet) and `opts.fetchImpl` is not given, and closes it after. `post()` gets the
  same try/catch and timeout as `pairWithServer` and throws `ServerUnreachableError`. The credential is
  `{ kind: 'code' }` or `{ kind: 'enroll' }`.
- `start()` in `cli.ts` (used by `up` and by the service): `const ca = mock ? null : loadInstanceCa();`. When
  `ca.kind === 'refused'`, `log.warn('Server certificate: ' + caLine(ca).detail)`. Then `const pem = ca ? caPem(ca) : undefined`.
  - Put `serverCa: pem` into `runnerOptions` (passed to every `Runner` through `RunnerHost`).
  - Create one `serverFetch(pem)` for the process. Pass its `fetch` to `new Updater({... fetch })` and close it when
    `start` ends. It is not global: only the updater uses it.
- `RunnerOptions` (`runner.ts` ~727) gets `serverCa?: string`. Use it in:
  - `RunnerClient` options: a new `ca?: string`, spread into `new WebSocket(url, RUNNER_SUBPROTOCOL, { headers, handshakeTimeout, ...serverCaOptions(this.opts.ca) })` in `connect()` (`client.ts` ~257);
  - `ServerHttp`: when `opts.serverFetch` is not given and `serverCa` is, pass a fetch from one runner-lifetime
    `serverFetch(serverCa)`. `ServerHttp` adds its 120 s timeout only to its own default fetch
    (`attachments/index.ts` 42: `this.opts.fetch ?? ((u, i) => fetch(u, { ...i, signal: AbortSignal.timeout(120_000) }))`).
    So the fetch you pass must add that same timeout itself, for example
    `(u, i) => sf.fetch(u, { ...i, signal: AbortSignal.timeout(120_000) })`. Close the agent in the runner's stop;
  - `CopyDialer` deps: a new `ca?: string`, spread into its `new WebSocket(...)` options (`copy-dial.ts` ~71).
- The service sets `NODE_EXTRA_CA_CERTS`, so `kind` is `'env'` and `pem` is undefined: all four places get exactly the
  options they get today.

### R1d: `rotate-token` (`connection/rotate.ts`, `cli.ts` `rotateToken`)

- `requestRotatedToken` gets `ca?: string`, spread with `serverCaOptions(opts.ca)` into the `ws` options, as `leave.ts`
  does.
- `rotateToken` loads `loadInstanceCa()`, prints the refused line if needed, and passes `caPem(ca)`. On a network
  error it prints the same plain sentence as R2: the server, the reason, and "The token was not changed." That
  sentence is true: `saveConfig` only runs after a token arrives.

### R2: plain reason (`apps/runner/src/health/instance-ca.ts` and `pair-request.ts`)

```ts
export type UnreachableReason = 'certificate' | 'name' | 'refused' | 'timeout' | 'other';

/** Why a request to the Guildwise server failed, from the error and its causes (undici puts the real one in `cause`). */
export function unreachableReason(err: unknown): UnreachableReason { /* walk err, err.cause, err.cause.cause (max 4) */ }
// name: ENOTFOUND, EAI_AGAIN, EAI_NONAME
// refused: ECONNREFUSED
// timeout: UND_ERR_CONNECT_TIMEOUT, UND_ERR_HEADERS_TIMEOUT, ETIMEDOUT, name 'TimeoutError' / 'AbortError'
// certificate: the TLS codes above, ERR_TLS_*, CERT_*, or the existing tlsHint regex on the message
// other: anything else

export function unreachableWords(r: UnreachableReason, ca: InstanceCa): string
// certificate: "its certificate is not trusted" + (ca.kind !== 'ok' && ca.kind !== 'env' ? ` (no usable certificate authority file at ${ca.path})` : '')
// name:        "the name was not found"
// refused:     "the connection was refused"
// timeout:     "it did not answer in time"
// other:       "the connection failed"
```

`ServerUnreachableError extends Error` (in `pair-request.ts`, next to the other error classes) holds `server`,
`reason` and the original `cause`. Its message is the whole plain text:

```
Could not reach https://gw.example.com: its certificate is not trusted (no usable certificate authority file at /etc/guildwise-runner-uat/ca.pem). Nothing was changed on this computer, and the pairing code can still be used.
```

- With a download link token the last part says "the download link can still be used". For `up` enrolment it ends
  after "Nothing was changed on this computer."
- The server address is `normalizeServerUrl(input.server)`, the origin the person typed, never a token or a body.
- The message never contains the code or the link token. Add an assertion for this.
- The `cli.ts` top-level handler already prints `err.message`, so `pair` needs no extra catch. Keep exit code 1. For
  `pairForApp`, the existing `redactSecrets(...).slice(0, 600)` stays.
- The doctor stays as it is. The classifier sits next to `tlsHint` so the doctor can use it later. Optional, not
  required here.

### R3: offline hint (`packages/shared/src/security/runner-command.ts`, `apps/web/src/lib/workstations.ts`)

```ts
/**
 * Both forms of a runner command in one plain phrase, for where the computer's own command is not known: no placeholder,
 * no backticks, no pointer to another page.
 */
export function runnerCommandForms(sub: string): string {
  if (!SUB_RE.test(sub)) throw new Error(`runner subcommand has characters a shell would interpret: ${sub}`);
  return `guildwise-runner ${sub}, or guildwise-runner-work ${sub} on an install named work`;
}
```

`offlineNotice`:

```ts
const cmd = runnerCliPrefix(w.localAuthority) ? runnerCommandString(w, 'doctor') : runnerCommandForms('doctor');
return `Not connected for ${span}. The Guildwise app on this computer is not reaching the server, so nothing runs here. On the computer, run ${cmd} to see why; restarting the computer also restarts the app.`;
```

- There are no backticks in either case. The known command also loses its backticks, because this is plain text in a
  `<span>` and backticks show as literal characters.
- `runnerCommandHelp(w)` is no longer appended here. Every other caller keeps it.
- The older `sudo -u ... .local/bin/guildwise-runner` form is not in this hint any more. A runner that old reports no
  command at all, and the two short forms are what current installs have.
- Do not change `RUNNER_COMMAND_HELP`, `unknownRunnerHint` or `runnerCommandHint`.
- The example name "work" is a suggestion. Any plain example name will do, but never one in angle brackets.

### R4: the dot (`apps/web/src/components/workstations/WorkstationCard.tsx`)

```ts
const settingUp = health ? isSettingUp(health) : !w.connected && !w.lastSeenAt;
...
<ConnectionDot connected={w.connected} label={settingUp ? HEALTH_WORDS.settingUpBadge : undefined} />
```

- `HEALTH_WORDS` is `components/health/words.ts`, the same constant the badge in `SettingsComputers.tsx` uses.
- Use the same `settingUp` value for the existing `SettingUpPanel` branch (line ~345), so the card and the dot can never
  disagree.
- `data-connected` stays `false`, so the E2E specs that read it are unaffected.
- `ConnectionDot` and `StatusDot` themselves do not change.

### R5: next step (`apps/runner/src/pair-request.ts` and `cli.ts` `pair`)

Extract a pure function so it can be tested:

```ts
export function pairNextStep(o: { office: boolean; serviceRuns: boolean; cmd: (sub: string) => string }): string {
  if (o.serviceRuns) return 'The Guildwise app runs as a service on this computer: it connects by itself within a minute. Nothing else to do here.';
  return o.office
    ? `Office work only: business agents on an AI API key, no files and no shell. Next: \`${o.cmd('start')}\`, then enter the key on the page it opens.`
    : `Next: \`${o.cmd('repos add <path>')}\` for your code folders, then \`${o.cmd('start')}\`.`;
}
```

In `pair()`:

```ts
const layout = detectLayout(process.argv[1]);
const mode = layout ? detectServiceMode(layout, {}) : null; // {}: the shell's environment says nothing about the service
const serviceRuns =
  mode === 'systemd' || mode === 'launchd' ||
  loadIndex(root).pairings.some((e) => runnerAlive(runnerPaths(entryDir(root, e)).status));
console.log(pairNextStep({ office: !!office, serviceRuns, cmd: cliHint }));
```

- Make `serviceRuns` injectable for the CLI test, for example through an env-free helper `serviceRunsHere(root, entryFile)`
  that the test calls with a fake layout folder (a `current` link and a `service-mode` file in a temp root), or through
  a dependency parameter. Do not add an env switch.
- The `background` mode does not count on its own: nothing starts that runner again.
- The other lines stay: the "Paired as ..." / "Re-linked ..." line, and the "Added next to the existing pairings ...
  starts it within a few seconds" line.
- The `office` text is kept as it is when no service runs.

## Files and modules to change

| File | Change |
|---|---|
| `apps/runner/src/health/instance-ca.ts` | `serverCaOptions`, `serverFetch`, `caPem`, `unreachableReason`, `unreachableWords` |
| `apps/runner/src/pair-request.ts` | `instanceCa` seam, per-request CA fetch, 30 s timeout, `ServerUnreachableError`, `pairNextStep` |
| `apps/runner/src/up.ts` | `instanceCa` seam, CA fetch for the pair/enroll POST, same error |
| `apps/runner/src/connection/rotate.ts` | `ca` option |
| `apps/runner/src/connection/client.ts` | `RunnerClient` `ca` option on the WebSocket |
| `apps/runner/src/runs/copy-dial.ts` | `ca` dep on its WebSocket |
| `apps/runner/src/runner.ts` | `RunnerOptions.serverCa`; pass to client, `ServerHttp` (fetch), `CopyDialer`; close the agent on stop |
| `apps/runner/src/cli.ts` | `pair` next step; `rotateToken` CA plus plain error; `start` loads the CA once, `runnerOptions.serverCa`, updater fetch |
| `apps/runner/src/app-api/pair.ts` | none (check it still works; its detail is now the plain sentence) |
| `packages/shared/src/security/runner-command.ts` | `runnerCommandForms` |
| `apps/web/src/lib/workstations.ts` | `offlineNotice` text |
| `apps/web/src/components/workstations/WorkstationCard.tsx` | dot label and a shared `settingUp` value |

No data model or API change. No protocol change. No E2E spec change is needed: `connection-dot` keeps
`data-connected`, `safety-choice.spec.ts` asserts the unchanged `RUNNER_COMMAND_HELP`, and no spec asserts the offline
notice or the pair output.

## Tests (each mapped to an acceptance criterion)

Runner (`apps/runner/test`, `private-ca.ts` `pki()`, `it.skipIf(!hasOpenssl)` as in `leave-private-ca.test.ts`):

1. **New `pair-private-ca.test.ts`** (AC1, AC2, AC3):
   - An HTTPS server from `pki()` answers `/api/runner/pair` with a valid `RunnerPairResponse`.
   - `pairWithServer` with `instanceCa: () => loadInstanceCa({ path: p.ca, env: {} })` succeeds and writes the pairing
     (AC1).
   - The same call with `instanceCa: () => ({ kind: 'missing', path: '/x/ca.pem' })` rejects with
     `ServerUnreachableError`. `reason` is `certificate`, the message contains the server origin, "not trusted",
     "Nothing was changed" and "can still be used". `loadIndex(root).pairings` is empty (AC2, AC6).
   - Before and after both calls: `process.env.NODE_EXTRA_CA_CERTS` and `NODE_TLS_REJECT_UNAUTHORIZED` are unchanged,
     and `globalThis[Symbol.for('undici.globalDispatcher.1')]` is the same object (AC3).
2. **`up`**: the same two cases through `preparePairing({ server, code, dataDir, instanceCa, env: {} })` (AC4, AC3).
   Plus a test that a `Runner` / `RunnerClient` given `ca` connects to a `pki()` WSS server and one without it fails
   with a certificate error. A `RunnerClient`-level test is enough; a full `start` in-process is not needed (AC4).
3. **`rotate-token`**: `requestRotatedToken({ url: wss pki server, token, ca })` gets a token; without `ca` it rejects
   with a certificate error. The env and global-dispatcher checks also apply here (AC4, AC3). Use the `ws` server
   pattern from `leave-private-ca.test.ts`.
4. **Error wording** (AC6), `unreachableReason` / `unreachableWords` unit tests on built errors:
   - `TypeError('fetch failed', { cause: Object.assign(new Error('x'), { code: 'ENOTFOUND' }) })` gives `name`;
   - `ECONNREFUSED` gives `refused`;
   - `UND_ERR_CONNECT_TIMEOUT` and a `TimeoutError` give `timeout`;
   - `UNABLE_TO_VERIFY_LEAF_SIGNATURE` gives `certificate`;
   - unknown gives `other`.

   Also an end-to-end case: `pairWithServer` against `http://127.0.0.1:<closed port>` gives "the connection was refused",
   and the message is never just `fetch failed`, never contains the code, and no pairing or config is written.
5. **R5**: `pairNextStep` unit tests. Plus the CLI-level check through the injectable `serviceRuns` source: with a
   fake layout whose `service-mode` is `systemd`, the output says "connects by itself within a minute" and contains
   neither `repos add` nor `start`. Without it, the old `Next:` text is shown (AC9).
6. **Unchanged behaviour** (AC5): `office-pair`, `pair-relink`, `pair-link-token-stdin`, `office-upgrade`,
   `app-api-pair-link`, `up`, `rotate-token`, `doctor-instance-ca`, `leave-private-ca`, `cli`,
   `runner-command-texts` and `local-command` stay green. They inject `fetch` or use plain HTTP, so the CA path is not
   taken.

Shared / web:

7. `packages/shared/test/runner-command.test.ts`: `runnerCommandForms('doctor')` contains `guildwise-runner doctor`
   and a named form, and has no `` ` ``, `<`, `>` or `Settings`. The existing `unknownRunnerHint` / `runnerCommandHint`
   expectations stay unchanged (AC7).
8. `apps/web/src/test/workstation-offline-notice.test.ts`: update the unknown case. It must have no backtick, no `<`
   or `>`, no `Settings › Computers`, contain both forms, and be one sentence for the hint (one `;`-joined sentence
   after "On the computer"). The known case is updated to the same text without backticks (AC7).
9. `apps/web/src/test/computers-page.test.tsx` (or `workstations-page.test.tsx`, whichever renders `WorkstationCard`
   with org health):
   - a computer with `connected: false, lastSeenAt: null` shows "Being set up" in the panel and in
     `getByTestId('connection-dot')`;
   - a computer with `connected: false` and a `lastSeenAt` an hour ago shows "Offline" in the dot (AC8).

Manual (UAT or a clean Ubuntu 24.04 VM installed with `--ca-file`):

- Run `pair` and `rotate-token` by hand without `NODE_EXTRA_CA_CERTS`.
- Run `pair` against a wrong host and against a stopped server, and read the message.
- Watch the dot and the hint during a fresh install.

## Acceptance criteria to design

| AC | Covered by |
|---|---|
| 1 pair works by hand with the instance CA | R1b; test 1 |
| 2 refused without the CA, TLS never off | `serverFetch` uses `ca` with system roots plus the CA only; test 1 |
| 3 env, global dispatcher and NODE_TLS_REJECT_UNAUTHORIZED unchanged | per-request Agent and `ws` `ca`; tests 1–3 |
| 4 up, rotation and the other hand-run commands | R1c, R1d; the table in Findings lists every command; tests 2–3 |
| 5 public certificate unchanged | `kind !== 'ok'` gives the global fetch and no `ca` option; test 6 |
| 6 plain error | R2; tests 1 and 4 |
| 7 offline hint | R3; tests 7–8 (deviation: new helper, not `unknownRunnerHint`) |
| 8 Being set up on the dot | R4; test 9 |
| 9 next step on a service computer | R5; test 5 |

## Risks

- **undici `fetch` vs global `fetch` types.** Cast once in `serverFetch`, and pass only string URLs and plain init
  objects. `healthFetch` already does the same at runtime.
- **The `start` plumbing touches `runner.ts` and `client.ts`.** The service path passes `serverCa: undefined`, so every
  option object stays the same. Keep the spreads as `...serverCaOptions(undefined)` (gives `{}`). The existing
  connection tests are the regression net.
- **A hand-run `start` next to a running service** runs two runners. That is not new, and this card does not change it.
- **R5 detection** trusts the installer's `service-mode` file. A person who stopped the service by hand is told it
  connects by itself. That is acceptable: the doctor shows the service state, and the old text was wrong in more cases.
- **The plain-words lint and `runner-command-texts.test.ts`** run over `apps/web/src`. The new command words live only
  in `runner-command.ts`, which is excluded as the builder. Run both before the handoff.
- **`ServerHttp` timeout.** An injected fetch gets no timeout from `ServerHttp`. The CA-bound fetch you inject must add
  the same 120 s `AbortSignal.timeout` itself.
