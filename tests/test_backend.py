import base64
import io
import json
import os
import shutil
import subprocess
import sys
from dataclasses import replace
from datetime import date, timedelta
from pathlib import Path
from zipfile import ZipFile, ZipInfo

import pytest
from cryptography.hazmat.primitives.asymmetric import ec
from fastapi.testclient import TestClient

from reading import push
from reading.api import create_app
from reading.articles import prepare_review, save_review, sha256
from reading.backfill import apply_backfill
from reading.errors import StageError
from reading.config import Settings
from reading.media import capture_frame
from reading.obsidian_import import RECEIPT, VAULT_PATH, inventory, load_package, pull
from reading.store import connect, initialize

FIRST = "9900000000000000107"
SECOND = "9900000000000000108"
ORIGIN = "https://reading.example.test"
PASSWORD = "only-a-local-fixture"
WRITE = {"origin": ORIGIN, "content-type": "application/json"}
SRT = b"1\n00:00:00,000 --> 00:00:01,000\nGenerated test transcript.\n\n"
POINT = bytes.fromhex(
    "04"
    "6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296"
    "4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5"
)


@pytest.fixture
def settings(tmp_path):
    settings = Settings(tmp_path / "data", origin=ORIGIN, owner_password=PASSWORD)
    initialize(settings)
    return settings


def subscribe(client, suffix="regular", host="web.push.apple.com"):
    return client.post("/api/push/subscriptions", headers=WRITE, json={
        "endpoint": f"https://{host}/v1/{suffix}",
        "keys": {"p256dh": push.encode_key(POINT), "auth": push.encode_key(b"0" * 16)},
    })


def login(client):
    response = client.post("/api/session", headers=WRITE, json={"password": PASSWORD})
    assert response.status_code == 200
    assert "HttpOnly" in response.headers["set-cookie"]
    assert "Secure" in response.headers["set-cookie"]
    assert "SameSite=strict" in response.headers["set-cookie"]


def review_document(draft):
    refs = {"segment_ids": [1], "frame_ids": ["f-0001"]}
    return {
        **draft, "coverage": "full_source_reviewed", "transcript_review": "reviewed",
        "visual_review": "full_video_reviewed", "title": "虚构测试文章", "summary": "测试摘要",
        "sections": [{"title": "第一节", "text": "章节正文"}],
        "claims": [{"text": "测试论点", "evidence": refs}],
        "body_markdown": "这是离线测试所用的完整正文。",
        "cards": [{
            "id": "fixture", "title": "测试卡", "kind": "workflow", "when_to_use": "离线验证",
            "steps": ["用生成媒体"], "rationale": "避免真实账号", "limits": ["只用于 fixture"], "evidence": refs,
        }],
    }


@pytest.fixture
def fixture_media(tmp_path):
    path = tmp_path / "fixture.mp4"
    subprocess.run([
        "ffmpeg", "-nostdin", "-loglevel", "error",
        "-f", "lavfi", "-i", "color=blue:s=160x90:r=15",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=16000",
        "-t", "2", "-c:v", "mpeg4", "-c:a", "aac", str(path),
    ], check=True)
    return path


def seed_favorites(settings, video_ids):
    with connect(settings) as db:
        db.executemany("INSERT INTO favorites (id, generation) VALUES (?, 1) ON CONFLICT DO NOTHING",
                       [(video_id,) for video_id in video_ids])


def stage_material(settings, video_ids, fixture_media, srt=SRT):
    root = fixture_media.parent
    items = []
    for video_id in video_ids:
        files = {
            "media/video.mp4": fixture_media.read_bytes(),
            "transcript.srt": srt,
            "frames.json": b'[{"id":"f-0001","seconds":1,"path":"frames/f-0001.jpg"}]',
            "frames/f-0001.jpg": capture_frame(fixture_media, 1),
        }
        for name, payload in files.items():
            path = root / "material" / video_id / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(payload)
        items.append({
            "id": video_id, "kind": "video", "decision": "candidate", "reason": "test fixture",
            "material": {"duration_seconds": 2, "checksums": {name: sha256(raw) for name, raw in files.items()}},
        })
    manifest = root / "material-manifest.json"
    manifest.write_text(json.dumps(items))
    result = apply_backfill(settings, manifest)
    assert not result["failures"]
    assert result["counts"]["reused"] == len(video_ids)
    return {"completed": video_ids, "failures": []}


