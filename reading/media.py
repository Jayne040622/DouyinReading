import json
import math
import os
import re
import subprocess
from pathlib import Path

from .errors import StageError

TIME = re.compile(r"(\d{2,}):(\d{2}):(\d{2})[,.](\d{3})")
FRAME_ID = re.compile(r"f-[0-9]{4}")
IMAGE = re.compile(r"i-[0-9]{4}\.(?:jpg|png|webp)")


def image_matches(raw: bytes, suffix: str) -> bool:
    if suffix == ".jpg":
        return raw.startswith(b"\xff\xd8")
    if suffix == ".png":
        return raw.startswith(b"\x89PNG\r\n\x1a\n")
    return raw.startswith(b"RIFF") and raw[8:12] == b"WEBP"


def atomic_write(path: Path, data: bytes):
    temp = path.with_name(path.name + ".tmp")
    temp.write_bytes(data)
    temp.replace(path)


def transcript(raw: str) -> list[dict]:
    def seconds(stamp: str):
        match = TIME.fullmatch(stamp)
        if not match:
            raise StageError("invalid_srt_timestamp")
        h, m, s, ms = map(int, match.groups())
        if m >= 60 or s >= 60:
            raise StageError("invalid_srt_timestamp")
        return round(h * 3600 + m * 60 + s + ms / 1000, 3)

    cues = []
    for block in re.split(r"\n[ \t]*\n", raw.lstrip("\ufeff").strip()):
        if not block:
            continue
        lines = block.splitlines()
        if len(lines) < 3 or not re.fullmatch(r"[0-9]+", lines[0]) or " --> " not in lines[1]:
            raise StageError("invalid_srt_cue")
        start, end = map(seconds, lines[1].split(" --> ", 1))
        cue_id = int(lines[0])
        if end <= start or (cues and cue_id <= cues[-1]["id"]):
            raise StageError("invalid_srt_range")
        cues.append({"id": cue_id, "start": start, "end": end, "text": "\n".join(lines[2:])})
    return cues


def local_command(args: list, *, timeout: int) -> bytes:
    env = os.environ.copy()
    env.pop("DR_OWNER_PASSWORD", None)
    try:
        result = subprocess.run(
            args, timeout=timeout, env=env, stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=False,
        )
    except subprocess.TimeoutExpired:
        raise StageError("command_timeout") from None
    except OSError:
        raise StageError("command_unavailable") from None
    if result.returncode:
        raise StageError(f"command_exit_{result.returncode}")
    return result.stdout

def probe(path: Path, limit: int) -> tuple[float, bool]:
    result = json.loads(local_command([
        "ffprobe", "-v", "error", "-show_entries", "format=duration:stream=codec_type",
        "-of", "json", path,
    ], timeout=30))
    kinds = {stream["codec_type"] for stream in result["streams"]}
    try:
        duration = float(result["format"]["duration"])
    except (KeyError, ValueError):
        raise StageError("duration_unavailable") from None
    if "video" not in kinds or not math.isfinite(duration) or duration <= 0:
        raise StageError("invalid_video")
    if duration > limit:
        raise StageError("configured_duration_limit")
    return duration, "audio" in kinds


def capture_frame(media: Path, seconds: float) -> bytes:
    image = local_command([
        "ffmpeg", "-nostdin", "-loglevel", "error", "-threads", "1", "-ss", str(seconds),
        "-i", media, "-map", "0:v:0", "-frames:v", "1", "-vf", "scale=960:960:force_original_aspect_ratio=decrease",
        "-threads", "1", "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1",
    ], timeout=60)
    if not image.startswith(b"\xff\xd8"):
        raise StageError("frame_empty")
    return image
