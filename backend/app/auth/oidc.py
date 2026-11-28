"""Single sign-on: generic OpenID Connect and Nextcloud's built-in OAuth2 server.

Recommended with Nextcloud: the "OpenID Connect Provider" app (H2CK/oidc). It exposes
discovery at ``<nextcloud>/index.php/.well-known/openid-configuration``, signs ID tokens with
RS256 by default, supports PKCE and returns the ``groups`` claim (group IDs) from the UserInfo
endpoint when the ``groups`` scope is requested. Its ``sub`` is the Nextcloud user id.

Alternative without extra apps: Nextcloud core OAuth2 (Administration -> Security). It always
shows a "Grant access" page and has no ID token; we read the user from
``/ocs/v2.php/cloud/user`` which includes group IDs.
"""

from __future__ import annotations

import base64
import hashlib
import logging
import os
import time
from dataclasses import dataclass, field
from urllib.parse import urlencode

import httpx
import jwt

from ..services.sysconfig import SystemConfig, origin_of
from .roles import normalize_groups

log = logging.getLogger("quickims.sso")

_DISCOVERY_TTL = 3600.0
_discovery_cache: dict[str, tuple[float, dict]] = {}
_jwks_cache: dict[str, tuple[float, dict]] = {}


class SSOError(Exception):
    """Login failed; message is safe to show to the user."""


@dataclass
class Identity:
    subject: str
    username: str
    display_name: str = ""
    email: str | None = None
    groups: list[str] = field(default_factory=list)


_ca_warned: set[str] = set()


def tls_verify() -> bool | str:
    """How QuickIMS checks the identity provider's certificate: SSO_TLS_VERIFY, SSO_CA_BUNDLE (a file in the
    container, such as /data/nextcloud-ca.pem). A bundle that is not there - a path on the host, written into
    .env when older versions did not pass it on - is logged and left out: the standard certificate authorities
    are still checked, and single sign-on keeps working for a Nextcloud with a public certificate."""
    if os.environ.get("SSO_TLS_VERIFY", "").strip().lower() in ("0", "false", "no", "off"):
        return False
    bundle = os.environ.get("SSO_CA_BUNDLE", "").strip()
    if not bundle:
        return True
    if os.path.isfile(bundle) and os.access(bundle, os.R_OK):
        return bundle
    if bundle not in _ca_warned:
        _ca_warned.add(bundle)
        log.warning(
            "SSO_CA_BUNDLE=%s: no readable file at that path inside the container, so it is not used (the "
            "standard certificate authorities are). For a private CA, put the file into the data folder and set "
            "SSO_CA_BUNDLE=/data/<file name> in .env (docs/deployment.md).", bundle,
        )
    return True


def _http() -> httpx.Client:
    return httpx.Client(timeout=15.0, follow_redirects=True, verify=tls_verify())


def nextcloud_base(cfg: SystemConfig) -> str:
    return cfg["nextcloud_url"].rstrip("/")


def discovery_url(cfg: SystemConfig) -> str:
    if cfg["oidc_discovery_url"]:
        return cfg["oidc_discovery_url"]
    issuer = cfg["oidc_issuer"].rstrip("/")
    return f"{issuer}/.well-known/openid-configuration" if issuer else ""


def get_discovery(cfg: SystemConfig, force: bool = False) -> dict:
    url = discovery_url(cfg)
    if not url:
        raise SSOError("OpenID Connect is not configured (issuer or discovery URL missing).")
    hit = _discovery_cache.get(url)
    if hit and not force and time.monotonic() - hit[0] < _DISCOVERY_TTL:
        return hit[1]
    try:
        with _http() as client:
            resp = client.get(url, headers={"Accept": "application/json"})
            resp.raise_for_status()
            doc = resp.json()
    except (httpx.HTTPError, ValueError) as exc:
        raise SSOError(f"Could not load OpenID configuration from {url}: {exc}") from exc
    for key in ("issuer", "authorization_endpoint", "token_endpoint"):
        if not doc.get(key):
            raise SSOError(f"OpenID configuration at {url} has no '{key}'.")
    _discovery_cache[url] = (time.monotonic(), doc)
    return doc


def pkce_challenge(verifier: str) -> str:
    digest = hashlib.sha256(verifier.encode()).digest()
    return base64.urlsafe_b64encode(digest).decode().rstrip("=")


def requested_scopes(cfg: SystemConfig, doc: dict) -> str:
    """The scopes QuickIMS asks for: the configured ones. Only the default (an admin never set Scopes)
    drops "groups" for a provider whose discovery lists its scopes without it, because some providers
    refuse a sign-in that asks for a scope they do not know (Keycloak: invalid_scope)."""
    scopes = cfg["oidc_scopes"] or "openid"
    supported = doc.get("scopes_supported")
    if cfg.sources.get("oidc_scopes", "default") == "default" and isinstance(supported, list) and "groups" not in supported:
        scopes = " ".join(s for s in scopes.split() if s != "groups")
    return scopes