def draft_for(settings, video_id, tmp_path):
    output = tmp_path / f"{video_id}.zip"
    prepare_review(settings, video_id, output)
    with ZipFile(output) as packet:
        return json.loads(packet.read("review-draft.json"))


def test_api_auth_media_review_and_export(settings, fixture_media, monkeypatch, tmp_path):
    assert stage_material(settings, [FIRST, SECOND], fixture_media)["completed"] == [FIRST, SECOND]
    draft = draft_for(settings, FIRST, tmp_path)
    invalid = review_document(draft)
    invalid["claims"][0]["evidence"]["segment_ids"] = [999]
    with pytest.raises(StageError, match="review_invalid_evidence_reference"):
        save_review(settings, FIRST, json.dumps(invalid).encode())
    save_review(settings, FIRST, json.dumps(review_document(draft)).encode())
    monkeypatch.setattr(push, "key_for", lambda _cfg: ec.derive_private_key(1, ec.SECP256R1()))

    with TestClient(create_app(settings), base_url=ORIGIN) as client:
        assert client.get("/healthz").json() == {"status": "ok"}
        for path in ["/api/today", "/api/exports", f"/api/articles/{FIRST}", f"/api/articles/{FIRST}/assets/video.mp4", "/api/push/key"]:
            assert client.get(path).status_code == 401
        assert client.post(f"/api/articles/{FIRST}/read", headers=WRITE, json={}).status_code == 401
        assert client.post("/api/session", json={"password": PASSWORD}).status_code == 403
        bad = client.post("/api/session", headers=WRITE, json={"password": {"secret": PASSWORD}})
        assert bad.status_code == 422 and PASSWORD not in bad.text
        login(client)
        assert client.get("/api/session").json() == {"authenticated": True}
        assert client.get("/api/push/key").json() == {"public_key": push.encode_key(POINT)}
        today = client.get("/api/today").json()
        assert [item["status"] for item in today["articles"]] == ["reviewed", "needs_review"]
        assert today["articles"][0]["id"] == FIRST
        article = client.get(f"/api/articles/{FIRST}").json()
        assert article["claims"][0]["evidence"] == {"segment_ids": [1], "frame_ids": ["f-0001"]}
        assert article["source"]["platform"] == "local" and article["source"]["url"] is None
        assert article["body_markdown"] and article["evidence"]["segments"][0]["end"] == 1
        assert client.get(article["assets"]["srt"]).content == SRT
        assert client.get(article["evidence"]["frames"][0]["url"]).content.startswith(b"\xff\xd8")
        partial = client.get(article["assets"]["video"], headers={"range": "bytes=0-15"})
        assert partial.status_code == 206 and len(partial.content) == 16
        assert client.get(f"/api/articles/{FIRST}/assets/result.json").status_code == 404
        tentative = client.get(f"/api/articles/{SECOND}").json()
        assert tentative["status"] == "needs_review"
        assert tentative["summary"] is None and not tentative["claims"] and tentative["body_markdown"] is None
        assert tentative["transcript_text"] == "Generated test transcript."
        exports = client.get("/api/exports").json()["exports"]
        for exported in exports:
            response = client.get(exported["url"])
            assert response.status_code == 200
            with ZipFile(io.BytesIO(response.content)) as zipfile:
                assert set(zipfile.namelist()) == {
                    "note.md", "transcript.srt", "frames/f-0001.jpg", "evidence.json", "cards.json", "segments.json", "frames.json",
                }
                assert zipfile.read("transcript.srt") == SRT
                cards = json.loads(zipfile.read("cards.json"))["cards"]
                if exported["id"] == FIRST:
                    assert cards[0]["evidence"]["frames"][0]["seconds"] == 1
                else:
                    assert not cards
        assert client.post(f"/api/articles/{FIRST}/read", headers=WRITE | {"origin": "https://evil.invalid"}, json={}).status_code == 403
        first = client.post(f"/api/articles/{FIRST}/read", headers=WRITE, json={})
        assert first.json() == client.post(f"/api/articles/{FIRST}/read", headers=WRITE, json={}).json()
        assert client.get(f"/api/articles/{FIRST}").json()["read"] is True
        assert client.request("DELETE", "/api/session", headers=WRITE, json={}).status_code == 204
        assert client.get("/api/today").status_code == 401


