"""Download one Douyin video and prepare a checksum-checked local import."""

import json
import math
import re
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit
from uuid import uuid4

from .backfill import PageEvidence, apply_backfill, file_digest
from .config import DOUYIN_ORIGIN, VIDEO_ID, Settings
from .errors import StageError
from .media import capture_frame, local_command, probe, transcript
from .store import connect

DOWNLOADER = Path(__file__).resolve().parents[1] / "scripts/download.mjs"
DOWNLOAD_MAX_SECONDS = 4 * 60 * 60
IMPORT_MAX_SECONDS = 30 * 60


def video_id(url: str) -> str:
    parsed = urlsplit(url)
    match = re.fullmatch(r"/video/(" + VIDEO_ID.pattern + r")/?", parsed.path)
    if f"{parsed.scheme}://{parsed.netloc}" != DOUYIN_ORIGIN or not match:
        raise StageError("invalid_douyin_video_url")
    return match[1]


def run_download(work_id: str, output: Path, profile: Path | None):
    args = ["node", DOWNLOADER, work_id, output]
    if profile:
        args.append(profile)
    result = json.loads(local_command(args, timeout=1950))
    if result["status"] != "downloaded":
        raise StageError(result.get("code") or "download_failed")


def checked_download(root: Path, work_id: str, profile: Path | None) -> tuple[Path, dict, dict]:
    media = root / "media"
    receipt = media / "result.json"
    if not receipt.is_file():
        if media.exists():
            media.rename(root / f"attempt-{uuid4().hex}")
        run_download(work_id, media, profile)
    result = json.loads(receipt.read_bytes())
    page = json.loads((media / "page-evidence.json").read_bytes())
    video = media / "video.mp4"
    if (result.get("status") != "downloaded" or result.get("video_id") != work_id
            or page.get("video_id") != work_id or page.get("url") != f"{DOUYIN_ORIGIN}/video/{work_id}"
            or not video.is_file() or video.stat().st_size != result.get("bytes")
            or file_digest(video) != result.get("sha256")):
        raise StageError("download_receipt_mismatch")
    return video, result, page


def transcribe(video: Path, model: str) -> str:
    payload = json.loads(local_command([sys.executable, "-m", "reading.asr", video, model], timeout=7200))
    if "error" in payload:
        raise StageError(payload["error"])
    return payload["srt"]


def prepare_manifest(directory: Path, video: Path, work_id: str, duration: float, srt: str, page: dict) -> Path:
    root = directory / "material" / work_id
    (root / "media").mkdir(parents=True)
    (root / "media/video.mp4").hardlink_to(video)
    (root / "transcript.srt").write_text(srt, encoding="utf-8")
    (root / "frames").mkdir()
    frame_count = min(8, math.ceil(duration / 12))
    frames = []
    for i in range(frame_count):
        seconds = round(duration * (i + .5) / frame_count, 3)
        frame_id = f"f-{i + 1:04d}"
        name = f"frames/{frame_id}.jpg"
        (root / name).write_bytes(capture_frame(video, seconds))
        frames.append({"id": frame_id, "seconds": seconds, "path": name})
    (root / "frames.json").write_text(json.dumps(frames), encoding="utf-8")
    if "quality" in page:
        quality = PageEvidence.model_validate({"quality": page["quality"]})
        (root / "media/page-evidence.json").write_text(quality.model_dump_json(), encoding="utf-8")
    checksums = {file.relative_to(root).as_posix(): file_digest(file)
                 for file in sorted(root.rglob("*")) if file.is_file()}
    item = {
        "id": work_id, "kind": "video", "platform": "douyin", "decision": "candidate",
        "reason": "本地核验的抖音视频", "title": page.get("title"),
        "caption": page.get("post_caption"), "author": page.get("author"),
        "material": {"duration_seconds": duration, "checksums": checksums},
    }
    manifest = directory / "manifest.json"
    manifest.write_text(json.dumps([item], ensure_ascii=False), encoding="utf-8")
    return manifest


def download_douyin(settings: Settings, url: str, *, profile: Path | None = None, model: str = "base",
                    srt_path: Path | None = None, download_only: bool = False) -> dict:
    work_id = video_id(url)
    base = {"id": work_id, "url": f"{DOUYIN_ORIGIN}/video/{work_id}"}
    if not download_only:
        with connect(settings) as db:
            if db.execute("SELECT 1 FROM removed_articles WHERE id = ?", (work_id,)).fetchone():
                raise StageError("article_removed")
            existing = db.execute("SELECT platform, stage FROM favorites WHERE id = ?", (work_id,)).fetchone()
        if existing and existing["platform"] != "douyin":
            raise StageError("backfill_work_platform_changed")
        if existing and existing["stage"] == "material_ready":
            video = settings.job(work_id) / "media/video.mp4"
            if not video.is_file():
                raise StageError("article_original_missing")
            return base | {"status": "already_imported", "path": str(video)}

    srt = srt_path.read_text(encoding="utf-8") if srt_path and not download_only else None
    if srt is not None:
        transcript(srt)
    if profile:
        profile = profile.expanduser().resolve()
        if not profile.is_dir():
            raise StageError("browser_profile_missing")
    root = settings.data_dir / "downloads/douyin" / work_id
    root.mkdir(parents=True, exist_ok=True)
    video, receipt, page = checked_download(root, work_id, profile)
    duration, has_audio = probe(video, DOWNLOAD_MAX_SECONDS)
    if download_only:
        return base | {"status": "downloaded", "path": str(video), "sha256": receipt["sha256"], "duration_seconds": duration}
    if duration > IMPORT_MAX_SECONDS:
        raise StageError("configured_duration_limit")
    if srt is None:
        srt = transcribe(video, model) if has_audio else ""
    with TemporaryDirectory(dir=root) as staging:
        manifest = prepare_manifest(Path(staging), video, work_id, duration, srt, page)
        result = apply_backfill(settings, manifest)
    if result["failures"]:
        raise StageError(result["failures"][0]["error"])
    if not result["counts"]["reused"]:
        raise StageError("article_removed")
    return base | {"status": "needs_review", "path": str(settings.job(work_id) / "media/video.mp4"),
                   "sha256": receipt["sha256"], "duration_seconds": duration}
