import hashlib
import io
import json
import math
import re
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import Annotated, Literal
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

from pydantic import BaseModel, ConfigDict, Field, StrictInt, StringConstraints

from .errors import StageError
from .config import DOUYIN_ORIGIN, Settings
from .media import FRAME_ID, IMAGE, transcript
from .store import connect, now

Text = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1)]
Slug = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9_-]{1,80}$")]
Digest = Annotated[str, StringConstraints(pattern=r"^[0-9a-f]{64}$")]


class References(BaseModel):
    model_config = ConfigDict(extra="forbid")
    segment_ids: list[StrictInt] = []
    frame_ids: list[str] = []


class Section(BaseModel):
    title: Text
    text: Text
    start_seconds: Annotated[float, Field(ge=0, strict=True, allow_inf_nan=False)] | None = None


class Claim(BaseModel):
    text: Text
    evidence: References


class Card(BaseModel):
    id: Slug
    title: Text
    kind: Literal["method", "workflow", "interaction_pattern", "claim", "resource"]
    when_to_use: Text
    retrieval_terms: str = ""
    steps: list[Text]
    rationale: Text
    limits: list[Text]
    evidence: References


class Draft(BaseModel):
    model_config = ConfigDict(extra="forbid")
    title: Text
    summary: Text
    sections: list[Section] = Field(min_length=1)
    body_markdown: Text


class Review(Draft):
    model_config = ConfigDict(extra="forbid")
    coverage: Literal["full_source_reviewed"]
    source_hash: Digest
    media_sha256: Digest
    transcript_review: Literal["reviewed", "no_speech"]
    visual_review: Literal["full_video_reviewed"]
    claims: list[Claim]
    cards: list[Card] = []


def asset(job: Path, name: str) -> Path | None:
    if name == "video.mp4":
        target = job / "media/video.mp4"
    elif name == "transcript.srt":
        target = job / name
    elif FRAME_ID.fullmatch(name.removesuffix(".jpg")) and name.endswith(".jpg"):
        target = job / "frames" / name
    elif IMAGE.fullmatch(name):
        target = job / "images" / name
    else:
        return None
    if target.is_file() and target.resolve().is_relative_to(job.resolve()):
        return target
    return None


def material(job: Path) -> tuple[list[dict], list[dict]]:
    srt = asset(job, "transcript.srt")
    segments = transcript(srt.read_text(encoding="utf-8")) if srt else []
    manifest = job / "frames.json"
    frames = json.loads(manifest.read_bytes()) if manifest.is_file() else []
    return segments, frames


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def artifact_hashes(job: Path, frames: list[dict]) -> dict[str, str]:
    files = [("transcript.srt", job / "transcript.srt")]
    files += [(frame["path"], job / frame["path"]) for frame in frames]
    if (job / "original.txt").is_file():
        files.append(("original.txt", job / "original.txt"))
        files.extend((f"images/{p.name}", p) for p in sorted((job / "images").glob("i-*.*")) if IMAGE.fullmatch(p.name))
    return {name: sha256(path.read_bytes()) for name, path in files}


def source_digest(video_id: str, hashes: dict[str, str], manifest_digest: str) -> str:
    return sha256(json.dumps([video_id, hashes, manifest_digest], sort_keys=True).encode())


def media_version(path: Path) -> list[int]:
    stat = path.stat()
    return [stat.st_ino, stat.st_size, stat.st_mtime_ns]


def review_media(job: Path, row, segments: list[dict], frames: list[dict]) -> Path:
    video = asset(job, "video.mp4")
    if not video or not asset(job, "transcript.srt") or not frames:
        raise StageError("review_material_missing")
    duration = row["duration"]
    if any(segment["end"] > duration + 0.25 for segment in segments):
        raise StageError("review_segment_outside_video")
    if not isinstance(frames, list):
        raise StageError("review_invalid_frame_manifest")
    seen = set()
    for frame in frames:
        if not isinstance(frame, dict):
            raise StageError("review_invalid_frame_manifest")
        key, seconds = frame.get("id"), frame.get("seconds")
        if (not isinstance(key, str) or not FRAME_ID.fullmatch(key) or key in seen
                or frame.get("path") != f"frames/{key}.jpg"
                or type(seconds) not in (int, float) or not math.isfinite(seconds) or not 0 <= seconds < duration
                or not asset(job, f"{key}.jpg")):
            raise StageError("review_invalid_frame_manifest")
        seen.add(key)
    return video


