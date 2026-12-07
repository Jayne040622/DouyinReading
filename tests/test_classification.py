import json

from fastapi.testclient import TestClient

from reading.api import COOKIE, create_app
from reading.articles import save_review
from reading.backfill import apply_backfill
from reading.store import connect
from test_backend import (
    FIRST, ORIGIN, SECOND, WRITE, draft_for, fixture_media, login, review_document, seed_favorites, settings, stage_material,
)
from test_backfill import EXCLUDED, fixture_manifest

ARTICLE = f"/api/articles/{FIRST}"
CLASSIFICATION = f"{ARTICLE}/classification"
EMPTY = {"category": None, "tags": []}


def assert_classification(client, expected):
    detail = client.get(ARTICLE)
    assert detail.status_code == 200
    library = client.get("/api/library").json()["articles"]
    today = client.get("/api/today").json()["articles"]
    for article in (detail.json(), library[0], today[0]):
        assert article["id"] == FIRST
        assert {field: article[field] for field in expected} == expected


def test_legacy_database_upgrades_on_startup_and_classification_survives_restart(settings):
    seed_favorites(settings, [FIRST, SECOND])
    with TestClient(create_app(settings), base_url=ORIGIN) as client:
        login(client)
        legacy_cookie = client.cookies.get(COOKIE)
    with connect(settings) as db:
        db.execute("DROP VIEW reading_favorites_with_classification")
        db.execute("DROP TABLE article_classifications")
        db.execute("UPDATE favorites SET stage = 'transcribed'")
        db.execute("UPDATE favorites SET read_at = '2026-11-01T12:00:00+00:00' WHERE id = ?", (SECOND,))

    tags = ["AI", "Straße", "<b>中文</b>", *[f"标签{i}" for i in range(9)]]
    expected = {"category": "产品学习", "tags": tags}
    with TestClient(create_app(settings), base_url=ORIGIN) as client:
        client.cookies.set(COOKIE, legacy_cookie)
        assert_classification(client, EMPTY)
        assert client.get(f"/api/articles/{SECOND}").json()["read_at"] == "2026-11-01T12:00:00+00:00"
        response = client.patch(CLASSIFICATION, headers=WRITE, json={
            "category": "\u3000产品学习 \t", "tags": [" AI ", "ai", "", " \u3000", " Straße ", "STRASSE", *tags[2:]],
        })
        assert response.status_code == 200 and response.json() == expected
        assert response.headers["cache-control"] == "no-store"
        assert_classification(client, expected)

    with TestClient(create_app(settings), base_url=ORIGIN) as client:
        login(client)
        assert client.cookies.get(COOKIE) != legacy_cookie
        assert_classification(client, expected)
        assert client.patch(CLASSIFICATION, headers=WRITE, json={"category": " \t", "tags": []}).json() == EMPTY
        assert_classification(client, EMPTY)


def test_classification_rejects_invalid_input_and_requires_session(settings):
    seed_favorites(settings, [FIRST])
    with connect(settings) as db:
        db.execute("UPDATE favorites SET stage = 'transcribed'")
    with TestClient(create_app(settings), base_url=ORIGIN) as client:
        denied = client.patch(CLASSIFICATION, headers=WRITE, json=EMPTY)
        assert denied.status_code == 401 and denied.json() == {"detail": "authentication_required"}
        assert denied.headers["cache-control"] == "no-store"
        login(client)
        assert client.patch(CLASSIFICATION, json=EMPTY).status_code == 403
        assert client.patch(CLASSIFICATION, headers={"origin": ORIGIN}, content="{}").status_code == 415

        expected = {"category": "阅" * 40, "tags": ["📚" * 32]}
        assert client.patch(CLASSIFICATION, headers=WRITE, json={
            "category": f" {expected['category']} ", "tags": [f" {expected['tags'][0]} "],
        }).json() == expected
        for invalid in (
            {"category": None}, {"tags": []}, {"category": False, "tags": []},
            {"category": None, "tags": None}, {"category": None, "tags": "tag"},
            {"category": None, "tags": [1]}, {"category": None, "tags": [None]},
            {"category": None, "tags": [], "extra": 0},
            {"category": "阅" * 41, "tags": []}, {"category": None, "tags": ["📚" * 33]},
            {"category": None, "tags": [str(i) for i in range(13)]},
        ):
            response = client.patch(CLASSIFICATION, headers=WRITE, json=invalid)
            assert response.status_code == 422 and response.json() == {"detail": "invalid_request"}, invalid
        for invalid in (r'{"category":"\ud800","tags":[]}', r'{"category":null,"tags":["\ud800"]}'):
            response = client.patch(CLASSIFICATION, headers=WRITE, content=invalid)
            assert response.status_code == 422 and response.json() == {"detail": "invalid_request"}
        assert_classification(client, expected)
        assert client.patch(CLASSIFICATION, headers=WRITE, json=EMPTY).json() == EMPTY


