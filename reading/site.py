from pathlib import Path

from starlette.applications import Starlette
from starlette.responses import FileResponse
from starlette.routing import Mount, Route

from .api import create_app as create_api
from .config import Settings

WEB = Path(__file__).resolve().parent.parent / "web"

BASE_HEADERS = {
    "Cache-Control": "no-cache",
    "Content-Security-Policy": (
        "default-src 'self'; "
        "script-src 'self'; "
        "style-src 'self'; "
        "img-src 'self'; "
        "media-src 'self'; "
        "connect-src 'self'; "
        "object-src 'none'; "
        "base-uri 'none'; "
        "frame-ancestors 'none'; "
        "form-action 'self'"
    ),
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Resource-Policy": "same-origin",
}

MEDIA_TYPES = {
    "manifest.webmanifest": "application/manifest+json; charset=utf-8",
    "sw.js": "application/javascript; charset=utf-8",
}

FRONTEND_FILES = (
    ("/", "index.html"),
    ("/app.js", "app.js"),
    ("/style.css", "style.css"),
    ("/manifest.webmanifest", "manifest.webmanifest"),
    ("/sw.js", "sw.js"),
    ("/icon-192.png", "icon-192.png"),
    ("/icon-512.png", "icon-512.png"),
    ("/apple-touch-icon.png", "apple-touch-icon.png"),
)


NO_STORE_SHELL_FILES = frozenset({"index.html", "sw.js", "manifest.webmanifest", "app.js", "style.css"})


def static_file(name: str):
    async def respond(_request):
        headers = dict(BASE_HEADERS)
        if name in NO_STORE_SHELL_FILES:
            headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
        if name == "sw.js":
            headers["Service-Worker-Allowed"] = "/"
        return FileResponse(WEB / name, headers=headers, media_type=MEDIA_TYPES.get(name))

    return respond


def create_app(settings: Settings | None = None) -> Starlette:
    api = create_api(settings)
    return Starlette(
        lifespan=api.router.lifespan_context,
        routes=[
            *(Route(url, static_file(name), methods=["GET", "HEAD"]) for url, name in FRONTEND_FILES),
            Mount("/", app=api),
        ],
    )