def test_offline_review_packet_stale_material_and_push_gate(settings, fixture_media, tmp_path):
    full_srt = SRT + b"2\r\n00:00:01,125 --> 00:00:01,900\r\nLast cue, preserved.\r\n\r\n"
    assert stage_material(settings, [FIRST], fixture_media, full_srt)["completed"] == [FIRST]
    path = tmp_path / "review.zip"
    input_file = tmp_path / "review.json"
    env = os.environ | {"DR_DATA_DIR": str(settings.data_dir)}

    def cli(*args, exit_code=0):
        result = subprocess.run([sys.executable, "-m", "reading", *args], env=env, capture_output=True)
        assert result.returncode == exit_code, result.stderr
        return json.loads(result.stdout)

    assert cli("review-material", FIRST, str(path))["status"] == "needs_review"
    untouched = path.read_bytes()
    with ZipFile(path) as packet:
        assert not any(name.endswith(".mp4") for name in packet.namelist())
        assert packet.read("transcript.srt") == full_srt
        assert packet.read("frames/f-0001.jpg").startswith(b"\xff\xd8")
        segments = json.loads(packet.read("segments.json"))
        assert segments[-1] == {"id": 2, "start": 1.125, "end": 1.9, "text": "Last cue, preserved."}
        assert b"1.125" in packet.read("note.md") and b"f-0001" in packet.read("note.md")
        draft = json.loads(packet.read("review-draft.json"))
        manifest = json.loads(packet.read("evidence.json"))
        assert draft["source_hash"] == manifest["source_hash"] and not draft["claims"]
    assert cli("review-material", FIRST, str(path), exit_code=1)["error"] == "review_packet_already_exists"
    assert path.read_bytes() == untouched
    input_file.write_text(json.dumps(draft))
    assert cli("review", FIRST, str(input_file), exit_code=1)["error"] == "invalid_review"

    approved = review_document(draft)
    frame_manifest = settings.job(FIRST) / "frames.json"
    original = frame_manifest.read_bytes()
    frames = json.loads(original)
    frames[0]["seconds"] = 0.5
    frame_manifest.write_text(json.dumps(frames))
    input_file.write_text(json.dumps(approved))
    assert cli("review", FIRST, str(input_file), exit_code=1)["error"] == "review_evidence_changed"
    frame_manifest.write_bytes(original)
    video = settings.job(FIRST) / "media/video.mp4"
    original_video = video.read_bytes()
    video.write_bytes(original_video + b"fixture change")
    assert cli("review", FIRST, str(input_file), exit_code=1)["error"] == "review_media_changed"
    video.write_bytes(original_video)

    approved["claims"][0]["evidence"] = {"segment_ids": [2], "frame_ids": []}
    input_file.write_text(json.dumps(approved))
    assert cli("review", FIRST, str(input_file), exit_code=1)["error"] == "review_needs_audio_and_visual_evidence"

    with TestClient(create_app(settings), base_url=ORIGIN) as client:
        login(client)
        assert subscribe(client).status_code == 204
        day = push.local_day(settings)
        no_push = lambda *_: pytest.fail("unreviewed or stale source was pushed")
        assert push.send_daily(settings, day, no_push)["article_ids"] == []
        approved["claims"][0]["evidence"]["frame_ids"] = ["f-0001"]
        input_file.write_text(json.dumps(approved))
        assert cli("review", FIRST, str(input_file))["status"] == "reviewed"
        assert client.get(f"/api/articles/{FIRST}").json()["status"] == "reviewed"
        frame_manifest.write_text(json.dumps(frames))
        assert client.get(f"/api/articles/{FIRST}").json()["status"] == "needs_review"
        assert push.send_daily(settings, day, no_push)["article_ids"] == []
        frame_manifest.write_bytes(original)
        assert push.send_daily(settings, day, lambda *_: 201)["article_ids"] == [FIRST]
        assert push.send_daily(settings, day, no_push)["sent"] == 0


