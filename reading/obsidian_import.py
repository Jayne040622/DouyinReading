"""Import authenticated reading exports into a local Obsidian vault."""

import argparse
import fcntl
import getpass
import json
import math
import os
import re
import stat
import sys
from collections import defaultdict
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from tempfile import SpooledTemporaryFile, TemporaryDirectory
from urllib.parse import urlsplit
from zipfile import ZIP_DEFLATED, ZIP_STORED, BadZipFile, ZipFile
from zlib import error as DeflateError

import requests

from .articles import sha256
from .errors import StageError
from .config import DOUYIN_ORIGIN, VIDEO_ID
from .media import IMAGE as POST_IMAGE, image_matches, transcript

RECEIPT = "reading-import.json"
VAULT_PATH = Path("DouyinReading")
REQUIRED = {"note.md", "transcript.srt", "segments.json", "frames.json", "evidence.json", "cards.json"}
FRAME = re.compile(r"frames/f-[0-9]{4}\.jpg")
IMAGE = re.compile("images/" + POST_IMAGE.pattern)
DIGEST = re.compile(r"[0-9a-f]{64}")
ETAG = re.compile(r'"[0-9a-f]{64}"')
LIMIT = 64 * 1024 * 1024
ID_FIELD = re.compile(r'''^(?:source_id|id):\s*["']?(?:douyin-)?([0-9]{10,25})["']?\s*$''', re.M)
PACKAGE_ERRORS = (StageError, BadZipFile, DeflateError, AttributeError, KeyError, TypeError, ValueError, OSError)


def require(ok, code):
    if not ok:
        raise StageError(code)


def digest(value) -> str:
    return sha256(json.dumps(value, ensure_ascii=False, sort_keys=True).encode())


@dataclass
class Package:
    video_id: str
    status: str
    source_hash: str
    evidence_hash: str
    revision: str
    files: dict[str, bytes]


