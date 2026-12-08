# Render worker: local image model runtime, GPU mutex and pinned weights

Part 2 of 3 of local image generation (part 1: the image job queue on the server; part 3: the renderer image and the
devbox render worker).

## Assumption review (after the image job queue landed)

This design was first written before part 1 was in the working branch. It has now been checked against the code that
landed: `apps/server/src/routes/image-jobs.ts`, `apps/server/src/video/image-jobs.ts`,
`packages/shared/src/video/render-jobs.ts` (the `IMAGE_*` block), migration `3041_image_jobs.sql` and the
"Image jobs" section of `docs/VIDEO-RENDERER.md`.

| # | Result | What the landed code says | What changes in this design |
| --- | --- | --- | --- |
| A1 | **Holds** | `POST /api/render/image-jobs/claim {version}`: 204 or the job, 409 `worker_outdated`. `/:id/heartbeat {attempt}`: 409 `lease_lost`. `PUT /:id/files/<name>`: the same protocol as the video push. `/:id/complete`, `/:id/fail`. These routes are registered inside `renderJobRoutes`, so they use the same worker token, the same rate limits and the same `x-worker-version` handling | Nothing. The `complete` body is `{attempt, files}` (see A2) |
| A2 | **Revised** | The brief is inline, but under `input`: `{prompt (≤2000), style, stylePrompt (≤600), negativePrompt (≤600), candidates (3..4, the job asks 4), sizes}`. Top level: `jobId`, `attempt`, `leaseUntil`, `heartbeatMs`, `uploadUrls` (server-relative, keyed `c<n>-<size>.png`). `complete` takes a flat `files: { "<name>": { sha256, size } }`. Candidates must be numbered c1..cN with no gaps, N ≥ 3, three sizes each. Two identical candidates fail the job | The server now supplies the style words and the negative prompt. **The worker uses them** instead of its own constants (§5). The upload names already match. The complete body is the flat `files` map (§6) |
| A3 | **Holds** | Each candidate is three PNGs (1200x630, 1080x1080, 1280x720), validated with `storeCoverAsset`, at most 5 MB each. The worker produces all three | Nothing |
| A4 | **Revised** | `fail` takes `{attempt, message (≤480), reason: 'error' \| 'weights_refused', weights?: {file, version}}`. There are no `timeout`/`runtime`/`invalid_output` codes and no digests. `file` must match `^[A-Za-z0-9._-]{1,120}$` (no `/`), and `version` must match `^[A-Za-z0-9._+-]{1,60}$` (no `@`). **There is no worker-level refusal route**: a refusal is reported only by failing a held job | Failure kinds go into the message prefix with `reason:'error'`. A weights refusal is reported by claiming one job and failing it with `weights_refused`. The weights file name is flattened, and the version is `sdxl-base-1.0+<rev12>`. Digests stay in the worker log only (§3, §6) |
| A5 | **Revised** | `IMAGE_HEARTBEAT_MS` (30 s) and `IMAGE_JOB_LEASE_MS` (2 min) are in `@aom/shared`, and the claim also returns `heartbeatMs`. There is **no `IMAGE_IDLE_POLL_MS`**. New limits: `IMAGE_JOB_ATTEMPT_MAX_MS` 6 min (heartbeats refused after that), `IMAGE_UPLOAD_URL_TTL_MS` 10 min, `IMAGE_WEIGHTS_WAIT_MS` 15 min | `IMAGE_IDLE_POLL_MS = 15_000` is a local constant in `image-worker.ts`. The heartbeat uses `job.heartbeatMs`. The 180 s job timeout is well inside the 6 min cap |
| A6 | **Holds** | The server keeps the stock cover. It counts final failures (after the one retry, `IMAGE_JOB_MAX_ATTEMPTS = 2`) and raises one Desk item after 3 in a row. `weights_refused` puts the job back without counting the attempt, waits 15 min, and raises one Desk item per file and version | Nothing. The worker holds no streak or Desk state |

The rest of the design (model, GPU mutex, isolation, weights, runtime, video side) is unchanged. The edited places are
marked "(revised)".

## Question

How does the remote render worker (`video-worker --remote`) also run image jobs on the same GPU as its NVENC video
renders, with these guarantees:

- the image model and a video render never hold VRAM at the same time, across processes on the host;
- the model loads only while its holder owns the GPU, unloads after an idle time, and VRAM use is logged;
- the weights are pinned, owner-approved and verified before every load;
- the model runtime has no network while it generates;
- a job that times out is aborted and reported as failed.

And which local model fits an RTX 3080 (10 GB) and finishes 3 to 4 candidates in under 2 minutes?

## Findings

### The worker today

- `apps/server/src/video/remote-worker.ts`: `RemoteWorker.tick()` claims one video render (`POST /api/render/jobs/claim`).
  `runJob()` fetches the input, sends a heartbeat every 60 s (`RENDER_HEARTBEAT_MS`), renders, pushes the artifacts
  (`push-client.ts` `pushArtifacts`, PUT with `x-content-sha256`), then completes or fails. `loop()` is strictly serial.
  `start()` runs `detectEncoder()`, which does a 3 s NVENC test encode, so it also uses the GPU.
- `push-client.ts` is already generic: it takes any file list, a signed URL per base name, and a sha256 header per file.
  The mp4 goes last, and the other files keep their order. The image upload route was built to accept `pushFile`
  unchanged (part 1), so PNG candidates need no change to the push client.
- `apps/server/src/video-worker.ts` `--loop` (the in-process worker) is **CPU-only by design**
  (docs/VIDEO-RENDERER.md "GPU (NVENC)", Dockerfile comment). It has no GPU to share.
- **Kokoro runs on the CPU** (`packages/video/src/voice.ts`: kokoro-onnx, CPU). Only the GPU ffmpeg (NVENC) touches
  the GPU during a video render. The card names Kokoro as a VRAM user, but a mutex held for the whole NVENC render
  covers Kokoro's time window anyway (decision below).
- The Kokoro session (`KokoroSession` in `voice.ts`) is the house pattern for a long-lived Python model process: one
  child, one JSON request per line on stdin, one JSON answer per line on stdout, and it exits on stdin EOF. The image
  runtime copies this pattern. Ending the process is also the only reliable way to free all CUDA memory, so "unload"
  means "end the process".