def authorize_url(cfg: SystemConfig, redirect_uri: str, state: str, nonce: str, verifier: str) -> str:
    provider = cfg["sso_provider"]
    if provider == "oidc":
        doc = get_discovery(cfg)
        params = {
            "response_type": "code",
            "client_id": cfg["oidc_client_id"],
            "redirect_uri": redirect_uri,
            "scope": requested_scopes(cfg, doc),
            "state": state,
            "nonce": nonce,
            "code_challenge": pkce_challenge(verifier),
            "code_challenge_method": "S256",
        }
        sep = "&" if "?" in doc["authorization_endpoint"] else "?"
        return doc["authorization_endpoint"] + sep + urlencode(params)
    if provider == "nextcloud":
        base = nextcloud_base(cfg)
        params = {
            "response_type": "code",
            "client_id": cfg["nc_client_id"],
            "redirect_uri": redirect_uri,
            "state": state,
        }
        return f"{base}/index.php/apps/oauth2/authorize?" + urlencode(params)
    raise SSOError("Single sign-on is not configured.")


def _token_request(endpoint: str, data: dict, client_id: str, client_secret: str, methods: list[str] | None) -> dict:
    auth = None
    body = dict(data)
    methods = methods or ["client_secret_basic"]
    if client_secret and "client_secret_basic" in methods:
        auth = (client_id, client_secret)
    else:
        body["client_id"] = client_id
        if client_secret:
            body["client_secret"] = client_secret
    try:
        with _http() as client:
            resp = client.post(endpoint, data=body, auth=auth, headers={"Accept": "application/json"})
    except httpx.HTTPError as exc:
        raise SSOError(f"Token request failed: {exc}") from exc
    if resp.status_code >= 400:
        detail = resp.text[:300]
        log.warning("Token endpoint %s returned %s: %s", endpoint, resp.status_code, detail)
        raise SSOError(f"The identity provider rejected the login (HTTP {resp.status_code}).")
    try:
        return resp.json()
    except ValueError as exc:
        raise SSOError("The identity provider returned an invalid token response.") from exc


def _jwks(uri: str, force: bool = False) -> dict:
    hit = _jwks_cache.get(uri)
    if hit and not force and time.monotonic() - hit[0] < _DISCOVERY_TTL:
        return hit[1]
    try:
        with _http() as client:
            resp = client.get(uri)
            resp.raise_for_status()
            data = resp.json()
    except (httpx.HTTPError, ValueError) as exc:
        raise SSOError(f"Could not load signing keys: {exc}") from exc
    _jwks_cache[uri] = (time.monotonic(), data)
    return data


def _signing_key(doc: dict, token: str, alg: str, client_secret: str):
    if alg.startswith("HS"):
        if not client_secret:
            raise SSOError("ID token is HMAC-signed but no client secret is configured.")
        return client_secret
    uri = doc.get("jwks_uri")
    if not uri:
        raise SSOError("OpenID configuration has no jwks_uri.")
    kid = jwt.get_unverified_header(token).get("kid")
    for force in (False, True):  # refetch once on key rotation
        keyset = jwt.PyJWKSet.from_dict(_jwks(uri, force=force))
        for key in keyset.keys:
            if kid is None or key.key_id == kid:
                return key.key
    raise SSOError("No matching signing key for the ID token.")


def _validate_id_token(cfg: SystemConfig, doc: dict, id_token: str, nonce: str) -> dict:
    try:
        header = jwt.get_unverified_header(id_token)
    except jwt.PyJWTError as exc:
        raise SSOError("Malformed ID token.") from exc
    alg = header.get("alg", "")
    if not alg or alg.lower() == "none":
        raise SSOError("Unsigned ID tokens are not accepted.")
    key = _signing_key(doc, id_token, alg, cfg["oidc_client_secret"])
    try:
        claims = jwt.decode(
            id_token,
            key,
            algorithms=[alg],
            audience=cfg["oidc_client_id"],
            issuer=doc["issuer"],
            leeway=120,
            options={"require": ["exp", "iat", "sub"]},
        )
    except jwt.PyJWTError as exc:
        raise SSOError(f"ID token rejected: {exc}") from exc
    if claims.get("nonce") != nonce:
        raise SSOError("ID token nonce mismatch. Please try again.")
    return claims


def _subject_prefix(cfg: SystemConfig, issuer: str) -> str:
    # Users of the Nextcloud OIDC app share the "nc:" namespace with other Nextcloud logins.
    nc = origin_of(cfg["nextcloud_url"]) if cfg["nextcloud_url"] else ""
    return "nc" if nc and origin_of(issuer) == nc else "oidc"


