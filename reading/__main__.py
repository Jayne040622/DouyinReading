import argparse
import json
import os
import sqlite3
from pathlib import Path

from pydantic import ValidationError

from .articles import prepare_review, save_review
from .backfill import apply_backfill
from .classify import classify_unassigned, import_assignments
from .config import Settings, VIDEO_ID
from .douyin import download_douyin
from .errors import StageError
from .push import local_day, send_daily
from .store import exclusive_job, initialize


def main() -> int:
    parser = argparse.ArgumentParser(prog="python -m reading")
    sub = parser.add_subparsers(dest="command", required=True)
    backfill = sub.add_parser("import", help="import checked local media and notes from a manifest")
    backfill.add_argument("manifest", type=Path)
    download = sub.add_parser("download-douyin", help="download a Douyin video and import it for review")
    download.add_argument("url", help="the canonical https://www.douyin.com/video/ID URL")
    download.add_argument("--browser-profile", type=Path, help="optional dedicated Chromium profile")
    download.add_argument("--download-only", action="store_true", help="save and verify the original MP4 only")
    subtitles = download.add_mutually_exclusive_group()
    subtitles.add_argument("--srt", type=Path, help="use this local SRT instead of running Whisper")
    subtitles.add_argument("--model", default="base", help="cached faster-whisper model or local model directory")
    sub.add_parser("classify", help="classify readable articles without an existing classification")
    classify_import = sub.add_parser("classify-import", help="preview or apply a private classification manifest")
    classify_import.add_argument("manifest", type=Path)
    classify_import.add_argument("--apply", metavar="SHA256", help="apply the exact manifest previewed with this digest")
    push = sub.add_parser("push-daily", help="send the daily Web Push batch")
    push.add_argument("--date", help="retry an existing batch from a specific local YYYY-MM-DD")
    review = sub.add_parser("review", help="save a locally reviewed article and its evidence references")
    review.add_argument("id")
    review.add_argument("file", type=Path)
    packet = sub.add_parser("review-material", help="export an offline review packet and an unapproved draft")
    packet.add_argument("id")
    packet.add_argument("file", type=Path, help="new local ZIP file")
    args = parser.parse_args()
    os.umask(0o077)
    try:
        settings = Settings.from_env()
        if args.command == "classify-import":
            result, failed = import_assignments(settings, args.manifest.read_bytes(), apply_digest=args.apply), False
        else:
            initialize(settings)
            with exclusive_job(settings):
                if args.command == "import":
                    result = apply_backfill(settings, args.manifest)
                    result["classification"] = classify_unassigned(settings)
                    failed = bool(result["failures"] or result["classification"]["failures"])
                elif args.command == "download-douyin":
                    result = download_douyin(settings, args.url, profile=args.browser_profile, model=args.model,
                                             srt_path=args.srt, download_only=args.download_only)
                    if not args.download_only:
                        result["classification"] = classify_unassigned(settings, video_id=result["id"])
                    failed = bool(result.get("classification", {}).get("failures"))
                elif args.command == "classify":
                    result = classify_unassigned(settings)
                    failed = bool(result["failures"])
                elif args.command == "push-daily":
                    result = send_daily(settings, args.date or local_day(settings))
                    failed = bool(result["failed"] or result["uncertain"])
                else:
                    if not VIDEO_ID.fullmatch(args.id):
                        raise StageError("invalid_article_id")
                    if args.command == "review-material":
                        prepare_review(settings, args.id, args.file)
                        result = {"id": args.id, "status": "needs_review", "path": str(args.file)}
                    else:
                        save_review(settings, args.id, args.file.read_bytes())
                        result = {"id": args.id, "status": "reviewed", "classification": classify_unassigned(settings, video_id=args.id)}
                    failed = False
    except ValidationError as exc:
        result, failed = {"error": "invalid_review" if args.command == "review" else "invalid_input", "fields": [
            {"field": list(e["loc"]), "type": e["type"]} for e in exc.errors(include_input=False)
        ]}, True
    except StageError as exc:
        result, failed = {"error": str(exc)}, True
    except (OSError, ValueError, RuntimeError, KeyError, sqlite3.Error) as exc:
        result, failed = {"error": "worker_already_running" if str(exc) == "worker_already_running" else type(exc).__name__}, True
    print(json.dumps(result, ensure_ascii=False))
    return int(failed)


if __name__ == "__main__":
    raise SystemExit(main())