- The hosted render worker container (guildwise-cloud `deploy/render-worker/render-worker.sh`) runs with
  `--cpus 4 --memory 4g --security-opt no-new-privileges`, Docker's default seccomp profile and its own network
  namespace. When the host has the NVIDIA runtime it also gets `--gpus all -e NVIDIA_DRIVER_CAPABILITIES=compute,utility,video`.
  Two consequences:
  - **No user or network namespace can be made inside the container.** Without `CAP_SYS_ADMIN`, Docker's default
    seccomp blocks `unshare`/`clone` with `CLONE_NEWUSER`/`CLONE_NEWNET`, so bwrap and `unshare -rn` fail there. Our
    child may still install a seccomp filter on itself: the `seccomp`/`prctl` syscalls are allowed, `no_new_privs` is
    already set, and filters stack.
  - 4 GB of RAM is too little for a diffusion runtime next to Node (see Risks; part 3 must raise it).
- Pin pattern in code: `apps/runner/src/toolchain/pins.ts`. Each pin is a `const` with the version, file and `sha256`,
  plus a comment that says where and when the digest was read. The Dockerfile pins the GPU ffmpeg the same way
  (`FFMPEG_GPU_SHA256`).
- `apps/runner/src/checks/offline-env.ts` sets offline variables only (`UV_OFFLINE`, `PIP_NO_INDEX`, …). It is a pattern
  for the environment half of the isolation, not for the network block.
- Part 1 (landed): a generated cover asset is **three PNGs**: `1200x630`, `1080x1080`, `1280x720`. `storeCoverAsset`
  checks the PNG signature, the IHDR and the exact dimensions, at most 5 MB each. The server has no image library, so
  **the worker must produce all three sizes of each candidate**.

### Model choice: SDXL base 1.0 (fp16), not FLUX.1-schnell

| | SDXL base 1.0, fp16, diffusers | FLUX.1-schnell, GGUF Q4 |
| --- | --- | --- |
| VRAM | UNet 5.1 GB + text encoders 1.6 GB + VAE 0.2 GB: about 7 GB of weights. It fits whole on 10 GB. Peak stays under 9 GB with VAE tiling and with the text encoders moved to the CPU after the single prompt encode | Transformer Q4_K_S 6.8 GB + T5-XXL (fp8 2.5 GB or bf16 9.5 GB) + CLIP. Q4 plus T5 is about 10 GB, so T5 must be offloaded or quantized |
| RAM (container) | Small: safetensors are memory-mapped | T5 on the CPU needs about 10 GB RAM (bf16), far more than the 4 GB container |
| Speed on a 3080 (estimate) | About 2.5 to 3 it/s at about 1 MP and 25 steps, so about 10 s per image. 4 images take about 40 s, plus about 25 s for a cold verify and load: **about 65 to 70 s** | Reports say about 20 to 45 s per image on 10 to 12 GB cards (Q4, 4 steps), plus the T5 offload cost: **about 90 to 150 s cold**, borderline for the 2 minute target |
| "No text" | A real negative prompt (text, letters, watermark, logo …) | Guidance-distilled, so no negative prompt. "No text" in the prompt is unreliable |
| Supply chain | First-party files from one Hugging Face repo at one commit. Hugging Face shows the LFS SHA-256 of each large file | Quantized weights come from a third party (city96, leejet, …) on top of the BFL repo, so there are more trust roots |
| Licence | CreativeML Open RAIL++-M: commercial use is allowed, with use restrictions. We do not redistribute the weights; the operator's host downloads them | Apache-2.0 |
| Quality | Good for abstract editorial backgrounds; weaker prompt adherence | Better prompt adherence |

