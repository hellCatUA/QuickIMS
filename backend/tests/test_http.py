"""HTTP behaviour that matters behind a reverse proxy: HEAD, missing static files, the service worker,
/api/docs, and the X-QuickIMS mark on QuickIMS's own responses."""

from __future__ import annotations

import base64
import hashlib
import re

import pytest
from fastapi.testclient import TestClient

from app.config import load_boot_settings
from app.main import create_app

ASSET = "assets/index-abc123.js"


@pytest.fixture
def web(tmp_path, make_app, monkeypatch):  # make_app: clean environment
    monkeypatch.delenv("API_DOCS", raising=False)
    static = tmp_path / "static"
    (static / "assets").mkdir(parents=True)
    (static / "index.html").write_text("<!doctype html><title>QuickIMS</title><div id=app></div>")
    (static / "sw.js").write_text("// generated at build time\nconst VERSION = 'abc';\n")
    (static / "manifest.webmanifest").write_text('{"name": "QuickIMS"}')
    (static / ASSET).write_text("console.log('QuickIMS');\n" * 200)
    (static / "icon.svg").write_text("<svg xmlns='http://www.w3.org/2000/svg'/>")

    def factory():
        boot = load_boot_settings(tmp_path / "data", env={})
        boot.static_dir = static
        return create_app(boot)

    return factory


@pytest.fixture
def site(web):
    with TestClient(web()) as c:
        yield c


@pytest.mark.parametrize("path", ["/healthz", "/", "/login", "/items/12", f"/{ASSET}", "/sw.js", "/sw",
                                  "/manifest.webmanifest", "/icon.svg", "/api/auth/config"])
def test_head_answers_like_get(site, path):
    got = site.get(path)
    head = site.head(path)
    assert got.status_code == 200 and head.status_code == 200, path
    assert head.content == b""
    for name in ("content-type", "content-length", "cache-control", "x-quickims"):
        assert head.headers.get(name) == got.headers.get(name), (path, name)


def test_head_of_large_file(site, tmp_path):
    # like curl -I (no Accept-Encoding): the real size, no body
    big = tmp_path / "static" / "assets" / "big-123.wasm"
    big.write_bytes(b"\0" * (3 * 1024 * 1024))
    head = site.head("/assets/big-123.wasm", headers={"Accept-Encoding": "identity"})
    assert head.status_code == 200 and head.content == b""
    assert head.headers["content-length"] == str(3 * 1024 * 1024)
    assert head.headers["content-type"] == "application/wasm"


def test_head_of_unknown_api_path_and_post_route(site):
    r = site.head("/api/does-not-exist")
    assert r.status_code == 404 and r.content == b""
    # a POST-only route answers HEAD like GET
    assert site.head("/api/auth/logout").status_code == site.get("/api/auth/logout").status_code


@pytest.mark.parametrize("path", ["/assets/index-OLDHASH.js", "/assets/ItemsView-OLD.css", "/assets/missing",
                                  "/favicon.ico", "/robots.txt", "/apple-touch-icon.png", "/settings/x.map"])
def test_missing_files_are_404_not_the_app(site, path):
    r = site.get(path)
    assert r.status_code == 404, path
    assert r.headers["cache-control"] == "no-store"
    assert "text/html" not in r.headers["content-type"]
    assert site.head(path).status_code == 404


@pytest.mark.parametrize("path", ["/", "/items/12", "/scan", "/settings/system", "/login", "/me/scanner"])
def test_app_routes_get_index_html(site, path):
    r = site.get(path, params={"code": "http://example.com/x"} if path == "/scan" else None)
    assert r.status_code == 200 and "text/html" in r.headers["content-type"]
    assert r.headers["cache-control"] == "no-cache"
    assert "<div id=app>" in r.text


def test_cache_headers_of_static_files(site):
    assert site.get(f"/{ASSET}").headers["cache-control"] == "public, max-age=31536000, immutable"
    assert site.get("/sw.js").headers["cache-control"] == "no-cache"
    assert site.get("/manifest.webmanifest").headers["cache-control"] == "no-cache"
    assert site.get("/icon.svg").headers["cache-control"] == "public, max-age=3600"


def test_service_worker_also_served_without_extension(site):
    # registered as /sw: a proxy cache for *.js (NPM "Cache Assets") never matches it
    a, b = site.get("/sw"), site.get("/sw.js")
    assert a.status_code == 200 and a.content == b.content
    assert a.headers["content-type"].startswith("text/javascript")
    assert a.headers["cache-control"] == "no-cache"


def test_api_docs_off_by_default(site):
    for path in ("/api/docs", "/api/openapi.json", "/api/redoc", "/docs", "/openapi.json"):
        r = site.get(path)
        assert "swagger" not in r.text.lower() and '"openapi"' not in r.text, path
    assert site.get("/api/docs").status_code == 404
    assert site.get("/api/openapi.json").status_code == 404


def test_api_docs_with_api_docs_flag(web, monkeypatch):
    monkeypatch.setenv("API_DOCS", "true")
    with TestClient(web()) as c:
        page = c.get("/api/docs")
        assert page.status_code == 200 and "text/html" in page.headers["content-type"]
        csp = page.headers["content-security-policy"]
        # the route's own policy, not the app's: Swagger UI's pinned files and exactly its inline script
        assert "https://cdn.jsdelivr.net/npm/swagger-ui-dist@5.34.1/swagger-ui-bundle.js" in csp
        assert "unsafe-eval" not in csp and "script-src 'self' 'wasm-unsafe-eval'" not in csp
        inline = re.findall(r"<script>(.*?)</script>", page.text, re.S)
        assert len(inline) == 1
        digest = base64.b64encode(hashlib.sha256(inline[0].encode()).digest()).decode()
        assert f"'sha256-{digest}'" in csp
        assert re.findall(r'integrity="(sha384-[^"]+)"', page.text) == [
            "sha384-4c3vsE5f+trhFyHrFrLM1fFGUn531NIaC7dcqEWIJdoRQJ5CkJbSuSCwXLpaS1KF",
            "sha384-XFYN47VzPiDY6qPtxYKg0nqUeW/upo20xf1j2SUE7gT/i35FJB4cuS/71Iegzk8Z",
        ]
        spec = c.get("/api/openapi.json")
        assert spec.status_code == 200 and spec.json()["info"]["title"] == "QuickIMS"


def test_own_responses_are_marked(site):
    # the web app tells QuickIMS's own errors from a reverse proxy's 502/503/504 pages by this header
    for r in (site.get("/healthz"), site.get("/api/does-not-exist"), site.get("/assets/missing.js"),
              site.get("/api/me"), site.post("/api/auth/login", json={"username": "x", "password": "y"})):
        assert r.headers.get("x-quickims"), (r.request.url, r.status_code)


def test_printer_502_is_quickims_json_with_the_mark(admin):
    p = admin.post("/api/printers", json={"name": "Gone", "kind": "zpl_tcp", "host": "127.0.0.1", "port": 1}).json()
    r = admin.post("/api/labels/blank", json={"count": 1, "printer_id": p["id"]})
    assert r.status_code == 502 and r.json()["detail"]
    assert r.headers.get("x-quickims") and r.headers["content-type"].startswith("application/json")