def load_package(stream, *, video_id=None, status=None) -> Package:
    with ZipFile(stream) as archive:
        members = archive.infolist()
        names = {member.filename for member in members}
        require(len(names) == len(members) <= 64 and REQUIRED <= names, "invalid_archive_members")
        require(sum(member.file_size for member in members) <= LIMIT, "archive_size_limit")
        for member in members:
            name = member.filename
            require(
                name == member.orig_filename
                and (name in REQUIRED | {"review-draft.json", "original.txt"} or FRAME.fullmatch(name) or IMAGE.fullmatch(name))
                and stat.S_IFMT(member.external_attr >> 16) in {0, stat.S_IFREG}
                and member.compress_type in {ZIP_STORED, ZIP_DEFLATED}
                and not member.flag_bits & 1,
                "unsafe_archive_member",
            )
        files = {name: archive.read(name) for name in names}
    evidence = json.loads(files["evidence.json"])
    frames = json.loads(files["frames.json"])
    segments = json.loads(files["segments.json"])
    cards = json.loads(files["cards.json"])["cards"]
    source = evidence["source"]
    actual_id = source["id"]
    kind = source.get("kind", "video")
    source_url = source["url"]
    local_source = source["platform"] == "local" and source_url is None
    douyin_source = source["platform"] == "douyin" and source_url == f"{DOUYIN_ORIGIN}/{kind}/{actual_id}"
    actual_status = evidence["status"]
    require(isinstance(actual_id, str) and VIDEO_ID.fullmatch(actual_id)
            and kind in {"video", "note", "article"} and (local_source or douyin_source)
            and (video_id is None or video_id == actual_id), "archive_source_mismatch")
    require(actual_status in {"needs_review", "reviewed"} and (status is None or status == actual_status), "archive_status_mismatch")
    source_hash = evidence["source_hash"]
    require(isinstance(source_hash, str) and DIGEST.fullmatch(source_hash), "archive_source_hash_invalid")
    note = files["note.md"].decode("utf-8")
    front, delim, body = note[4:].partition("\n---\n")
    require(note.startswith("---\n") and delim and set(ID_FIELD.findall(front)) == {actual_id}
            and ("source_url: null" if local_source else f"source_url: {source_url}") in front.splitlines()
            and f"source_hash: {source_hash}" in front.splitlines()
            and f"status: {actual_status}" in front.splitlines(), "archive_note_source_mismatch")
    if "review-draft.json" in files:
        require(json.loads(files["review-draft.json"])["source_hash"] == source_hash, "archive_draft_source_mismatch")
    require(isinstance(frames, list) and isinstance(segments, list) and isinstance(cards, list), "archive_invalid_json")
    require(segments == transcript(files["transcript.srt"].decode("utf-8").replace("\r\n", "\n")), "archive_transcript_mismatch")
    duration = evidence["duration_seconds"]
    images = {name for name in names if IMAGE.fullmatch(name)}
    if kind == "video":
        require(type(duration) in {int, float} and math.isfinite(duration) and duration > 0, "archive_invalid_duration")
        require(all(cue["end"] <= duration + 0.25 for cue in segments), "archive_transcript_outside_duration")
        require("original.txt" not in names and not images, "archive_unexpected_original_post")
    else:
        require(duration is None and not frames and not segments and "original.txt" in files
                and (files["original.txt"].decode("utf-8").strip() or images), "archive_original_post_missing")
        require(all(image_matches(files[name], Path(name).suffix) for name in images), "archive_image_mismatch")
    checksums = {name: sha256(files[name]) for name in names
                 if name in {"transcript.srt", "original.txt"} or FRAME.fullmatch(name) or name in images}
    require(evidence["checksums"] == checksums, "archive_checksum_mismatch")
    frames_by_id = {}
    for frame in frames:
        frame_id, when = frame["id"], frame["seconds"]
        name = f"frames/{frame_id}.jpg"
        require(FRAME.fullmatch(name) and frame_id not in frames_by_id and name in files
                and files[name].startswith(b"\xff\xd8")
                and frame["path"] == name and frame["sha256"] == checksums[name]
                and type(when) in {int, float} and 0 <= when < duration, "archive_frame_mismatch")
        frames_by_id[frame_id] = frame
    require({frame["path"] for frame in frames} == {name for name in checksums if FRAME.fullmatch(name)}, "archive_frame_manifest_incomplete")
    cues_by_id = {cue["id"]: cue for cue in segments}
    claims = evidence["claims"]
    require(isinstance(claims, list) and (actual_status == "reviewed" or not (claims or cards)), "archive_unreviewed_claims")
    for entry in [*claims, *cards]:
        refs = entry["evidence"]
        cue_ids, frame_ids = refs["segment_ids"], refs["frame_ids"]
        require(isinstance(cue_ids, list) and isinstance(frame_ids, list) and (cue_ids or frame_ids)
                and all(type(i) is int and i in cues_by_id for i in cue_ids)
                and all(i in frames_by_id for i in frame_ids), "archive_invalid_evidence_reference")
    for card in cards:
        refs = card["evidence"]
        paths = {frames_by_id[i]["path"] for i in refs["frame_ids"]}
        if refs["segment_ids"]:
            paths.add("transcript.srt")
        require(card["id"].startswith(f"douyin-{actual_id}:") and card["source"] == source
                and card["source_hash"] == source_hash and card["primary_note"] == "note.md"
                and refs["segments"] == [cues_by_id[i] for i in refs["segment_ids"]]
                and refs["frames"] == [frames_by_id[i] for i in refs["frame_ids"]]
                and {item["path"]: item["sha256"] for item in refs["artifacts"]} == {name: checksums[name] for name in paths},
                "archive_card_evidence_mismatch")
    for section in evidence.get("sections", []):
        start = section.get("start_seconds")
        require(start is None or (duration is not None and type(start) in {int, float} and 0 <= start < duration
                and (start in {cue["start"] for cue in segments} or start in {frame["seconds"] for frame in frames})),
                "archive_section_time_mismatch")
    evidence_hash = digest([actual_id, checksums, sorted((f["id"], f["seconds"]) for f in frames)])
    # ZIP container times and optional draft scaffolding are immaterial.
    revision = digest({name: sha256(files[name]) for name in REQUIRED})
    if not any(line.startswith("source_id:") for line in front.splitlines()):
        front += f'\nsource_id: "{actual_id}"'
    if not any(line.startswith("note_kind:") for line in front.splitlines()):
        kind = "reading_review" if actual_status == "reviewed" else "timestamped_transcript"
        front += f"\nnote_kind: {kind}"
    files["note.md"] = f"---\n{front}{delim}{body}".encode()
    return Package(actual_id, actual_status, source_hash, evidence_hash, revision, files)