**Decision: SDXL base 1.0** (`stabilityai/stable-diffusion-xl-base-1.0`, the fp16 variant, with its own VAE and the
config's `force_upcast`):

- it fits the GPU and the RAM budget without quantization or offload;
- it meets the under-2-minute target with margin;
- it is the only one of the two with a working negative prompt for "no text", which the server now sends in
  `input.negativePrompt`;
- it has a single trust root.

The pin module and the runtime protocol are model-agnostic (a model id plus a file list). A later switch to FLUX is a
pin change plus a pipeline change in the Python script.

Rendering size: generate **1344x768** (an SDXL training bucket, 1.75:1). Each cover size is derived with a Lanczos
resize and a centre crop:

- 1280x720: scale to 1280x731, crop to 720 rows;
- 1200x630: scale to 1200x686, crop to 630 rows;
- 1080x1080: scale to 1890x1080, crop to 1080 columns. That is a 1.41x upscale, which is fine for a background. The
  server's style words already ask for the subject in the centre so that a square crop keeps it.

Sampler: DPM++ 2M Karras (`DPMSolverMultistepScheduler` with `use_karras_sigmas=True`), 25 steps, guidance 6.0. If the
part 3 devbox run is over budget, the first fallback is 20 steps.

These speed figures are estimates; the devbox run in part 3 is the measurement. The design logs everything needed to
check them: load seconds, seconds per candidate and peak VRAM.

### Network isolation options (inside the worker container)

| Option | Works in the hosted container | Notes |
| --- | --- | --- |
| Network namespace (bwrap `--unshare-net`, `unshare -rn`) | **No**: the default seccomp profile blocks user and net namespaces | Strongest where it works, but it needs a privileged or custom-seccomp container. Rejected |
| Separate sidecar container with `--network none` | Yes, but the worker would need the Docker socket (root-equivalent) or a pre-started sidecar defined in deploy | Moves the isolation out of code and out of unit tests. Rejected |
| **seccomp filter on the child: `socket()` returns EPERM** | **Yes**: unprivileged, and `no_new_privs` is already set | Kernel-enforced. It survives `execve` and is inherited by every thread and child. Testable in a unit test. **Chosen** |
| Python audit hook or offline environment only | Yes | Native code bypasses it. Kept only as a second layer |

## Recommendation and design

### Overview

```
video-worker --remote
 ├─ RemoteWorker (video loop, claim UNCHANGED)
 │    start(): detectEncoder() inside gpu.acquireVideo()
 │    runJob(): claim → input → beat → [nvenc] gpu.acquireVideo() → render → release → push → complete
 └─ ImageWorker (new loop, only when AOM_IMAGE_WEIGHTS_DIR is set)
      ensureWeights() (download + verify, network allowed, before any claim)
      loop: gpu free and no video wants it? → claim image job → ModelHost.generate() → validate PNGs → push → complete
ModelHost (packages/video)
      holds the image side of the GPU mutex while the model is loaded
      verify weights → spawn python net-jail.py -- python image-gen.py --serve  (no network) → load → generate …
      idle timer / video wants GPU → end process (unload) → release mutex
```

### 1. Host GPU mutex: `packages/video/src/gpu-mutex.ts` (new, next to `gpu.ts`)

The mutex uses the kernel's `flock(2)` through the `flock(1)` utility. That comes from util-linux, an *essential*
Debian package, so it is present in `node:*-bookworm-slim`. No native addon is needed. The kernel frees the lock when
its holder dies, so a stale lock is impossible. The lock works across processes, and across containers that bind-mount
the same host directory (a local filesystem, not NFS).

There are two lock files:

- `<lock>`: an **exclusive** flock means "owns the GPU";
- `<lock>.video`: every video user holds a **shared** flock on it from the moment it starts waiting until it releases
  the GPU. This is the cross-process signal "a video wants the GPU".

```ts
export type GpuHolder = 'video' | 'image';
export interface GpuHold { readonly holder: GpuHolder; release(): Promise<void> }
export interface GpuMutex {
  /** Video: raise the intent flag (image side yields), then wait for the GPU. Abortable. */
  acquireVideo(o?: { signal?: AbortSignal; onWaiting?: () => void }): Promise<GpuHold>;
  /** Image: non-blocking. Null while a video waits or holds, or the GPU is taken. Never queues ahead of a video. */
  tryAcquireImage(): Promise<GpuHold | null>;
  /** True while any process on this host waits for or holds the GPU for a video. */
  videoWanted(): Promise<boolean>;
  /** Fast path inside one process: called when acquireVideo starts waiting. Returns an unsubscribe. */
  onVideoWanted(cb: () => void): () => void;
}
export function hostGpuMutex(o: { lockFile: string; flockBin?: string; spawn?: typeof spawn; log: (l: string) => void }): GpuMutex;
/** Same semantics in memory (tests, and a worker with no lock file configured). */
export function memoryGpuMutex(): GpuMutex;
```

Implementation notes:

- **Hold:**
  `spawn(flock, ['--exclusive', lockFile, 'sh', '-c', 'echo held; exec cat >/dev/null'], { stdio: ['pipe','pipe','pipe'] })`.
  The lock is held once stdout prints `held`. `release()` closes stdin, so `cat` exits, `flock` exits and the lock is
  freed. It then waits for the exit, with SIGKILL after 3 s. If Node dies, stdin closes and `cat` exits. If Node dies
  while `flock` is still waiting, the later `echo` gets SIGPIPE. So no orphan ever keeps the lock.
- **Try (image):** `flock --nonblock --exclusive <lock> sh -c 'echo held; exec cat >/dev/null'`. Exit code 1 means
  busy.
- **`videoWanted()`:** `flock --nonblock --exclusive <lock>.video true`. Exit 0 means no video wants the GPU; exit 1
  means a video waits or holds. This also sees this process's own video side, because each acquisition is its own open
  file description.
- **`acquireVideo`:** take `--shared <lock>.video` first (and emit the in-process event), then the blocking exclusive
  `<lock>`. `release()` frees the GPU first, then the intent. An abort kills the waiting `flock` children.
- **`tryAcquireImage`:** return null if `videoWanted()`. Otherwise take the exclusive lock without waiting. After
  taking it, check `videoWanted()` again; if a video raised the flag in between, release and return null. So videos
  always win. A steady stream of videos can starve images; that is accepted, because videos are rare.
- **`flock` missing:** `hostGpuMutex` throws `GpuLockUnavailable`. The image side then refuses to start (log line).
  The video side logs once and renders without the lock, because a missing tool must never stop video.

Which lock file:

1. `AOM_GPU_LOCK_FILE` if set;
2. otherwise `<AOM_IMAGE_WEIGHTS_DIR>/gpu.lock` when images are on;
3. otherwise no host lock (`memoryGpuMutex`), and video behaves exactly as today.

The docs say that every GPU process on one host must point at the same file.

### 2. Video side: `apps/server/src/video/remote-worker.ts`

- `RemoteWorkerDeps` gains `gpu?: GpuMutex`. The default comes from the config, and is `memoryGpuMutex()` when there
  is no lock. Existing tests pass nothing and behave as before.
- `start()`: `detectEncoder()` runs inside `acquireVideo()`/`release()`, because the test encode is GPU work.
- `runJob()`: after the input fetch and the first heartbeat, and **only when `this.encoder.encoder === 'nvenc'`**:
  `step = 'gpu'`, then
  `hold = await gpu.acquireVideo({ signal, onWaiting: () => log('render worker: waiting for the GPU (image model in use)') })`.
  The hold lasts for the **whole render**, so it covers Kokoro, Chromium and every NVENC encode. A `finally` releases
  it right after the render returns, before the upload.
  - Heartbeats keep running while the render waits. The wait is bounded by the image job timeout plus the unload (at
    most about 3.5 min), well inside the 10 min video lease.
  - A heartbeat 409 (lease lost) aborts the wait, and the job returns `'lost'`.
  - On the CPU encoder no hold is taken, because the GPU is not used.
- The claim, the claim body, the lease and the heartbeat interval are **unchanged**.
- Extract the HTTP helper (`resolve`, `headers`, `call`, `HttpFailure`, `errorOf`, backoff) into
  `apps/server/src/video/worker-api.ts` (`WorkerApi`), used by both `RemoteWorker` and `ImageWorker`. This is a move
  only; the existing `remote-worker*.test.ts` must pass unedited.
- `runRemoteWorker()`: build one `GpuMutex`, one `RemoteWorker` and, when images are on, one `ImageWorker`. Run
  `Promise.all([video.loop(stopping), image?.loop(stopping)])`. On SIGTERM the image side ends its runtime process.

`remoteWorkerConfig()` gains the settings below. All are optional; with none set the result equals today's plus
`image: null`.

| Env | Meaning | Default / check |
| --- | --- | --- |
| `AOM_IMAGE_WEIGHTS_DIR` | Weight cache on the host. **Setting it switches image jobs on** | Must be an absolute path, else the worker refuses to start |
| `AOM_IMAGE_PYTHON` | Python of the image runtime (installed by part 3) | `${AOM_VIDEO_HOME}/image-venv/bin/python` |
| `AOM_IMAGE_IDLE_UNLOAD_SECONDS` | Unload after this much idle time | `300`; must be an integer from 30 to 86400, else refuse |
| `AOM_GPU_LOCK_FILE` | Host GPU lock | See above |

`video-worker --loop` (in-process) does **not** run image jobs: it is CPU-only, and diffusion on a CPU cannot meet the
target. The docs record this. The server's `claimImageJob` accepts `workerId: null`, but no in-process image loop is
added.

### 3. Weights: `packages/video/src/image-weights.ts` (new)

```ts
export interface WeightPin { path: string; url: string; sha256: string; bytes: number }
/**
 * huggingface.co/stabilityai/stable-diffusion-xl-base-1.0 at commit <rev>, the fp16 variant.
 * Digests approved by the owner on <date> (the owner question on this change). Never copy a digest from a mirror.
 */
export const IMAGE_MODEL = {
  id: 'sdxl-base-1.0',
  revision: '<40-hex commit>',
  files: [ /* WeightPin per file */ ] as const satisfies readonly WeightPin[],
} as const;

/** (revised) The version string sent to the server: matches ^[A-Za-z0-9._+-]{1,60}$, 'sdxl-base-1.0+<first 12 hex of the pinned revision>'. */
export const imageModelVersion = () => `${IMAGE_MODEL.id}+${IMAGE_MODEL.revision.slice(0, 12)}`;
/** (revised) A pin path as a plain file name for the server: 'unet/diffusion_pytorch_model.fp16.safetensors' -> 'unet.diffusion_pytorch_model.fp16.safetensors'. */
export const reportedFileName = (path: string) => path.replaceAll('/', '.');

export class WeightsRefused extends Error {
  constructor(readonly file: string, readonly expected: string, readonly actual: string,
              readonly phase: 'download' | 'load') { super(...) }
}
/** Downloads any missing file (network allowed); verifies each. Never called while generating. */
export async function ensureWeights(dir: string, deps?: { fetch?; log?; now? }): Promise<void>;
/** Hashes every pinned file; throws WeightsRefused (after quarantining the file) on the first mismatch. */
export async function verifyWeights(dir: string, deps?): Promise<string /* model dir */>;
```

**Files.** URL form: `https://huggingface.co/stabilityai/stable-diffusion-xl-base-1.0/resolve/<rev>/<path>`. There
are 20 files, about 6.9 GB:

- `model_index.json`
- `scheduler/scheduler_config.json`
- `text_encoder/{config.json, model.fp16.safetensors}`
- `text_encoder_2/{config.json, model.fp16.safetensors}`
- `tokenizer/{vocab.json, merges.txt, special_tokens_map.json, tokenizer_config.json}`
- `tokenizer_2/`: the same four files
- `unet/{config.json, diffusion_pytorch_model.fp16.safetensors}`
- `vae/{config.json, diffusion_pytorch_model.fp16.safetensors}`

**Only `.safetensors`, JSON and text files; never `.bin`, `.ckpt` or `.pt`**, because pickle can run code. The runtime
loads with `use_safetensors=True`. All reported names stay under 120 characters and contain only allowed characters
after `reportedFileName`.

**Owner approval.** The builder does not invent any digest or revision. The builder asks the owner through the card
question, with the 20 URLs, their sizes and the SHA-256 values to approve:

- for LFS files, the SHA-256 that Hugging Face shows on each file page;
- for small non-LFS files, the SHA-256 computed from a download, shown alongside.

Until the owner answers, the pins are not filled in and the change does not hand off.

**Cache layout.** `<dir>/<id>/<revision>/<path>`, plus `<dir>/.partial/` and `<dir>/quarantine/`. The revision is part
of the path, so a new pin never mixes with old files.

**Download (`ensureWeights`).**

- Plain `fetch` with **no authorization header**, so the worker token is never sent to Hugging Face.
- https only. Redirects are followed; the content is pinned, so the CDN host does not matter.
- The file streams to `.partial/<flattened path>` and is hashed on the way. The download is aborted if it grows past
  `bytes`.
- SHA-256 match: `chmod 0444`, then an atomic `rename` into place.
- Mismatch: the partial file is deleted and `WeightsRefused(phase: 'download')` is thrown.
- One immediate retry, only on a network error or a short file. A full-length mismatch is not retried.

**Verify before every load (`verifyWeights`).** `ModelHost` calls it each time it starts the runtime, and it hashes
every file. That costs about 4 to 7 s for 6.9 GB, which is accepted because the requirement says "every load".

- Mismatch: the file is **moved to `quarantine/`** (only the newest copy per path is kept). It is refused and never
  loaded, and `WeightsRefused(phase: 'load')` is thrown.
- The next `ensureWeights` downloads a fresh copy, so the owner never needs a terminal.
- The card brief says "(not loaded, not deleted, not quarantined)", but the requirement says "refused (not loaded,
  deleted or quarantined)". This design follows the requirement.

