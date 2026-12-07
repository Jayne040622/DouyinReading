import io
import json
import shutil
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from reading import douyin
from reading.api import create_app
from reading.backfill import file_digest
from reading.errors import StageError
from reading.obsidian_import import load_package
from reading.store import connect
from test_backend import FIRST, ORIGIN, SRT, WRITE, fixture_media, login, seed_favorites, settings

URL = f"https://www.douyin.com/video/{FIRST}"
QUALITY = {"status": "verified_low_resolution", "reason": "all_declared_merged_specs_below_720", "width": 160, "height": 90}


def mock_browser(monkeypatch, mp4, *, quality=None):
    calls = []

    def download(work_id, output, profile):
        calls.append((work_id, profile))
        output.mkdir()
        video = output / "video.mp4"
        shutil.copyfile(mp4, video)
        result = {"status": "downloaded", "video_id": work_id, "sha256": file_digest(video), "bytes": video.stat().st_size}
        page = {"video_id": work_id, "url": URL, "title": "演示抖音视频", "post_caption": "来源文案", "author": "作者"}
        if quality:
            page["quality"] = quality
        (output / "result.json").write_text(json.dumps(result))
        (output / "page-evidence.json").write_text(json.dumps(page))

    monkeypatch.setattr(douyin, "run_download", download)
    return calls


def test_douyin_workflow_saves_raw_then_imports_once(settings, fixture_media, tmp_path, monkeypatch):
    calls = mock_browser(monkeypatch, fixture_media, quality=QUALITY)
    downloaded = douyin.download_douyin(settings, URL + "?share_token=example", download_only=True)
    assert downloaded["status"] == "downloaded" and downloaded["url"] == URL
    assert Path(downloaded["path"]).read_bytes() == fixture_media.read_bytes()
    with connect(settings) as db:
        assert not db.execute("SELECT 1 FROM favorites").fetchone()
    srt = tmp_path / "subtitle.srt"
    srt.write_bytes(SRT)
    imported = douyin.download_douyin(settings, URL, srt_path=srt)
    assert imported["status"] == "needs_review"
    assert douyin.download_douyin(settings, URL)["status"] == "already_imported"
    assert calls == [(FIRST, None)]

    with TestClient(create_app(settings), base_url=ORIGIN) as client:
        login(client)
        detail = client.get(f"/api/articles/{FIRST}").json()
        assert detail["source"] == {"id": FIRST, "platform": "douyin", "url": URL, "author": "作者",
                                    "description": "来源文案", "title": "演示抖音视频", "kind": "video"}
        assert detail["status"] == "needs_review" and detail["evidence"]["frames"][0]["seconds"] == 1
        assert client.get(detail["assets"]["srt"]).content == SRT
        package = load_package(io.BytesIO(client.get(f"/api/exports/{FIRST}").content))
        assert URL in package.files["note.md"].decode()
        evidence = json.loads(package.files["evidence.json"])
        assert evidence["media_quality"] == QUALITY
        assert client.delete(f"/api/articles/{FIRST}", headers=WRITE).status_code == 204
    with pytest.raises(StageError, match="article_removed"):
        douyin.download_douyin(settings, URL)
    assert calls == [(FIRST, None)]


def test_douyin_transcription_can_retry_without_redownloading(settings, fixture_media, monkeypatch):
    calls = mock_browser(monkeypatch, fixture_media)

    def unavailable(*_):
        raise StageError("whisper_model_unavailable")

    monkeypatch.setattr(douyin, "transcribe", unavailable)
    with pytest.raises(StageError, match="whisper_model_unavailable"):
        douyin.download_douyin(settings, URL)
    assert not settings.job(FIRST).exists()
    monkeypatch.setattr(douyin, "transcribe", lambda *_: SRT.decode())
    assert douyin.download_douyin(settings, URL)["status"] == "needs_review"
    assert calls == [(FIRST, None)]


def test_douyin_silent_video_imports_without_whisper(settings, monkeypatch):
    demo = Path("examples/material/9900000000000001001/media/video.mp4")
    mock_browser(monkeypatch, demo)
    monkeypatch.setattr(douyin, "transcribe", lambda *_: pytest.fail("silent video called ASR"))
    assert douyin.download_douyin(settings, URL)["status"] == "needs_review"
    assert (settings.job(FIRST) / "transcript.srt").read_bytes() == b""
    assert (settings.job(FIRST) / "frames/f-0001.jpg").is_file()


def test_douyin_rejects_local_id_collision_before_download(settings, monkeypatch):
    seed_favorites(settings, [FIRST])
    monkeypatch.setattr(douyin, "run_download", lambda *_: pytest.fail("collision started browser"))
    with pytest.raises(StageError, match="backfill_work_platform_changed"):
        douyin.download_douyin(settings, URL)


def test_douyin_does_not_reuse_corrupt_download(settings, fixture_media, monkeypatch):
    calls = mock_browser(monkeypatch, fixture_media)
    result = douyin.download_douyin(settings, URL, download_only=True)
    path = Path(result["path"])
    path.write_bytes(b"\0" * path.stat().st_size)
    with pytest.raises(StageError, match="download_receipt_mismatch"):
        douyin.download_douyin(settings, URL, download_only=True)
    assert calls == [(FIRST, None)]


@pytest.mark.parametrize("url", [URL.replace("https://", "http://"), URL.replace("www.", "bad."),
                                 URL.replace("/video/", "/note/"), f"{URL}/extra", "https://v.douyin.com/example"])
def test_accepts_only_canonical_douyin_video_urls(url):
    with pytest.raises(StageError, match="invalid_douyin_video_url"):
        douyin.video_id(url)
