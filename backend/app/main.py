from __future__ import annotations

import base64
import hashlib
import json
import logging
import os
import re
from pathlib import Path

from fastapi import Depends, FastAPI, Request
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, Response
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.middleware.gzip import DEFAULT_EXCLUDED_CONTENT_TYPES

from . import __version__
from .auth.oidc import tls_verify as oidc_tls_verify
from .config import BootSettings, load_boot_settings
from .db import make_engine, make_sessionmaker, run_migrations
from .deps import csrf_protect
from .routers import admin, attachments, auth, bootstrap, items, labels, locations, lookup, meta, scan_rules, setup, workflows
from .services.attachments import init_storage
from .services.proxytrust import ProxyMonitor
from .services.seed import seed_if_empty
from .services.sysconfig import ConfigStore
from .services.users import ensure_local_admin

log = logging.getLogger("quickims")

# Every response that QuickIMS itself sends carries this header. The web app uses it to tell its own
# errors (a printer that is unreachable answers 502 with a JSON detail) from the reverse proxy's error
# pages (Nginx Proxy Manager answers 502/504 while QuickIMS is restarting): those mean "offline".
MARKER_HEADER = "X-QuickIMS"


class SecurityHeaders(BaseHTTPMiddleware):
    async def dispatch(self, request: Request, call_next):
        request.app.state.proxy_monitor.observe(request.scope)
        response = await call_next(request)
        cfg = request.app.state.config.get()
        ancestors = " ".join(cfg.frame_ancestors)
        # + the BIXOLON Web Print SDK service of escpos_sdk printers (the page posts print jobs to it)
        connect = " ".join(["'self'", *getattr(request.app.state, "connect_origins", ())])
        if "content-security-policy" not in response.headers:
            response.headers["Content-Security-Policy"] = (
                "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; "
                f"img-src 'self' data: blob:; media-src 'self' blob:; connect-src {connect}; font-src 'self' data:; "
                "worker-src 'self' blob:; manifest-src 'self'; frame-src 'self' blob:; object-src 'none'; "
                f"base-uri 'self'; form-action 'self'; frame-ancestors {ancestors}"
            )
        response.headers.setdefault("X-Content-Type-Options", "nosniff")
        response.headers.setdefault("Referrer-Policy", "same-origin")
        response.headers.setdefault("Permissions-Policy", "camera=(self), microphone=(), geolocation=()")
        response.headers.setdefault(MARKER_HEADER, __version__)
        if request.url.path.startswith("/api/"):
            response.headers.setdefault("Cache-Control", "no-store")
        return response


class _HeadDone(Exception):
    """Raised into the app once a HEAD response is complete, so a file or a stream is not read to the end."""


class HeadAsGet:
    """Answers HEAD like GET, without the body (FastAPI's GET routes do not accept HEAD).

    curl -I, uptime monitors and link checkers then see the real status and headers
    (Content-Length and Content-Type included) of every page, static file, /healthz and API GET.
    """

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or scope["method"] != "HEAD":
            await self.app(scope, receive, send)
            return
        done = False

        async def headers_only(message):
            nonlocal done
            kind = message["type"]
            if kind == "http.response.start":
                await send(message)
            elif kind in ("http.response.body", "http.response.pathsend") and not done:
                done = True
                await send({"type": "http.response.body", "body": b"", "more_body": False})
                if message.get("more_body", False):
                    raise _HeadDone()
            elif done and kind == "http.response.body":
                raise _HeadDone()

        try:
            # a copy: the server keeps its own scope (method HEAD) and sends no body either
            await self.app(dict(scope, method="GET"), receive, headers_only)
        except _HeadDone:
            pass


def _env_flag(name: str) -> bool:
    return os.environ.get(name, "").strip().lower() in ("1", "true", "yes", "on")


# Swagger UI for /api/docs (only with API_DOCS=true). Pinned files from the npm package
# swagger-ui-dist 5.34.1 via jsDelivr, with Subresource Integrity checked against the npm tarball,
# so the browser runs nothing but those exact files.
_SWAGGER = "https://cdn.jsdelivr.net/npm/swagger-ui-dist@5.34.1"
_SWAGGER_JS_SRI = "sha384-XFYN47VzPiDY6qPtxYKg0nqUeW/upo20xf1j2SUE7gT/i35FJB4cuS/71Iegzk8Z"
_SWAGGER_CSS_SRI = "sha384-4c3vsE5f+trhFyHrFrLM1fFGUn531NIaC7dcqEWIJdoRQJ5CkJbSuSCwXLpaS1KF"


def _api_docs_page(openapi_url: str) -> tuple[str, str]:
    """(HTML, Content-Security-Policy) for the Swagger UI page: a policy for this one route."""
    options = json.dumps({"url": openapi_url, "dom_id": "#swagger-ui", "deepLinking": True, "validatorUrl": None})
    # script text is not HTML-decoded: keep "</" out of it instead of escaping, and hash exactly this text
    script = f"SwaggerUIBundle({options});".replace("</", "<\\/")
    digest = base64.b64encode(hashlib.sha256(script.encode()).digest()).decode()
    page = (
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>QuickIMS API</title>"
        "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">"
        f"<link rel=\"icon\" href=\"/icon.svg\"><link rel=\"stylesheet\" href=\"{_SWAGGER}/swagger-ui.css\" "
        f"integrity=\"{_SWAGGER_CSS_SRI}\" crossorigin=\"anonymous\"></head><body><div id=\"swagger-ui\"></div>"
        f"<script src=\"{_SWAGGER}/swagger-ui-bundle.js\" integrity=\"{_SWAGGER_JS_SRI}\" crossorigin=\"anonymous\"></script>"
        f"<script>{script}</script></body></html>"
    )
    csp = (
        f"default-src 'self'; script-src 'self' {_SWAGGER}/swagger-ui-bundle.js 'sha256-{digest}'; "
        f"style-src 'self' 'unsafe-inline' {_SWAGGER}/swagger-ui.css; img-src 'self' data:; connect-src 'self'; "
        "font-src 'self' data:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'"
    )
    return page, csp


