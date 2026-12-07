import hashlib
import hmac
import json
import secrets
import time
from contextlib import asynccontextmanager
from sqlite3 import Row
from typing import Annotated

from fastapi import FastAPI, HTTPException, Request, Response
from fastapi import Path as RoutePath
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, ConfigDict, Field, StrictBool, StrictStr, StringConstraints, field_validator

from .articles import active_review, article_detail, article_summary, asset, export_article, sha256
from .errors import StageError
from .config import Settings, VIDEO_ID
from .push import Endpoint, Subscription, local_day, public_key
from .store import connect, initialize, now

COOKIE = "reading_session"
SESSION_SECONDS = 30 * 86400
ArticleID = Annotated[str, RoutePath(pattern=f"^{VIDEO_ID.pattern}$")]
ClassificationName = Annotated[StrictStr, StringConstraints(strip_whitespace=True)]


class Login(BaseModel):
    password: str = Field(min_length=1, max_length=1024)


class ReadState(BaseModel):
    model_config = ConfigDict(extra="forbid")
    read: StrictBool


class Classification(BaseModel):
    model_config = ConfigDict(extra="forbid")
    category: Annotated[ClassificationName, Field(max_length=40)] | None
    tags: list[Annotated[ClassificationName, Field(max_length=32)]]

    @field_validator("category")
    @classmethod
    def normalize_category(cls, value: str | None) -> str | None:
        return value or None

    @field_validator("tags")
    @classmethod
    def normalize_tags(cls, values: list[str]) -> list[str]:
        tags: dict[str, str] = {}
        for tag in values:
            if tag:
                tags.setdefault(tag.casefold(), tag)
        if len(tags) > 12:
            raise ValueError("too_many_tags")
        return list(tags.values())


def classification_fields(row: Row) -> dict[str, str | None | list[str]]:
    return {"category": row["category"], "tags": json.loads(row["tags"])}


