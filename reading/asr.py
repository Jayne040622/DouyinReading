"""One isolated CPU ASR process. Its output is published by the worker."""
import json
import sys

from .errors import StageError
from .media import local_command


def timestamp(seconds: float) -> str:
    minutes, remainder = divmod(round(seconds * 1000), 60_000)
    hours, minutes = divmod(minutes, 60)
    seconds, milliseconds = divmod(remainder, 1000)
    return f"{hours:02}:{minutes:02}:{seconds:02},{milliseconds:03}"


def transcribe(media: str, model: str) -> str:
    import numpy as np
    from faster_whisper import WhisperModel

    pcm = local_command([
        "ffmpeg", "-nostdin", "-loglevel", "error", "-threads", "1", "-i", media,
        "-map", "0:a:0", "-ac", "1", "-ar", "16000", "-f", "s16le", "pipe:1",
    ], timeout=300)
    audio = np.frombuffer(pcm, dtype="<i2").astype(np.float32)
    del pcm
    audio /= 32768
    try:
        whisper = WhisperModel(model, device="cpu", compute_type="int8", cpu_threads=1, local_files_only=True)
    except (OSError, ValueError, RuntimeError):
        raise StageError("whisper_model_unavailable") from None
    segments, _ = whisper.transcribe(audio, beam_size=1, vad_filter=True)
    return "".join(
        f"{i}\n{timestamp(segment.start)} --> {timestamp(segment.end)}\n{segment.text.strip()}\n\n"
        for i, segment in enumerate(segments, start=1)
    )


if __name__ == "__main__":
    try:
        payload = {"srt": transcribe(*sys.argv[1:])}
    except ImportError:
        payload = {"error": "asr_dependencies_missing"}
    except StageError as exc:
        payload = {"error": str(exc)}
    except (OSError, ValueError, RuntimeError):
        payload = {"error": "whisper_transcription_failed"}
    sys.stdout.buffer.write(json.dumps(payload, ensure_ascii=False).encode("utf-8"))