def test_reimport_keeps_classification_and_cannot_revive_removed_articles(settings, tmp_path):
    manifest = tmp_path / "manifest.json"
    items = fixture_manifest(tmp_path)
    manifest.write_text(json.dumps(items))
    assert not apply_backfill(settings, manifest)["failures"]

    expected = {"category": "产品学习", "tags": ["重读"]}
    with TestClient(create_app(settings), base_url=ORIGIN) as client:
        login(client)
        for video_id in (EXCLUDED, SECOND):
            response = client.patch(f"/api/articles/{video_id}/classification", headers=WRITE, json=expected)
            assert response.status_code == 404 and response.json() == {"detail": "article_not_found"}
        assert client.patch(CLASSIFICATION, headers=WRITE, json=expected).json() == expected
        items[0]["draft"]["title"] = "重新导入后的标题"
        manifest.write_text(json.dumps(items))
        assert not apply_backfill(settings, manifest)["failures"]
        assert client.get(ARTICLE).json()["title"] == "重新导入后的标题"
        assert_classification(client, expected)

        assert client.delete(ARTICLE, headers={"origin": ORIGIN}).status_code == 204
        assert apply_backfill(settings, manifest)["counts"]["removed"] == 1
        response = client.patch(CLASSIFICATION, headers=WRITE, json=EMPTY)
        assert response.status_code == 404 and response.json() == {"detail": "article_not_found"}
        assert client.get(ARTICLE).status_code == 404
        for route in ("/api/library", "/api/today"):
            assert FIRST not in {article["id"] for article in client.get(route).json()["articles"]}


def test_classification_leaves_export_manifest_zip_and_etag_unchanged(settings, fixture_media, tmp_path):
    assert stage_material(settings, [FIRST], fixture_media) == {"completed": [FIRST], "failures": []}
    review = review_document(draft_for(settings, FIRST, tmp_path))
    review["sections"][0]["start_seconds"] = 0
    save_review(settings, FIRST, json.dumps(review).encode())

    with TestClient(create_app(settings), base_url=ORIGIN) as client:
        login(client)
        endpoint = f"/api/exports/{FIRST}"
        before = client.get(endpoint)
        assert before.status_code == 200
        export_list = client.get("/api/exports").json()
        detail = client.get(ARTICLE).json()
        video = client.get(detail["assets"]["video"], headers={"Range": "bytes=0-15"})
        assert video.status_code == 206
        assert detail["sections"][0]["start_seconds"] == 0

        expected = {"category": "产品学习", "tags": ["重读"]}
        assert client.patch(CLASSIFICATION, headers=WRITE, json=expected).json() == expected
        assert client.get(ARTICLE).json() == detail | expected
        assert client.get("/api/exports").json() == export_list
        after = client.get(endpoint)
        assert after.content == before.content
        assert after.headers["etag"] == before.headers["etag"]
        cached = client.get(endpoint, headers={"If-None-Match": before.headers["etag"]})
        assert cached.status_code == 304 and not cached.content