def test_review_section_start_and_local_versioned_import(settings, fixture_media, tmp_path):
    stage_material(settings, [FIRST], fixture_media)
    vault = tmp_path / "vault"
    vault.mkdir()
    pending_zip, reviewed_zip = tmp_path / "pending.zip", tmp_path / "reviewed.zip"

    def local_import(*paths):
        result = subprocess.run(
            [sys.executable, "-m", "reading.obsidian_import", "--vault", str(vault), *map(str, paths)],
            capture_output=True, check=True,
        )
        return json.loads(result.stdout)["results"][0]

    with TestClient(create_app(settings), base_url=ORIGIN) as client:
        login(client)
        endpoint = f"/api/exports/{FIRST}"
        old = client.get(endpoint)
        # A prior package contains the same original material but older frontmatter.
        with ZipFile(io.BytesIO(old.content)) as source, ZipFile(pending_zip, "w") as legacy:
            for name in source.namelist():
                data = source.read(name)
                if name == "note.md":
                    data = b"\n".join(line for line in data.split(b"\n") if not line.startswith((b"source_id:", b"note_kind:")))
                legacy.writestr(name, data)
        assert client.get(endpoint, headers={"If-None-Match": old.headers["etag"]}).status_code == 304
        assert client.get(endpoint).headers["etag"] == old.headers["etag"]
        first_import = local_import(pending_zip)
        assert first_import["review_status"] == "needs_review"
        path = Path(first_import["path"])
        assert path.relative_to(vault / VAULT_PATH).parts[0] == "转录"
        note = path / "note.md"
        assert f'source_id: "{FIRST}"' in note.read_text()
        original = note.read_text() + "\n我的手工补充\n"
        note.write_text(original)
        assert local_import(pending_zip)["status"] == "unchanged"

        review = review_document(draft_for(settings, FIRST, tmp_path))
        review["sections"][0]["start_seconds"] = 0.125
        with pytest.raises(StageError, match="review_section_start_needs_evidence_time"):
            save_review(settings, FIRST, json.dumps(review).encode())
        review["sections"][0]["start_seconds"] = 0.0
        review["sections"].append({"title": "兼容旧章节", "text": "正文"})
        review["sections"].append({"title": "候选帧位置", "text": "正文", "start_seconds": 1.0})
        save_review(settings, FIRST, json.dumps(review).encode())
        detail = client.get(f"/api/articles/{FIRST}").json()
        assert detail["sections"][0]["start_seconds"] == 0.0 and "start_seconds" not in detail["sections"][1]
        assert detail["sections"][2]["start_seconds"] == 1.0
        fresh = client.get(endpoint, headers={"If-None-Match": old.headers["etag"]})
        assert fresh.status_code == 200 and fresh.headers["etag"] != old.headers["etag"]
        reviewed_zip.write_bytes(fresh.content)

    revision = Path(local_import(reviewed_zip)["path"])
    assert revision.parent == path / "版本"
    assert note.read_text() == original
    assert (revision / "transcript.srt").read_bytes() == SRT
    evidence = json.loads((revision / "evidence.json").read_bytes())
    assert evidence["source"]["id"] == FIRST
    assert evidence["summary"] == review["summary"] and evidence["sections"] == detail["sections"]
    assert evidence["body_markdown"] == review["body_markdown"] and evidence["claims"] == detail["claims"]
    assert "0.000s" in (revision / "note.md").read_text()
    assert "Generated test transcript." in (revision / "note.md").read_text()
    receipt = json.loads((revision / RECEIPT).read_bytes())
    assert receipt["evidence_hash"] == json.loads((path / RECEIPT).read_bytes())["evidence_hash"]
    assert all(push.sha256((revision / name).read_bytes()) == value for name, value in receipt["file_hashes"].items())
    assert local_import(reviewed_zip)["status"] == "unchanged"
    assert len(list((path / "版本").iterdir())) == 1


