from __future__ import annotations

import logging
import os
from pathlib import Path

from fastapi import Depends, FastAPI, Request
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, JSONResponse, Response
from starlette.middleware.base import BaseHTTPMiddleware

from . import __version__
from .config import BootSettings, load_boot_settings
from .db import make_engine, make_sessionmaker, run_migrations
from .deps import csrf_protect
from .routers import admin, attachments, auth, bootstrap, items, labels, locations, lookup, meta, setup, workflows
from .services.attachments import init_storage
from .services.seed import seed_if_empty
from .services.sysconfig import ConfigStore
from .services.users import ensure_local_admin

log = logging.getLogger("quickims")


class SecurityHeaders(BaseHTTPMiddleware):
    async def dispatch(self, request: Request, call_next):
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
        if request.url.path.startswith("/api/"):
            response.headers.setdefault("Cache-Control", "no-store")
        return response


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

    app = FastAPI(title="QuickIMS", version=__version__, docs_url="/api/docs", openapi_url="/api/openapi.json", redoc_url=None)
    app.state.boot = boot
    app.state.engine = engine
    app.state.SessionLocal = SessionLocal
    app.state.config = config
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
    app.add_middleware(GZipMiddleware, minimum_size=1024)

    protected = [Depends(csrf_protect)]
    for module in (auth, setup, bootstrap, meta, locations, items, lookup, attachments, labels, workflows, admin):
        app.include_router(module.router, dependencies=protected)

    @app.get("/healthz", include_in_schema=False)
    def healthz():
        return {"ok": True, "version": __version__}

    @app.api_route("/api/{rest:path}", methods=["GET", "POST", "PUT", "PATCH", "DELETE"], include_in_schema=False)
    def api_not_found(rest: str):
        return JSONResponse({"detail": "Not found"}, status_code=404)

    static_dir: Path | None = boot.static_dir
    if static_dir and (static_dir / "index.html").exists():
        index_file = static_dir / "index.html"
        root = static_dir.resolve()

        @app.get("/{path:path}", include_in_schema=False)
        def spa(path: str):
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
