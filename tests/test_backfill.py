import io
import json

from fastapi.testclient import TestClient

from reading.api import create_app
from reading.articles import sha256
from reading.backfill import apply_backfill
from reading.obsidian_import import VAULT_PATH, inventory, load_package, publish
from reading.push import local_day, send_daily
from reading.store import connect

import pytest

from test_backend import FIRST, ORIGIN, SRT, login, settings, subscribe

POST = "9900000000000000300"
EXCLUDED = "9900000000000000301"
UNKNOWN = "9900000000000000302"


def fixture_manifest(tmp_path):
    def work(video_id, kind, material, section_start=None):
        root = tmp_path / "material" / video_id
        for name, raw in material.items():
            path = root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(raw)
        return {
            "id": video_id, "kind": kind, "decision": "candidate", "reason": "fixture",
            "title": "来源标题", "material": {
                "duration_seconds": 2.0 if kind == "video" else None,
                "checksums": {name: sha256(raw) for name, raw in material.items()},
            },
            "draft": {"title": "归纳后的标题", "summary": "可回查的摘要", "body_markdown": "待核对正文",
                      "sections": [{"title": "章节", "text": "实际时间锚", "start_seconds": section_start}]},
        }

    return [work(FIRST, "video", {"transcript.srt": SRT, "frames.json": b"[]"}, 0),
            work(POST, "note", {"original.txt": "原始图文。".encode(), "images/i-0001.webp": b"RIFF0000WEBP"}),
            {"id": EXCLUDED, "kind": "video", "decision": "excluded", "reason": "promotion"},
            {"id": UNKNOWN, "kind": "video", "decision": "needs_review", "reason": "empty"}]


def test_backfill_preserves_original_material_and_review_gate(settings, tmp_path):
    manifest = tmp_path / "manifest.json"
    manifest.write_text(json.dumps(fixture_manifest(tmp_path)))
    result = apply_backfill(settings, manifest)
    assert not result["failures"]
    assert result["counts"] == {"candidate": 2, "excluded": 1, "needs_review": 1, "removed": 0, "reused": 2, "drafts": 2}
    assert apply_backfill(settings, manifest) == result
    with connect(settings) as db:
        assert list(db.execute("SELECT DISTINCT attempts FROM favorites"))[0][0] == 0
    with TestClient(create_app(settings), base_url=ORIGIN) as client:
        login(client)
        assert subscribe(client).status_code == 204
        assert [a["id"] for a in client.get("/api/library").json()["articles"]] == [FIRST, POST]
        video = client.get(f"/api/articles/{FIRST}").json()
        assert video["status"] == "needs_review" and video["reviewed_at"] is None
        assert video["sections"][0]["start_seconds"] == 0 and video["body_markdown"] == "待核对正文"
        assert video["source"]["title"] == "来源标题"
        assert video["title"] == "归纳后的标题" and video["transcript_text"] == "Generated test transcript."
        post = client.get(f"/api/articles/{POST}").json()
        assert post["status"] == "needs_review" and post["transcript_text"] == "原始图文。"
        assert post["evidence"]["frames"] == [{"id": "i-0001", "seconds": None, "url": post["assets"]["images"][0]}]
        image = client.get(post["assets"]["images"][0])
        assert image.headers["content-type"] == "image/webp" and image.content == b"RIFF0000WEBP"
        vault = tmp_path / "vault" / VAULT_PATH
        vault.mkdir(parents=True)
        archive = client.get(f"/api/exports/{POST}")
        package = load_package(io.BytesIO(archive.content))
        assert package.files["original.txt"].decode() == "原始图文。"
        assert publish(vault, inventory(vault), package)["status"] == "imported"
        assert list(vault.rglob("i-0001.webp"))
        assert client.delete(f"/api/articles/{FIRST}", headers={"origin": ORIGIN}).status_code == 204
    assert send_daily(settings, local_day(settings), lambda *_: pytest.fail("draft notified"))["article_ids"] == []
    after_delete = apply_backfill(settings, manifest)
    assert after_delete["counts"]["removed"] == 1 and after_delete["counts"]["drafts"] == 1
    assert settings.job(FIRST).joinpath("transcript.srt").read_bytes() == SRT


def test_backfill_isolates_bad_reuse_without_download_or_overwrite(settings, tmp_path):
    manifest = tmp_path / "manifest.json"
    items = fixture_manifest(tmp_path)
    items[0]["material"]["checksums"]["transcript.srt"] = "0" * 64
    manifest.write_text(json.dumps(items))
    result = apply_backfill(settings, manifest)
    assert result["failures"] == [{"id": FIRST, "stage": "reuse", "error": "backfill_material_hash_mismatch"}]
    assert result["counts"]["drafts"] == 1
    assert not settings.job(FIRST).exists()
    assert settings.job(POST).joinpath("original.txt").is_file()
