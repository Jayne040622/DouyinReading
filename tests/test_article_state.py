from fastapi.testclient import TestClient

from reading.api import create_app
from reading.articles import prepare_review
from reading.errors import StageError
from reading.push import local_day, send_daily
from reading.store import connect, initialize

import pytest

from test_backend import FIRST, SECOND, ORIGIN, SRT, WRITE, login, seed_favorites, settings, subscribe


def test_patch_read_persists_and_legacy_route_remains(settings):
    seed_favorites(settings, [FIRST])
    with connect(settings) as db:
        db.execute("UPDATE favorites SET stage = 'transcribed'")
    route = f"/api/articles/{FIRST}/read"
    with TestClient(create_app(settings), base_url=ORIGIN) as client:
        assert client.patch(route, headers=WRITE, json={"read": True}).status_code == 401
        login(client)
        assert client.patch(route, json={"read": True}).status_code == 403
        for invalid in ({}, {"read": "false"}, {"read": 1}, {"read": True, "extra": 1}):
            assert client.patch(route, headers=WRITE, json=invalid).status_code == 422
        assert client.patch(route, headers=WRITE, json={"read": True}).json() == {"read": True}
        stamp = client.post(route, headers=WRITE, json={}).json()["read_at"]
        assert stamp
        assert client.post(route, headers=WRITE, json={}).json()["read_at"] == stamp
        cookie = client.cookies.get("reading_session")
    with TestClient(create_app(settings), base_url=ORIGIN) as client:
        client.cookies.set("reading_session", cookie)
        assert client.get(f"/api/articles/{FIRST}").json()["read_at"] == stamp
        assert client.patch(route, headers=WRITE, json={"read": False}).json() == {"read": False}
        assert client.get("/api/today").json()["articles"][0]["read_at"] is None
        assert client.get(f"/api/articles/{FIRST}").json()["read"] is False


def test_delete_hides_article_and_blocks_review_and_export(settings, tmp_path):
    seed_favorites(settings, [FIRST, SECOND])
    path = settings.job(FIRST) / "transcript.srt"
    path.parent.mkdir(parents=True)
    path.write_bytes(b"original bytes")
    day = local_day(settings)
    with connect(settings) as db:
        db.execute("UPDATE favorites SET stage = 'material_ready' WHERE id = ?", (FIRST,))
        db.execute("INSERT INTO batches VALUES (?)", (day,))
        db.execute("INSERT INTO batch_articles VALUES (?, ?, ?)", (day, FIRST, 0))
    route = f"/api/articles/{FIRST}"
    with TestClient(create_app(settings), base_url=ORIGIN) as client:
        assert client.delete(route, headers={"origin": ORIGIN}).status_code == 401
        login(client)
        assert subscribe(client).status_code == 204
        assert client.delete(route).status_code == 403
        response = client.delete(route, headers={"origin": ORIGIN})
        assert response.status_code == 204 and not response.content
        assert client.delete(route, headers={"origin": ORIGIN}).status_code == 204
        assert client.delete("/api/articles/123456789012", headers={"origin": ORIGIN}).status_code == 404
        assert client.get("/api/today").json()["articles"] == []
        assert client.get("/api/exports").json()["exports"] == []
        for hidden in (route, f"{route}/assets/transcript.srt", f"/api/exports/{FIRST}"):
            assert client.get(hidden).status_code == 404
        assert client.patch(f"{route}/read", headers=WRITE, json={"read": True}).status_code == 404
    assert send_daily(settings, day, lambda *_: pytest.fail("removed article notified"))["article_ids"] == []
    initialize(settings)
    with connect(settings) as db:
        row = db.execute("SELECT title, stage FROM favorites WHERE id = ?", (FIRST,)).fetchone()
        assert (row["title"], row["stage"]) == (None, "material_ready")
        db.execute("UPDATE favorites SET stage = 'queued' WHERE id = ?", (FIRST,))
        db.execute("UPDATE favorites SET stage = 'material_ready' WHERE id = ?", (SECOND,))
    with pytest.raises(StageError, match="review_needs_completed_material"):
        prepare_review(settings, FIRST, tmp_path / "test.zip")
    assert path.read_bytes() == b"original bytes"


def test_library_exposes_all_readable_articles_with_private_cache(settings):
    ids = [str(int(FIRST) + n) for n in range(6)]
    seed_favorites(settings, ids)
    with connect(settings) as db:
        db.execute("UPDATE favorites SET stage = 'transcribed' WHERE id <> ?", (ids[-1],))
    for video_id in ids[:5]:
        path = settings.job(video_id) / "transcript.srt"
        path.parent.mkdir(parents=True)
        path.write_bytes(SRT)
    with TestClient(create_app(settings), base_url=ORIGIN) as client:
        denied = client.get("/api/library")
        assert denied.status_code == 401 and denied.headers["cache-control"] == "no-store"
        login(client)
        response = client.get("/api/library")
        assert response.headers["cache-control"] == "no-store"
        assert response.json()["date"] == local_day(settings)
        articles = response.json()["articles"]
        assert [row["id"] for row in articles] == ids[:5]
        assert all(row["status"] == "needs_review" and "transcript_text" not in row for row in articles)
        assert len(client.get("/api/today").json()["articles"]) == 3
        assert client.delete(f"/api/articles/{ids[1]}", headers={"origin": ORIGIN}).status_code == 204
        assert [row["id"] for row in client.get("/api/library").json()["articles"]] == [ids[0], *ids[2:5]]
