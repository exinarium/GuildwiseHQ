# Speak all cues of a render in one Kokoro process

## Question

The voice step takes about 280 s of a 370 s render for a 16-cue video. Each uncached cue starts a new Python
process, which imports kokoro-onnx and loads the 310 MB ONNX model again. How do we speak every uncached cue of one
render through a single long-lived Kokoro process, with the same cache, the same error for a bad cue, the same audio,
no orphaned processes, and the worker heartbeat still ticking?

## Findings

### Where Kokoro is spawned today

| Path | Spawn | Used by | This change |
| --- | --- | --- | --- |
| `speakAsync` (`packages/video/src/voice.ts`, cue loop) | `runProcess(KOKORO_PYTHON, kokoroArgs(part), { input: speech, stderr: 'inherit' })` once per uncached cue | `renderVideo` (`packages/video/src/render.ts:260`), so every render: `renderScript` in `apps/server/src/video/renders.ts`, the remote worker, the sweep and clips | Moves to one shared process per call |
| `speak` (`voice.ts`, `execFileSync`) | one process per uncached cue, synchronous | only `e2e/video/harness.ts:53` (the help-video recorder) | Unchanged: it stays one-shot |
| `voiceAvailable` / `checkVoice` | no spawn (it only checks that files exist) | `renderVideo`, `speak`, `speakAsync` | Unchanged |
| Piper branch of `speak` and `speakAsync` | one `piper` process per cue | `AOM_VIDEO_TTS=piper` only | Out of scope: unchanged |

The card's `voice.ts:94-100` reference points at `speak()`. Renders never call it, so the render path to change is
`speakAsync` only.

### What a cue failure looks like today

`runProcess` rejects with `ProcessError(bin = KOKORO_PYTHON, code, signal, stderr)`:

- An exception inside Kokoro (or `sys.exit("no text on stdin")`) gives exit code 1, so `code = 1`,
  `signal = null`, and the message is `"<basename of KOKORO_PYTHON> exited 1"` (for example `python exited 1`).
- `stderr` is `''`, because Kokoro's stderr is passed straight through to the worker log (`stderr: 'inherit'`).
- If the process is killed (for example by the OOM killer), the error has `code = null`, `signal = 'SIGKILL'` and the
  message `python exited SIGKILL`.
- If the binary cannot be started, the spawn error is passed on as it is (for example ENOENT).
- The error leaves `speakAsync` and `renderVideo`, and the render fails. There is no retry.

The new design keeps every one of these: the same class, the same `bin`, `code` and message. The only difference is
that `stderr` now holds the error text, where today it is empty. That is more useful and does not change the message.

### Lifetime and cancel

- `renderVideo` has no abort signal and no timeout. The remote worker handles SIGINT and SIGTERM by setting
  `stopping = true` (`remote-worker.ts:422`) and finishing the current job, so a render is never cancelled while it
  runs.
- A per-cue timeout does not exist today either: `runProcess` waits forever.
- So the only ways out of the voice step are success, a cue error, or the death of the Node process. A
  `try/finally` inside `speakAsync` covers the first two. For the third, the Python side exits when its stdin reaches
  EOF. The pipe closes even when Node is killed with SIGKILL, so no orphan stays behind.

### Cost model (so the expected gain is honest)

Kokoro runs on the CPU through ONNX Runtime (see `setup-voice.sh`), so the "GPU worker" does not speed up the voice.
Starting one cue costs:

- the Python start and the `kokoro_onnx` imports (numpy, onnxruntime, phonemizer, espeak loader),
- `Kokoro(model, voices)`: reading the 310 MB model and building the InferenceSession,
- the warm-up of the first inference.

Estimate: about 3 to 8 s per cue on a typical CPU, so about 50 to 120 s of the 280 s for 16 cues. The rest is
synthesis itself, and this change does not touch it.

The "after" figure should come down clearly, but do not expect it to drop to a few seconds. The serve mode prints
the model load time once to stderr, so the measured saving can be explained in the card. Making synthesis itself
faster (onnxruntime-gpu, thread settings) needs new dependencies and is a separate follow-up.

### Audio identity

- `Kokoro.create(text, voice, speed, lang)` keeps no state between calls: no random sampling, and style vectors come
  from the voices file. ONNX Runtime on the CPU is deterministic for the same input.
- The same text, voice, speed and lang through the same session give the same samples, and the same
  conversion to 16-bit PCM and WAV header give the same file.
- Text framing must not change the text. Today the script reads all of stdin and `.strip()`s it. In serve mode
  the text arrives as a JSON string and gets the same `.strip()`.

## Options

### Where the persistent mode lives

