"""Local sign-in, sessions and First Setup behind Nginx Proxy Manager (HTTPS, X-Forwarded-*)."""

from __future__ import annotations

import logging

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import func, select
from uvicorn.middleware.proxy_headers import ProxyHeadersMiddleware

from app.models import AuthSession, Setting
from app.services.users import active_admin_count

from .conftest import PASSWORD

ADMIN = {"ADMIN_USERNAME": "admin", "ADMIN_PASSWORD": PASSWORD}


def _set_cookies(response, name, deletions=False):
    found = [v for k, v in response.headers.multi_items() if k == "set-cookie" and v.startswith(f"{name}=")]
    return [v for v in found if ("max-age=0" in v.lower()) == deletions]


def _attrs(cookie: str) -> set[str]:
    return {a.strip().lower() for a in cookie.split(";")[1:]}


def _login(client, username="admin", password=PASSWORD, **headers):
    return client.post("/api/auth/login", json={"username": username, "password": password}, headers=headers)


def _session_count(app) -> int:
    with app.state.SessionLocal() as db:
        return db.scalar(select(func.count()).select_from(AuthSession))


# ---- brute force: X-Forwarded-For from the client (HS-1) ---------------------------------------------

def test_throttle_uses_the_address_the_proxy_appended(make_app):
    """Behind NPM the client's own X-Forwarded-For stays in the header and NPM appends the real address.
    With only the proxy hop trusted, uvicorn takes the right-most untrusted entry: forging the left-most
    one does not give a fresh limit. The test client is the proxy hop (a Docker gateway, trusted); the
    address NPM appended (198.51.100.1) is not trusted. Were it trusted as well (curl from 127.0.0.1 with
    127.0.0.1 trusted), uvicorn would go on to the forged entry - such a test proves nothing."""
    app = make_app(ADMIN)
    proxied = ProxyHeadersMiddleware(app, trusted_hosts="127.0.0.1,172.16.0.0/12")
    with TestClient(proxied, client=("172.18.0.1", 50000)) as c:
        codes = [_login(c, password="wrong-pass-1", **{"X-Forwarded-For": f"203.0.113.{n}, 198.51.100.1"}).status_code
                 for n in range(11)]
        assert codes == [401] * 10 + [429]
        assert _login(c, **{"X-Forwarded-For": "203.0.113.99, 198.51.100.1"}).status_code == 429
        # another client (another address appended by the proxy) is not affected
        assert _login(c, **{"X-Forwarded-For": "198.51.100.2"}).status_code == 200


def test_per_username_limit_holds_with_rotating_addresses(make_app, caplog):
    """FORWARDED_ALLOW_IPS='*' (or any forged address the proxy lets through): every attempt looks like a
    new client. The per-username limit still stops the guessing, and logs a warning once."""
    app = make_app(ADMIN)
    proxied = ProxyHeadersMiddleware(app, trusted_hosts="*")
    with TestClient(proxied) as known, TestClient(proxied) as attacker, TestClient(proxied) as stranger:
        assert _login(known, **{"X-Forwarded-For": "192.0.2.10"}).status_code == 200  # this browser is known now
        caplog.set_level(logging.WARNING, logger="quickims.auth")
        codes = [_login(attacker, password=f"guess-{n:04d}", **{"X-Forwarded-For": f"203.0.{n // 250}.{n % 250}"}).status_code
                 for n in range(30)]
        assert codes == [401] * 30
        assert _login(attacker, **{"X-Forwarded-For": "203.0.9.9"}).status_code == 429  # even the right password
        r = _login(stranger, **{"X-Forwarded-For": "198.51.100.77"})
        assert r.status_code == 429 and "browser that signed in" in r.json()["detail"]
        # the spelling of the name does not give a fresh limit
        assert _login(stranger, username=" ADMIN ", **{"X-Forwarded-For": "198.51.100.78"}).status_code == 429
        warnings = [r for r in caplog.records if "paused" in r.getMessage()]
        assert len(warnings) == 1 and "'admin'" in warnings[0].getMessage()
        # the administrator's own browser (still signed in: its page sends Origin) still signs in ...
        page = {"X-Forwarded-For": "192.0.2.10", "Origin": "http://testserver"}
        assert _login(known, **page).status_code == 200
        # ... but its own address keeps the per-address limit
        codes = [_login(known, password="wrong-pass-1", **page).status_code for _ in range(11)]
        assert codes == [401] * 10 + [429]


