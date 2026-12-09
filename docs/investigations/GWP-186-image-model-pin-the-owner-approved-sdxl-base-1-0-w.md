# GWP-186: Pin the owner-approved SDXL base 1.0 weights

Status: **APPROVED.** On 2026-12-09 the owner approved this exact table on the Desk: "Approve this exact table
(revision 462165984030d82259a11f4367a4eed129e94a7b and the 18 rows); build may pin it". Build may now pin the values in
"Pin table", copied character for character.

Earlier status: design written, **pin table filled in** (see "Pin table"). The values were collected from huggingface.co by the
owner with the "Value collection" commands below and posted in the card thread on 2026-12-09. They are copied into the
table unchanged and checked for internal consistency (see "Checks on the posted values"). The table goes to the owner as
a blocking design approval. Nothing is pinned before the owner approves this exact table on the Desk (see "Gate").

Update 2026-12-09 (third resume): the owner ran the collection (read-only API plus the small files hashed locally,
huggingface.co only) and posted `REV=462165984030d82259a11f4367a4eed129e94a7b` and 18 rows of path, bytes and SHA-256.
The DevOps request was closed as no longer needed. The history below is kept for the record.

Update 2026-12-09: option B was chosen (DevOps runs the "Value collection" commands outside the sandbox, huggingface.co
only, and posts the raw output in the card thread). Opening huggingface.co in the design sandbox (option A) was ruled
out, and merging without pins was ruled out for this card. The card was resumed before any DevOps output was posted,
so the table is still empty and the card waits for that output. It does not go to build until the table is filled and
the owner has approved it.

Update 2026-12-09 (second resume): still no collection output in the card thread. DevOps reported that its proxy
also refuses huggingface.co (CONNECT 403), so option B cannot run as decided. A fresh check from the design sandbox
gives the same result (`403 host is not on the allow list`). The table stays empty. Collecting the values now needs an
owner decision on network access: allow huggingface.co on the DevOps proxy, have the owner run the "Value collection"
commands, or approve a one-off unproxied run of those exact commands. The design below does not change.

## Question

Release 1.11.0 is live, but generated covers are still off. The render worker logs
`image jobs off: image model weights are not pinned (revision is not a 40-hex commit)` because `IMAGE_MODEL` in
`packages/video/src/image-weights.ts` ships with `revision: ''` and `files: []` on purpose. What has to change to turn
covers on without weakening the weight checks, and how do the pin values get from Hugging Face to the owner's approval
and then into the code?

## Findings

### Code (read on base `f419bea3`)

- `IMAGE_MODEL` (`packages/video/src/image-weights.ts:40-44`) is the only thing that changes. Each `WeightPin` holds
  `path`, `url`, `sha256` and `bytes`. The URL is **stored per file**, not built at runtime, so the pinned data must
  include the full URL (`https://huggingface.co/stabilityai/stable-diffusion-xl-base-1.0/resolve/<revision>/<path>`).
- `pinProblems()` (line 51) already refuses: a revision that is not 40 lowercase hex, an empty list, bad paths, any
  extension other than `.safetensors/.json/.txt`, a SHA-256 that is not 64 lowercase hex, non-positive or non-integer
  sizes, non-https URLs, URLs not at the pinned revision, duplicates and names longer than 120 characters. After the pin,
  it must return `[]`. No change to it is needed.
- `ensureWeights()` (169) downloads each missing file with no auth header, stops when a download is longer than `bytes`,
  retries once when it is short, and refuses a SHA-256 mismatch (deletes the partial file and throws `WeightsRefused`).
  `verifyWeights()` (210) hashes every file before every load and moves a mismatched file to quarantine. **Neither
  changes.** Note: `bytes` matters as much as `sha256`. A wrong size makes a correct file fail as "larger than pinned"
  or "short download", so sizes must be exact too.
- Cache layout: `<AOM_IMAGE_WEIGHTS_DIR>/sdxl-base-1.0/<revision>/<path>` (`modelDir`, line 109). Files are made
  read-only (0444) after verification. Nothing deletes them on restart, so they survive restarts and upgrades as long
  as the directory is on a persistent volume and the revision does not change.
- `imageModelVersion()` changes from `sdxl-base-1.0+unpinned` to `sdxl-base-1.0+<first 12 hex of revision>`. This is
  the version reported to the server (`ImageWorker.weightsBody`, the "image jobs on" log line, the job-done line) and it
  passes the shared fail schema (`^[A-Za-z0-9._+-]{1,60}$`). No test asserts `unpinned`.