def complete_login(cfg: SystemConfig, code: str, redirect_uri: str, verifier: str, nonce: str) -> Identity:
    provider = cfg["sso_provider"]
    if provider == "oidc":
        doc = get_discovery(cfg)
        tokens = _token_request(
            doc["token_endpoint"],
            {"grant_type": "authorization_code", "code": code, "redirect_uri": redirect_uri, "code_verifier": verifier},
            cfg["oidc_client_id"],
            cfg["oidc_client_secret"],
            doc.get("token_endpoint_auth_methods_supported"),
        )
        id_token = tokens.get("id_token")
        if not id_token:
            raise SSOError("The identity provider did not return an ID token (is 'openid' in the scopes?).")
        claims = _validate_id_token(cfg, doc, id_token, nonce)
        userinfo_ep = doc.get("userinfo_endpoint")
        access = tokens.get("access_token")
        if userinfo_ep and access:
            try:
                with _http() as client:
                    resp = client.get(userinfo_ep, headers={"Authorization": f"Bearer {access}", "Accept": "application/json"})
                if resp.status_code == 200:
                    info = resp.json()
                    if info.get("sub") == claims["sub"]:
                        claims = {**claims, **info}
                else:
                    log.info("UserInfo returned HTTP %s; using ID token claims only", resp.status_code)
            except (httpx.HTTPError, ValueError) as exc:
                log.info("UserInfo request failed (%s); using ID token claims only", exc)
        sub = str(claims["sub"])
        username = str(claims.get(cfg["oidc_username_claim"]) or claims.get("preferred_username") or claims.get("email") or sub)
        return Identity(
            subject=f"{_subject_prefix(cfg, doc['issuer'])}:{sub}",
            username=username,
            display_name=str(claims.get("name") or username),
            email=claims.get("email"),
            groups=normalize_groups(claims.get(cfg["oidc_groups_claim"])),
        )
    if provider == "nextcloud":
        base = nextcloud_base(cfg)
        tokens = _token_request(
            f"{base}/index.php/apps/oauth2/api/v1/token",
            {"grant_type": "authorization_code", "code": code, "redirect_uri": redirect_uri},
            cfg["nc_client_id"],
            cfg["nc_client_secret"],
            ["client_secret_post"],
        )
        access = tokens.get("access_token")
        if not access:
            raise SSOError("Nextcloud did not return an access token.")
        try:
            with _http() as client:
                resp = client.get(
                    f"{base}/ocs/v2.php/cloud/user",
                    params={"format": "json"},
                    headers={"Authorization": f"Bearer {access}", "OCS-APIRequest": "true", "Accept": "application/json"},
                )
                resp.raise_for_status()
                data = resp.json()["ocs"]["data"]
        except (httpx.HTTPError, ValueError, KeyError, TypeError) as exc:
            raise SSOError(f"Could not read the Nextcloud user: {exc}") from exc
        uid = str(data["id"])
        return Identity(
            subject=f"nc:{uid}",
            username=uid,
            display_name=str(data.get("displayname") or data.get("display-name") or uid),
            email=data.get("email") or None,
            groups=normalize_groups(data.get("groups")),
        )
    raise SSOError("Single sign-on is not configured.")


def groups_mapping_configured(cfg: SystemConfig) -> bool:
    """Roles or sign-in permission depend on the user's groups."""
    keys = ("role_admin_groups", "role_editor_groups", "role_viewer_groups", "allowed_groups")
    return any(str(cfg[k] or "").strip() for k in keys) or cfg["default_role"] == "none"


def test_configuration(cfg: SystemConfig) -> dict:
    """Used by the setup wizard: check the server can reach the identity provider."""
    if cfg["sso_provider"] == "oidc":
        doc = get_discovery(cfg, force=True)
        scopes = requested_scopes(cfg, doc)
        return {
            "ok": True,
            "issuer": doc.get("issuer"),
            "authorization_endpoint": doc.get("authorization_endpoint"),
            "token_endpoint": doc.get("token_endpoint"),
            "userinfo_endpoint": doc.get("userinfo_endpoint"),
            "scopes_supported": doc.get("scopes_supported"),
            "groups_scope_supported": "groups" in (doc.get("scopes_supported") or []),
            # what a sign-in asks for; without "groups" the Nextcloud OIDC app sends no groups (roles)
            "scopes_requested": scopes,
            "groups_scope_requested": "groups" in scopes.split(),
            "groups_mapping": groups_mapping_configured(cfg),
        }
    if cfg["sso_provider"] == "nextcloud":
        base = nextcloud_base(cfg)
        try:
            with _http() as client:
                resp = client.get(f"{base}/status.php")
                resp.raise_for_status()
                status = resp.json()
        except (httpx.HTTPError, ValueError) as exc:
            raise SSOError(f"Could not reach Nextcloud at {base}: {exc}") from exc
        return {"ok": True, "nextcloud_version": status.get("versionstring"), "installed": status.get("installed")}
    raise SSOError("Choose an SSO provider first.")
