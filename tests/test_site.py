import json
from pathlib import Path

from fastapi.testclient import TestClient

from reading.config import Settings
from reading.site import FRONTEND_FILES, WEB, create_app
from reading.store import initialize

ORIGIN = "https://reading.example.test"
PASSWORD = "only-a-local-fixture"


def make_client(tmp_path: Path) -> TestClient:
    settings = Settings(tmp_path / "data", origin=ORIGIN, owner_password=PASSWORD)
    initialize(settings)
    return TestClient(create_app(settings), base_url=ORIGIN)


def test_public_shell_and_private_boundary(tmp_path):
    with make_client(tmp_path) as client:
        assert client.get("/healthz").json() == {"status": "ok"}

        for url, filename in FRONTEND_FILES:
            res = client.get(url)
            assert res.status_code == 200, url
            if filename in {"index.html", "sw.js", "manifest.webmanifest", "app.js", "style.css"}:
                assert res.headers["cache-control"] == "no-cache, no-store, must-revalidate"
            else:
                assert res.headers["cache-control"] == "no-cache"
            assert res.headers["x-content-type-options"] == "nosniff"
            assert res.headers["referrer-policy"] == "no-referrer"
            assert "default-src 'self'" in res.headers["content-security-policy"]
            if filename == "manifest.webmanifest":
                assert "application/manifest+json" in res.headers["content-type"]
            if filename == "sw.js":
                assert res.headers["service-worker-allowed"] == "/"

        # Versioned shell assets resolve cleanly and avoid long-lived cache
        for versioned_url in ("/app.js?v=3", "/style.css?v=3"):
            res = client.get(versioned_url)
            assert res.status_code == 200, versioned_url
            assert res.headers["cache-control"] == "no-cache, no-store, must-revalidate"

        # Private routes remain strictly protected
        for private_path in (
            "/api/session",
            "/api/library",
            "/api/today",
            "/api/articles/9900000000000000107",
            "/api/articles/9900000000000000107/assets/video.mp4",
            "/api/exports",
            "/api/exports/9900000000000000107",
            "/api/push/key",
            "/nonexistent.txt",
        ):
            res = client.get(private_path)
            assert res.status_code == 401, private_path
            assert res.headers["cache-control"] == "no-store"


def test_pwa_manifest_and_frontend_security_hygiene():
    manifest = json.loads((WEB / "manifest.webmanifest").read_text(encoding="utf-8"))
    assert manifest["display"] == "standalone"
    assert manifest["start_url"] == "/"
    assert manifest["scope"] == "/"
    assert len(manifest["icons"]) >= 2
    for icon in manifest["icons"]:
        icon_file = WEB / icon["src"].lstrip("/")
        assert icon_file.is_file() and icon_file.stat().st_size > 100

    app_js = (WEB / "app.js").read_text(encoding="utf-8")
    for forbidden in ("innerHTML", "outerHTML", "insertAdjacentHTML", "document.write"):
        assert forbidden not in app_js
    for required in (
        "pendingSeek",
        "transcript-filter",
        "follow-toggle",
        "start_seconds",
        "字幕摘录",
        'method: "PATCH"',
        'method: "DELETE"',
        "标为已读",
        "标为未读",
        "delete-confirm-dialog",
        "today-filter-bar",
        "today-selection-bar",
        "/api/library",
        "/api/today",
        "LIST_PAGE_SIZE",
        "load-more-btn",
        "scope-switch",
        "今日推荐",
        "全部收藏",
        "visibilitychange",
        "pageshow",
        "hasPendingListInteraction",
        "handleResumeRefresh",
        "RESUME_REFRESH_DEDUPE_MS",
        'cache: "no-store"',
        "/classification",
        "分类和标签",
        "category-filter-select",
        "tag-filter-select",
        "clear-filters-btn",
    ):
        assert required in app_js
    assert 'method: "POST",\n            body: {},\n          });' not in app_js

    index_html = (WEB / "index.html").read_text(encoding="utf-8")
    assert '/app.js?v=3' in index_html
    assert '/style.css?v=3' in index_html

    sw_js = (WEB / "sw.js").read_text(encoding="utf-8")
    assert 'SHELL_VERSION = "3"' in sw_js
    assert "SHELL_PATHS" in sw_js
    assert 'cache: "no-store"' in sw_js
    assert "shell-updated" in sw_js
    assert "notificationclick" in sw_js
    assert "showNotification" in sw_js