**On `WeightsRefused` (revised):**

1. The image side logs `image model: weights refused: <path> expected <sha> got <sha>`. This is the only place the
   digests appear; never a path outside the cache.
2. It reports the refusal to the server (§6). There is no worker-level route, so the report always goes through a job:
   - during a job: `fail` that job with `reason: 'weights_refused'`;
   - found in `start()` or between jobs: the worker sets `pendingRefusal`, claims **one** job, and fails it at once with
     `weights_refused` without starting the runtime.
   - In both cases the body includes `weights: { file: reportedFileName(path), version: imageModelVersion() }`.
   - The server puts the job back without counting the attempt, holds it for 15 min (`IMAGE_WEIGHTS_WAIT_MS`) so that
     another worker may take it, and raises one Desk item per file and version.
   - A 204 on that claim means there is nothing to report on. The worker keeps `pendingRefusal` and tries again on the
     next poll while paused.
3. It **pauses image work for 6 h** (`IMAGE_REFUSED_PAUSE_MS`). After that, `ensureWeights` downloads again and checks
   again. A repeat mismatch reports again; the server de-duplicates the Desk item.

Video is never affected.

### 4. No network: `packages/video/assets/net-jail.py` + `packages/video/src/net-isolation.ts` (new)

`net-jail.py` is a launcher that uses only the standard library. It does three things:

1. Installs a seccomp filter on itself: `prctl(PR_SET_NO_NEW_PRIVS)`, then `prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER)`,
   through `ctypes`.