def test_per_username_limit_does_not_tell_which_usernames_exist(make_app, monkeypatch):
    """The per-username pause and the time an answer takes are the same for an existing local account and for a
    made-up name: neither tells an attacker which usernames to guess passwords for."""
    from app.routers import auth

    checked = []
    verify = auth.verify_password
    monkeypatch.setattr(auth, "verify_password", lambda password, stored: checked.append(stored) or verify(password, stored))
    app = make_app(ADMIN)
    proxied = ProxyHeadersMiddleware(app, trusted_hosts="*")
    with TestClient(proxied) as c:
        answers = {}
        for name in ("admin", "nobody"):
            codes = [_login(c, username=name, password="wrong-pass-1", **{"X-Forwarded-For": f"203.0.{n % 3}.{n}"}).status_code
                     for n in range(30)]
            assert codes == [401] * 30, name
            r = _login(c, username=name, password="wrong-pass-1", **{"X-Forwarded-For": "198.51.100.9"})
            answers[name] = (r.status_code, r.json()["detail"])
        assert answers["admin"] == answers["nobody"] and answers["admin"][0] == 429
    # a password hash was checked for every attempt, also for the name without an account
    assert len(checked) == 60 and checked.count(auth._NO_ACCOUNT_HASH) == 30


def test_per_address_limit_across_usernames(make_app):
    """One address cannot try name after name: 50 failures (any names) pause sign-in there for new browsers."""
    app = make_app(ADMIN)
    proxied = ProxyHeadersMiddleware(app, trusted_hosts="127.0.0.1,172.16.0.0/12")
    with TestClient(proxied, client=("172.18.0.1", 50000)) as c, TestClient(proxied, client=("172.18.0.1", 50001)) as known:
        xff = {"X-Forwarded-For": "198.51.100.5"}
        assert _login(known, **xff).status_code == 200  # a browser that signed in from there before
        codes = [_login(c, username=f"user{n}", password="wrong-pass-1", **xff).status_code for n in range(50)]
        assert codes == [401] * 50
        r = _login(c, username="user99", **xff)
        assert r.status_code == 429 and "from this address" in r.json()["detail"]
        assert _login(c, **xff).status_code == 429  # the right password too, in a new browser
        assert _login(known, **{**xff, "Origin": "http://testserver"}).status_code == 200  # the known browser
        assert _login(c, **{"X-Forwarded-For": "198.51.100.6"}).status_code == 200  # another address


def test_made_up_names_cannot_crowd_a_real_account_out(make_app):
    from app.routers import auth

    throttle = auth._Throttle(limit=30, window=900.0)
    throttle.MAX_KEYS = 10
    for _ in range(5):
        throttle.fail("admin")
    for n in range(30):
        throttle.fail(f"made-up-{n}")
    assert len(throttle._hits["admin"]) == 5 and len(throttle._hits) <= 10


def test_known_browser_cookie_is_signed_and_scoped(make_app):
    app = make_app(ADMIN)
    with TestClient(app, base_url="https://inv.example.com") as c:
        r = _login(c)
        (known,) = _set_cookies(r, "qims_known")
        attrs = _attrs(known)
        assert {"httponly", "secure", "path=/api/auth/login"} <= attrs, known
        value = known.split(";")[0].split("=", 1)[1]
    from app.routers import auth

    for _ in range(30):
        auth._user_throttle.fail("admin")
    with TestClient(app, base_url="https://inv.example.com") as c:
        c.cookies.set("qims_known", value[:-3] + "AAA", path="/api/auth/login")  # tampered: not accepted
        assert _login(c).status_code == 429
    with TestClient(app, base_url="https://inv.example.com") as c:
        c.cookies.set("qims_known", value, path="/api/auth/login")
        assert _login(c).status_code == 200


# ---- Secure cookies for the public https name (HA-13) --------------------------------------------------

def test_secure_cookies_for_requests_to_the_public_https_name(make_app):
    app = make_app({**ADMIN, "PUBLIC_URL": "https://inv.test"})
    # NPM passes a client-sent "X-Forwarded-Proto: http" through, so QuickIMS sees http for an https request
    for base, headers in (("http://inv.test", {}), ("http://INV.test:443", {}), ("http://inv.test", {"Origin": "https://inv.test"})):
        with TestClient(app, base_url=base) as c:
            (cookie,) = _set_cookies(_login(c, **headers), "qims_session")
            assert {"secure", "samesite=none", "partitioned"} <= _attrs(cookie), (base, cookie)
    proxied = ProxyHeadersMiddleware(app, trusted_hosts="*")
    with TestClient(proxied, base_url="https://inv.test") as c:
        (cookie,) = _set_cookies(_login(c, **{"X-Forwarded-Proto": "http"}), "qims_session")
        assert {"secure", "samesite=none", "partitioned"} <= _attrs(cookie), cookie
        assert c.get("/api/me").status_code == 200
    # direct access to <server-ip>:<port>, and a page that really is on http://: plain Lax cookies
    for base, headers in (("http://10.0.0.5:8000", {}), ("http://inv.test", {"Origin": "http://inv.test"})):
        with TestClient(app, base_url=base) as c:
            (cookie,) = _set_cookies(_login(c, **headers), "qims_session")
            attrs = _attrs(cookie)
            assert "secure" not in attrs and "samesite=lax" in attrs and "partitioned" not in attrs, (base, cookie)
            assert c.get("/api/me").status_code == 200


