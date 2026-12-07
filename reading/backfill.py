"""Import local media, captions and reading notes from a manifest."""

import hashlib
import json
import math
import re
import shutil
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, TypeAdapter

from .articles import Digest, Draft, Text, material, usable_title
from .errors import StageError
from .config import Settings, VIDEO_ID
from .media import IMAGE, atomic_write, image_matches, probe, transcript
from .store import connect

FILE = re.compile(r"transcript\.srt|original\.txt|frames\.json|media/(?:video\.mp4|page-evidence\.json)|frames/f-[0-9]{4}\.jpg|images/" + IMAGE.pattern)


class Materials(BaseModel):
    model_config = ConfigDict(extra="forbid")
    duration_seconds: float | None = Field(default=None, gt=0, allow_inf_nan=False)
    checksums: dict[str, Digest] = Field(min_length=1, max_length=56)


class LowResolution(BaseModel):
    status: Literal["verified_low_resolution"]
    reason: Literal["all_declared_merged_specs_below_720"]
    width: int = Field(gt=0, le=8192, strict=True)
    height: int = Field(gt=0, le=8192, strict=True)


class PageEvidence(BaseModel):
    model_config = ConfigDict(extra="forbid")
    quality: LowResolution


class Work(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str = Field(pattern=f"^{VIDEO_ID.pattern}$")
    kind: Literal["video", "note", "article"]
    platform: Literal["local", "douyin"] = "local"
    decision: Literal["candidate", "excluded", "needs_review"]
    reason: Text
    title: str | None = None
    caption: str | None = None
    author: str | None = None
    material: Materials | None = None
    draft: Draft | None = None


def file_digest(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def stage_material(settings: Settings, item: Work, root: Path):
    evidence = item.material
    paths = {name: root / name for name in evidence.checksums}
    if any(not FILE.fullmatch(name) or not path.resolve().is_relative_to(root.resolve())
           or not path.is_file() or file_digest(path) != evidence.checksums[name] for name, path in paths.items()):
        raise StageError("backfill_material_hash_mismatch")
    duration = evidence.duration_seconds
    if item.kind == "video":
        if duration is None or not {"transcript.srt", "frames.json"} <= paths.keys():
            raise StageError("backfill_video_material_missing")
        if any(name == "original.txt" or name.startswith("images/") for name in paths):
            raise StageError("backfill_unexpected_original_post")
        segments, frames = material(root)
        has_video_evidence = bool(frames) and "media/video.mp4" in paths
        if ((not segments and not has_video_evidence)
                or any(cue["end"] > duration + .25 for cue in segments)):
            raise StageError("backfill_transcript_or_frames_invalid")
        names = set()
        for frame in frames:
            name, timestamp = frame["path"], frame["seconds"]
            if (name != f'frames/{frame["id"]}.jpg' or not name.startswith("frames/f-")
                    or name not in paths or name in names or type(timestamp) not in (int, float)
                    or not 0 <= timestamp < duration):
                raise StageError("backfill_transcript_or_frames_invalid")
            names.add(name)
        if names != {name for name in paths if name.startswith("frames/")}:
            raise StageError("backfill_transcript_or_frames_invalid")
        if "media/page-evidence.json" in paths:
            if item.platform != "douyin" or "media/video.mp4" not in paths:
                raise StageError("backfill_unexpected_page_evidence")
            PageEvidence.model_validate_json(paths["media/page-evidence.json"].read_bytes())
        if "media/video.mp4" in paths:
            media_duration, _ = probe(paths["media/video.mp4"], math.ceil(duration + .25))
            if not math.isclose(media_duration, duration, abs_tol=.25):
                raise StageError("backfill_video_duration_mismatch")
    else:
        names = {name for name in paths if name.startswith("images/")}
        if (duration is not None or set(paths) != names | {"original.txt"}
                or not (paths["original.txt"].read_text(encoding="utf-8").strip() or names)):
            raise StageError("backfill_original_post_invalid")
    for name in paths:
        if name.startswith(("images/", "frames/")):
            with paths[name].open("rb") as stream:
                if not image_matches(stream.read(12), paths[name].suffix):
                    raise StageError("backfill_image_invalid")
    job = settings.job(item.id)
    for name, source in paths.items():
        target = job / name
        if target.exists():
            if not target.is_file() or file_digest(target) != evidence.checksums[name]:
                raise StageError("backfill_existing_material_differs")
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        with NamedTemporaryFile(dir=target.parent) as staged:
            with source.open("rb") as stream:
                shutil.copyfileobj(stream, staged)
            staged.flush()
            target.hardlink_to(staged.name)
    if item.kind != "video":
        for name, raw in (("transcript.srt", b""), ("frames.json", b"[]")):
            if not (job / name).exists():
                atomic_write(job / name, raw)


def apply_backfill(settings: Settings, manifest: Path) -> dict:
    items = TypeAdapter(list[Work]).validate_json(manifest.read_bytes())
    if len({item.id for item in items}) != len(items):
        raise StageError("backfill_duplicate_id")
    counts = {"candidate": 0, "excluded": 0, "needs_review": 0, "removed": 0, "reused": 0, "drafts": 0}
    failures = []
    for item in items:
        with connect(settings) as db:
            db.execute("INSERT INTO favorites (id, generation, title, description, author, has_detail, platform) "
                       "SELECT ?, 0, ?, ?, ?, 1, ? WHERE NOT EXISTS (SELECT 1 FROM removed_articles WHERE id = ?) "
                       "ON CONFLICT(id) DO NOTHING", (item.id, item.title, item.caption, item.author, item.platform, item.id))
            row = db.execute(
                """SELECT f.stage, f.platform, b.material_hash, b.kind FROM active_favorites f
                LEFT JOIN backfill_items b ON b.id = f.id WHERE f.id = ?""", (item.id,),
            ).fetchone()
            if not row:
                counts["removed"] += 1
                continue
            if row["platform"] != item.platform or (row["kind"] and row["kind"] != item.kind):
                field = "platform" if row["platform"] != item.platform else "kind"
                failures.append({"id": item.id, "stage": "reuse", "error": f"backfill_work_{field}_changed"})
                continue
            db.execute(
                """
                INSERT INTO backfill_items (id, kind, decision, reason)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET decision = excluded.decision, reason = excluded.reason, error = NULL
                """, (item.id, item.kind, item.decision, item.reason),
            )
            db.execute(
                "UPDATE favorites SET title = coalesce(title, ?), description = coalesce(description, ?), "
                "author = coalesce(author, ?) WHERE id = ?",
                (item.title, item.caption, item.author, item.id),
            )
        counts[item.decision] += 1
        if item.decision != "candidate":
            continue
        try:
            ready = row["stage"] == "material_ready"
            material_hash = row["material_hash"]
            if item.material:
                requested_hash = hashlib.sha256(json.dumps(item.material.model_dump(), sort_keys=True).encode()).hexdigest()
                if material_hash and requested_hash != material_hash:
                    raise StageError("backfill_existing_material_differs")
                if not ready:
                    stage_material(settings, item, manifest.parent / "material" / item.id)
                    material_hash, ready = requested_hash, True
            draft = None
            if item.draft and ready:
                if not usable_title(item.draft.title, item.id):
                    raise StageError("backfill_descriptive_title_required")
                segments, frames = material(settings.job(item.id))
                times = {cue["start"] for cue in segments} | {frame["seconds"] for frame in frames}
                if any(section.start_seconds is not None and section.start_seconds not in times for section in item.draft.sections):
                    raise StageError("backfill_draft_timestamp_missing")
                draft = item.draft.model_dump_json(exclude_none=True)
            with connect(settings) as db:
                updated = db.execute(
                    """
                    UPDATE backfill_items SET draft = coalesce(?, draft), material_hash = ?
                    WHERE id = (SELECT id FROM active_favorites WHERE id = ?)
                    """, (draft, material_hash, item.id),
                ).rowcount
                if updated and ready and row["stage"] != "material_ready":
                    db.execute(
                        "UPDATE favorites SET stage = 'material_ready', duration = ?, error_stage = NULL, error = NULL WHERE id = ?",
                        (item.material.duration_seconds, item.id),
                    )
        except (StageError, OSError, UnicodeError, ValueError, TypeError, KeyError) as exc:
            code = str(exc) if isinstance(exc, StageError) else type(exc).__name__
            failures.append({"id": item.id, "stage": "reuse", "error": code})
            with connect(settings) as db:
                db.execute("UPDATE backfill_items SET error = ? WHERE id = ?", (code, item.id))
            continue
        if updated:
            counts["reused"] += int(material_hash is not None)
            counts["drafts"] += int(draft is not None)
    return {"counts": counts, "failures": failures}
