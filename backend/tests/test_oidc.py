"""End-to-end OIDC login against a mocked Nextcloud "OpenID Connect Provider" app."""

from __future__ import annotations

import base64
import hashlib
import json
import re
import time
from urllib.parse import parse_qs, quote, urlparse

import httpx
import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi.testclient import TestClient
from itsdangerous import URLSafeTimedSerializer

from app.auth import handoff, oidc

NC = "https://cloud.example.com"


class FakeIdP:
    def __init__(self):
        self.key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        jwk = json.loads(jwt.algorithms.RSAAlgorithm.to_jwk(self.key.public_key()))
        jwk.update({"kid": "k1", "use": "sig", "alg": "RS256"})
        self.jwks = {"keys": [jwk]}
        self.nonce = None
        self.challenge = None
        self.groups = ["inventory-admins", "staff"]
        self.override_nonce = None
        self.scopes_supported = ["openid", "profile", "email", "groups"]

    def id_token(self, aud="quickims"):
        now = int(time.time())
        claims = {"iss": NC, "sub": "alice", "aud": aud, "iat": now, "exp": now + 300,
                  "nonce": self.override_nonce or self.nonce, "preferred_username": "alice"}
        return jwt.encode(claims, self.key, algorithm="RS256", headers={"kid": "k1"})

    def handler(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path.endswith("/.well-known/openid-configuration"):
            return httpx.Response(200, json={
                "issuer": NC,
                "authorization_endpoint": f"{NC}/index.php/apps/oidc/authorize",
                "token_endpoint": f"{NC}/index.php/apps/oidc/token",
                "userinfo_endpoint": f"{NC}/index.php/apps/oidc/userinfo",
                "jwks_uri": f"{NC}/index.php/apps/oidc/jwks",
                "scopes_supported": self.scopes_supported,
                "token_endpoint_auth_methods_supported": ["client_secret_post", "client_secret_basic"],
            })
        if path.endswith("/jwks"):
            return httpx.Response(200, json=self.jwks)
        if path.endswith("/token"):
            form = parse_qs(request.content.decode())
            verifier = form["code_verifier"][0]
            digest = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
            if digest != self.challenge or form["code"][0] != "good-code":
                return httpx.Response(400, json={"error": "invalid_grant"})
            assert request.headers["authorization"].startswith("Basic ")
            return httpx.Response(200, json={"access_token": "at-1", "token_type": "Bearer", "id_token": self.id_token()})
        if path.endswith("/userinfo"):
            assert request.headers["authorization"] == "Bearer at-1"
            return httpx.Response(200, json={"sub": "alice", "preferred_username": "alice", "name": "Alice Smith",
                                             "email": "alice@example.com", "groups": self.groups})
        return httpx.Response(404)


@pytest.fixture
def idp(monkeypatch):
    fake = FakeIdP()
    oidc._discovery_cache.clear()
    oidc._jwks_cache.clear()
    monkeypatch.setattr(oidc, "_http", lambda: httpx.Client(transport=httpx.MockTransport(fake.handler)))
    return fake


def _configure(admin, **extra):
    changes = {
        "public_url": "http://testserver", "nextcloud_url": NC, "sso_provider": "oidc",
        "oidc_issuer": NC, "oidc_discovery_url": f"{NC}/index.php/.well-known/openid-configuration",
        "oidc_client_id": "quickims", "oidc_client_secret": "secret", "oidc_scopes": "openid profile email groups",
        "role_admin_groups": "inventory-admins", "role_editor_groups": "staff", "default_role": "viewer",
    }
    changes.update(extra)
    r = admin.put("/api/admin/system", json={"changes": changes})
    assert r.status_code == 200, r.text


def _start(app, idp, next_path="/items"):
    c = TestClient(app, follow_redirects=False)
    r = c.get(f"/auth/login?next={next_path}")
    assert r.status_code == 302, r.text
    q = parse_qs(urlparse(r.headers["location"]).query)
    assert q["code_challenge_method"] == ["S256"] and q["redirect_uri"] == ["http://testserver/auth/callback"]
    assert q["scope"] == ["openid profile email groups"]
    idp.nonce, idp.challenge = q["nonce"][0], q["code_challenge"][0]
    return c, q["state"][0]


def test_oidc_login_maps_groups_to_role(app, admin, idp):
    _configure(admin)
    assert admin.post("/api/admin/system/test-sso").json()["groups_scope_supported"] is True
    c, state = _start(app, idp)
    r = c.get(f"/auth/callback?code=good-code&state={state}")
    assert r.status_code == 302 and r.headers["location"] == "/items", r.headers.get("location")
    me = c.get("/api/me").json()
    assert me["username"] == "alice" and me["display_name"] == "Alice Smith" and me["role"] == "admin"
    users = admin.get("/api/admin/users").json()
    alice = next(u for u in users if u["username"] == "alice")
    assert alice["subject"] == "nc:alice" and alice["groups"] == ["inventory-admins", "staff"]


def test_oidc_role_follows_groups_until_locked(app, admin, idp):
    _configure(admin)
    idp.groups = ["staff"]
    c, state = _start(app, idp)
    c.get(f"/auth/callback?code=good-code&state={state}")
    assert c.get("/api/me").json()["role"] == "editor"


def test_oidc_rejects_bad_state_and_nonce(app, admin, idp):
    _configure(admin)
    c, state = _start(app, idp)
    r = c.get("/auth/callback?code=good-code&state=forged")
    assert "error=state_mismatch" in r.headers["location"]
    r = c.get("/auth/callback?code=good-code&state=%C3%A9")  # not ASCII: no 500
    assert r.status_code == 302 and "error=state_mismatch" in r.headers["location"]
    c, state = _start(app, idp)
    idp.override_nonce = "replayed"
    r = c.get(f"/auth/callback?code=good-code&state={state}")
    assert "error=sso_failed" in r.headers["location"] and c.get("/api/me").status_code == 401


def test_oidc_allowed_groups(app, admin, idp):
    _configure(admin, allowed_groups="warehouse")
    c, state = _start(app, idp)
    r = c.get(f"/auth/callback?code=good-code&state={state}")
    assert "error=access_denied" in r.headers["location"]


def test_login_without_cookie_explains_embedding(app, admin, idp):
    _configure(admin)
    c, state = _start(app, idp)
    c.cookies.clear()
    r = c.get(f"/auth/callback?code=good-code&state={state}")
    assert "error=login_cookie_missing" in r.headers["location"]


# ---- scopes (HE-3, HA-6) ---------------------------------------------------------------------------------

def _unset(app, key):
    """Back to the default, as if an administrator had never saved the setting."""
    from app.models import Setting

    with app.state.SessionLocal() as db:
        db.delete(db.get(Setting, f"sys.{key}"))
        db.commit()
    app.state.config.invalidate()


def _authorize_scope(app, base_url="http://testserver") -> str:
    c = TestClient(app, base_url=base_url, follow_redirects=False)
    r = c.get("/auth/login")
    assert r.status_code == 302, r.text
    return parse_qs(urlparse(r.headers["location"]).query)["scope"][0]


def test_default_scopes_ask_for_groups(app, admin, idp):
    """The First Setup wizard of earlier versions saved 'openid profile email' (the old server default):
    the Nextcloud OIDC app then sent no groups, and every Nextcloud admin became a viewer."""
    _configure(admin)
    _unset(app, "oidc_scopes")  # nothing typed: the default
    s = admin.get("/api/admin/system").json()["settings"]["oidc_scopes"]
    assert s["value"] == "openid profile email groups"
    assert _authorize_scope(app) == "openid profile email groups"
    t = admin.post("/api/admin/system/test-sso").json()
    assert t["groups_scope_requested"] is True and t["groups_mapping"] is True


def test_default_scopes_leave_groups_out_for_providers_without_it(app, admin, idp):
    idp.scopes_supported = ["openid", "profile", "email"]  # e.g. Keycloak: invalid_scope for unknown scopes
    _configure(admin)
    _unset(app, "oidc_scopes")
    assert _authorize_scope(app) == "openid profile email"
    # a value an administrator typed is sent as it is
    admin.put("/api/admin/system", json={"changes": {"oidc_scopes": "openid profile email groups"}})
    assert _authorize_scope(app) == "openid profile email groups"


def test_test_sso_reports_scopes_without_groups(app, admin, idp):
    _configure(admin, oidc_scopes="openid profile email")
    t = admin.post("/api/admin/system/test-sso").json()
    assert t["groups_scope_supported"] is True and t["groups_scope_requested"] is False
    assert t["groups_mapping"] is True and t["scopes_requested"] == "openid profile email"
    _configure(admin, oidc_scopes="openid profile email", role_admin_groups="", role_editor_groups="")
    assert admin.post("/api/admin/system/test-sso").json()["groups_mapping"] is False


# ---- sign-in started at another address (HA-5, HS-8) -----------------------------------------------------

def test_sso_started_at_another_address_goes_to_the_public_url_first(app, admin, idp):
    _configure(admin, public_url="https://inv.example.com")
    c = TestClient(app, base_url="http://10.0.0.5:8000", follow_redirects=False)  # e.g. http://<server-ip>:8000
    r = c.get("/auth/login?next=/scan?code=http://example.com/device/42")
    assert r.status_code == 302
    assert r.headers["location"] == (
        "https://inv.example.com/auth/login?next=%2Fscan%3Fcode%3Dhttp%3A%2F%2Fexample.com%2Fdevice%2F42&moved=1"
    )
    assert "qims_login" not in r.headers.get("set-cookie", "")
    c = TestClient(app, base_url="https://inv.example.com", follow_redirects=False)
    r = c.get("/auth/login?next=/items")
    assert r.status_code == 302 and r.headers["location"].startswith(f"{NC}/index.php/apps/oidc/authorize?")
    assert "qims_login=" in r.headers["set-cookie"]
    # http:// at the https:// name (NPM without "Force SSL"), or a proxy hop QuickIMS does not trust (the
    # scheme looks like http although the browser uses https): once to the https:// address, no loop
    c = TestClient(app, base_url="http://inv.example.com", follow_redirects=False)
    assert c.get("/auth/login").headers["location"] == "https://inv.example.com/auth/login?next=%2F&moved=1"
    r = c.get("/auth/login?next=%2F&moved=1")
    assert r.headers["location"].startswith(f"{NC}/") and "secure" in r.headers["set-cookie"].lower()
    # a direct http://<name>:8000 is another way in, also when the name is the same
    c = TestClient(app, base_url="http://inv.example.com:8000", follow_redirects=False)
    assert c.get("/auth/login").headers["location"].startswith("https://inv.example.com/auth/login?")


def test_sso_start_host_without_port_and_redirect_loop_guard(app, admin, idp):
    # Nginx Proxy Manager 2.12 sends "Host: $host" without the port of the address
    _configure(admin, public_url="https://inv.example.com:8443")
    c = TestClient(app, base_url="https://inv.example.com", follow_redirects=False)
    assert c.get("/auth/login").headers["location"].startswith(f"{NC}/")
    c = TestClient(app, base_url="https://inv.example.com:8443", follow_redirects=False)
    assert c.get("/auth/login").headers["location"].startswith(f"{NC}/")
    c = TestClient(app, base_url="https://inv.example.com:9443", follow_redirects=False)
    assert c.get("/auth/login").headers["location"].startswith("https://inv.example.com:8443/auth/login?")
    # a proxy that sends its own Host (nginx without "proxy_set_header Host"): redirected once, then go on
    c = TestClient(app, base_url="http://127.0.0.1:8000", follow_redirects=False)
    first = c.get("/auth/login?next=/items")
    assert first.headers["location"] == "https://inv.example.com:8443/auth/login?next=%2Fitems&moved=1"
    again = c.get("/auth/login?next=%2Fitems&moved=1")
    assert again.status_code == 302 and again.headers["location"].startswith(f"{NC}/") and "qims_login=" in again.headers["set-cookie"]


def test_login_cookie_missing_names_the_address_and_the_settings(app, admin, idp):
    _configure(admin, public_url="https://inv.example.com")
    c = TestClient(app, base_url="https://inv.example.com", follow_redirects=False)
    r = c.get("/auth/callback?code=good-code&state=x")
    assert r.status_code == 302
    detail = parse_qs(urlparse(r.headers["location"]).query)["detail"][0]
    assert "Start the sign-in at https://inv.example.com." in detail
    assert "Administration → System → Addresses & embedding in Nextcloud → Cookie SameSite and Partitioned cookie (CHIPS)" in detail
    assert "=http" not in r.headers["location"]


# ---- NPM "Block Common Exploits" and http:// in the address (HA-11) ------------------------------------

def test_callback_encodes_the_query_of_next(app, admin, idp):
    """NPM's block-exploits.conf answers 403 for a query matching [a-zA-Z0-9_]=http:// ."""
    _configure(admin)
    target = "/scan?code=http://example.com/device/42&x=a b"
    c, state = _start(app, idp, next_path=quote(target, safe=""))
    r = c.get(f"/auth/callback?code=good-code&state={state}")
    location = r.headers["location"]
    assert r.status_code == 302 and "=http://" not in location and "http%3A%2F%2F" in location, location
    parts = urlparse(location)
    assert parts.path == "/scan" and parse_qs(parts.query) == {"code": ["http://example.com/device/42"], "x": ["a b"]}
    assert c.get("/api/me").json()["username"] == "alice"


def test_sso_sign_in_replaces_the_old_session(app, admin, idp):
    _configure(admin)
    c, state = _start(app, idp)
    # this browser still sends the administrator's session (e.g. a copy from other cookie settings)
    cookie = f"qims_login={c.cookies.get('qims_login')}; qims_session={admin.cookies.get('qims_session')}"
    r = c.get(f"/auth/callback?code=good-code&state={state}", headers={"Cookie": cookie})
    assert r.status_code == 302 and r.headers["location"] == "/items"
    assert c.get("/api/me").json()["username"] == "alice"
    assert admin.get("/api/me").status_code == 401  # that session was replaced


# ---- sign-in window of QuickIMS inside Nextcloud on another site (HE-1) ---------------------------------



# The frame's secret for these tests (frontend lib/handoff.js makes a random one per sign-in) and its proof.
SECRET = "frame-secret-" + "s" * 30
PROOF = handoff.proof_of(SECRET)


def _window_start(app, idp, next_path="/items", proof=PROOF):
    """The pop-up window the frame opens: /auth/login?handoff=1&proof=... (its own cookie jar, a top-level page)."""
    w = TestClient(app, follow_redirects=False)
    r = w.get(f"/auth/login?next={quote(next_path, safe='')}&handoff=1&proof={proof}")
    assert r.status_code == 302, r.text
    q = parse_qs(urlparse(r.headers["location"]).query)
    idp.nonce, idp.challenge = q["nonce"][0], q["code_challenge"][0]
    return w, q["state"][0]


def _message(page: str) -> dict:
    """The message the window's page posts to the frame (JSON inside its script)."""
    m = re.search(r"var message = (\{.*?\});", page)
    assert m, page
    return json.loads(m.group(1))


def _frame_post(app, code, origin="http://testserver", secret=SECRET, **headers):
    """The frame inside Nextcloud (another cookie jar) exchanges the code, with its secret."""
    f = TestClient(app)
    if origin:
        headers["Origin"] = origin
    body = {"code": code} if secret is None else {"code": code, "secret": secret}
    return f, f.post("/api/auth/handoff", json=body, headers=headers)


def test_handoff_signs_in_the_frame_not_the_window(app, admin, idp):
    _configure(admin)
    w, state = _window_start(app, idp, "/items?embedded=1")
    assert state.startswith(handoff.STATE_PREFIX)
    r = w.get(f"/auth/callback?code=good-code&state={state}")
    assert r.status_code == 200 and r.headers["content-type"].startswith("text/html")
    assert r.headers["cache-control"] == "no-store" and r.headers["referrer-policy"] == "no-referrer"
    assert "cross-origin-opener-policy" not in r.headers
    csp = r.headers["content-security-policy"]
    nonce = re.search(r"script-src 'nonce-([^']+)'", csp).group(1)
    assert "unsafe-inline" not in csp and "frame-ancestors 'none'" in csp
    assert f'<script nonce="{nonce}">' in r.text
    msg = _message(r.text)
    code = msg["code"]
    assert msg["type"] == "qims-sso-handoff" and len(code) >= 43  # 32 random bytes, base64url
    assert msg["proof"] == PROOF and SECRET not in r.text  # the frame finds its sign-in by the proof
    # posted only to a QuickIMS window (same origin); the code is in no address: not in the callback's URL,
    # no redirect, not in the page's link
    assert "window.opener.location.origin === location.origin" in r.text and "postMessage(message, location.origin)" in r.text
    assert code not in str(r.url) and "location" not in r.headers
    assert all(code not in href for href in re.findall(r'href="([^"]*)"', r.text))
    # "Use QuickIMS in this window" (when no frame can be reached): an ordinary sign-in, without ?embedded=1
    assert 'href="/auth/login?next=%2Fitems"' in r.text
    # the window gets no session (it would outlive a Sign out in the frame); its login cookie is cleared
    set_cookies = r.headers.get_list("set-cookie")
    assert not any(c.startswith("qims_session=") and "max-age=0" not in c.lower() for c in set_cookies), set_cookies
    assert any(c.startswith("qims_login=") for c in set_cookies)
    assert w.get("/api/me").status_code == 401
    # the frame exchanges the code: a session in the frame's own cookie jar
    f, res = _frame_post(app, code)
    assert res.status_code == 200 and "qims_session=" in res.headers["set-cookie"]
    me = f.get("/api/me").json()
    assert me["username"] == "alice" and me["role"] == "admin"
    # used up: a second exchange (any browser) gets nothing
    f2, again = _frame_post(app, code)
    assert again.status_code == 400 and "set-cookie" not in again.headers
    assert f2.get("/api/me").status_code == 401


def test_handoff_refuses_unknown_expired_and_foreign_requests(app, admin, idp, monkeypatch):
    _configure(admin)
    f, r = _frame_post(app, "not-a-code-" + "x" * 40)
    assert r.status_code == 400 and "set-cookie" not in r.headers
    w, state = _window_start(app, idp)
    code = _message(w.get(f"/auth/callback?code=good-code&state={state}").text)["code"]
    # another site's page cannot use it (and does not use it up); neither can a request without Origin
    _, foreign = _frame_post(app, code, origin="https://evil.example")
    assert foreign.status_code == 403 and "set-cookie" not in foreign.headers
    _, bare = _frame_post(app, code, origin=None)
    assert bare.status_code == 403 and "set-cookie" not in bare.headers
    # expired after 60 seconds
    start = time.monotonic()
    monkeypatch.setattr(handoff.codes, "clock", lambda: start + handoff.TTL_SECONDS + 1)
    _, late = _frame_post(app, code)
    assert late.status_code == 400 and "set-cookie" not in late.headers
    monkeypatch.setattr(handoff.codes, "clock", time.monotonic)
    # same-origin fetch without Origin (Sec-Fetch-Site) is accepted
    w, state = _window_start(app, idp)
    code = _message(w.get(f"/auth/callback?code=good-code&state={state}").text)["code"]
    f, res = _frame_post(app, code, origin=None, **{"Sec-Fetch-Site": "same-origin"})
    assert res.status_code == 200 and f.get("/api/me").json()["username"] == "alice"


def test_handoff_from_an_http_page_is_refused_and_keeps_the_code(app, admin, idp):
    """Over https, a page on http:// at QuickIMS's name (someone in the network before the redirect to https)
    cannot sign the browser in to its account (login CSRF), and its attempt does not use the code up."""
    _configure(admin)
    w, state = _window_start(app, idp)
    code = _message(w.get(f"/auth/callback?code=good-code&state={state}").text)["code"]
    over_https = {"X-Forwarded-Proto": "https"}  # from the proxy (here a hop that FORWARDED_ALLOW_IPS does not trust)
    _, plain = _frame_post(app, code, origin="http://testserver", **over_https)
    assert plain.status_code == 403 and "set-cookie" not in plain.headers
    _, cross = _frame_post(app, code, origin="https://testserver", **over_https, **{"Sec-Fetch-Site": "cross-site"})
    assert cross.status_code == 403 and "set-cookie" not in cross.headers
    f, res = _frame_post(app, code)  # the frame itself
    assert res.status_code == 200 and f.get("/api/me").json()["username"] == "alice"


def test_handoff_frame_with_an_old_session_cookie(app, admin, idp):
    """A frame that still sends a session cookie needs no CSRF token for the exchange; that session ends."""
    _configure(admin)
    w, state = _window_start(app, idp)
    code = _message(w.get(f"/auth/callback?code=good-code&state={state}").text)["code"]
    old = admin.cookies.get("qims_session")
    f = TestClient(app)
    res = f.post("/api/auth/handoff", json={"code": code, "secret": SECRET},
                 headers={"Origin": "http://testserver", "Cookie": f"qims_session={old}"})
    assert res.status_code == 200
    assert f.get("/api/me").json()["username"] == "alice"
    assert admin.get("/api/me").status_code == 401


def test_handoff_errors_are_shown_in_the_window_and_passed_to_the_frame(app, admin, idp):
    _configure(admin)
    w, state = _window_start(app, idp)
    r = w.get(f"/auth/callback?error=access_denied&error_description=The+user+denied+access&state={state}")
    assert r.status_code == 200 and "Sign-in failed" in r.text and "The user denied access" in r.text
    assert _message(r.text) == {"type": "qims-sso-handoff", "error": "sso_denied", "detail": "The user denied access"}
    assert r.headers["cache-control"] == "no-store"
    r = w.get("/auth/callback?code=good-code&state=h.forged")
    assert r.status_code == 200 and _message(r.text)["error"] == "state_mismatch"
    w.cookies.clear()
    r = w.get(f"/auth/callback?code=good-code&state={state}")
    assert r.status_code == 200 and _message(r.text)["error"] == "login_cookie_missing"
    # text from the identity provider cannot break out of the page's script or markup
    r = w.get("/auth/callback?error=x&error_description=%3C%2Fscript%3E%3Cimg+src%3Dx%3E&state=h.1")
    assert "</script><img" not in r.text and "&lt;/script&gt;&lt;img src=x&gt;" in r.text
    assert _message(r.text)["detail"] == "</script><img src=x>"
    # a normal sign-in still goes back to the sign-in page
    c = TestClient(app, follow_redirects=False)
    r = c.get("/auth/callback?error=access_denied&state=plain")
    assert r.status_code == 302 and r.headers["location"].startswith("/login?error=sso_denied")


def test_handoff_start_errors_and_redirect(app, admin, idp):
    w = TestClient(app, follow_redirects=False)
    r = w.get(f"/auth/login?handoff=1&proof={PROOF}")  # single sign-on not configured
    assert r.status_code == 200 and _message(r.text)["error"] == "sso_disabled"
    _configure(admin, public_url="https://inv.example.com")
    c = TestClient(app, base_url="http://10.0.0.5:8000", follow_redirects=False)
    r = c.get(f"/auth/login?next=/items&handoff=1&proof={PROOF}")
    assert r.headers["location"] == f"https://inv.example.com/auth/login?next=%2Fitems&moved=1&handoff=1&proof={PROOF}"


def test_handoff_code_needs_the_secret_of_the_frame(app, admin, idp):
    """The code from the window's page alone signs no one in: a copy taken by a script on a QuickIMS page, or a
    window someone else's frame opened, is useless without the secret that frame keeps."""
    _configure(admin)
    for wrong in [None, "", "another-secret", PROOF]:
        w, state = _window_start(app, idp)
        code = _message(w.get(f"/auth/callback?code=good-code&state={state}").text)["code"]
        f, r = _frame_post(app, code, secret=wrong)
        assert r.status_code == 400 and "set-cookie" not in r.headers, wrong
        assert f.get("/api/me").status_code == 401
        _, again = _frame_post(app, code)  # any attempt uses the code up
        assert again.status_code == 400
    # a window started for another frame's proof: this frame's secret does not fit
    other = handoff.proof_of("someone-else")
    w, state = _window_start(app, idp, proof=other)
    code = _message(w.get(f"/auth/callback?code=good-code&state={state}").text)["code"]
    _, r = _frame_post(app, code)
    assert r.status_code == 400
    w, state = _window_start(app, idp)
    code = _message(w.get(f"/auth/callback?code=good-code&state={state}").text)["code"]
    f, r = _frame_post(app, code)
    assert r.status_code == 200 and f.get("/api/me").json()["username"] == "alice"


def test_handoff_window_from_an_older_page_is_refused(app, admin, idp):
    """A frame page from before the update opens /auth/login?handoff=1 without a proof (and could not send
    the secret): the window says to reload, rather than handing over a code nobody can use."""
    _configure(admin)
    w = TestClient(app, follow_redirects=False)
    for url in ["/auth/login?handoff=1&next=/items", "/auth/login?handoff=1&proof=short", "/auth/login?handoff=1&proof=" + "!" * 43]:
        r = w.get(url)
        assert r.status_code == 200 and _message(r.text)["error"] == "handoff_outdated", url
        assert "Reload QuickIMS in Nextcloud" in r.text and "qims_login" not in r.headers.get("set-cookie", "")
    # a login cookie made by the old code (the window marked with 1) is refused at the callback the same way
    w, state = _window_start(app, idp)
    serializer = URLSafeTimedSerializer(app.state.boot.secret_key, salt="qims-login")
    payload = serializer.loads(w.cookies.get("qims_login"))
    payload["h"] = 1
    w.cookies.set("qims_login", serializer.dumps(payload))
    r = w.get(f"/auth/callback?code=good-code&state={state}")
    assert r.status_code == 200 and _message(r.text)["error"] == "handoff_outdated"
    assert "code" not in _message(r.text)


def test_handoff_status_tells_the_frame_how_far_its_window_got(app, admin, idp):
    """For a window that cannot report back (blocked, or cut off by Cross-Origin-Opener-Policy): the frame
    asks the server by its proof."""
    status = lambda p=PROOF: TestClient(app).get(f"/api/auth/handoff/status?proof={p}")  # noqa: E731
    r = status()
    assert r.status_code == 200 and r.json() == {"state": "unknown"} and r.headers["cache-control"] == "no-store"
    assert status("not-a-proof").json() == {"state": "unknown"}
    _configure(admin)
    w, state = _window_start(app, idp)
    assert status().json() == {"state": "opened"}
    page = w.get(f"/auth/callback?code=good-code&state={state}").text
    assert status().json() == {"state": "done"}  # nothing else: the code is only in the window's page
    assert _message(page)["code"] not in status().text
    # a failure in the window, with its message
    other = handoff.proof_of("second-attempt")
    w, state = _window_start(app, idp, proof=other)
    idp.groups = []
    _configure(admin, allowed_groups="warehouse")
    w.get(f"/auth/callback?code=good-code&state={state}")
    st = status(other).json()
    assert st["state"] == "failed" and st["error"] == "access_denied" and st["detail"]
    # forgotten after the login cookie's lifetime
    start = time.monotonic()
    handoff.windows.clock = lambda: start + handoff.WINDOW_TTL_SECONDS + 1
    try:
        assert status().json() == {"state": "unknown"}
    finally:
        handoff.windows.clock = time.monotonic


# ---- where the browser goes after signing in (?next=) ---------------------------------------------------

def test_next_stays_on_this_site():
    from app.routers.auth import encoded_next, safe_next

    for target in ["/items", "/items?q=1", "/scan?code=http://example.com/x", "/a\\b"]:
        assert safe_next(target) == target, target
    for target in [None, "", "items", "https://evil.example", "//evil.example", "/\\evil.example",
                   "/\t/evil.example", "/\n/evil.example", "/\r\n/x", "/x\x7f"]:
        assert safe_next(target) == "/", target
    assert encoded_next("/") == "/" and encoded_next("/items?a=b c") == "/items?a=b+c"


def test_callback_with_a_tab_in_next_goes_home(app, admin, idp):
    """urlsplit drops tabs and newlines like a browser: '/<tab>/evil.example' was read as '//evil.example'
    and the callback answered with an empty Location."""
    _configure(admin)
    c, state = _start(app, idp, next_path="%2F%09%2Fevil.example")
    r = c.get(f"/auth/callback?code=good-code&state={state}")
    assert r.status_code == 302 and r.headers["location"] == "/"
    w, state = _window_start(app, idp, next_path="/\t/evil.example")
    page = w.get(f"/auth/callback?code=good-code&state={state}").text
    assert 'href="/auth/login?next=%2F"' in page