# ---- partitioned and plain copies of the cookie (HA-12) -------------------------------------------------

def test_sign_in_replaces_both_cookie_variants(make_app):
    app = make_app(ADMIN)
    with TestClient(app, base_url="https://inv.example.com") as c:
        r = _login(c)
        (new,) = _set_cookies(r, "qims_session")
        (gone,) = _set_cookies(r, "qims_session", deletions=True)
        assert "partitioned" in _attrs(new) and "partitioned" not in _attrs(gone) and "secure" in _attrs(gone)
    app = make_app({**ADMIN, "COOKIE_SAMESITE": "lax"})
    with TestClient(app, base_url="https://inv.example.com") as c:
        r = _login(c)
        (new,) = _set_cookies(r, "qims_session")
        (gone,) = _set_cookies(r, "qims_session", deletions=True)
        assert "partitioned" not in _attrs(new) and "samesite=lax" in _attrs(new) and "partitioned" in _attrs(gone)
    with TestClient(app, base_url="http://10.0.0.5:8000") as c:  # plain http: there is no partitioned copy
        r = _login(c)
        assert len(_set_cookies(r, "qims_session")) == 1 and not _set_cookies(r, "qims_session", deletions=True)


def test_sign_out_ends_every_session_the_browser_sends(make_app):
    """After a change of the cookie settings a browser can send a partitioned and a plain qims_session
    (two users). Sign-out ends both sessions and expires both copies."""
    app = make_app(ADMIN)
    with TestClient(app, base_url="https://inv.example.com") as a:
        assert _login(a).status_code == 200
        csrf = a.get("/api/me").json()["csrf_token"]
        a.headers["X-CSRF-Token"] = csrf
        assert a.post("/api/admin/users", json={"username": "alice", "password": PASSWORD, "role": "viewer"}).status_code == 200
        token_a = a.cookies.get("qims_session")
    with TestClient(app, base_url="https://inv.example.com") as b:
        assert _login(b, username="alice").status_code == 200
        token_b = b.cookies.get("qims_session")
        csrf_b = b.get("/api/me").json()["csrf_token"]
    assert _session_count(app) == 2
    with TestClient(app, base_url="https://inv.example.com") as both:
        headers = {"Cookie": f"qims_session={token_a}; qims_session={token_b}", "X-CSRF-Token": csrf_b}
        assert both.get("/api/me", headers=headers).json()["username"] == "alice"  # the last one wins
        out = both.post("/api/auth/logout", headers=headers)
        assert out.status_code == 200, out.text
        gone = _set_cookies(out, "qims_session", deletions=True)
        assert sorted("partitioned" in _attrs(g) for g in gone) == [False, True], gone
        assert both.get("/api/me", headers={"Cookie": f"qims_session={token_a}"}).status_code == 401
    assert _session_count(app) == 0


# ---- signing in while a session cookie exists (HA-10) ---------------------------------------------------

def test_sign_in_while_signed_in(make_app):
    app = make_app(ADMIN)
    with TestClient(app) as c:
        assert _login(c).status_code == 200
        old = c.cookies.get("qims_session")
        # the login page of a signed-in browser has no CSRF token: still fine from our own page
        r = _login(c, Origin="http://testserver")
        assert r.status_code == 200, r.text
        assert c.cookies.get("qims_session") != old and _session_count(app) == 1  # replaced, not added
        assert c.get("/api/me").status_code == 200
        assert _login(c, **{"Sec-Fetch-Site": "same-origin"}).status_code == 200
        assert _login(c, Origin="https://evil.example").status_code == 403
        assert _login(c).status_code == 403  # no Origin, no Sec-Fetch-Site: not from a browser page
        # other writes still need the session's CSRF token
        assert c.post("/api/statuses", json={"name": "Lost"}, headers={"Origin": "http://testserver"}).status_code == 403


