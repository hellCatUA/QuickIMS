from fastapi.testclient import TestClient

from .conftest import PASSWORD


def test_setup_requires_token(client, app):
    st = client.get("/api/setup/status").json()
    assert st["setup_completed"] is False and st["has_admin"] is False
    r = client.post("/api/setup/admin", json={"token": "wrong", "username": "admin", "password": PASSWORD})
    assert r.status_code == 403
    r = client.post("/api/setup/admin", json={"token": app.state.boot.setup_token, "username": "admin", "password": "short"})
    assert r.status_code == 400


def test_setup_creates_admin_once(admin, app):
    me = admin.get("/api/me").json()
    assert me["role"] == "admin" and me["username"] == "admin"
    r = admin.post("/api/setup/admin", json={"token": app.state.boot.setup_token, "username": "x2", "password": PASSWORD})
    assert r.status_code == 409
    assert admin.post("/api/setup/complete").status_code == 200
    assert admin.get("/api/auth/config").json()["setup_completed"] is True


def test_csrf_required_for_writes(admin):
    token = admin.headers.pop("X-CSRF-Token")
    r = admin.post("/api/statuses", json={"name": "Lost", "color": "#ff0000"})
    assert r.status_code == 403
    admin.headers["X-CSRF-Token"] = token
    assert admin.post("/api/statuses", json={"name": "Lost", "color": "#ff0000"}).status_code == 200


def test_cross_origin_write_blocked(admin):
    r = admin.post("/api/statuses", json={"name": "Lost"}, headers={"Origin": "https://evil.example"})
    assert r.status_code == 403


def test_local_login_logout_and_throttle(app, admin):
    with TestClient(app) as anon:
        assert anon.get("/api/me").status_code == 401
        assert anon.post("/api/auth/login", json={"username": "admin", "password": "nope"}).status_code == 401
        r = anon.post("/api/auth/login", json={"username": "admin", "password": PASSWORD})
        assert r.status_code == 200
        me = anon.get("/api/me").json()
        anon.headers["X-CSRF-Token"] = me["csrf_token"]
        assert anon.post("/api/auth/logout").status_code == 200
        assert anon.get("/api/me").status_code == 401
        for _ in range(10):
            anon.post("/api/auth/login", json={"username": "admin", "password": "bad"})
        assert anon.post("/api/auth/login", json={"username": "admin", "password": PASSWORD}).status_code == 429


def test_roles_enforced(app, admin):
    r = admin.post("/api/admin/users", json={"username": "viewer1", "password": PASSWORD, "role": "viewer"})
    assert r.status_code == 200
    with TestClient(app) as v:
        v.post("/api/auth/login", json={"username": "viewer1", "password": PASSWORD})
        v.headers["X-CSRF-Token"] = v.get("/api/me").json()["csrf_token"]
        assert v.get("/api/items").status_code == 200
        assert v.post("/api/locations", json={"name": "X"}).status_code == 403
        assert v.get("/api/admin/system").status_code == 403


def test_last_admin_cannot_be_demoted(admin):
    me = admin.get("/api/me").json()
    r = admin.patch(f"/api/admin/users/{me['id']}", json={"role": "viewer"})
    assert r.status_code == 400


def test_system_config_and_frame_ancestors(admin):
    r = admin.put("/api/admin/system", json={"changes": {
        "public_url": "https://inv.example.com/", "nextcloud_url": "https://cloud.example.com",
        "embed_origins": "https://other.example.org"}})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["settings"]["public_url"]["value"] == "https://inv.example.com"
    assert body["derived"]["redirect_uri"] == "https://inv.example.com/auth/callback"
    assert body["derived"]["cookie"] == {"samesite": "lax", "secure": False, "partitioned": False}  # test client uses http
    cfg = admin.app.state.config.get()
    assert cfg.cookie_attrs(True) == {"samesite": "none", "secure": True, "partitioned": True}
    assert cfg.cookie_attrs(None) == {"samesite": "none", "secure": True, "partitioned": True}
    csp = admin.get("/api/auth/config").headers["content-security-policy"]
    assert "frame-ancestors 'self' https://cloud.example.com https://other.example.org" in csp
    assert admin.put("/api/admin/system", json={"changes": {"public_url": "not a url"}}).status_code == 400