_FILE_LIKE = re.compile(r"\.[A-Za-z0-9]+$")


def create_app(boot: BootSettings | None = None) -> FastAPI:
    logging.basicConfig(
        level=os.environ.get("LOG_LEVEL", "INFO").upper(),
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )
    boot = boot or load_boot_settings()
    engine = make_engine(boot.database_url)
    run_migrations(engine)
    SessionLocal = make_sessionmaker(engine)
    init_storage(boot.attachments_dir)
    with SessionLocal() as db:
        seed_if_empty(db, os.environ.get("SEED_PRESET", "lifecycle"))
        if boot.admin_username and boot.admin_password:
            ensure_local_admin(db, boot.admin_username, boot.admin_password)
            log.info("Local administrator '%s' ensured from ADMIN_USERNAME/ADMIN_PASSWORD", boot.admin_username)

    config = ConfigStore(SessionLocal, boot.overrides)

    # /api/docs is off unless API_DOCS=true: nothing links to it, and it publishes the whole API schema.
    docs = _env_flag("API_DOCS")
    openapi_url = "/api/openapi.json" if docs else None
    app = FastAPI(title="QuickIMS", version=__version__, docs_url=None, redoc_url=None, openapi_url=openapi_url)
    app.state.boot = boot
    app.state.engine = engine
    app.state.SessionLocal = SessionLocal
    app.state.config = config
    app.state.proxy_monitor = ProxyMonitor()
    app.state.proxy_monitor.startup_log()
    oidc_tls_verify()  # logs an SSO_CA_BUNDLE that is not there, at start rather than at the first sign-in
    with SessionLocal() as db:
        app.state.connect_origins = labels.sdk_origins(db)

    cfg = config.get()
    if not cfg["setup_completed"]:
        log.warning("=" * 72)
        log.warning("QuickIMS first setup: open the app in a browser and enter this setup token:")
        log.warning("    %s", boot.setup_token)
        log.warning("(also stored in %s)", boot.data_dir / "setup_token")
        log.warning("=" * 72)

    app.add_middleware(SecurityHeaders)
    # the backup is a .tar of photos and PDFs that are compressed already: gzip would only cost CPU time
    app.add_middleware(GZipMiddleware, minimum_size=1024,
                       exclude_content_types=(*DEFAULT_EXCLUDED_CONTENT_TYPES, "application/x-tar"))
    app.add_middleware(HeadAsGet)  # outermost

    protected = [Depends(csrf_protect)]
    for module in (auth, setup, bootstrap, meta, locations, items, lookup, attachments, labels, workflows, scan_rules,
                   admin):
        app.include_router(module.router, dependencies=protected)

    @app.get("/healthz", include_in_schema=False)
    def healthz():
        return {"ok": True, "version": __version__}

    if docs:
        page, csp = _api_docs_page(openapi_url)

        @app.get("/api/docs", include_in_schema=False)
        def api_docs():
            return HTMLResponse(page, headers={"Content-Security-Policy": csp, "Cache-Control": "no-store"})

    @app.api_route("/api/{rest:path}", methods=["GET", "POST", "PUT", "PATCH", "DELETE"], include_in_schema=False)
    def api_not_found(rest: str):
        return JSONResponse({"detail": "Not found"}, status_code=404)

    static_dir: Path | None = boot.static_dir
    if static_dir and (static_dir / "index.html").exists():
        index_file = static_dir / "index.html"
        root = static_dir.resolve()
        worker = root / "sw.js"

        @app.get("/{path:path}", include_in_schema=False)
        def spa(path: str):
            if path == "sw" and worker.is_file():
                # The service worker, registered without a file extension so that a proxy cache for
                # *.js (Nginx Proxy Manager's "Cache Assets") never keeps an old one after an update.
                return FileResponse(worker, media_type="text/javascript", headers={"Cache-Control": "no-cache"})
            if path:
                candidate = (root / path).resolve()
                if candidate.is_file() and root in candidate.parents:
                    if candidate.parent.name == "assets":
                        cache = "public, max-age=31536000, immutable"
                    elif candidate.name in ("sw.js", "manifest.webmanifest"):
                        cache = "no-cache"
                    else:
                        cache = "public, max-age=3600"
                    media = "application/wasm" if candidate.suffix == ".wasm" else None
                    return FileResponse(candidate, media_type=media, headers={"Cache-Control": cache})
                # A file that does not exist (an asset of an older build, /favicon.ico, ...): 404, never
                # index.html - a cache would otherwise keep the page under the .js name.
                if path.startswith("assets/") or _FILE_LIKE.search(path.rsplit("/", 1)[-1]):
                    return Response("Not found", status_code=404, media_type="text/plain",
                                    headers={"Cache-Control": "no-store"})
            return FileResponse(index_file, headers={"Cache-Control": "no-cache"})
    else:

        @app.get("/", include_in_schema=False)
        def no_frontend():
            return Response(
                "QuickIMS API is running, but the web app was not built. Run 'npm run build' in frontend/ "
                "or use the Docker image.",
                media_type="text/plain",
            )

    return app


def get_app() -> FastAPI:  # uvicorn --factory app.main:get_app
    return create_app()