def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or Settings.from_env()

    @asynccontextmanager
    async def lifespan(_app):
        initialize(settings)
        yield

    app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None, redirect_slashes=False)
    secure_cookie = settings.origin.startswith("https://")

    def session_digest(token: str) -> str:
        return hmac.new(settings.owner_password.encode(), token.encode(), hashlib.sha256).hexdigest()

    @app.middleware("http")
    async def private_api(request: Request, call_next):
        route = (request.method, request.url.path)
        if route[0] not in {"GET", "HEAD", "OPTIONS"}:
            if request.headers.get("origin") != settings.origin:
                return JSONResponse({"detail": "origin_forbidden"}, status_code=403)
            bodyless_delete = route[0] == "DELETE" and route[1].startswith("/api/articles/")
            if not bodyless_delete and request.headers.get("content-type", "").partition(";")[0].strip().lower() != "application/json":
                return JSONResponse({"detail": "json_required"}, status_code=415)
        if route not in {("GET", "/healthz"), ("POST", "/api/session")}:
            token = request.cookies.get(COOKIE, "")
            authorized = False
            if settings.owner_password and len(token) == 43:
                with connect(settings) as db:
                    authorized = db.execute(
                        "SELECT 1 FROM sessions WHERE digest = ? AND expires > ?",
                        (session_digest(token), int(time.time())),
                    ).fetchone() is not None
            if not authorized:
                return JSONResponse({"detail": "authentication_required"}, status_code=401, headers={"Cache-Control": "no-store"})
        response = await call_next(request)
        response.headers["Cache-Control"] = "no-store"
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Cross-Origin-Resource-Policy"] = "same-origin"
        return response

    @app.exception_handler(RequestValidationError)
    async def invalid_request(_request, _error):
        return JSONResponse({"detail": "invalid_request"}, status_code=422)

    @app.get("/healthz")
    def health():
        with connect(settings) as db:
            db.execute("SELECT 1 FROM favorites LIMIT 1").fetchone()
        return {"status": "ok"}

    @app.post("/api/session")
    def login(payload: Login, request: Request, response: Response):
        if not settings.owner_password:
            raise HTTPException(503, "owner_login_unconfigured")
        if not hmac.compare_digest(payload.password.encode(), settings.owner_password.encode()):
            raise HTTPException(401, "invalid_credentials")
        token = secrets.token_urlsafe(32)
        clock = int(time.time())
        with connect(settings) as db:
            db.execute("DELETE FROM sessions WHERE expires <= ? OR digest = ?", (
                clock, session_digest(request.cookies.get(COOKIE, "")),
            ))
            db.execute("INSERT INTO sessions (digest, expires) VALUES (?, ?)", (session_digest(token), clock + SESSION_SECONDS))
        response.set_cookie(COOKIE, token, max_age=SESSION_SECONDS, secure=secure_cookie, httponly=True, samesite="strict")
        return {"authenticated": True}

    @app.get("/api/session")
    def session():
        return {"authenticated": True}

    @app.delete("/api/session", status_code=204)
    def logout(request: Request):
        with connect(settings) as db:
            db.execute("DELETE FROM sessions WHERE digest = ?", (session_digest(request.cookies[COOKIE]),))
        response = Response(status_code=204)
        response.delete_cookie(COOKIE, secure=secure_cookie, httponly=True, samesite="strict")
        return response

    def get_article(video_id: str):
        with connect(settings) as db:
            row = db.execute(
                "SELECT * FROM reading_favorites_with_classification WHERE id = ?", (video_id,),
            ).fetchone()
        if row is None:
            raise HTTPException(404, "article_not_found")
        return row

    def reading_summary(row: Row) -> dict:
        return article_summary(row, active_review(settings, row)) | classification_fields(row)

    @app.get("/api/today")
    def today():
        day = local_day(settings)
        with connect(settings) as db:
            rows = db.execute(
                """
                SELECT f.* FROM reading_favorites_with_classification f
                LEFT JOIN batch_articles b ON b.article_id = f.id AND b.day = ?
                WHERE b.day IS NOT NULL OR (f.read_at IS NULL AND f.stage IN ('transcribed', 'material_ready'))
                ORDER BY b.day IS NULL, b.position, f.article IS NULL AND f.draft IS NULL, f.generation DESC, f.position
                LIMIT 3
                """, (day,),
            ).fetchall()
        return {"date": day, "articles": [reading_summary(row) for row in rows]}

    @app.get("/api/library")
    def library():
        with connect(settings) as db:
            rows = db.execute(
                """
                SELECT * FROM reading_favorites_with_classification WHERE stage IN ('transcribed', 'material_ready')
                ORDER BY article IS NULL AND draft IS NULL, generation DESC, position ASC
                """,
            ).fetchall()
        return {
            "date": local_day(settings),
            "articles": [reading_summary(row) for row in rows],
        }

    @app.get("/api/articles/{video_id}")
    def article(video_id: ArticleID):
        row = get_article(video_id)
        return article_detail(settings, row) | classification_fields(row)

    @app.patch("/api/articles/{video_id}/classification")
    def set_classification(video_id: ArticleID, payload: Classification):
        with connect(settings) as db:
            row = db.execute(
                """
                INSERT INTO article_classifications (id, category, tags)
                SELECT id, ?, ? FROM reading_favorites WHERE id = ?
                ON CONFLICT(id) DO UPDATE SET category = excluded.category, tags = excluded.tags
                RETURNING category, tags
                """, (payload.category, json.dumps(payload.tags, ensure_ascii=False), video_id),
            ).fetchone()
        if row is None:
            raise HTTPException(404, "article_not_found")
        return classification_fields(row)

    def set_read(video_id: str, read: bool):
        with connect(settings) as db:
            row = db.execute(
                """
                UPDATE favorites SET read_at = CASE WHEN ? THEN coalesce(read_at, ?) ELSE NULL END
                WHERE id = (SELECT id FROM active_favorites WHERE id = ?) RETURNING read_at
                """, (read, now(), video_id),
            ).fetchone()
        if row is None:
            raise HTTPException(404, "article_not_found")
        return row["read_at"]

    @app.post("/api/articles/{video_id}/read")
    def mark_read(video_id: ArticleID):
        return {"id": video_id, "read": True, "read_at": set_read(video_id, True)}

    @app.patch("/api/articles/{video_id}/read")
    def read_state(video_id: ArticleID, payload: ReadState):
        return {"read": set_read(video_id, payload.read) is not None}

    @app.delete("/api/articles/{video_id}", status_code=204)
    def remove_article(video_id: ArticleID):
        with connect(settings) as db:
            db.execute(
                """
                INSERT INTO removed_articles (id, removed_at)
                SELECT id, ? FROM favorites WHERE id = ?
                ON CONFLICT(id) DO NOTHING
                """, (now(), video_id),
            )
            exists = db.execute("SELECT 1 FROM removed_articles WHERE id = ?", (video_id,)).fetchone()
        if exists is None:
            raise HTTPException(404, "article_not_found")
        return Response(status_code=204)

    @app.api_route("/api/articles/{video_id}/assets/{name}", methods=["GET", "HEAD"])
    def article_asset(video_id: ArticleID, name: str):
        get_article(video_id)
        target = asset(settings.job(video_id), name)
        if target is None:
            raise HTTPException(404, "asset_not_found")
        media_type = {
            ".mp4": "video/mp4", ".jpg": "image/jpeg", ".png": "image/png", ".webp": "image/webp",
            ".srt": "text/plain; charset=utf-8",
        }[target.suffix]
        return FileResponse(target, media_type=media_type)

    @app.get("/api/push/key")
    def key():
        try:
            return {"public_key": public_key(settings)}
        except StageError:
            raise HTTPException(503, "push_unavailable") from None

    @app.post("/api/push/subscriptions", status_code=204)
    def subscribe(payload: Subscription):
        with connect(settings) as db:
            db.execute(
                """
                INSERT INTO subscriptions (endpoint, p256dh, auth) VALUES (?, ?, ?)
                ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth
                """, (payload.endpoint, payload.keys.p256dh, payload.keys.auth),
            )
        return Response(status_code=204)

    @app.delete("/api/push/subscriptions", status_code=204)
    def unsubscribe(payload: Endpoint):
        with connect(settings) as db:
            db.execute("DELETE FROM subscriptions WHERE endpoint = ?", (payload.endpoint,))
        return Response(status_code=204)

    @app.get("/api/exports")
    def export_list():
        with connect(settings) as db:
            rows = db.execute(
                "SELECT * FROM reading_favorites WHERE stage = 'material_ready' ORDER BY generation DESC, position",
            ).fetchall()
        return {"exports": [
            article_summary(row, active_review(settings, row)) | {"url": f'/api/exports/{row["id"]}'}
            for row in rows
        ]}

    @app.get("/api/exports/{video_id}")
    def download_export(video_id: ArticleID, request: Request):
        row = get_article(video_id)
        if row["stage"] != "material_ready":
            raise HTTPException(409, "export_pending")
        try:
            archive = export_article(settings, row)
        except FileNotFoundError:
            raise HTTPException(409, "export_material_missing") from None
        filename = f"douyin-{video_id}.zip"
        etag = f'"{sha256(archive)}"'
        validators = {value.strip() for value in request.headers.get("if-none-match", "").split(",")}
        if etag in validators or "*" in validators:
            return Response(status_code=304, headers={"ETag": etag})
        return Response(archive, media_type="application/zip", headers={
            "Content-Disposition": f'attachment; filename="{filename}"', "ETag": etag,
        })

    return app