def test_env_override_pins_value(make_app):
    app = make_app({"NEXTCLOUD_URL": "https://nc.example.net", "OIDC_CLIENT_SECRET": "s3cret"})
    with TestClient(app) as c:
        from .conftest import login_admin

        login_admin(c, app)
        s = c.get("/api/admin/system").json()["settings"]
        assert s["nextcloud_url"]["source"] == "env" and s["nextcloud_url"]["value"] == "https://nc.example.net"
        assert s["oidc_client_secret"]["value"] == "" and s["oidc_client_secret"]["is_set"] is True
        r = c.put("/api/admin/system", json={"changes": {"nextcloud_url": "https://changed.example.com"}})
        assert "nextcloud_url" in r.json()["ignored"]


def test_secret_never_returned(admin):
    admin.put("/api/admin/system", json={"changes": {"oidc_client_secret": "topsecret"}})
    s = admin.get("/api/admin/system").json()["settings"]["oidc_client_secret"]
    assert s["value"] == "" and s["is_set"] is True
    # empty value in a form keeps the stored secret
    admin.put("/api/admin/system", json={"changes": {"oidc_client_secret": ""}})
    assert admin.get("/api/admin/system").json()["settings"]["oidc_client_secret"]["is_set"] is True


def _set_cookie_headers(response, name, deletions=False):
    """The Set-Cookie headers for ``name`` that set it (or, with deletions=True, that expire it)."""
    found = [v for k, v in response.headers.multi_items() if k == "set-cookie" and v.startswith(f"{name}=")]
    return [v for v in found if ("max-age=0" in v.lower()) == deletions]


def test_sign_in_cycle_over_https(make_app):
    """Behind the reverse proxy (X-Forwarded-Proto: https) the session cookie is Secure,
    SameSite=None and Partitioned. Starlette only writes Partitioned on Python 3.14+ and raised
    on 3.13 (the Docker image), so setup, sign-in and sign-out all failed with a 500."""
    app = make_app()
    with TestClient(app, base_url="https://inv.example.com", raise_server_exceptions=True) as c:
        r = c.post("/api/setup/admin", json={"token": app.state.boot.setup_token, "username": "https-admin", "password": PASSWORD})
        assert r.status_code == 200, r.text
        (cookie,) = _set_cookie_headers(r, "qims_session")
        attrs = [a.strip().lower() for a in cookie.split(";")]
        for wanted in ("secure", "httponly", "samesite=none", "partitioned", "path=/"):
            assert wanted in attrs, cookie
        me = c.get("/api/me")
        assert me.status_code == 200 and me.json()["role"] == "admin"
        c.headers["X-CSRF-Token"] = me.json()["csrf_token"]

        out = c.post("/api/auth/logout")
        assert out.status_code == 200, out.text
        assert not _set_cookie_headers(out, "qims_session")
        gone = _set_cookie_headers(out, "qims_session", deletions=True)  # the partitioned copy and a plain one
        assert sorted("partitioned" in g.lower() for g in gone) == [False, True], gone
        assert c.get("/api/me").status_code == 401

        assert c.post("/api/auth/login", json={"username": "https-admin", "password": "wrong-pass-1"}).status_code == 401
        r = c.post("/api/auth/login", json={"username": "https-admin", "password": PASSWORD})
        assert r.status_code == 200, r.text
        assert "partitioned" in _set_cookie_headers(r, "qims_session")[0].lower()
        assert c.get("/api/me").status_code == 200


def test_cookie_attributes_follow_settings_over_https(make_app):
    app = make_app({"COOKIE_PARTITIONED": "false"})
    with TestClient(app, base_url="https://inv.example.com") as c:
        r = c.post("/api/setup/admin", json={"token": app.state.boot.setup_token, "username": "cookie-admin", "password": PASSWORD})
        assert r.status_code == 200, r.text
        (cookie,) = _set_cookie_headers(r, "qims_session")
        assert "partitioned" not in cookie.lower() and "samesite=none" in cookie.lower() and "secure" in cookie.lower()
    app = make_app({"COOKIE_SAMESITE": "lax"})  # same data dir: the administrator above exists
    with TestClient(app, base_url="https://inv.example.com") as c:
        r = c.post("/api/auth/login", json={"username": "cookie-admin", "password": PASSWORD})
        assert r.status_code == 200, r.text
        (cookie,) = _set_cookie_headers(r, "qims_session")
        assert "partitioned" not in cookie.lower() and "samesite=lax" in cookie.lower()
