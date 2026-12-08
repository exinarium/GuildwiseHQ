"""The local image model (SDXL base 1.0, fp16, diffusers): one process, JSON lines on stdin and stdout.

Runs only under net-jail.py (no network). Usage: python image-gen.py --serve --model-dir <verified model dir>

  (start)                -> {"event":"hello","net":"blocked","python":"3.x"}
  {"op":"load"}          -> {"event":"loaded","seconds":..,"vram":{...}}
  {"op":"generate",...}  -> {"event":"candidate","index":n,"files":{"1200x630":"c<n>-1200x630.png",...},"seconds":..}
                            per seed, then {"event":"done","truncated":bool,"vram":{...,"peakMiB"}}
  any error              -> {"event":"error","message":"..."}
  stdin EOF              -> the process exits (that is the unload)
"""

import argparse
import json
import os
import platform
import socket
import sys
import time

MIB = 1024 * 1024


def emit(obj):
    sys.stdout.write(json.dumps(obj) + '\n')
    sys.stdout.flush()


def net_state():
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    except PermissionError:
        return 'blocked'
    except OSError:
        return 'unknown'
    s.close()
    return 'open'


def vram(torch, peak=False):
    free, total = torch.cuda.mem_get_info()
    v = {
        'allocatedMiB': round(torch.cuda.memory_allocated() / MIB),
        'reservedMiB': round(torch.cuda.memory_reserved() / MIB),
        'freeMiB': round(free / MIB),
        'totalMiB': round(total / MIB),
    }
    if peak:
        v['peakMiB'] = round(torch.cuda.max_memory_allocated() / MIB)
    return v


def fit_prompt(tokenizer, prompt, style, limit=75):
    """Keeps the style words whole and cuts the brief to fit CLIP's 77 tokens (75 + start and end)."""
    style_ids = tokenizer(style, add_special_tokens=False).input_ids if style else []
    room = max(0, limit - len(style_ids) - (1 if style else 0))
    ids = tokenizer(prompt, add_special_tokens=False).input_ids
    truncated = len(ids) > room
    cut = tokenizer.decode(ids[:room]).strip() if truncated else prompt
    text = ', '.join(p for p in (cut, style) if p)
    return text, truncated


def cut_negative(tokenizer, negative, limit=75):
    ids = tokenizer(negative, add_special_tokens=False).input_ids
    return tokenizer.decode(ids[:limit]).strip() if len(ids) > limit else negative


def cover(img, size, Image):
    """Lanczos resize to cover the target size, then centre crop."""
    w, h = (int(x) for x in size.split('x'))
    scale = max(w / img.width, h / img.height)
    rw, rh = max(w, round(img.width * scale)), max(h, round(img.height * scale))
    r = img.resize((rw, rh), Image.LANCZOS)
    left, top = (rw - w) // 2, (rh - h) // 2
    return r.crop((left, top, left + w, top + h))


class Model:
    def __init__(self, model_dir):
        self.model_dir = model_dir
        self.pipe = None
        self.torch = None

    def load(self):
        t0 = time.time()
        import torch
        from diffusers import DPMSolverMultistepScheduler, StableDiffusionXLPipeline

        if not torch.cuda.is_available():
            raise RuntimeError('no CUDA GPU')
        self.torch = torch
        pipe = StableDiffusionXLPipeline.from_pretrained(
            self.model_dir,
            torch_dtype=torch.float16,
            variant='fp16',
            use_safetensors=True,
            local_files_only=True,
        )
        pipe.scheduler = DPMSolverMultistepScheduler.from_config(pipe.scheduler.config, use_karras_sigmas=True)
        pipe.to('cuda')
        pipe.enable_vae_tiling()
        self.pipe = pipe
        return {'event': 'loaded', 'seconds': round(time.time() - t0, 1), 'vram': vram(torch)}

    def generate(self, req):
        from PIL import Image

        torch, pipe = self.torch, self.pipe
        if pipe is None:
            raise RuntimeError('the model is not loaded')
        out_dir = req['outDir']
        os.makedirs(out_dir, exist_ok=True)
        torch.cuda.reset_peak_memory_stats()
        prompt, truncated = fit_prompt(pipe.tokenizer, req['prompt'], req.get('style', ''))
        negative = cut_negative(pipe.tokenizer, req.get('negative', ''))
        with torch.no_grad():
            embeds = pipe.encode_prompt(
                prompt=prompt,
                negative_prompt=negative,
                device='cuda',
                num_images_per_prompt=1,
                do_classifier_free_guidance=True,
            )
        pe, npe, ppe, nppe = embeds
        # the text encoders are not needed again for this job: free their VRAM for the VAE decode
        pipe.text_encoder.to('cpu')
        pipe.text_encoder_2.to('cpu')
        torch.cuda.empty_cache()
        try:
            for n, seed in enumerate(req['seeds'], start=1):
                t0 = time.time()
                image = pipe(
                    prompt_embeds=pe,
                    negative_prompt_embeds=npe,
                    pooled_prompt_embeds=ppe,
                    negative_pooled_prompt_embeds=nppe,
                    width=int(req['width']),
                    height=int(req['height']),
                    num_inference_steps=int(req['steps']),
                    guidance_scale=float(req['guidance']),
                    generator=torch.Generator('cuda').manual_seed(int(seed)),
                ).images[0]
                files = {}
                for size in req['sizes']:
                    name = 'c%d-%s.png' % (n, size)
                    cover(image, size, Image).save(os.path.join(out_dir, name), format='PNG', optimize=True)
                    files[size] = name
                emit({'event': 'candidate', 'index': n, 'files': files, 'seconds': round(time.time() - t0, 1)})
        finally:
            pipe.text_encoder.to('cuda')
            pipe.text_encoder_2.to('cuda')
        return {'event': 'done', 'truncated': truncated, 'vram': vram(torch, peak=True)}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--serve', action='store_true')
    ap.add_argument('--model-dir', required=True)
    a = ap.parse_args()
    emit({'event': 'hello', 'net': net_state(), 'python': platform.python_version()})
    model = Model(a.model_dir)
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            if req.get('op') == 'load':
                emit(model.load())
            elif req.get('op') == 'generate':
                emit(model.generate(req))
            else:
                emit({'event': 'error', 'message': 'unknown op'})
        except Exception as e:  # noqa: BLE001 - every failure is one short answer
            emit({'event': 'error', 'message': ('%s: %s' % (e.__class__.__name__, e))[:200]})


if __name__ == '__main__':
    main()