def save_review(settings: Settings, video_id: str, document: bytes):
    review = Review.model_validate_json(document)
    if not usable_title(review.title, video_id):
        raise StageError("review_needs_descriptive_title")
    with connect(settings) as db:
        row = db.execute("SELECT stage, duration FROM reading_favorites WHERE id = ?", (video_id,)).fetchone()
        if not row or row["stage"] != "material_ready":
            raise StageError("review_needs_completed_material")
        job = settings.job(video_id)
        segments, frames = material(job)
        video = review_media(job, row, segments, frames)
        hashes = artifact_hashes(job, frames)
        manifest_digest = sha256((job / "frames.json").read_bytes())
        if review.source_hash != source_digest(video_id, hashes, manifest_digest):
            raise StageError("review_evidence_changed")
        version = media_version(video)
        with video.open("rb") as stream:
            if review.media_sha256 != hashlib.file_digest(stream, "sha256").hexdigest():
                raise StageError("review_media_changed")
        if (review.transcript_review == "reviewed") != bool(segments):
            raise StageError("review_transcript_coverage_mismatch")
        segment_ids = {segment["id"] for segment in segments}
        frame_ids = {frame["id"] for frame in frames}
        evidence_times = {segment["start"] for segment in segments} | {frame["seconds"] for frame in frames}
        if not review.sections or not review.claims:
            raise StageError("review_needs_sections_and_claims")
        if any(
            section.start_seconds is not None and (
                section.start_seconds not in evidence_times or section.start_seconds >= row["duration"]
            )
            for section in review.sections
        ):
            raise StageError("review_section_start_needs_evidence_time")
        if len({card.id for card in review.cards}) != len(review.cards):
            raise StageError("duplicate_card_id")
        for card in review.cards:
            if not card.steps or not card.limits:
                raise StageError("card_needs_steps_and_limits")
        for entry in [*review.claims, *review.cards]:
            refs = entry.evidence
            if (not (refs.segment_ids or refs.frame_ids)
                    or not set(refs.segment_ids) <= segment_ids or not set(refs.frame_ids) <= frame_ids):
                raise StageError("review_invalid_evidence_reference")
        if (not any(claim.evidence.frame_ids for claim in review.claims)
                or (segments and not any(claim.evidence.segment_ids for claim in review.claims))):
            raise StageError("review_needs_audio_and_visual_evidence")
        saved = review.model_dump(exclude_none=True)
        saved["reviewed_at"] = now()
        saved["artifact_hashes"] = hashes
        saved["frames_manifest_sha256"] = manifest_digest
        saved["media_version"] = version
        updated = db.execute(
            "UPDATE favorites SET article = ? WHERE id = (SELECT id FROM active_favorites WHERE id = ?)",
            (json.dumps(saved, ensure_ascii=False), video_id),
        )
        if not updated.rowcount:
            raise StageError("review_needs_completed_material")


def source(row) -> dict:
    kind = (row["kind"] if "kind" in row.keys() else None) or "video"
    platform = row["platform"]
    url = f'{DOUYIN_ORIGIN}/{kind}/{row["id"]}' if platform == "douyin" else None
    return {
        "id": row["id"], "platform": platform, "url": url,
        "author": row["author"], "description": row["description"], "title": row["title"], "kind": kind,
    }


def usable_title(value: str | None, video_id: str) -> bool:
    return bool(value and not re.fullmatch(rf"(?:抖音(?:作品|视频)?|作品|视频)?[\s:：#-]*{video_id}", value.strip()))


def current_draft(row) -> dict:
    return json.loads(row["draft"]) if "draft" in row.keys() and row["draft"] else {}


def article_title(row, editorial) -> str:
    title = editorial.get("title") or row["title"]
    return title if usable_title(title, row["id"]) else "未命名素材"


def active_review(settings: Settings, row):
    if not row["article"] or row["stage"] != "material_ready":
        return None
    review = json.loads(row["article"])
    job = settings.job(row["id"])
    video = asset(job, "video.mp4")
    frames_manifest = job / "frames.json"
    if (not usable_title(review.get("title"), row["id"]) or not review.get("source_hash")
            or not video or media_version(video) != review.get("media_version")
            or not frames_manifest.is_file()
            or sha256(frames_manifest.read_bytes()) != review.get("frames_manifest_sha256")):
        return None
    for name, expected in review["artifact_hashes"].items():
        path = job / name
        if not path.is_file() or sha256(path.read_bytes()) != expected:
            return None
    return review