def safe_dir(root: Path, relative: Path) -> Path:
    current = root
    for part in relative.parts:
        current /= part
        require(not current.is_symlink(), "unsafe_vault_path")
        current.mkdir(exist_ok=True)
    return current


def inventory(root: Path) -> dict[str, set[Path]]:
    found = defaultdict(set)
    for folder, children, names in os.walk(root):
        children[:] = [name for name in children if not name.startswith(".") and name != "版本"]
        paths = Path(folder)
        match = re.fullmatch(r"(?:抖音-|douyin-)?([0-9]{10,25})", paths.name)
        if match:
            found[match[1]].add(paths)
            children.clear()
            continue
        for name in names:
            path = paths / name
            if path.suffix != ".md" or path.is_symlink():
                continue
            match = re.fullmatch(r"(?:抖音-|douyin-)?([0-9]{10,25})", path.stem)
            if match:
                found[match[1]].add(path)
                continue
            with path.open("rb") as stream:
                front = stream.read(8192).decode("utf-8", errors="replace").replace("\r\n", "\n")
            if front.startswith("---\n"):
                for video_id in ID_FIELD.findall(front[4:].split("\n---", 1)[0]):
                    found[video_id].add(path)
    return found


def receipts(base: Path, video_id: str) -> list[dict]:
    if base.is_symlink() or not base.is_dir():
        return []
    versions = base / "版本"
    entries = [base]
    if not versions.is_symlink() and versions.is_dir():
        entries.extend(versions.iterdir())
    records = []
    for entry in entries:
        path = entry / RECEIPT
        if entry.is_symlink() or path.is_symlink() or not path.is_file():
            continue
        try:
            data = json.loads(path.read_bytes())
            if (data["id"] == video_id and (entry / "note.md").is_file()
                    and (entry / "transcript.srt").is_file()):
                records.append(data | {"path": str(entry)})
        except (KeyError, TypeError, ValueError):
            continue
    return records if records and records[0]["path"] == str(base) else []


def publish(root: Path, found: dict, package: Package, *, origin=None, etag=None) -> dict:
    video_id = package.video_id
    paths = found.get(video_id, set())
    result = {"id": video_id}
    if len(paths) > 1:
        return result | {"status": "existing_source", "paths": sorted(map(str, paths))}
    if paths:
        base = next(iter(paths))
        prior = receipts(base, video_id)
        if not prior:
            return result | {"status": "existing_source", "paths": [str(base)]}
        for item in prior:
            if item["revision"] == package.revision or (
                package.status == "needs_review" and item["evidence_hash"] == package.evidence_hash
            ):
                return result | {"status": "unchanged", "path": item["path"]}
        parent = safe_dir(base, Path("版本"))
        target = parent / package.revision
    else:
        section = Path("精读/阅读站") if package.status == "reviewed" else Path("转录") / datetime.now().date().isoformat()
        parent = safe_dir(root, section)
        target = parent / video_id
    require(not target.exists() and not target.is_symlink(), "import_destination_exists")
    # Keep interrupted staging folders outside the archive trees scanned by Obsidian/recall.
    with TemporaryDirectory(dir=root.parent.parent, prefix=".reading-import-") as staging:
        folder = Path(staging) / "ready"
        folder.mkdir()
        for name, data in package.files.items():
            path = folder / name
            path.parent.mkdir(exist_ok=True)
            path.write_bytes(data)
        receipt = result | {
            "status": package.status, "source_hash": package.source_hash,
            "evidence_hash": package.evidence_hash, "revision": package.revision,
            "origin": origin, "etag": etag,
            "file_hashes": {name: sha256(data) for name, data in package.files.items()},
        }
        (folder / RECEIPT).write_text(json.dumps(receipt, indent=2) + "\n", encoding="utf-8")
        folder.rename(target)
    if not paths:
        found[video_id] = {target}
    return result | {"status": "imported", "review_status": package.status, "path": str(target)}


def canonical_origin(value: str) -> str:
    url = urlsplit(value)
    require(url.scheme == "https" and url.hostname and url.username is None and "\\" not in value
            and value == f"https://{url.netloc}", "https_origin_required")
    return value