- `packages/video/assets/image-gen.py:93-98` loads with `StableDiffusionXLPipeline.from_pretrained(<modelDir>,
  variant='fp16', use_safetensors=True, local_files_only=True)`. That needs exactly the diffusers fp16 layout in the
  `IMAGE_MODEL` comment: `model_index.json`, the scheduler config, both text encoders, both tokenizers, the unet and the
  vae. No other file is needed and none may be added.
- Consumers that must keep working: `apps/server/src/video/image-worker.ts` (`start` calls the default
  `ensureWeights`, so on the devbox the first `start()` after the upgrade downloads the weights before any image job is
  claimed), `apps/server/src/video/remote-worker.ts:484` (`verifyWeights` before every model load) and
  `packages/video/src/image-runtime.ts` (reads `IMAGE_MODEL.id` only). The server tests (`image-worker.test.ts`,
  `image-worker-api.test.ts`) inject `ensureWeights: async () => {}` and `checkIsolation`, so pinning the real values
  does **not** make any unit test reach the network.

### Number of files: 18, not 19

The list in the `IMAGE_MODEL` comment expands to **18** paths: 1 (`model_index.json`) + 1 (scheduler) + 2x2 (text
encoders) + 2x4 (tokenizers) + 2 (unet) + 2 (vae). The card's test plan says "19 paths" and the GWP-145 ledger entry
says "20 files", but both enumerate the same list, so those counts are miscounts. The test must assert the explicit list
of 18 below, not a number taken from the card.

### Things the card names that are not in this repository

- `scripts/check-no-model-weights.sh` does not exist in core (no file, no CI reference). The builder should not
  create it as part of this card. The check that matters is that the change commits no weight file. The builder states
  `git diff --name-only <base>...HEAD` in the handoff (only `image-weights.ts`, its test, `docs/VIDEO-RENDERER.md` and
  `CHANGELOG.md`), and the reviewer checks that no `*.safetensors`/`*.bin`/`*.ckpt`/`*.pt` file is tracked.
- `/data/guildwise-render/image-weights` is set by Guildwise Cloud's `deploy/render-worker/render-worker.sh` for the
  1.11 devbox. The read-only Cloud clone on this workstation is at 1.10.0 and does not have that code yet, so the path
  and its persistence are taken from the card (existing behaviour) and must be confirmed on the devbox after release
  (acceptance criterion 7).

### Network

`curl https://huggingface.co/...` from this design shift fails: `CONNECT tunnel failed, response 403`, "host is not
on the allow list". `aom devops` is not available to this role. The table therefore cannot be filled in this shift.
The values are **not** taken from memory, a mirror or a summary tool. A web fetcher that rewrites pages through a model
cannot hash files locally and may garble 64-hex strings, so it is not an acceptable source either.

## Options for getting the values

| Option | Provenance | Effort / risk |
| --- | --- | --- |
| A. huggingface.co is allowed in the design sandbox for this card. The architect runs the collection below, writes the table into this report and raises the approval. | Best: commands and raw outputs are in the shift log, and a reviewer can repeat them if the allow-list also covers review. | An allow-list change has not always reached the next shift in time before (ledger 1dd3b8a3, the ffmpeg.org case). |
| B. DevOps (or the owner) runs the same collection outside the sandbox and posts the raw output in the card thread. The architect copies it into the table, then raises the approval. | Good: same commands, same source (huggingface.co only). Precedent: GWP-65 (ledger da960dbe). | Values are copied by hand once more. The approval and review compare characters, so a copy error is caught. |
| C. The owner types the table into the thread. | Weakest: the source is not shown. | Not recommended. |

**Recommendation: B**, because it has worked before and needs no sandbox change. Choose A if huggingface.co will be
allowed for design and review shifts anyway. In both cases the approval gate stays the same.

**Decided: B.** A is not used for this card.

Expected format of the posted output (plain text, copied unchanged from the terminal):

```
REV=<40 hex>
<path>\t<bytes>\t<sha256>\t<source: "lfs oid" or "local sha256sum">\thttps://huggingface.co/stabilityai/stable-diffusion-xl-base-1.0/resolve/<REV>/<path>
... one line per file, 18 lines
```

plus the raw `paths-info.json` (or at least the `jq` TSV from step 2), so the sizes from the API and the local
`wc -c` can be compared.