def article_summary(row, review) -> dict:
    editorial = review or current_draft(row)
    return {
        "id": row["id"],
        "title": article_title(row, editorial),
        "summary": editorial.get("summary"),
        "status": "reviewed" if review else "needs_review",
        "stage": row["stage"], "read": row["read_at"] is not None, "read_at": row["read_at"],
        "source": source(row), "duration_seconds": row["duration"],
    }


def article_detail(settings: Settings, row) -> dict:
    job = settings.job(row["id"])
    segments, frames = material(job)
    review = active_review(settings, row)
    editorial = review or current_draft(row)
    base = f'/api/articles/{row["id"]}/assets'
    original = job / "original.txt"
    images = [p for p in sorted((job / "images").glob("i-*.*")) if IMAGE.fullmatch(p.name)] if original.is_file() else []
    evidence_frames = [
        {"id": item["id"], "seconds": item["seconds"], "url": f'{base}/{Path(item["path"]).name}'}
        for item in frames
    ]
    evidence_frames.extend({"id": p.stem, "seconds": None, "url": f"{base}/{p.name}"} for p in images)
    return article_summary(row, review) | {
        "sections": editorial.get("sections", []),
        "claims": review["claims"] if review else [],
        "body_markdown": editorial.get("body_markdown"),
        "reviewed_at": review["reviewed_at"] if review else None,
        "transcript_text": original.read_text(encoding="utf-8") if original.is_file() else "\n".join(segment["text"] for segment in segments),
        "evidence": {
            "segments": segments,
            "frames": evidence_frames,
        },
        "assets": {
            "video": f"{base}/video.mp4" if asset(job, "video.mp4") else None,
            "srt": f"{base}/transcript.srt" if not original.is_file() and asset(job, "transcript.srt") else None,
            "images": [f"{base}/{path.name}" for path in images],
        },
        "error": {"stage": row["error_stage"], "code": row["error"]} if row["error"] else None,
    }