2. **Probes the filter**: `socket.socket(AF_INET)` and `socket.socket(AF_INET6)` must raise `PermissionError`.
3. Calls `os.execv(argv after '--')`. The filter survives exec and is inherited by every thread and child.

If any step fails it writes `{"error":"isolation_unavailable","reason":...}` to stderr and exits **97**.

The filter is classic BPF. Each `struct sock_filter` is `struct.pack('HBBI', code, jt, jf, k)`; in `seccomp_data`,
`nr` is at offset 0 and `arch` at offset 4.

```python
ARCHES = {  # platform.machine() -> (AUDIT_ARCH, nr(socket), nr(io_uring_setup), has_x32)
    'x86_64':  (0xC000003E, 41, 425, True),
    'aarch64': (0xC00000B7, 198, 425, False),
}   # any other machine: exit 97 (refused, never unfiltered)
ERRNO_EPERM = 0x00050000 | 1
prog = [
    (0x20, 0, 0, 4),                       # A = arch
    (0x15, 1, 0, AUDIT_ARCH),              # native? skip the kill
    (0x06, 0, 0, 0x80000000),              # foreign ABI (i386 socketcall...): kill process
    (0x20, 0, 0, 0),                       # A = syscall nr
] + ([(0x35, 0, 1, 0x40000000), (0x06, 0, 0, ERRNO_EPERM)] if has_x32 else []) + [
    (0x15, 0, 1, NR_SOCKET),     (0x06, 0, 0, ERRNO_EPERM),   # socket(any family) -> EPERM
    (0x15, 0, 1, NR_IO_URING),   (0x06, 0, 0, ERRNO_EPERM),   # io_uring can open sockets too
    (0x06, 0, 0, 0x7FFF0000),                                  # allow everything else
]
```

- `socket()` is blocked for **every** family, AF_UNIX included, so a mounted socket cannot act as a proxy.
  `socketpair()` stays allowed: it is anonymous, and Node's stdio pipes are socketpairs that already exist. Nothing
  else is inherited, because Node sets close-on-exec on its descriptors.
- If a library in the runtime needs a socket (none should; CUDA uses ioctl on `/dev/nvidia*`), it fails loudly in the
  part 3 run. That is the intended outcome.

`net-isolation.ts`:

```ts
export const JAIL_EXIT = 97;
/** argv that runs `cmd args` under the jail with `python`. */
export function isolatedArgv(python: string, cmd: string, args: string[]): [string, string[]];
/** The child's whole environment: an allow-list plus offline switches. Nothing else from process.env. */
export function isolatedEnv(base: { HOME: string; PATH: string; LANG?: string; CUDA_VISIBLE_DEVICES?: string;
  NVIDIA_VISIBLE_DEVICES?: string; NVIDIA_DRIVER_CAPABILITIES?: string }): Record<string, string>;
   // + HF_HUB_OFFLINE=1, TRANSFORMERS_OFFLINE=1, HF_HUB_DISABLE_TELEMETRY=1, DO_NOT_TRACK=1,
   //   PYTHONNOUSERSITE=1, PYTHONDONTWRITEBYTECODE=1, UV_OFFLINE=1, PIP_NO_INDEX=1, HF_HOME=<scratch>/hf
   // never: *_PROXY, HF_TOKEN, AOM_*, token files
/** Start-up check: run `python -c "print('ok')"` under the jail; exit 0 + 'ok' = available; 97 or anything else = not. */
export async function checkIsolation(python: string, deps?): Promise<{ ok: true } | { ok: false; reason: string }>;
```

If isolation is unavailable (no Python, unknown architecture, the filter was refused, or the probe succeeded), the
image side **refuses to generate**. It logs `image jobs off: no network isolation (<reason>)`, claims nothing, and
checks again after 6 h. The runtime also repeats the socket probe after exec and reports the result in its hello.
`ModelHost` refuses a runtime whose hello lacks `"net":"blocked"`.

### 5. Runtime and model host: `packages/video/assets/image-gen.py` + `packages/video/src/image-runtime.ts` (new)

`image-gen.py --serve --model-dir <dir>` runs only through the jail and speaks JSON lines:

| in (stdin) | out (stdout) |
| --- | --- |
| (start) | `{"event":"hello","net":"blocked","python":"3.12.x"}` |
| `{"op":"load"}` | `{"event":"loaded","seconds":14.2,"vram":{"allocatedMiB","reservedMiB","freeMiB","totalMiB"}}` |
| `{"op":"generate","prompt","style","negative","seeds":[...],"width":1344,"height":768,"steps":25,"guidance":6.0,"outDir","sizes":["1200x630","1080x1080","1280x720"]}` | one `{"event":"candidate","index":n,"files":{"1200x630":"c<n>-1200x630.png",...},"seconds"}` per seed, then `{"event":"done","truncated":bool,"vram":{...,"peakMiB"}}` |
| any error | `{"event":"error","message"}` (short; no paths outside outDir) |
| stdin EOF | the process exits (that is the unload) |

Python outline:

- **load:** `StableDiffusionXLPipeline.from_pretrained(dir, torch_dtype=float16, variant='fp16', use_safetensors=True, local_files_only=True)`,
  then `DPMSolverMultistepScheduler.from_config(..., use_karras_sigmas=True)`, `.to('cuda')` and `enable_vae_tiling()`.
- **prompt fitting (revised):** CLIP reads at most 77 tokens, and a derived brief can be 2000 characters. The style
  words would be lost if they were simply appended. So the script tokenizes with `pipe.tokenizer`, keeps `style` whole,
  cuts `prompt` to fit the remaining tokens, and builds `"<prompt cut>, <style>"`. The negative prompt is cut to 77
  tokens. `done.truncated` tells the host when the prompt was cut.
- **generate:**
  1. `encode_prompt` once;
  2. move both text encoders to the CPU;
  3. for each seed, run the pipeline with `prompt_embeds` and `torch.Generator('cuda').manual_seed(seed)`;
  4. resize (PIL Lanczos) and centre-crop to the three sizes;
  5. save each as PNG.
- **VRAM:** `torch.cuda.mem_get_info`, `memory_allocated` and `max_memory_allocated`.
- **No CUDA:** the load answers `error: no CUDA GPU`.

`image-runtime.ts`:

