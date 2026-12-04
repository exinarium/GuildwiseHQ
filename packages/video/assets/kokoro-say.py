"""Speaks text with Kokoro-82M (kokoro-onnx, CPU, offline): text on stdin, a 16-bit mono WAV file out.

  kokoro-say.py --out file.wav --voice af_heart --speed 1.0 --model kokoro-v1.0.onnx --voices voices-v1.0.bin < text

With --serve (and no --out) the model is loaded once and many passages are spoken: one JSON request per line on stdin,
{"id": 1, "out": "file.wav", "text": "..."}, one JSON reply per line on stdout, {"id": 1, "ok": true} or
{"id": 1, "ok": false, "error": "..."}. The process exits when stdin reaches its end.
"""

import argparse
import sys
import wave

import numpy as np
from kokoro_onnx import Kokoro

ap = argparse.ArgumentParser()
ap.add_argument("--out")
ap.add_argument("--serve", action="store_true")
ap.add_argument("--voice", default="af_heart")
ap.add_argument("--speed", type=float, default=1.0)
ap.add_argument("--model", required=True)
ap.add_argument("--voices", required=True)
ap.add_argument("--lang", default="en-us")
a = ap.parse_args()
if not a.serve and not a.out:
    ap.error("--out is required")


def write_wav(path, samples, rate):
    pcm = (np.clip(samples, -1.0, 1.0) * 32767).astype("<i2")
    with wave.open(path, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(pcm.tobytes())


def serve():
    import json
    import os
    import time
    import traceback

    replies = os.fdopen(os.dup(1), "w", encoding="ascii", buffering=1)  # line-buffered reply stream
    os.dup2(2, 1)  # anything a library prints goes to stderr, never into the replies
    sys.stdout = sys.stderr
    t = time.monotonic()
    kokoro = Kokoro(a.model, a.voices)
    print(f"kokoro-say: model loaded in {time.monotonic() - t:.1f}s, serving", file=sys.stderr, flush=True)
    for raw in sys.stdin.buffer:  # split on b"\n" only; EOF (the caller closed stdin or died) ends the loop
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
            sys.stderr.write(err)
            sys.stderr.flush()
            replies.write(json.dumps({"id": req["id"], "ok": False, "error": err[-8000:]}) + "\n")


if a.serve:
    serve()
    sys.exit(0)

text = sys.stdin.read().strip()
if not text:
    sys.exit("no text on stdin")
samples, rate = Kokoro(a.model, a.voices).create(text, voice=a.voice, speed=a.speed, lang=a.lang)
write_wav(a.out, samples, rate)
