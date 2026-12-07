import json
import sys
from concurrent.futures import ThreadPoolExecutor
from threading import Event

import pytest
from fastapi.testclient import TestClient

from reading import __main__ as worker
from reading import classify
from reading.api import create_app
from reading.errors import StageError
from reading.store import connect
from test_backend import FIRST, ORIGIN, SECOND, WRITE, draft_for, fixture_media, login, review_document, seed_favorites, settings, stage_material
from test_backfill import EXCLUDED, POST, fixture_manifest


def run_worker(settings, monkeypatch, capsys, *args, exit_code=0):
    monkeypatch.setenv("DR_DATA_DIR", str(settings.data_dir))
    monkeypatch.setattr(sys, "argv", ["reading", *map(str, args)])
    assert worker.main() == exit_code
    return json.loads(capsys.readouterr().out)


def rows(settings):
    with connect(settings) as db:
        return {row["id"]: (row["category"], json.loads(row["tags"]))
                for row in db.execute("SELECT * FROM article_classifications")}


def test_import_keeps_media_when_classification_fails(settings, tmp_path, monkeypatch, capsys):
    manifest = tmp_path / "manifest.json"
    items = fixture_manifest(tmp_path)
    items[0]["draft"]["summary"] = "用历史 K 线做量化交易和策略回测。"
    manifest.write_text(json.dumps(items[:1]))

    def fail(*_):
        raise RuntimeError("classification fixture failure")

    with monkeypatch.context() as patch:
        patch.setattr(classify, "classify_article", fail)
        initial = run_worker(settings, patch, capsys, "import", manifest, exit_code=1)
    assert initial["counts"]["reused"] == 1
    assert initial["classification"]["failures"] == [{"id": FIRST, "error": "RuntimeError"}]
    assert not rows(settings)
    assert run_worker(settings, monkeypatch, capsys, "classify")["inserted"] == 1
    assert rows(settings)[FIRST][0] == "投资与量化"
    with connect(settings) as db:
        assert db.execute("SELECT stage FROM favorites").fetchone()[0] == "material_ready"


def test_review_and_material_backfill_add_late_evidence(settings, tmp_path, fixture_media, monkeypatch, capsys):
    assert stage_material(settings, [FIRST], fixture_media)["completed"] == [FIRST]
    with connect(settings) as db:
        db.execute("UPDATE favorites SET author = ? WHERE id = ?", ("量化交易和策略回测", FIRST))
    earlier = run_worker(settings, monkeypatch, capsys, "classify")
    assert earlier["insufficient_evidence"] == 1 and not rows(settings)

    review = review_document(draft_for(settings, FIRST, tmp_path))
    review["summary"] = "用用户访谈核对用户旅程与原型的主要问题。"
    review["sections"] = [{"title": "交互设计", "text": "把界面反馈放进可用性测试。"}]
    document = tmp_path / "review.json"
    document.write_text(json.dumps(review))
    reviewed = run_worker(settings, monkeypatch, capsys, "review", FIRST, document)
    assert reviewed["classification"]["inserted"] == 1
    assert rows(settings)[FIRST][0] == "产品与设计"
    assert "用户研究" in rows(settings)[FIRST][1]

    manifest = tmp_path / "manifest.json"
    items = fixture_manifest(tmp_path)
    post = items[1]
    post["draft"]["summary"] = "用 Obsidian 写知识卡，再接入主题索引。"
    manifest.write_text(json.dumps([post, items[2]]))
    with TestClient(create_app(settings), base_url=ORIGIN) as client:
        login(client)
        before = client.post(f"/api/articles/{FIRST}/read", headers=WRITE, json={}).json()
        exported = client.get(f"/api/exports/{FIRST}")
        result = run_worker(settings, monkeypatch, capsys, "import", manifest)
        assert result["classification"]["inserted"] == 1
        library = {item["id"]: item for item in client.get("/api/library").json()["articles"]}
        assert library[POST]["category"] == "知识管理与学习"
        assert EXCLUDED not in library
        assert library[FIRST]["read_at"] == before["read_at"]
        assert [item["id"] for item in client.get("/api/today").json()["articles"]] == [POST]
        following_export = client.get(f"/api/exports/{FIRST}")
        assert following_export.content == exported.content
        assert following_export.headers["etag"] == exported.headers["etag"]
    assert run_worker(settings, monkeypatch, capsys, "import", manifest)["classification"]["checked"] == 0


