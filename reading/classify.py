"""Assign topics to previously unclassified, readable articles by article ID."""

import json
import sqlite3
from typing import Annotated

from pydantic import BaseModel, ConfigDict, Field, StrictStr, StringConstraints, TypeAdapter, ValidationError, field_validator

from .articles import active_review, asset, current_draft, sha256, usable_title
from .errors import StageError
from .config import Settings, VIDEO_ID
from .media import transcript
from .store import connect
from .topics import Category, suggest

READABLE = "stage IN ('transcribed', 'material_ready')"
Tag = Annotated[StrictStr, StringConstraints(strip_whitespace=True, min_length=1, max_length=32)]


class Assignment(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: Annotated[StrictStr, Field(pattern=f"^{VIDEO_ID.pattern}$")]
    category: Category
    tags: list[Tag] = Field(min_length=1, max_length=12)

    @field_validator("tags")
    @classmethod
    def validate_tags(cls, tags: list[str]) -> list[str]:
        if any(not tag.isprintable() for tag in tags):
            raise ValueError("invalid_tag")
        if len({tag.casefold() for tag in tags}) != len(tags):
            raise ValueError("duplicate_tag")
        return tags


ASSIGNMENTS = TypeAdapter(list[Assignment])


def add_assignment(db: sqlite3.Connection, video_id: str, category: Category, tags: list[str]) -> int:
    # Recheck library eligibility and write only if the ID has no row. A manually
    # cleared row has the same priority as a populated row.
    return db.execute(
        f"""
        INSERT INTO article_classifications (id, category, tags)
        SELECT id, ?, ? FROM reading_favorites WHERE id = ? AND {READABLE}
        ON CONFLICT(id) DO NOTHING
        """, (category, json.dumps(tags, ensure_ascii=False), video_id),
    ).rowcount


def import_assignments(settings: Settings, document: bytes, *, apply_digest: str | None = None) -> dict:
    """Validate the whole manifest before any writes. Preview is read-only."""
    try:
        items = ASSIGNMENTS.validate_json(document)
    except ValidationError:
        raise StageError("invalid_classification_manifest") from None
    if len({item.id for item in items}) != len(items):
        raise StageError("classification_duplicate_id")
    fingerprint = sha256(document)
    apply = apply_digest is not None
    if apply and apply_digest != fingerprint:
        raise StageError("classification_manifest_changed")

    results: dict[str, list[str]] = {"ready": [], "inserted": [], "preserved": [], "unavailable": []}
    with connect(settings, read_only=not apply) as db:
        db.execute("BEGIN IMMEDIATE" if apply else "BEGIN")
        for item in items:
            row = db.execute(
                f"""
                SELECT c.id IS NOT NULL AS assigned FROM reading_favorites f
                LEFT JOIN article_classifications c ON c.id = f.id
                WHERE f.id = ? AND {READABLE}
                """, (item.id,),
            ).fetchone()
            if row is None:
                results["unavailable"].append(item.id)
            elif row["assigned"]:
                results["preserved"].append(item.id)
            elif apply:
                add_assignment(db, item.id, item.category, item.tags)
                results["inserted"].append(item.id)
            else:
                results["ready"].append(item.id)
    return {
        "mode": "apply" if apply else "preview", "sha256": fingerprint,
        "counts": {status: len(ids) for status, ids in results.items()}, "ids": results,
    }


def classify_article(settings: Settings, row: sqlite3.Row) -> tuple[Category, list[str]] | None:
    editorial = active_review(settings, row) or current_draft(row)
    title = editorial.get("title", "")
    source_title = row["title"] if usable_title(row["title"], row["id"]) else ""
    fields = (
        title if usable_title(title, row["id"]) else "", editorial.get("summary", ""),
        "\n".join(f'{part["title"]}\n{part["text"]}' for part in editorial.get("sections", [])),
    )
    caption = row["description"] or ""
    proposal = suggest(*fields, source_title=source_title, caption=caption)
    if proposal and len(proposal[1]) >= 2:
        return proposal

    job = settings.job(row["id"])
    if row["kind"] in {"note", "article"}:
        original = job / "original.txt"
        if not original.is_file() or not original.resolve().is_relative_to(job.resolve()):
            return proposal
        with original.open(encoding="utf-8") as stream:
            excerpt = stream.read(3000)
    else:
        srt = asset(job, "transcript.srt")
        if not srt:
            return proposal
        segments = transcript(srt.read_text(encoding="utf-8"))
        # Sample opening, middle, and closing rather than letting a long transcript
        # or one long list of mentioned tools decide the topic.
        starts = {0, max(0, len(segments) // 2 - 3), max(0, len(segments) - 6)}
        indexes = sorted({i for start in starts for i in range(start, min(start + 6, len(segments)))})
        excerpt = "\n".join(segments[i]["text"][:160] for i in indexes)
    return suggest(*fields, source_title=source_title, caption=caption, excerpt=excerpt)


def classify_unassigned(settings: Settings, *, video_id: str | None = None) -> dict:
    """Retry the readable backlog, leaving articles without enough evidence unassigned."""
    result = {"checked": 0, "inserted": 0, "insufficient_evidence": 0, "skipped": 0, "failures": []}
    try:
        with connect(settings) as db:
            rows = db.execute(
                f"""
                SELECT f.* FROM reading_favorites f LEFT JOIN article_classifications c ON c.id = f.id
                WHERE {READABLE} AND c.id IS NULL AND (? IS NULL OR f.id = ?)
                """, (video_id, video_id),
            ).fetchall()
        result["checked"] = len(rows)
        proposals = []
        for row in rows:
            try:
                proposal = classify_article(settings, row)
            except Exception as exc:
                # Classification is an independent step. Keep the media and review
                # results and revisit this row on the next run.
                code = str(exc) if isinstance(exc, StageError) else type(exc).__name__
                result["failures"].append({"id": row["id"], "error": code})
                continue
            if proposal is None:
                result["insufficient_evidence"] += 1
            else:
                proposals.append((row["id"], *proposal))
        if proposals:
            with connect(settings) as db:
                inserted = sum(add_assignment(db, *proposal) for proposal in proposals)
            result["inserted"] = inserted
            result["skipped"] = len(proposals) - inserted
    except sqlite3.Error as exc:
        result["failures"].append({"error": type(exc).__name__})
    return result