```ts
export interface GpuProbe { vram(): Promise<{ usedMiB: number; totalMiB: number } | null> }
/** nvidia-smi --query-gpu=memory.used,memory.total --format=csv,noheader,nounits (5 s timeout); null when absent. */
export function nvidiaSmiProbe(): GpuProbe;

export interface RuntimeProcess {           // the real one spawns jail + image-gen.py; tests pass a fake
  hello(): Promise<{ net: string }>;
  load(): Promise<LoadInfo>;
  generate(req: GenerateRequest, onCandidate: (c: CandidateFiles) => void): Promise<DoneInfo>;
  stop(): Promise<void>;                     // stdin EOF, SIGTERM after 5 s, SIGKILL after 10 s; resolves when gone
}

/** (revised) What a job asks for: taken from the claim's `input`. */
export interface JobRequest { prompt: string; stylePrompt: string; negativePrompt: string; count: number; sizes: string[]; outDir: string }

export class ModelHost {
  constructor(o: {
    mutex: GpuMutex; spawnRuntime: () => RuntimeProcess; verify: () => Promise<string>;
    probe: GpuProbe; idleUnloadMs: number; jobTimeoutMs: number; log: (l: string) => void;
    timers?: { setTimeout; clearTimeout; setInterval; clearInterval }; now?: () => number;
  });
  /** True when the image side may take a job now (holds the GPU, or got it without waiting). */
  async tryReserve(): Promise<boolean>;
  /** Runs one job (verify + spawn + load if needed, generate). Aborts and unloads on timeout or signal. */
  async generate(req: JobRequest, signal: AbortSignal): Promise<CandidateFiles[]>;
  /** Unload (end process), log VRAM, release the GPU. Idempotent. */
  async unload(reason: 'idle' | 'video' | 'timeout' | 'error' | 'shutdown'): Promise<void>;
  /** Release a reservation that ended with no job (claim answered 204, model not loaded). */
  async releaseIfIdle(): Promise<void>;
}
```

States: `free` (no hold), `reserved` (holds the GPU, no process), `loaded` (holds the GPU, process alive, idle timer
running) and `busy`.

- **The model is loaded only while the hold is owned.** The process is spawned only in `reserved` or `loaded`, and the
  hold is released only after `stop()` has resolved.
- **Video preemption:** while `reserved` or `loaded`, the host polls `mutex.videoWanted()` every 2 s and subscribes to
  `onVideoWanted`.
  - Not busy: `unload('video')` at once.
  - Busy: set `yieldAfterJob`. The current job **finishes** (bounded by the job timeout), then the host unloads and
    releases. No new job is reserved while a video wants the GPU.
- **Idle unload:** after each job, (re)arm a timer of `idleUnloadMs` (default 300 s), then `unload('idle')`.
- **Timeout:** the whole `generate()` (verify, spawn, load and all candidates) runs under `jobTimeoutMs` (180 s). When
  it expires: `unload('timeout')`, which kills the process and frees VRAM, then throw `ImageJobTimeout`.