def test_automatic_write_preserves_manual_saves_after_snapshot(settings, monkeypatch):
    seed_favorites(settings, [FIRST, SECOND, POST])
    with connect(settings) as db:
        db.execute("UPDATE favorites SET stage = 'transcribed', description = '用模型评测验证工具调用'")

    entered, resume = Event(), Event()
    classify_article = classify.classify_article

    def pause(settings, row):
        entered.set()
        assert resume.wait(5)
        return classify_article(settings, row)

    monkeypatch.setattr(classify, "classify_article", pause)
    with TestClient(create_app(settings), base_url=ORIGIN) as client, ThreadPoolExecutor() as pool:
        login(client)
        run = pool.submit(classify.classify_unassigned, settings)
        try:
            assert entered.wait(5)
            manual = {"category": "手工分类", "tags": ["手工标签"]}
            clear = {"category": None, "tags": []}
            for video_id, value in ((FIRST, manual), (SECOND, clear)):
                assert client.patch(f"/api/articles/{video_id}/classification", headers=WRITE, json=value).json() == value
            assert client.delete(f"/api/articles/{POST}", headers={"origin": ORIGIN}).status_code == 204
        finally:
            resume.set()
        assert run.result(timeout=5) == {
            "checked": 3, "inserted": 0, "insufficient_evidence": 0, "skipped": 3, "failures": [],
        }
    assert rows(settings) == {FIRST: ("手工分类", ["手工标签"]), SECOND: (None, [])}
    assert classify.classify_unassigned(settings)["checked"] == 0


def test_import_preview_and_guarded_apply(settings, tmp_path, monkeypatch, capsys):
    seed_favorites(settings, [FIRST, SECOND, POST, EXCLUDED])
    with connect(settings) as db:
        db.execute("UPDATE favorites SET stage = 'transcribed' WHERE id <> ?", (EXCLUDED,))
    entries = [{"id": video_id, "category": "AI 与智能体", "tags": [" RAG ", "智能体"]}
               for video_id in (FIRST, SECOND, POST, EXCLUDED)]
    manifest = tmp_path / "classifications.json"
    manifest.write_text(json.dumps(entries))
    preview = run_worker(settings, monkeypatch, capsys, "classify-import", manifest)
    assert preview["ids"] == {"ready": [FIRST, SECOND, POST], "inserted": [], "preserved": [], "unavailable": [EXCLUDED]}
    assert not rows(settings)
    manifest.write_text(json.dumps(entries, indent=2))
    assert run_worker(settings, monkeypatch, capsys, "classify-import", manifest, "--apply", preview["sha256"], exit_code=1) == {
        "error": "classification_manifest_changed",
    }
    manifest.write_text(json.dumps(entries))

    with TestClient(create_app(settings), base_url=ORIGIN) as client:
        login(client)
        for video_id, category, tags in ((FIRST, "手工分类", ["手工标签"]), (SECOND, None, [])):
            result = client.patch(f"/api/articles/{video_id}/classification", headers=WRITE,
                                  json={"category": category, "tags": tags})
            assert result.status_code == 200
    applied = run_worker(settings, monkeypatch, capsys, "classify-import", manifest, "--apply", preview["sha256"])
    assert applied["ids"] == {"ready": [], "inserted": [POST], "preserved": [FIRST, SECOND], "unavailable": [EXCLUDED]}
    assert rows(settings) == {FIRST: ("手工分类", ["手工标签"]), SECOND: (None, []), POST: ("AI 与智能体", ["RAG", "智能体"])}
    again = run_worker(settings, monkeypatch, capsys, "classify-import", manifest, "--apply", preview["sha256"])
    assert again["counts"] == {"ready": 0, "inserted": 0, "preserved": 3, "unavailable": 1}


@pytest.mark.parametrize("change", [
    {"id": int(SECOND)}, {"id": "not-an-id"}, {"category": "未列出的分类"}, {"tags": []},
    {"tags": ["RAG", " rag "]}, {"tags": [" "]}, {"tags": ["有\n换行"]}, {"tags": [1]},
    {"tags": ["长" * 33]}, {"tags": ["\ud800"]}, {"extra": "field"}, {"id": FIRST},
])
def test_import_rejects_invalid_array_before_any_write(settings, change):
    seed_favorites(settings, [FIRST, SECOND])
    with connect(settings) as db:
        db.execute("UPDATE favorites SET stage = 'material_ready'")
    first = {"id": FIRST, "category": "AI 与智能体", "tags": ["向量检索"]}
    invalid = json.dumps([first, first | {"id": SECOND} | change]).encode()
    with pytest.raises(StageError, match="invalid_classification_manifest|classification_duplicate_id"):
        classify.import_assignments(settings, invalid, apply_digest=classify.sha256(invalid))
    assert not rows(settings)