| Option | For | Against |
| --- | --- | --- |
| **A. `--serve` flag in `kokoro-say.py`** (chosen) | One asset, so the bundle (`video-assets`) and the Dockerfile do not change. One-shot and serve share the WAV-writing code, so the audio is identical by construction. | The argument handling changes a little (`--out` is only required without `--serve`). |
| B. A new `kokoro-serve.py` | The one-shot script stays untouched. | The synthesis and WAV code is duplicated, `assetsDir()` and the bundle need to know a second file, and the two copies can drift apart. |

### Framing

| Option | Verdict |
| --- | --- |
| **JSON lines** (one request object per line, one reply per line) | Chosen. Speech can contain newlines. `JSON.stringify` escapes `\n` and `\r`. Python's `json.dumps` defaults to ASCII, so replies never contain a stray line break. |
| Length-prefixed text | More code on both sides, no gain. |
| Text per line with an end marker | Breaks on speech that contains the marker or newlines. |

### Where the session lives

| Option | Verdict |
| --- | --- |
| **Owned by `speakAsync`** (a private `KokoroSession` in `voice.ts`, started lazily and stopped in `finally`) | Chosen. One `speakAsync` call is exactly the voice step of one render. `renderVideo` and every server caller stay unchanged, and the signature does not change. |
| Started by `renderVideo` and passed into `speakAsync` | This is what the planning note suggested. It widens the API for no benefit, because `renderVideo` calls `speakAsync` exactly once. |
| A generic JSON-lines child class in `process.ts` | Not needed yet: there is one user. It can be pulled out later. `process.ts` only exports its existing `tail()` helper. |

### Timeout

**No new timeout.** Today there is none, and a per-cue limit could fail long cues on slow CPU workers. The card's
"stopped on timeout or abort" is met by construction: any rejection that leaves `speakAsync` runs the `finally`,
which stops the process. This also covers any future render-level timeout or abort. Ask the owner only if they want a
new timeout. This design does not need one.

## Recommendation and design

### 1. `packages/video/assets/kokoro-say.py`: add `--serve`

- Add `ap.add_argument("--serve", action="store_true")`. Make `--out` optional, and keep the one-shot check by hand:
  `if not a.serve and not a.out: ap.error("--out is required")`.
- Move the WAV writing into `write_wav(path, samples, rate)`. The one-shot path calls it with exactly the code it runs
  today, so one-shot output stays byte-identical.
- Serve mode:

```python
def serve(a):
    import json, os, time, traceback
    replies = os.fdopen(os.dup(1), "w", encoding="ascii", buffering=1)  # line-buffered reply stream
    os.dup2(2, 1)  # anything the libraries print goes to stderr, never into the replies
    t = time.monotonic()
    kokoro = Kokoro(a.model, a.voices)
    print(f"kokoro-say: model loaded in {time.monotonic() - t:.1f}s, serving", file=sys.stderr, flush=True)
    for raw in sys.stdin.buffer:  # split on b"\n" only; EOF (Node closed stdin or died) ends the loop
        if not raw.strip():
            continue
        req = json.loads(raw)
        try:
            text = req["text"].strip()
            if not text:
                raise ValueError("no text on stdin")
            samples, rate = kokoro.create(text, voice=a.voice, speed=a.speed, lang=a.lang)
            write_wav(req["out"], samples, rate)
            replies.write(json.dumps({"id": req["id"], "ok": True}) + "\n")
        except Exception:
            err = traceback.format_exc()
            sys.stderr.write(err); sys.stderr.flush()  # same worker-log output as a crash today
            replies.write(json.dumps({"id": req["id"], "ok": False, "error": err[-8000:]}) + "\n")
```

Notes:

- `voice`, `speed`, `model`, `voices` and `lang` stay command-line arguments of the serve process. They are fixed for
  the whole process (`VOICE` and `SPEED` are module constants in `voice.ts`), so a request is only
  `{id, out, text}`. This guarantees that the same settings reach `create()` as today.
- Read `sys.stdin.buffer` and use `json.loads(bytes)`, which decodes UTF-8. That gives UTF-8 regardless of the
  worker's locale. U+2028 and U+2029 are not `\n` bytes, so they cannot split a line.
- No new Python dependencies (only `json`, `os`, `time`, `traceback`).

### 2. `packages/video/src/voice.ts`: `KokoroSession` plus `speakAsync`

`KokoroSession` is private and not exported from `index.ts`:

```ts
class KokoroSession {
  private child: ChildProcess;
  private err = tail(64 * 1024);          // export the existing tail() from process.ts
  private buf = '';
  private next = 0;
  private pending?: { id: number; resolve: () => void; reject: (e: Error) => void };
  private dead?: Error;                   // set once the child errored or closed
  private closed: Promise<void>;

  constructor() {
    this.child = spawn(KOKORO_PYTHON, [KOKORO_SAY, '--serve', '--voice', VOICE, '--speed', SPEED,
      '--model', KOKORO_MODEL, '--voices', KOKORO_VOICES], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.child.stderr!.on('data', (c: Buffer) => { this.err.push(c); process.stderr.write(c); }); // log as today
    this.child.stdout!.setEncoding('utf8').on('data', (s: string) => this.onData(s));
    this.child.stdin!.on('error', () => {});  // EPIPE: 'close' reports the failure
    this.child.on('error', (e) => this.fail(e));   // spawn error (ENOENT): passed on as today
    this.closed = new Promise((r) => this.child.on('close', (code, signal) => {
      this.fail(new ProcessError(KOKORO_PYTHON, code, signal, this.err.text()));
      r();
    }));
  }
  /** Speaks `text` into `out`; rejects with a ProcessError like the one-shot run did. */
  speak(out: string, text: string): Promise<void> { /* reject at once with this.dead if set; else
     id = next++, set pending, stdin.write(JSON.stringify({ id, out, text }) + '\n') */ }
  private onData(s: string) { /* buf += s; for each complete line: try JSON.parse, ignore lines that do not
     parse or carry another id; ok → resolve; !ok → reject(new ProcessError(KOKORO_PYTHON, 1, null, r.error)) */ }
  private fail(e: Error) { this.dead ??= e; const p = this.pending; this.pending = undefined; p?.reject(e); }
  /** Ends stdin (the serve loop exits on EOF); SIGKILL after 3 s; resolves once the child has closed. */
  async stop(): Promise<void> { /* if already closed return; stdin.end(); const t = setTimeout(() =>
     child.kill('SIGKILL'), 3000); await this.closed; clearTimeout(t) */ }
}
```

The `speakAsync` loop keeps everything except the Kokoro branch:

```ts
let kokoro: KokoroSession | undefined;
try {
  for (const [i, c] of cues.entries()) {
    // ...onCue, speech, key, file, existsSync(file) exactly as today...
    if (ENGINE === 'piper') { /* unchanged */ }
    else {
      kokoro ??= new KokoroSession();         // lazy: started only on the first uncached cue
      await kokoro.speak(part, speech);
    }
    renameSync(part, file);
    // ...spoken.push as today
  }
} finally {
  await kokoro?.stop();                      // success, cue error, process death, any future abort
}
```

Rules the builder must keep:

- `cacheKey`, the cache directory, the `${key}.${pid}.part.wav` then `renameSync` steps, `wavSeconds` and the
  `onCue` callback stay unchanged. A cached cue sends nothing to the process. When every cue is cached, nothing
  spawns.
- **The error for a cue Kokoro cannot speak** is `new ProcessError(KOKORO_PYTHON, 1, null, <traceback tail>)`. The
  message is `<basename> exited 1`, exactly as today.
- **The child dies or stdout closes mid-cue:** the `'close'` handler rejects the pending cue with
  `ProcessError(KOKORO_PYTHON, code, signal, stderr tail)`. That is the same class a crash gives today, and it is
  never a hang.
  - A `'close'` with code 0 while a cue is pending still rejects.
  - A call to `speak()` after the child died rejects at once with the stored error.
- **Settle once:** `'error'` and `'close'` can both fire. `fail()` only rejects the request that is pending.
- **`stop()` never rejects** and is safe to call twice. It waits for `'close'`, so when `speakAsync` settles the
  child has been reaped. That is what the "no live child" test checks.
- **Nothing synchronous across cues.** All waiting is on events, so the heartbeat (GWP-5) keeps ticking. Keep the
  existing tick test.
- `stderr` is now piped and forwarded to `process.stderr`, so the worker log shows the same output as with
  `'inherit'`, and the error keeps a tail.
- `speak()` (the synchronous one-shot path), `checkVoice`, `voiceAvailable`, `kokoroArgs` and the Piper branches stay
  unchanged. `kokoroArgs` stays for `speak()`, or `speak()` keeps its own copy of the arguments.

### 3. `packages/video/src/render.ts`

No change is needed. The session lives and dies inside the single `speakAsync(cues)` call at line 260. The render
log already gives the voice-step time: from the `speaking N cues` line to the `timeline:` line.

### 4. `packages/video/src/process.ts`

Export `tail` (a named export, not added to `index.ts`) so the session can reuse it. Nothing else changes.

### Data model / API

| Item | Change |
| --- | --- |
| Public API | None. `speakAsync(cues, onCue?)` keeps its signature. |
| Wire protocol | Request line `{"id":number,"out":string,"text":string}`. Reply line `{"id":number,"ok":true}` or `{"id":number,"ok":false,"error":string}`. |
| Cache | Format and keys unchanged, so existing caches stay valid. |

## Tests (unit, `packages/video/test/process.test.ts`, `describe('speakAsync')`)