def test_same_origin_pull_revalidates_and_error_bundles_do_not_publish(settings, fixture_media, tmp_path):
    stage_material(settings, [FIRST, SECOND], fixture_media)
    root = tmp_path / "vault" / VAULT_PATH
    root.mkdir(parents=True)
    native = root / "AI学习" / SECOND
    native.mkdir(parents=True)
    (native / "note.md").write_text("旧精读")
    interrupted = tmp_path / "vault" / ".reading-import-interrupted" / FIRST
    interrupted.mkdir(parents=True)
    (interrupted / "note.md").write_text("上次中断时的暂存")
    found = inventory(root)
    assert FIRST not in found
    requests_made = []

    class Response:
        def __init__(self, response):
            self.response = response
            self.status_code = response.status_code
            self.headers = response.headers

        def __enter__(self):
            return self

        def __exit__(self, *_):
            pass

        def json(self):
            return self.response.json()

        def iter_content(self, **_):
            yield self.response.content

    with TestClient(create_app(settings), base_url=ORIGIN) as client:
        class Session:
            def post(self, url, *, json, headers, allow_redirects, **_):
                assert url == ORIGIN + "/api/session" and not allow_redirects
                return Response(client.post(url, json=json, headers=headers))

            def get(self, url, *, allow_redirects, headers=None, **_):
                assert url.startswith(ORIGIN + "/api/exports") and not allow_redirects
                response = client.get(url, headers=headers)
                requests_made.append((url, response.status_code))
                return Response(response)

        session = Session()
        assert [x["status"] for x in pull(session, root, found, ORIGIN, PASSWORD, set())] == ["imported", "existing_source"]
        assert (native / "note.md").read_text() == "旧精读"
        assert [x["status"] for x in pull(session, root, found, ORIGIN, PASSWORD, {FIRST})] == ["unchanged"]
        assert requests_made[-1] == (ORIGIN + f"/api/exports/{FIRST}", 304)
        assert (ORIGIN + f"/api/exports/{SECOND}", 200) not in requests_made
        raw = client.get(f"/api/exports/{FIRST}").content
        with pytest.raises(StageError, match="archive_source_mismatch"):
            load_package(io.BytesIO(raw), video_id=SECOND)
    corrupt = tmp_path / "partial.zip"
    corrupt.write_bytes(raw[:len(raw) // 2])
    hostile = tmp_path / "hostile.zip"
    with ZipFile(io.BytesIO(raw)) as source, ZipFile(hostile, "w") as archive:
        for name in source.namelist():
            archive.writestr(name, source.read(name))
        archive.writestr("../escape.md", "unsafe")
    symlinked = tmp_path / "symlink.zip"
    with ZipFile(io.BytesIO(raw)) as source, ZipFile(symlinked, "w") as archive:
        for name in source.namelist():
            member = ZipInfo(name)
            if name.endswith(".jpg"):
                member.external_attr = 0o120777 << 16
            archive.writestr(member, source.read(name))
    valid = tmp_path / "valid.zip"
    valid.write_bytes(raw)
    run = subprocess.run(
        [sys.executable, "-m", "reading.obsidian_import", "--vault", str(tmp_path / "vault"), str(corrupt),
         str(hostile), str(symlinked), str(valid)], capture_output=True,
    )
    assert run.returncode == 1
    assert [row.get("error") for row in json.loads(run.stdout)["results"]] == [
        "BadZipFile", "unsafe_archive_member", "unsafe_archive_member", None,
    ]
    assert json.loads(run.stdout)["results"][-1]["status"] == "unchanged"
    assert not list(tmp_path.rglob("escape.md"))
    assert len(list(root.rglob(RECEIPT))) == 1
    assert (interrupted / "note.md").read_text() == "上次中断时的暂存"


def test_push_filters_new_unread_deduplicates_retries_and_expires(settings, fixture_media, monkeypatch, tmp_path):
    ids = [str(int(FIRST) + i) for i in range(6)]
    stage_material(settings, ids, fixture_media)
    for video_id in ids[1:]:
        save_review(settings, video_id, json.dumps(review_document(draft_for(settings, video_id, tmp_path))).encode())
    with TestClient(create_app(settings), base_url=ORIGIN) as client:
        login(client)
        for host in ["localhost", "web.push.apple.com.evil.invalid", "web.push.apple.com@127.0.0.1", "web.push.apple.com:443"]:
            assert subscribe(client, host=host).status_code == 422
        for endpoint in ["success", "retry", "gone", "missing", "removed", "uncertain"]:
            assert subscribe(client, endpoint).status_code == 204
            assert subscribe(client, endpoint).status_code == 204
        assert client.request("DELETE", "/api/push/subscriptions", headers=WRITE, json={
            "endpoint": "https://web.push.apple.com/v1/removed",
        }).status_code == 204
        assert client.post(f"/api/articles/{ids[1]}/read", headers=WRITE, json={}).status_code == 200
        calls = []

        def transport(subscription, payload):
            suffix = subscription["endpoint"].split("/")[-1]
            calls.append(suffix)
            assert payload["article_ids"] == ids[2:5]
            return {
                "success": 201, "retry": 503 if calls.count("retry") == 1 else 201,
                "gone": 410, "missing": 404, "uncertain": None,
            }[suffix]

        day = push.local_day(settings)
        assert push.send_daily(settings, day, transport) == {
            "date": day, "article_ids": ids[2:5], "sent": 1, "failed": 1, "removed": 2, "uncertain": 1,
        }
        assert push.send_daily(settings, day, transport)["sent"] == 1
        assert push.send_daily(settings, day, lambda *_: pytest.fail("duplicate push"))["sent"] == 0
        assert sorted(calls) == ["gone", "missing", "retry", "retry", "success", "uncertain"]
        assert [a["id"] for a in client.get("/api/today").json()["articles"]] == ids[2:5]
        with connect(settings) as db:
            assert db.execute("SELECT count(*) FROM subscriptions").fetchone()[0] == 3
        tomorrow = (date.fromisoformat(day) + timedelta(days=1)).isoformat()
        monkeypatch.setattr(push, "local_day", lambda _: tomorrow)
        assert push.send_daily(settings, tomorrow, lambda _sub, _payload: 201)["article_ids"] == [ids[5]]
        following = (date.fromisoformat(tomorrow) + timedelta(days=1)).isoformat()
        monkeypatch.setattr(push, "local_day", lambda _: following)
        assert push.send_daily(settings, following, lambda *_: pytest.fail("empty push"))["article_ids"] == []


def test_push_adapter_is_offline_and_follows_no_redirect(settings, monkeypatch):
    monkeypatch.setattr(push, "key_for", lambda _cfg: ec.derive_private_key(1, ec.SECP256R1()))
    settings = replace(settings, vapid_subject="https://reading.example.test/contact")
    endpoint = "https://web.push.apple.com/v1/fixture"

    def mock_request(session, method, url, **kwargs):
        assert not session.trust_env and kwargs["allow_redirects"] is False
        assert method == "POST" and url == endpoint
        headers = {k.lower(): v for k, v in kwargs["headers"].items()}
        assert headers["topic"] == "douyin-20261101" and headers["content-encoding"] == "aes128gcm"
        jwt, key = headers["authorization"].removeprefix("vapid t=").split(",k=")
        claims = json.loads(base64.urlsafe_b64decode(jwt.split(".")[1] + "==="))
        assert claims["sub"] == settings.vapid_subject
        assert claims["aud"] == "https://web.push.apple.com"
        assert key == push.encode_key(POINT)
        response = push.requests.Response()
        response.status_code = 201
        response._content = b""
        return response

    monkeypatch.setattr(push.requests.Session, "request", mock_request)
    subscription = {"endpoint": endpoint, "keys": {
        "p256dh": push.encode_key(POINT), "auth": push.encode_key(b"0" * 16),
    }}
    assert push.open_transport(settings)(subscription, {"date": "2026-11-01"}) == 201
