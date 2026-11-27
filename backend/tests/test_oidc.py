"""End-to-end OIDC login against a mocked Nextcloud "OpenID Connect Provider" app."""

from __future__ import annotations

import base64
import hashlib
import json
import time
from urllib.parse import parse_qs, urlparse

import httpx
import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi.testclient import TestClient

from app.auth import oidc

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
                "scopes_supported": ["openid", "profile", "email", "groups"],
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