def pull(session, root: Path, found: dict, origin: str, password: str, wanted: set[str]):
    with session.post(origin + "/api/session", json={"password": password}, headers={"Origin": origin},
                      timeout=30, allow_redirects=False) as login:
        require(login.status_code == 200, "owner_authentication_failed")
    with session.get(origin + "/api/exports", timeout=30, allow_redirects=False) as index:
        require(index.status_code == 200, "export_list_unavailable")
        entries = index.json()["exports"]
    selected = set()
    for entry in entries:
        video_id, status = entry["id"], entry["status"]
        require(isinstance(video_id, str) and VIDEO_ID.fullmatch(video_id), "export_list_invalid_id")
        if (wanted and video_id not in wanted) or video_id in selected:
            continue
        selected.add(video_id)
        paths = found.get(video_id, set())
        prior = receipts(next(iter(paths)), video_id) if len(paths) == 1 else []
        if paths and not prior:
            yield {"id": video_id, "status": "existing_source", "paths": sorted(map(str, paths))}
            continue
        etags = [
            item["etag"] for item in prior if item.get("origin") == origin and item.get("status") == status
            and isinstance(item.get("etag"), str) and ETAG.fullmatch(item["etag"])
        ]
        headers = {"If-None-Match": ", ".join(etags)} if etags else {}
        try:
            with session.get(origin + f"/api/exports/{video_id}", timeout=30,
                             allow_redirects=False, stream=True, headers=headers) as response:
                if response.status_code == 304 and etags:
                    yield {"id": video_id, "status": "unchanged"}
                    continue
                require(response.status_code == 200 and response.headers.get("Content-Type", "").split(";")[0] == "application/zip",
                        "export_download_failed")
                with SpooledTemporaryFile(max_size=4 * 1024 * 1024) as stream:
                    for chunk in response.iter_content(chunk_size=65536):
                        require(stream.tell() + len(chunk) <= LIMIT, "archive_size_limit")
                        stream.write(chunk)
                    stream.seek(0)
                    package = load_package(stream, video_id=video_id, status=status)
                etag = response.headers.get("ETag", "")
                yield publish(root, found, package, origin=origin, etag=etag if ETAG.fullmatch(etag) else None)
        except PACKAGE_ERRORS as exc:
            yield {"id": video_id, "status": "failed", "error": error_code(exc)}
    for video_id in sorted(wanted - selected):
        yield {"id": video_id, "status": "failed", "error": "export_not_found"}


def error_code(exc: Exception) -> str:
    return str(exc) if isinstance(exc, StageError) else type(exc).__name__


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--vault", required=True, type=Path, help="local Obsidian vault root")
    parser.add_argument("--origin", help="owner HTTPS reading origin")
    parser.add_argument("--id", action="append", default=[], help="limit an HTTPS pull to a specific artwork")
    parser.add_argument("packages", nargs="*", type=Path, help="existing private ZIP exports")
    args = parser.parse_args()
    if bool(args.origin) == bool(args.packages) or (args.id and not args.origin):
        parser.error("use either --origin with optional --id, or local ZIP paths")
    os.umask(0o077)
    results = []
    try:
        require(all(VIDEO_ID.fullmatch(video_id) for video_id in args.id), "invalid_article_id")
        origin = canonical_origin(args.origin) if args.origin else None
        password = os.environ.get("DR_OWNER_PASSWORD") if origin else None
        if origin and not password:
            require(sys.stdin.isatty(), "private_owner_password_required")
            password = getpass.getpass("阅读站口令：")
        vault = args.vault.expanduser().resolve(strict=True)
        root = safe_dir(vault, VAULT_PATH)
        with os.fdopen(os.open(root / ".reading-import.lock", os.O_CREAT | os.O_NOFOLLOW | os.O_WRONLY, 0o600), "w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            found = inventory(root)
            if origin:
                with requests.Session() as session:
                    session.trust_env = False
                    results.extend(pull(session, root, found, origin, password, set(args.id)))
            else:
                for path in args.packages:
                    try:
                        require(path.stat().st_size <= LIMIT, "archive_size_limit")
                        with path.open("rb") as stream:
                            results.append(publish(root, found, load_package(stream)))
                    except PACKAGE_ERRORS as exc:
                        results.append({"status": "failed", "error": error_code(exc)})
    except (StageError, KeyError, TypeError, ValueError, OSError, requests.RequestException) as exc:
        results.append({"status": "failed", "error": error_code(exc)})
    print(json.dumps({"results": results}, ensure_ascii=False))
    return int(any(item["status"] == "failed" for item in results))


if __name__ == "__main__":
    raise SystemExit(main())