def export_article(settings: Settings, row, *, review_packet: bool = False) -> bytes:
    video_id = row["id"]
    job = settings.job(video_id)
    segments, frames = material(job)
    video = review_media(job, row, segments, frames) if review_packet else None
    hashes = artifact_hashes(job, frames)
    source_hash = source_digest(video_id, hashes, sha256((job / "frames.json").read_bytes()))
    review = active_review(settings, row)
    draft = current_draft(row)
    editorial = review or draft
    status = "reviewed" if review else "needs_review"
    title = article_title(row, editorial)
    source_info = source(row)
    source_url = source_info["url"]
    scope = "project:douyin-reading"
    page_evidence = job / "media/page-evidence.json"
    quality = json.loads(page_evidence.read_bytes()).get("quality") if page_evidence.is_file() else None
    s_map = {s["id"]: s for s in segments}
    frames = [f | {"sha256": hashes[f["path"]]} for f in frames]
    f_map = {f["id"]: f for f in frames}
    cards = []
    for card in review["cards"] if review else []:
        refs = card["evidence"]
        chosen_frames = [f_map[frame_id] for frame_id in refs["frame_ids"]]
        paths = ["transcript.srt"] if refs["segment_ids"] else []
        paths += [f["path"] for f in chosen_frames]
        cards.append(card | {
            "id": f'douyin-{video_id}:{card["id"]}', "scope": scope, "status": "needs_review",
            "source": source_info, "source_hash": source_hash, "primary_note": "note.md",
            "generation_method": "owner_reviewed_source_grounded",
            "reviewed_at": review["reviewed_at"],
            "evidence": refs | {
                "segments": [s_map[segment_id] for segment_id in refs["segment_ids"]],
                "frames": chosen_frames,
                "artifacts": [{"path": path, "sha256": hashes[path]} for path in paths],
            },
        })
    lines = [
        "---", f"id: douyin-{video_id}", "kind: source", f"scope: {scope}",
        f'source_id: "{video_id}"',
        f'note_kind: {"reading_review" if review else "original_post" if "original.txt" in hashes else "timestamped_transcript"}',
        f"status: {status}", f'source_url: {source_url or "null"}', f"source_hash: {source_hash}", "---",
        "", f"# {title}", "",
        *([f"[抖音原作]({source_url})", ""] if source_url else []),
        *(["[字幕文件](transcript.srt)", ""] if segments else []),
    ]
    if quality and quality["status"] == "verified_low_resolution":
        lines += [f'本次页面提供的合并 MP4 规格均低于 720p，已保留 {quality["width"]} × {quality["height"]} 原片。', ""]
    if review:
        lines += ["## 摘要", "", review["summary"], "", "## 章节", ""]
        for section in review["sections"]:
            start = section.get("start_seconds")
            timing = f"{start:.3f}s · " if start is not None else ""
            lines += [f'### {timing}{section["title"]}', "", section["text"], ""]
        lines += ["## 论点与证据", ""]
        for claim in review["claims"]:
            refs = claim["evidence"]
            cues = "、".join(f'字幕 {i} · {s_map[i]["start"]:.3f}s' for i in refs["segment_ids"])
            figures = " ".join(f'[{f_map[i]["seconds"]:.3f}s]({f_map[i]["path"]})' for i in refs["frame_ids"])
            lines += [f'- {claim["text"]}', f'  - 回查 {cues} {figures}'.rstrip()]
        lines += ["", "## 全文", "", review["body_markdown"], ""]
    elif draft:
        lines += ["## 待复核摘要", "", draft["summary"], "", "## 待复核正文", "", draft["body_markdown"], ""]
    if "original.txt" in hashes:
        lines += ["## 原图文", "", (job / "original.txt").read_text(encoding="utf-8"), ""]
        lines += [f"![原图 {i}]({name})" for i, name in enumerate(
            (name for name in hashes if name.startswith("images/")), 1,
        )]
    lines += [
        "## 字幕原文" if review else "## 转录待复核", "",
        *[f'[{s["id"]} · {s["start"]:.3f}–{s["end"]:.3f}s] {s["text"]}\n' for s in segments],
        "## 候选帧", "",
        *[f'- [{f["id"]} · {f["seconds"]:.3f}s]({f["path"]})' for f in frames],
    ]
    stream = io.BytesIO()

    def write(name: str, data: bytes | str):
        # Fixed ZIP metadata makes unchanged archives safe to revalidate via ETag.
        archive.writestr(ZipInfo(name), data, compress_type=ZIP_DEFLATED)

    with ZipFile(stream, "w", ZIP_DEFLATED) as archive:
        write("note.md", "\n".join(lines))
        write("transcript.srt", (job / "transcript.srt").read_bytes())
        for frame in frames:
            write(frame["path"], (job / frame["path"]).read_bytes())
        if "original.txt" in hashes:
            write("original.txt", (job / "original.txt").read_bytes())
            for name in hashes:
                if name.startswith("images/"):
                    write(name, (job / name).read_bytes())
        for name, value in {
            "segments.json": segments, "frames.json": frames,
            "evidence.json": {
                "schema_version": 1, "source": source_info, "source_hash": source_hash, "status": status,
                "duration_seconds": row["duration"], "checksums": hashes,
                "claims": review["claims"] if review else [],
                **({key: editorial[key] for key in ("summary", "sections", "body_markdown")} if editorial else {}),
                **({"reviewed_at": review["reviewed_at"]} if review else {}),
                **({"media_quality": quality} if quality else {}),
            },
            "cards.json": {"schema_version": 1, "cards": cards},
        }.items():
            write(name, json.dumps(value, ensure_ascii=False, indent=2))
        if video:
            with video.open("rb") as media:
                media_sha256 = hashlib.file_digest(media, "sha256").hexdigest()
            write("review-draft.json", json.dumps({
                "coverage": "needs_review", "source_hash": source_hash, "media_sha256": media_sha256,
                "transcript_review": "pending", "visual_review": "pending",
                "title": title, "summary": "", "sections": [], "claims": [], "body_markdown": "", "cards": [],
            }, ensure_ascii=False, indent=2))
    return stream.getvalue()


def prepare_review(settings: Settings, video_id: str, output: Path):
    with connect(settings) as db:
        row = db.execute("SELECT * FROM reading_favorites WHERE id = ?", (video_id,)).fetchone()
    if not row or row["stage"] != "material_ready":
        raise StageError("review_needs_completed_material")
    packet = export_article(settings, row, review_packet=True)
    try:
        with NamedTemporaryFile(dir=output.parent) as stream:
            stream.write(packet)
            stream.flush()
            output.hardlink_to(stream.name)
    except FileExistsError:
        raise StageError("review_packet_already_exists") from None