## Value collection (exact procedure, huggingface.co only)

Run outside any mirror, with no proxy that rewrites content. Nothing is installed, and the large safetensors files are
not downloaded.

```sh
R=stabilityai/stable-diffusion-xl-base-1.0
# 1. The current commit of main (40 hex)
REV=$(curl -fsSL "https://huggingface.co/api/models/$R/revision/main" | jq -r .sha)
echo "$REV" | grep -Eq '^[0-9a-f]{40}$' && echo "REV=$REV"

# 2. Size and LFS oid (= SHA-256) of every pinned path, at that commit
curl -fsSL -X POST "https://huggingface.co/api/models/$R/paths-info/$REV" \
  -d expand=true \
  -d paths=model_index.json -d paths=scheduler/scheduler_config.json \
  -d paths=text_encoder/config.json -d paths=text_encoder/model.fp16.safetensors \
  -d paths=text_encoder_2/config.json -d paths=text_encoder_2/model.fp16.safetensors \
  -d paths=tokenizer/vocab.json -d paths=tokenizer/merges.txt \
  -d paths=tokenizer/special_tokens_map.json -d paths=tokenizer/tokenizer_config.json \
  -d paths=tokenizer_2/vocab.json -d paths=tokenizer_2/merges.txt \
  -d paths=tokenizer_2/special_tokens_map.json -d paths=tokenizer_2/tokenizer_config.json \
  -d paths=unet/config.json -d paths=unet/diffusion_pytorch_model.fp16.safetensors \
  -d paths=vae/config.json -d paths=vae/diffusion_pytorch_model.fp16.safetensors \
  > paths-info.json
jq -r '.[] | [.path, .size, (.lfs.oid // "-")] | @tsv' paths-info.json

# 3. Every path WITHOUT an lfs entry (the JSON/text files): download at the commit and hash locally
d=$(mktemp -d)
for p in $(jq -r '.[] | select(.lfs == null) | .path' paths-info.json); do
  curl -fsSL "https://huggingface.co/$R/resolve/$REV/$p" -o "$d/$(echo "$p" | tr / .)"
  printf '%s\t%s\t%s\n' "$p" "$(wc -c < "$d/$(echo "$p" | tr / .)")" "$(sha256sum "$d/$(echo "$p" | tr / .)" | cut -d' ' -f1)"
done
```

Checks before the table goes for approval:

- All 18 paths are present in `paths-info.json` and each is a `file` (not a directory). If any path is missing at the
  commit, stop and ask: the list does not change without the owner.
- For LFS files, `size` equals `lfs.size` and `lfs.oid` is 64 lowercase hex (some API versions return the oid with a
  `sha256:` prefix: strip it).