**Fake process.** Replace the current fake "python" with a small Node script the test writes, `fake-kokoro.mjs`.
`AOM_KOKORO_PYTHON` points at a `#!/bin/sh` wrapper, `exec "<node>" fake-kokoro.mjs "$@"`. Thanks to `exec`, the
recorded pid is the real child. The fake:

- appends a line to `$FAKE_KOKORO_LOG` on start (`spawn <pid>`) and for each request (`req <text>`),
- reads JSON lines from stdin and copies the fixture WAV to `out`,
- on each request, optionally burns about 700 ms of CPU (this keeps the existing heartbeat test),
- replies `{"id","ok":true}`,
- replies `ok:false` when the text equals `$FAKE_KOKORO_FAIL`,
- calls `process.exit(7)` without a reply when the text equals `$FAKE_KOKORO_DIE`,
- exits when stdin reaches EOF.

Cases:

1. **Existing test, rewritten for the fake:** two cues, `seen = [0, 1]`, `maxGap < 400`, durations about 1 s. Add:
   the log has exactly one `spawn` line and two `req` lines.
2. **N uncached cues give one spawn:** 16 cues give 1 spawn and 16 requests (acceptance criterion 1).
3. **All cached gives no spawn:** run the same cues a second time. The log gains no `spawn` and no `req`. With mixed
   cues, only the uncached ones are sent (acceptance criterion 3).
4. **Failing cue:** `FAKE_KOKORO_FAIL='Second cue'`. The call rejects with a `ProcessError`, `code === 1`, message
   `` `${basename(py)} exited 1` ``. The pid from the log is gone: `process.kill(pid, 0)` throws ESRCH. A third cue is
   never requested (acceptance criterion 4).
5. **Process dies mid-cue:** `FAKE_KOKORO_DIE='Second cue'`. The call rejects with a `ProcessError`, `code === 7`,
   inside the vitest timeout. The pid is gone (acceptance criterion 5).
6. Optional: `AOM_KOKORO_PYTHON` points at a path that does not exist. The call rejects with ENOENT, the same as
   today.

**Python side.** It cannot be unit tested here, because the sandbox has no Kokoro. A short owner or devbox check:
- speak the same text once with the one-shot script and once through `--serve`, then `cmp` the two WAVs,
- check that the stderr line `model loaded in …s, serving` appears once per render.

## How the acceptance criteria map to the design

| Acceptance criterion | Covered by |
| --- | --- |
| 1. A 16-cue render starts the process and loads the model once | Lazy `KokoroSession` per `speakAsync`. Test 2 counts the spawns, and the Python stderr line shows one load in the worker log. |
| 2. The voice step drops, measured before and after | Manual owner step on the devbox. Measure from the render log (`speaking 16 cues` to `timeline:`) with a cleared `AOM_VIDEO_HOME/audio`. The model-load line explains the saving. See the cost model: expect roughly 50 to 120 s saved, not a tenfold drop. |
| 3. A second render hits the cache and does not spawn | The cache lookup is unchanged and the start is lazy (test 3). |
| 4. A failing cue gives the same error and the process is stopped | `ProcessError(KOKORO_PYTHON, 1, …)` and `stop()` in `finally` (test 4). |
| 5. Unexpected exit mid-render gives a clear error and no hang | The `'close'` handler rejects the pending cue, and later cues reject at once (test 5). |
| 6. Audio, durations, timing and captions are unchanged | Same `create()` arguments, shared `write_wav`, the same `.strip()`, and `wavSeconds`, timeline and captions untouched. Owner `cmp` check. |
| 7. Existing suites pass | No public API change. `render.ts` and the server callers are untouched. Run `packages/video/test` and the `apps/server/test` remote-worker, remote-worker-heartbeat and video-encode-threads suites. |

## Risks

| Risk | Mitigation |
| --- | --- |
| A library prints to stdout and corrupts the reply stream | `dup2(2, 1)` sends fd 1 to stderr inside the server. Node also ignores lines that are not JSON or carry another id. |
| The script and the Node code come from different releases (for example an old `AOM_VIDEO_ASSETS` override) | An old script rejects `--serve` (argparse, exit 2), so the first cue fails with `ProcessError … exited 2`. It fails loudly and never hangs. The bundle ships both together. |
| Memory: one model stays loaded for the whole voice step | This is the same peak as today, held longer. It is freed when `speakAsync` ends. |
| Stray `.part.wav` files after a failure | Same as today. |
| The gain is smaller than hoped | Synthesis is CPU-bound and unchanged. A backlog follow-up could look at ONNX Runtime threads or a GPU provider for Kokoro (that needs new dependencies). |
| Two renders in one process | Each gets its own session, as today each got its own processes. The worker runs one job at a time. |

## Out of scope

- Piper (it still spawns per cue).
- The synchronous `speak()` used by `e2e/video/harness.ts`.
- A new render timeout or abort signal.
- Changing ONNX Runtime threads or providers.