- **Prompts (revised):**
  - the host passes `input.prompt`, `input.stylePrompt` (as `style`) and `input.negativePrompt` from the claim; part 1
    builds them, including the brand style and "no text" negatives;
  - if `negativePrompt` is empty, the worker falls back to its constant `IMAGE_NEGATIVE_PROMPT` ("text, letters, words,
    typography, caption, watermark, signature, logo, numbers"), so "no text" never depends on the server alone;
  - seeds come from `crypto.randomInt`, one per candidate;
  - when `done.truncated`, one log line says the brief was shortened. It does not include the prompt.
- **VRAM log lines** (from `GpuProbe` plus the runtime's own numbers; one line each):
  - `image model: loaded sdxl-base-1.0 in 14.2s; VRAM 7312/10240 MiB used (torch 6950 MiB)`
  - `image job <id>: 4 candidates in 46.1s; VRAM 7512/10240 MiB used, peak 8930 MiB`
  - `image model: unloaded (idle 300s); VRAM 310/10240 MiB used`

  `unknown` is shown when nvidia-smi is absent. These lines never contain the prompt or secrets.

### 6. Image job loop: `apps/server/src/video/image-worker.ts` (new; revised against the landed API)

```ts
import { ImageClaimResponseSchema, type ImageCompleteRequest, type ImageFailRequest,
         BLOG_COVER_SIZES, BLOG_COVER_ASSET, IMAGE_CANDIDATE_FILE_RE } from '@aom/shared';
const IMAGE_IDLE_POLL_MS = 15_000;          // local: part 1 defines no idle poll constant
const IMAGE_REFUSED_PAUSE_MS = 6 * 3_600_000;

export class ImageWorker {
  constructor(api: WorkerApi, host: ModelHost, cfg: { weightsDir; python; outRoot }, deps?: {
    ensureWeights?; checkIsolation?; push?: PushDeps; sleep?; log?; now? });
  async start(): Promise<'ready' | 'off' | 'refused'>;   // checkIsolation, then ensureWeights (download happens here, never in a job)
  async tick(): Promise<{ outcome: 'idle'|'busy-gpu'|'done'|'failed'|'lost'|'paused'|'reported'|'backoff'|'outdated'; waitMs: number }>;
  async loop(stopping: () => boolean): Promise<void>;
}
```

`tick()`:

1. **Pending refusal** (from `start()` or an earlier load): claim one job. If one comes back, immediately `fail` it with
   `{ attempt, reason: 'weights_refused', message: 'weights refused: <reported file>', weights: { file, version } }`,
   clear `pendingRefusal`, and return `reported`. A 204 keeps it pending. The GPU is not reserved and the runtime is not
   started.
2. **Paused** (weights refused and already reported, or isolation unavailable): wait.
3. **Reserve:** `host.tryReserve()`. False means a video wants or holds the GPU: return `busy-gpu` and wait
   `IMAGE_IDLE_POLL_MS`. **The image side never claims a job it cannot start at once**, so no image lease waits behind
   a video.
4. **Claim:** `POST /api/render/image-jobs/claim {version}`, parsed with `ImageClaimResponseSchema`. On 204:
   `host.releaseIfIdle()`, then `idle`. `worker_outdated`, 401 and backoff are handled as in the video loop (shared in
   `WorkerApi`). Check that `input.sizes` equals `BLOG_COVER_SIZES`; if not, fail the job (`invalid_output:` message) so
   that a size change on the server never yields wrong files.
5. **Heartbeat:** every `job.heartbeatMs` (30 s), `POST /:id/heartbeat {attempt}`. A 409 aborts the job's
   `AbortController`; the job ends `lost` and nothing is uploaded. Heartbeats are refused 6 min after the claim, which
   is far beyond the 180 s timeout.
6. **Generate:** `host.generate({ prompt, stylePrompt, negativePrompt, count: input.candidates, sizes: input.sizes, outDir }, signal)`
   writes into `<AOM_VIDEO_DIR>/image-<jobId>/`.
7. **Validate** every PNG: signature, IHDR, exact size, at most `BLOG_COVER_ASSET.maxBytes` (5 MB), and the name matches
   `IMAGE_CANDIDATE_FILE_RE` and is a key of `job.uploadUrls`. Candidates must be c1..cN with no gaps, N from 3 to
   `input.candidates`, and three sizes each. Any problem fails the job.
8. **Push and complete:** `pushArtifacts()` (the push client is unchanged; `urlOf: name => api.resolve(job.uploadUrls[name])`),
   then `POST /:id/complete { attempt, files: { 'c1-1200x630.png': { sha256, size }, ... } }`. Log the model version
   and seconds locally; the server does not take them.
9. **Failures (revised):** `POST /:id/fail` with `reason: 'error'` and a message prefix that names the kind:
   - `ImageJobTimeout`: `timeout: no result after 180 s`;
   - runtime error or exit: `runtime: <short runtime message>`;
   - bad PNG or missing candidate: `invalid_output: <file>: <what>`;
   - `WeightsRefused` during the job: `reason: 'weights_refused'`, message `weights refused: <file>`,
     `weights: { file: reportedFileName(path), version: imageModelVersion() }`, then pause (§3).

   Messages stay under 480 characters and contain no paths outside the job folder, no prompt and no digests. **No
   complete happens on any failure**, so the server keeps the stock cover. Upload happens only after all validation
   passed; a failed upload or a refused complete (400 from the server, for example duplicate candidates) is reported
   with `fail` (`runtime:` or `invalid_output:`). On failure the worker writes one log line. The retry, the 3-in-a-row
   count and the Desk items stay on the server (part 1).
10. **`finally`:** clear the heartbeat, `rm -rf` the job folder, and unload if `yieldAfterJob` is set (the host handles
    that).

Shutdown (SIGTERM) ends the runtime and neither completes nor fails the job. The lease lapses after 2 min and the job
is reclaimed.

`push-client.ts`: no behaviour change. Optionally add `fileDigest(path): Promise<{ sha256; size }>` and use it in both
loops instead of the inline `sha256File` + `stat`. That is a small refactor, covered by the existing test.

### 7. Docs: `docs/VIDEO-RENDERER.md`, new section "Images (local model)"

Part 1 added the "Image jobs" queue section. Put the new section right after it and link the two. Cover:

- what runs where: the remote worker only; the in-process worker does not do images;
- **GPU sharing:** the host lock, video priority, the image side finishing its job and unloading first, the idle
  unload and the VRAM log lines;
- **model choice:** SDXL base 1.0 and why, the sizes, the timing, and the use of the server's style words and
  negative prompt;
- **weight cache:** the environment table above, the layout, download before generation, verify before every load,
  quarantine, about 7 GB of disk, never in an image;
- **no network:** the seccomp jail, and refusal when it is unavailable;
- **"The picture model on <worker> failed its safety check"** (the Desk item part 1 raises), in plain words: the
  worker found model files that differ from the approved version and refused them; covers keep the stock picture; the
  worker downloads again after 6 h; a repeat means the source changed and a new approved version is needed.

### Constants (worker side; revised)

| Name | Value | Where |
| --- | --- | --- |
| `IMAGE_JOB_TIMEOUT_MS` | 180 000 (verify + load + all candidates; target about 70 s cold) | `image-runtime.ts` (part 1 defines none; it must stay below `IMAGE_JOB_ATTEMPT_MAX_MS`, 6 min) |
| `IMAGE_HEARTBEAT_MS` / lease | 30 s / 2 min | `@aom/shared` (part 1). Use `job.heartbeatMs` from the claim |
| `IMAGE_IDLE_POLL_MS` | 15 s | local in `image-worker.ts` |
| idle unload | 300 s, `AOM_IMAGE_IDLE_UNLOAD_SECONDS` | config |
| video-wanted poll | 2 s | `gpu-mutex.ts` |
| `IMAGE_REFUSED_PAUSE_MS` (refused / isolation pause) | 6 h | `image-worker.ts` |

## Assumptions about part 1 (checked after it landed)

| # | Assumption | Status |
| --- | --- | --- |
| A1 | Image job routes `claim` (204), `/:id/heartbeat` (409), `/:id/complete`, `/:id/fail`, with the video worker token, version and `worker_outdated` rules | Holds |
| A2 | The brief is inline in the claim, with candidates, attempt and an upload URL per `c<n>-<size>.png` | Revised: the fields are under `input` and include `stylePrompt`, `negativePrompt` and `sizes`; complete takes a flat `files` map |
| A3 | Each candidate is three PNGs produced by the worker | Holds |
| A4 | The fail request has codes and digests, and a worker-level refusal route exists | Revised: only `reason: 'error' \| 'weights_refused'` with `weights: {file, version}`; no route, so a refusal is reported through one claimed job |
| A5 | `IMAGE_HEARTBEAT_MS`, the lease and `IMAGE_IDLE_POLL_MS` are in `@aom/shared` | Revised: there is no `IMAGE_IDLE_POLL_MS`, so the worker keeps a local constant |
| A6 | The server keeps the stock cover, the streak and the weights Desk item | Holds |

## Hand-over to part 3 (renderer image and devbox worker)

- A Python venv at `AOM_IMAGE_PYTHON` with pinned `torch` (CUDA), `diffusers`, `transformers`, `safetensors` and
  `Pillow`, hash-locked like `setup-voice.sh`. **No weights in any image.** `flock` (util-linux) and `nvidia-smi` (the
  toolkit's `utility` capability) must be available.
- A bind mount of a host directory for `AOM_IMAGE_WEIGHTS_DIR`, with about 8 GB free, shared by all GPU containers on
  the host because `gpu.lock` lives there.
- **Raise the container memory limit** in `render-worker.sh` from 4 GB to at least 8 GB when images are on.
- Egress for the first download: `huggingface.co` and the hosts its CDN redirects to.
- The devbox measurement: cold and warm job seconds, peak VRAM under 9 GB, then a following video on NVENC.

## Acceptance criteria mapping

| Criterion | Design | Test |
| --- | --- | --- |
| The GPU mutex blocks the second user; a video waits for the image side and the reverse; the model is unloaded before a video starts | §1, §2, §5 | `packages/video/test/gpu-mutex.test.ts` (Linux; skipped when `flock` is missing): **two real child processes** on one temp lock file write timestamped events. Image holds, so video waits until the release. Video holds, so `tryAcquireImage` returns null and `videoWanted()` is true from the other process. Killing the holder frees the lock. `image-runtime.test.ts`, with a fake runtime and `memoryGpuMutex`: while loaded, `acquireVideo()` gives the event order `runtime.stop` < `vram log (unload)` < `video acquired`; while busy, the job finishes first. `remote-worker.test.ts` (new cases): an nvenc render calls `acquireVideo` before the render and releases before the push; a cpu render takes no hold; detection runs inside a hold |
| Idle unload; VRAM logged at load, after each job and at unload | §5 | `image-runtime.test.ts` with fake timers and a fake `GpuProbe`: no unload before `idleUnloadMs`, unload after it, hold released. Three log lines carry the probe's numbers. The timer resets on a new job |
| A wrong SHA-256 is refused, not loaded, and reported | §3, §6 | `image-weights.test.ts` (temp dir, small fake pins): a tampered file throws `WeightsRefused(load)`, is moved to quarantine, and the spawner is never called. A download mismatch deletes the partial file and throws `WeightsRefused(download)`. The download sends no authorization header. `reportedFileName` and `imageModelVersion` match the server's regexes (import them from `@aom/shared`'s `ImageFailRequestSchema` and parse a sample body). `image-worker.test.ts`: a refusal during a job sends `fail` with `reason: 'weights_refused'` and `weights: {file, version}` and no digests; a refusal at start claims one job and fails it without reserving the GPU; the image loop pauses; the video loop is untouched |
| The child has no network; generation is refused when isolation is unavailable | §4 | `net-isolation.test.ts` (needs `python3` on Linux x86_64 or aarch64; skipped elsewhere with a reason). Control: an unjailed `python3 -c "import socket; socket.socket()"` exits 0. Jailed, it fails with `PermissionError` (EPERM); AF_UNIX and AF_INET6 fail too. `checkIsolation` with a missing Python, or with a fake jail that exits 97, gives `ok:false`, and `ImageWorker.start()` then answers `off`, claims nothing and logs the reason. `ModelHost` refuses a hello without `net:"blocked"` |
| A timed-out job is aborted and reported as failed; the post keeps its stock cover | §5, §6 | `image-runtime.test.ts`: a fake runtime that never answers is stopped after `jobTimeoutMs`, and `ImageJobTimeout` is thrown. `image-worker.test.ts`: `fail` with `reason: 'error'` and a message starting `timeout:`; **no PUT and no complete**. Part 1's server tests already cover the post keeping its stock cover |
| The pins in code are owner-approved through the card question | §3 | The builder's owner question; the pin comment cites the approval date |
| Existing remote-worker, push-client and packages/video tests pass; NVENC is still used when the GPU is free | §2 (claim unchanged; `WorkerApi` is a move only) | Run unchanged: `remote-worker.test.ts`, `remote-worker-heartbeat.test.ts`, `render-jobs.test.ts`, `image-jobs.test.ts` (part 1), `packages/video` (`gpu.test.ts` and the rest) and the push-client tests. New case: with the GPU free, an nvenc render gets `gpu: {bin}` as before |
| (Parent) An image job is claimed while a video render is queued | §6 (separate loop) | `image-worker.test.ts`: while the video loop is mid-render on the CPU (no hold), the image loop claims and completes. On nvenc the image loop reports `busy-gpu` and claims nothing |

Integration test (from the card's test plan; part 1 has now landed): `apps/server/test/image-worker-integration.test.ts`
runs an `ImageWorker` against the real part 1 routes (the same app and database harness as
`apps/server/test/image-jobs.test.ts`), with a stub `RuntimeProcess` that writes 4 distinct valid PNG triples. The
candidates arrive as stored cover assets and the first is picked. A second case has the stub refuse its weights; the
job goes back to `queued` with its attempt not counted, and one Desk item is raised.

## Risks

- **Hand-written BPF.** Keep it to the small table above. The unit test proves that `socket()` fails. Unknown
  architectures are refused, never run unfiltered.
- **A library in the runtime needs a socket.** None is expected. If one does, the part 3 run fails loudly, which is
  correct; the fix is a different library, not a looser filter.
- **RAM: the 4 GB container.** Part 3 must raise it (see the hand-over).
- **VRAM peak near 10 GB** (fp32 VAE decode). Mitigated by VAE tiling and by moving the text encoders to the CPU. The
  devbox run measures it. Fallback: `enable_model_cpu_offload()`.
- **The speed figures are estimates.** If the devbox run measures over 120 s, use 20 steps or 3 candidates (the server
  accepts 3 to 4).
- **A video waits up to about 3.5 min** for a running image job (finish, then unload). That is inside the 10 min video
  lease, and heartbeats continue.
- **Images can starve** while videos keep coming. Accepted.
- **Hashing about 7 GB per load** (4 to 7 s) is accepted by the requirement. It guards against corruption, upstream
  changes and tampering in transit. Someone with write access to the worker host's cache already owns the host; that
  check-then-use gap is residual. The files are 0444 and the directory belongs to the worker user.
- **A refusal report delays one job by 15 min** (the server's `IMAGE_WEIGHTS_WAIT_MS`), so another worker may pick it
  up. That is the server's chosen behaviour, and this worker could not have made the picture anyway.
- **flock on NFS or other network filesystems is unreliable.** Documented: use a local directory.
- **The runtime venv** (torch, diffusers) is a large supply-chain surface. It is pinned and hash-locked in part 3; this
  card only defines the contract.
- **Prompt truncation** at 77 CLIP tokens: the style words are kept whole and the brief is cut. Logged; acceptable for
  backgrounds.
- **Licence:** SDXL is under CreativeML Open RAIL++-M, which allows commercial use with use-based restrictions. The
  weights are downloaded by the operator's host, not redistributed. Record this in the docs; the owner approves it
  together with the pins.