- For hashed files, the local `wc -c` equals the API `size`.
- The four safetensors files together come to about 7 GB (the card's figure). This is only a sanity check, not a value
  to pin.
- If `main` moves between collection and approval, nothing is lost: the table is pinned to `REV`, not to `main`. If
  the owner wants the newer commit instead, the table is collected again and goes back for approval.

## Pin table (to be approved by the owner on the Desk)

Model: `stabilityai/stable-diffusion-xl-base-1.0`, fp16 diffusers layout.

**Revision:** `462165984030d82259a11f4367a4eed129e94a7b`

| # | Path | Bytes | SHA-256 | Source |
| --- | --- | --- | --- | --- |
| 1 | `model_index.json` | 609 | `6d7b93508390ab91ac5bfbe4aeb4dc2d83f7bb1b05fb069d714b5b0c75f70d44` | local hash |
| 2 | `scheduler/scheduler_config.json` | 479 | `af3e45a949aff8b8341ab8b811429ec03fee857a700a1d9477363e4fff9666e2` | local hash |
| 3 | `text_encoder/config.json` | 565 | `39b8b2e4b1949e36969caa425b6c81c68bace99198dd9078ce05d16ad401fe7f` | local hash |
| 4 | `text_encoder/model.fp16.safetensors` | 246144152 | `660c6f5b1abae9dc498ac2d21e1347d2abdb0cf6c0c0c8576cd796491d9a6cdd` | LFS oid |
| 5 | `text_encoder_2/config.json` | 575 | `a892d1c3a69a7e9247a24de2bc1d5891e3109a54696e53be20093af671072c34` | local hash |
| 6 | `text_encoder_2/model.fp16.safetensors` | 1389382176 | `ec310df2af79c318e24d20511b601a591ca8cd4f1fce1d8dff822a356bcdb1f4` | LFS oid |
| 7 | `tokenizer/vocab.json` | 1059962 | `e089ad92ba36837a0d31433e555c8f45fe601ab5c221d4f607ded32d9f7a4349` | local hash |
| 8 | `tokenizer/merges.txt` | 524619 | `9fd691f7c8039210e0fced15865466c65820d09b63988b0174bfe25de299051a` | local hash |
| 9 | `tokenizer/special_tokens_map.json` | 472 | `c4864a9376a8401918425bed71fc14fc0e81f9b59ec45c1cf96cccb2df508eac` | local hash |
| 10 | `tokenizer/tokenizer_config.json` | 737 | `19d7b034cb0cc3ce9766c2231373ab8aa8991fc72e2c8f76558bfaae3de0d563` | local hash |
| 11 | `tokenizer_2/vocab.json` | 1059962 | `e089ad92ba36837a0d31433e555c8f45fe601ab5c221d4f607ded32d9f7a4349` | local hash |
| 12 | `tokenizer_2/merges.txt` | 524619 | `9fd691f7c8039210e0fced15865466c65820d09b63988b0174bfe25de299051a` | local hash |
| 13 | `tokenizer_2/special_tokens_map.json` | 460 | `f118ab3a983206e4f32583448de6bd6aae4ee21869135cef1f5848a753cdaab6` | local hash |
| 14 | `tokenizer_2/tokenizer_config.json` | 725 | `c9d23941f76a41cbd50eda9290f57be7828f0a7a677939e9ef181f7e12bd1bdf` | local hash |
| 15 | `unet/config.json` | 1680 | `30ebc70750223e59006f7f2b4e1e6c102570aa19a9c4ae3e1fbe7591332dbae6` | local hash |
| 16 | `unet/diffusion_pytorch_model.fp16.safetensors` | 5135149760 | `83e012a805b84c7ca28e5646747c90a243c65c8ba4f070e2d7ddc9d74661e139` | LFS oid |
| 17 | `vae/config.json` | 642 | `0b331c8ac22ded5f9997a144a575c1d113d6169aff262c353f39015bd24a6264` | local hash |
| 18 | `vae/diffusion_pytorch_model.fp16.safetensors` | 167335342 | `bcb60880a46b63dea58e9bc591abe15f8350bde47b405f9c38f4be70c6161e68` | LFS oid |

Every URL is `https://huggingface.co/stabilityai/stable-diffusion-xl-base-1.0/resolve/462165984030d82259a11f4367a4eed129e94a7b/<path>`.

`imageModelVersion()` after the pin: `sdxl-base-1.0+462165984030`.

### Checks on the posted values

The owner's collection reported: 18 paths, all files; LFS sizes match; local sizes match the API; safetensors total
6,938,011,430 bytes. Checked again on the copied table, without any network access:

- The revision is 40 lowercase hex. All 18 digests are 64 lowercase hex. All 18 sizes are positive integers.
- The path set is exactly the 18 paths of the `IMAGE_MODEL` comment, with no extra and none missing. Every path ends in
  `.json`, `.txt` or `.safetensors`.
- The four safetensors sizes add up to 246,144,152 + 1,389,382,176 + 5,135,149,760 + 167,335,342 = 6,938,011,430 bytes
  (about 6.9 GB, the card's "about 7 GB"). With the 14 small files the download is 6,941,187,536 bytes.
- `tokenizer/` and `tokenizer_2/` share the same `vocab.json` and `merges.txt` (same size and digest). That is expected:
  both SDXL text encoders use the same CLIP BPE vocabulary. Their `special_tokens_map.json` and
  `tokenizer_config.json` differ (the second tokenizer uses a different pad token), which is also expected.
- Every value fits `pinProblems()` as written: no row would be refused by its format.

These checks cannot prove the values are what Hugging Face serves. Only the collection from huggingface.co does that,
and the digest check in `ensureWeights()` refuses any file that does not match at download time.

## Gate

1. The table above is filled in from Hugging Face only. Done: collected by the owner from huggingface.co and posted in
   the card thread on 2026-12-09.
2. The filled table is raised to the owner as a blocking design approval. The owner approves that exact table on the
   Desk, quoting or naming the revision. Done: approved by the owner on 2026-12-09, naming revision
   462165984030d82259a11f4367a4eed129e94a7b and the 18 rows.
3. Only then does the card go to build. The builder copies the approved values character for character. Any value that
   differs from the approved table (a moved commit, a size that does not match) sends the table back for approval. The
   builder never fetches or changes a value itself.
4. The reviewer compares the committed revision, sizes and digests character for character with the approved table.

## Design (for the builder, once the table is approved)

### 1. `packages/video/src/image-weights.ts`: data only

Replace the `IMAGE_MODEL` literal and update its comment. Do not touch any function. Suggested shape (one constant
for the revision and one small local helper so every URL is built the same way; the helper is plain data construction
and changes no behaviour):

```ts
const SDXL_REPO = 'https://huggingface.co/stabilityai/stable-diffusion-xl-base-1.0';
/** Approved by the owner on 2026-12-09. */
const SDXL_REVISION = '462165984030d82259a11f4367a4eed129e94a7b';
const sdxl = (path: string, bytes: number, sha256: string): WeightPin => ({
  path,
  url: `${SDXL_REPO}/resolve/${SDXL_REVISION}/${path}`,
  sha256,
  bytes,
});

/**
 * huggingface.co/stabilityai/stable-diffusion-xl-base-1.0, the fp16 variant (diffusers layout), pinned at
 * 462165984030d82259a11f4367a4eed129e94a7b. The revision, sizes and SHA-256 values were approved by the owner; they come from Hugging Face only
 * (LFS oid for the safetensors files, a download at the commit hashed locally for the JSON and text files). A new
 * revision or any changed value needs a new approval. Only safetensors, JSON and text: never .bin, .ckpt or .pt.
 * (keep the existing file list line from the current comment)
 */
export const IMAGE_MODEL: ImageModelPins = {
  id: 'sdxl-base-1.0',
  revision: SDXL_REVISION,
  files: [
    sdxl('model_index.json', <bytes>, '<sha256>'),
    sdxl('scheduler/scheduler_config.json', <bytes>, '<sha256>'),
    // ... all 18 rows of the approved table, in table order
  ],
};
```

Sizes are integers with no separators, or with `_` separators if the linter allows them. The values must equal the
approved table exactly. Lowercase hex only.

### 2. `packages/video/test/image-weights.test.ts`: new assertions, nothing removed

Keep every existing test unchanged, in particular "a download that does not match its digest is deleted and refused"
and "a tampered file is refused, moved to quarantine and never loaded". The existing first test
(`IMAGE_MODEL.files.length === 0 || imagePinsReady()`) still passes after the pin; leave it as it is.

Add a `describe('the built-in SDXL pins', ...)` block:

```ts
const SDXL_FILES = [
  'model_index.json',
  'scheduler/scheduler_config.json',
  'text_encoder/config.json', 'text_encoder/model.fp16.safetensors',
  'text_encoder_2/config.json', 'text_encoder_2/model.fp16.safetensors',
  ...['tokenizer', 'tokenizer_2'].flatMap((t) =>
    ['vocab.json', 'merges.txt', 'special_tokens_map.json', 'tokenizer_config.json'].map((f) => `${t}/${f}`)),
  'unet/config.json', 'unet/diffusion_pytorch_model.fp16.safetensors',
  'vae/config.json', 'vae/diffusion_pytorch_model.fp16.safetensors',
];
```

Assertions:
- `pinProblems(IMAGE_MODEL)` equals `[]` and `imagePinsReady()` is `true`.
- `IMAGE_MODEL.id === 'sdxl-base-1.0'`, and `IMAGE_MODEL.revision` matches `/^[0-9a-f]{40}$/`.
- The sorted list of paths equals the sorted `SDXL_FILES` (18 entries, no more and no fewer, no duplicates).
- For every file: `url === \`https://huggingface.co/stabilityai/stable-diffusion-xl-base-1.0/resolve/${IMAGE_MODEL.revision}/${path}\``,
  `sha256` matches `/^[0-9a-f]{64}$/`, `bytes` is a positive integer, and the path matches
  `/\.(safetensors|json|txt)$/` (no `.bin`, `.ckpt`, `.pt`, `.pkl`).
- `imageModelVersion()` equals `` `sdxl-base-1.0+${IMAGE_MODEL.revision.slice(0, 12)}` ``.
- Optional and recommended: the four `.safetensors` files are the ones under `text_encoder`, `text_encoder_2`, `unet`
  and `vae`, and their total is between 6 and 8 GB. This catches a size typo of whole digits without restating the
  table.

Do not assert the literal digests in the test. That would only copy the table a second time. The reviewer checks
the values against the Desk approval instead.

No test may call the default `ensureWeights` or `verifyWeights` without `pins` and a fake `fetch`. The existing tests
already pass both, so this is a rule for new tests only.

### 3. `docs/VIDEO-RENDERER.md`, section "Images (local model)"

- In **Model**: "Pinned: SDXL base 1.0 (`stabilityai/stable-diffusion-xl-base-1.0`, fp16) at revision `<40-hex>`,
  owner-approved."
- Replace "Until the pins are approved the list is empty and image jobs stay off with one log line." with the pinned
  state: 18 files, about 7 GB. Then add one paragraph:
  "On the devbox the cache is `/data/guildwise-render/image-weights`. When the worker starts with the pinned weights for
  the first time, it downloads about 7 GB from huggingface.co into `sdxl-base-1.0/<revision>/` before it claims an
  image job, and verifies every file by its SHA-256. The files are kept across worker restarts and upgrades and are not
  downloaded again while the revision stays the same. A new pinned revision downloads into a new folder; remove the old
  revision folder by hand to free the space."
- Keep "about 8 GB free" in the env table.

### 4. `CHANGELOG.md`, `## [Unreleased]`

Add a `### Changed` (or `### Added`, whichever the release-notes flow expects for a feature switch-on) entry, for example:

> - Generated covers are on. The render worker's image model is pinned to the owner-approved Stable Diffusion XL base
>   1.0 weights (revision `<first 12 hex>`). On the devbox, the first image job after the upgrade downloads about 7 GB
>   into `/data/guildwise-render/image-weights` and verifies every file by its SHA-256. The files are kept across restarts
>   and upgrades. Posts keep their stock cover until a picture is made and chosen. See docs/VIDEO-RENDERER.md,
>   "Images (local model)".

## Acceptance criteria mapping

| AC | Where it is met |
| --- | --- |
| 1. Table in the design, from HF only, owner-approved before any pin | "Pin table" and "Gate" in this report. Filled by option A/B, approved on the Desk before build. |
| 2. Revision and files exactly as approved, 18 files, no extra, none missing | Design step 1. Test checks the path set, and the reviewer checks the values character for character. |
| 3. Test: `pinProblems(IMAGE_MODEL)` empty, `imagePinsReady()` true | Design step 2. |
| 4. Test: every URL is `.../resolve/<pinned revision>/<path>` | Design step 2 (exact string equality per file). |
| 5. Digest-refusal test unchanged and green; packages/video and server image/remote worker suites green | Design step 2 removes nothing. Builder runs `packages/video` (vitest), `apps/server/test/image-worker.test.ts`, `image-worker-api.test.ts`, `remote-worker*.test.ts`. |
| 6. Docs and release notes name model and revision, plus the 7 GB / path / persistence | Design steps 3 and 4. |
| 7. Devbox: image jobs on, first job downloads and verifies, cover used in hero, og:image, IG/YT | Manual after release (DevOps/tester): `render-worker.sh status`, a new post, then a restart that downloads nothing. No code beyond the pin is needed. |

## Risks

- **A wrong size is as fatal as a wrong digest.** `downloadOnce` stops above `bytes` and retries below it. A mistyped
  size fails a correct file. The approval and review check sizes too.
- **First start downloads 7 GB inside `ImageWorker.start()`**, before image claims start. Video claims are not held up
  (separate loop, `runWorkerLoops`). A slow link means covers start later, which is expected and documented.
- **Every model load re-hashes about 7 GB** (`verifyWeights`), including after each idle unload (default 5 min). That
  is existing behaviour (GWP-145) and adds seconds to a cold job. Not changed here.
- **Disk:** an old revision folder is never deleted. That only matters for a future revision change; the docs say so.
- **Upstream changes:** pinning by commit makes a later push to `main` harmless. If Hugging Face ever served different
  bytes at the pinned commit, the digest check refuses them and the Desk item "The picture model on <worker> failed its
  safety check" appears, which is the intended behaviour.
- **Licence:** CreativeML Open RAIL++-M, already accepted in GWP-145. The weights are downloaded by the operator's host
  and not redistributed. Nothing new.

## Out of scope

Guildwise Cloud (it gets the change through the usual core submodule bump), any change to download, verify or
quarantine, cleaning old revision folders, and `scripts/check-no-model-weights.sh` (absent in core; see Findings).