def test_sign_in_from_an_http_page_at_the_https_address(make_app):
    """A sign-in needs no CSRF token, so the page's scheme counts as well: once the request arrived over https,
    a page on http:// at QuickIMS's own name (someone in the network before the proxy's redirect to https)
    cannot sign the browser in to an account of its choosing. QuickIMS used over plain http keeps working."""
    app = make_app({**ADMIN, "PUBLIC_URL": "https://inv.test"})
    behind_npm = ProxyHeadersMiddleware(app, trusted_hosts="127.0.0.1,172.18.0.0/16")
    over_https = {"X-Forwarded-Proto": "https", "X-Forwarded-For": "198.51.100.7"}
    with TestClient(behind_npm, base_url="http://inv.test", client=("172.18.0.1", 40000)) as c:
        assert _login(c, **over_https, Origin="http://inv.test").status_code == 403
        for site in ("cross-site", "same-site"):  # what browsers with Fetch Metadata say for such a page
            assert _login(c, **over_https, Origin="https://inv.test", **{"Sec-Fetch-Site": site}).status_code == 403
        assert _login(c, **over_https, Origin="https://inv.test", **{"Sec-Fetch-Site": "same-origin"}).status_code == 200
    # a proxy hop that FORWARDED_ALLOW_IPS does not trust: its X-Forwarded-Proto still tells
    with TestClient(app, base_url="http://inv.test") as c:
        assert _login(c, **over_https, Origin="http://inv.test").status_code == 403
        assert _login(c, **over_https, Origin="https://inv.test").status_code == 200
    # plain http: the server's own address, or the proxy without Force SSL
    with TestClient(app, base_url="http://10.0.0.5:8000") as c:
        assert _login(c, Origin="http://10.0.0.5:8000").status_code == 200
    with TestClient(behind_npm, base_url="http://inv.test", client=("172.18.0.1", 40000)) as c:
        assert _login(c, Origin="http://inv.test", **{"X-Forwarded-Proto": "http"}).status_code == 200


# ---- First Setup (HS-9, HA-17) -------------------------------------------------------------------------

def test_create_admin_is_all_or_nothing(make_app, monkeypatch):
    """A failure after the administrator was written (the owner's 500 before the Partitioned fix) used to
    leave an administrator without a session: every retry then said 'An administrator already exists'."""
    app = make_app()
    from app.routers import setup

    def broken(*args, **kwargs):
        raise RuntimeError("cookie trouble")

    body = {"token": app.state.boot.setup_token, "username": "admin", "password": PASSWORD}
    with TestClient(app, base_url="https://inv.example.com", raise_server_exceptions=False) as c:
        monkeypatch.setattr(setup, "set_cookie", broken)
        assert c.post("/api/setup/admin", json=body).status_code == 500
        with app.state.SessionLocal() as db:
            assert active_admin_count(db) == 0
        monkeypatch.undo()
        r = c.post("/api/setup/admin", json=body)
        assert r.status_code == 200, r.text
        assert _set_cookies(r, "qims_known")  # the administrator's browser is known from the start
        assert c.get("/api/me").json()["role"] == "admin"
    with TestClient(app) as other:
        r = other.post("/api/setup/admin", json={**body, "username": "second"})
        assert r.status_code == 409 and r.json()["detail"]["code"] == "admin_exists"
        assert other.get("/api/setup/status").json()["has_admin"] is True


# ---- OIDC scopes saved by the old wizard (HE-3, HA-6) ---------------------------------------------------

def test_old_wizard_scopes_are_upgraded_once(make_app):
    app = make_app()
    with TestClient(app) as c:
        from .conftest import login_admin

        login_admin(c, app)
        s = c.get("/api/admin/system").json()["settings"]["oidc_scopes"]
        assert s == {**s, "value": "openid profile email groups", "source": "default"}
    with app.state.SessionLocal() as db:  # what the First Setup wizard of earlier versions saved
        db.merge(Setting(key="sys.oidc_scopes", value="openid profile email"))
        db.delete(db.get(Setting, "upgrade.oidc_scopes_groups"))
        db.commit()
    app = make_app()  # update + restart, same data folder
    with TestClient(app) as c:
        c.post("/api/auth/login", json={"username": "admin", "password": PASSWORD})
        c.headers["X-CSRF-Token"] = c.get("/api/me").json()["csrf_token"]
        s = c.get("/api/admin/system").json()["settings"]["oidc_scopes"]
        assert (s["value"], s["source"]) == ("openid profile email groups", "default")
        # typed by an administrator after the upgrade: kept as it is
        c.put("/api/admin/system", json={"changes": {"oidc_scopes": "openid profile email"}})
    app = make_app()
    with TestClient(app) as c:
        c.post("/api/auth/login", json={"username": "admin", "password": PASSWORD})
        s = c.get("/api/admin/system").json()["settings"]["oidc_scopes"]
        assert (s["value"], s["source"]) == ("openid profile email", "db")


@pytest.mark.parametrize("value", ["openid profile email groups", "openid email"])
def test_other_saved_scopes_are_not_touched(make_app, value):
    app = make_app()
    with app.state.SessionLocal() as db:
        db.merge(Setting(key="sys.oidc_scopes", value=value))
        db.delete(db.get(Setting, "upgrade.oidc_scopes_groups"))
        db.commit()
    cfg = make_app().state.config.get()
    assert (cfg["oidc_scopes"], cfg.sources["oidc_scopes"]) == (value, "db")
