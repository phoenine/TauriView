"""Multi-voice CosyVoice 3 MLX local OpenAI-compatible TTS server for TauriView macOS.

Loads Fun-CosyVoice3-0.5B-2512-8bit once on a dedicated MLX worker thread and
switches reference voices dynamically according to the manifest supplied by Rust.
Runs inside the existing mlx-audio-plus virtual environment; no separate project.
"""
import argparse
import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from io import BytesIO
import json
import logging
import os
from pathlib import Path
from shutil import which
import subprocess
import wave

TARGET_RMS = 0.06
MAX_GAIN_DB = 6.0
PEAK_DB = -1.0


def split_long_text(text: str, limit: int = 200):
    while len(text) > limit:
        end = 0
        for delimiters in ("。！？!?；;\n", "，、,：: "):
            end = max(text.rfind(mark, limit // 2, limit) for mark in delimiters) + 1
            if end:
                break
        end = end or limit
        while end < len(text) and text[end] in "。！？!?；;”’」』）":
            end += 1
        yield text[:end].strip()
        text = text[end:].lstrip()
    if text:
        yield text


def normalize_signal(signal):
    import numpy as np

    audio = np.asarray(signal, dtype=np.float32)
    rms = float(np.sqrt(np.mean(np.square(audio)))) if audio.size else 0.0
    if rms > 1e-6:
        gain = min(TARGET_RMS / rms, 10.0 ** (MAX_GAIN_DB / 20.0))
        audio = audio * gain
    peak = float(np.max(np.abs(audio))) if audio.size else 0.0
    ceiling = 10.0 ** (PEAK_DB / 20.0)
    if peak > ceiling:
        audio = audio * (ceiling / peak)
    return np.clip(audio, -1.0, 1.0)


def encode_wav(signal, sample_rate: int, tempo: float = 1.0) -> bytes:
    audio = normalize_signal(signal)
    pcm = (audio * 32767.0).astype("<i2").tobytes()
    out = BytesIO()
    with wave.open(out, "wb") as wf:
        wf.setparams((1, 2, sample_rate, 0, "NONE", "not compressed"))
        wf.writeframes(pcm)
    raw_wav = out.getvalue()

    ffmpeg = which("ffmpeg") or (
        "/opt/homebrew/bin/ffmpeg" if Path("/opt/homebrew/bin/ffmpeg").is_file() else None
    )
    if abs(tempo - 1.0) > 0.005 and ffmpeg:
        try:
            proc = subprocess.run(
                [
                    ffmpeg,
                    "-nostdin",
                    "-v",
                    "error",
                    "-i",
                    "pipe:0",
                    "-af",
                    f"atempo={tempo:.5f}",
                    "-ar",
                    str(sample_rate),
                    "-ac",
                    "1",
                    "-f",
                    "s16le",
                    "pipe:1",
                ],
                input=raw_wav,
                stdout=subprocess.PIPE,
                check=True,
            )
            tuned = BytesIO()
            with wave.open(tuned, "wb") as wf:
                wf.setparams((1, 2, sample_rate, 0, "NONE", "not compressed"))
                wf.writeframes(proc.stdout)
            return tuned.getvalue()
        except Exception:
            logging.getLogger("uvicorn.error").warning("ffmpeg atempo skipped, using native tempo")
    return raw_wav


def _canonical_roots(allowed_roots) -> list:
    roots = []
    for raw in allowed_roots or ():
        try:
            root = Path(str(raw))
            if not root.is_absolute() or root.is_symlink() or not root.is_dir():
                continue
            roots.append(root.resolve(strict=True))
        except (OSError, ValueError):
            continue
    return roots


def _is_under(path: Path, root: Path) -> bool:
    try:
        path.relative_to(root)
        return True
    except ValueError:
        return False


def _safe_ref_path(ref_raw: str, ref_dir_raw: str, allowed_roots):
    """Return a canonical reference path confined to ref_dir and allowed roots."""
    if not ref_raw or not ref_dir_raw:
        return None
    try:
        ref = Path(ref_raw)
        ref_dir = Path(ref_dir_raw)
        if not ref.is_absolute() or not ref_dir.is_absolute():
            return None
        if ".." in ref.parts or ".." in ref_dir.parts:
            return None
        if ref_dir.is_symlink() or not ref_dir.is_dir():
            return None
        try:
            relative = ref.relative_to(ref_dir)
        except ValueError:
            return None
        if not relative.parts:
            return None
        current = ref_dir
        for part in relative.parts:
            if part in ("", ".", ".."):
                return None
            current = current / part
            if current.is_symlink():
                return None
        if not current.is_file():
            return None
        canonical_dir = ref_dir.resolve(strict=True)
        canonical_ref = current.resolve(strict=True)
        if canonical_ref == canonical_dir:
            return None
        if not _is_under(canonical_ref, canonical_dir):
            return None
        if not any(_is_under(canonical_dir, root) for root in allowed_roots):
            return None
        return canonical_ref
    except (OSError, ValueError):
        return None


def load_manifest(path: Path, allowed_roots=()) -> dict:
    roots = _canonical_roots(allowed_roots)
    if not roots:
        return {}
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    voices = {}
    items = raw if isinstance(raw, list) else raw.get("voices", []) if isinstance(raw, dict) else []
    for item in items:
        if not isinstance(item, dict):
            continue
        vid = str(item.get("id", "")).strip()
        ref = str(item.get("ref_path", "")).strip()
        ref_dir = str(item.get("ref_dir", "")).strip()
        resolved = _safe_ref_path(ref, ref_dir, roots)
        if not vid or resolved is None:
            continue
        try:
            tempo = float(item.get("tempo") or 1.0)
        except (TypeError, ValueError):
            tempo = 1.0
        voices[vid] = {
            "id": vid,
            "name": str(item.get("name") or vid),
            "ref_path": str(resolved),
            "ref_text": str(item.get("ref_text") or "").strip(),
            "tempo": tempo if 0.25 <= tempo <= 4.0 else 1.0,
        }
    return voices


def create_app(model_dir: Path, manifest_path: Path, tokenizer_cache: Path | None, allowed_roots=()):
    from fastapi import FastAPI, HTTPException, Response
    from pydantic import BaseModel, ConfigDict, Field
    from starlette.middleware.trustedhost import TrustedHostMiddleware

    class SpeechRequest(BaseModel):
        model_config = ConfigDict(extra="ignore", str_strip_whitespace=True)
        input: str = Field(min_length=1, max_length=1000)
        model: str = "cosyvoice3"
        voice: str = "soft"
        response_format: str = "wav"

    def init_engine():
        if tokenizer_cache and tokenizer_cache.is_dir():
            os.environ["HF_HOME"] = str(tokenizer_cache)
            os.environ["HF_HUB_CACHE"] = str(tokenizer_cache / "hub")
            os.environ["HF_HUB_OFFLINE"] = "1"
            os.environ["TRANSFORMERS_OFFLINE"] = "1"
        from mlx_audio.tts.utils import load_model

        return load_model(model_path=str(model_dir))

    def synthesize_voice(model, cache: dict, spec: dict, text: str) -> bytes:
        import numpy as np
        from mlx_audio.tts.generate import load_audio

        ref_path = Path(spec["ref_path"])
        try:
            stat = ref_path.stat()
            version = (stat.st_mtime_ns, stat.st_size)
        except OSError:
            version = None
        key = (spec["ref_path"], version, spec["ref_text"])
        if key not in cache:
            ref_audio = load_audio(spec["ref_path"], sample_rate=model.sample_rate)
            transcript = spec["ref_text"]
            ref_text = (
                f"You are a helpful assistant.<|endofprompt|>{transcript}"
                if transcript
                else None
            )
            cache.clear()
            cache[key] = (ref_audio, ref_text)
        ref_audio, ref_text = cache[key]
        signals = []
        for segment in split_long_text(text):
            (result,) = model.generate(
                text=segment,
                ref_audio=ref_audio,
                ref_text=ref_text,
                stt_model=None,
                verbose=False,
            )
            signal = np.asarray(result.audio)
            if (
                signal.ndim != 1
                or not signal.size
                or not np.isfinite(signal).all()
                or not np.any(signal)
            ):
                raise ValueError("CosyVoice3 returned empty audio")
            signals.append(signal)
        return encode_wav(np.concatenate(signals), model.sample_rate, spec["tempo"])

    @asynccontextmanager
    async def lifespan(app):
        with ThreadPoolExecutor(max_workers=1) as worker:
            loop = asyncio.get_running_loop()
            app.state.worker = worker
            app.state.model = await loop.run_in_executor(worker, init_engine)
            app.state.ref_cache = {}
            yield

    app = FastAPI(title="TauriView CosyVoice 3", lifespan=lifespan, docs_url=None, redoc_url=None)
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=["127.0.0.1", "localhost"])

    @app.get("/v1/models")
    async def list_models():
        return {
            "object": "list",
            "data": [
                {"id": "cosyvoice3", "object": "model", "created": 0, "owned_by": "local"},
                {"id": "cosyvoice3-soft", "object": "model", "created": 0, "owned_by": "local"},
            ],
        }

    @app.get("/healthz")
    async def healthz():
        return {"ok": True, "voices": sorted(load_manifest(manifest_path, allowed_roots))}

    @app.get("/v1/audio/voices")
    async def list_voices():
        voices = load_manifest(manifest_path, allowed_roots)
        return {
            "voices": [
                {"id": voice["id"], "name": voice["name"], "lang": "zh"}
                for voice in voices.values()
            ]
        }

    @app.post("/v1/audio/speech", response_class=Response)
    async def speech(request: SpeechRequest):
        voices = load_manifest(manifest_path, allowed_roots)
        spec = voices.get(request.voice)
        if not spec:
            raise HTTPException(status_code=404, detail=f"未找到音色：{request.voice}")
        try:
            loop = asyncio.get_running_loop()
            wav = await loop.run_in_executor(
                app.state.worker,
                synthesize_voice,
                app.state.model,
                app.state.ref_cache,
                spec,
                request.input,
            )
        except Exception as error:
            logging.getLogger("uvicorn.error").exception("CosyVoice3 synthesis failed")
            raise HTTPException(status_code=500, detail=f"语音合成失败：{error}") from error
        return Response(content=wav, media_type="audio/wav")

    return app


def main():
    parser = argparse.ArgumentParser(description="TauriView CosyVoice 3 multi-voice server")
    parser.add_argument("--serve", action="store_true", required=True)
    parser.add_argument("--model-dir", type=Path, required=True)
    parser.add_argument("--voices-manifest", type=Path, required=True)
    parser.add_argument(
        "--allowed-root",
        action="append",
        default=[],
        help="Directory root allowed to contain voice reference folders (repeatable).",
    )
    parser.add_argument("--tokenizer-cache", type=Path, default=None)
    parser.add_argument("--port", type=int, default=7861)
    args = parser.parse_args()

    import uvicorn

    app = create_app(args.model_dir, args.voices_manifest, args.tokenizer_cache, args.allowed_root)
    uvicorn.run(app, host="127.0.0.1", port=args.port, access_log=False)


if __name__ == "__main__":
    main()
