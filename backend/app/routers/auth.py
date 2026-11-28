from __future__ import annotations

import hmac
import logging
import secrets
import threading
import time
from urllib.parse import parse_qsl, quote, urlencode, urlsplit, urlunsplit

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import JSONResponse, RedirectResponse
from itsdangerous import BadData, SignatureExpired, URLSafeTimedSerializer
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..auth.handoff import STATE_PREFIX as HANDOFF_STATE
from ..auth.handoff import codes as handoff_codes
from ..auth.handoff import handoff_page, valid_proof
from ..auth.handoff import windows as handoff_windows
from ..auth.oidc import SSOError, authorize_url, complete_login
from ..auth.passwords import hash_password, validate_new_password, verify_password
from ..auth.sessions import (
    LOGIN_COOKIE,
    SESSION_COOKIE,
    addressed_to_public_url,
    clear_cookie,
    cookie_values,
    create_session,
    delete_sessions,
    set_cookie,
)
from ..db import get_db
from ..deps import AuthContext, current_user, get_auth, get_cfg
from ..models import User
from ..services.sysconfig import SystemConfig
from ..services.users import AccessDenied, upsert_sso_user, user_dict

log = logging.getLogger("quickims.auth")
router = APIRouter()

_LOGIN_MAX_AGE = 900


def _serializer(request: Request) -> URLSafeTimedSerializer:
    return URLSafeTimedSerializer(request.app.state.boot.secret_key, salt="qims-login")


def safe_next(target: str | None) -> str:
    """``target`` when it is a path on this site, else "/". Browsers drop tabs and newlines from addresses
    and read a backslash like a slash, so "/\\host" and "/<tab>/host" would lead to another site."""
    if not target or not target.startswith("/") or target.startswith("//") or target.startswith("/\\"):
        return "/"
    if any(ch < " " or ch == "\x7f" for ch in target):
        return "/"
    parts = urlsplit(target)
    if parts.scheme or parts.netloc:
        return "/"
    return target


def encoded_next(target: str) -> str:
    """``target`` with its query fully percent-encoded. Nginx Proxy Manager's "Block Common Exploits"
    answers 403 for every URL whose query holds "=http://" - for example /scan?code=http://... after
    scanning a QR code with a web address in it."""
    parts = urlsplit(target)
    query = urlencode(parse_qsl(parts.query, keep_blank_values=True))
    return urlunsplit(("", "", parts.path or "/", query, parts.fragment))


def callback_url(cfg: SystemConfig, request: Request) -> str:
    base = cfg["public_url"].rstrip("/") if cfg["public_url"] else str(request.base_url).rstrip("/")
    return f"{base}/auth/callback"


def _login_error(code: str, detail: str = "", in_window: bool = False, proof: str = ""):
    """Back to the sign-in page with the error - or, in the sign-in window of the Nextcloud frame, a page
    that shows the error and passes it on to the frame (``proof``: which sign-in of the frame failed)."""
    if in_window:
        handoff_windows.note(proof, "failed", code, detail)
        return handoff_page(error=code, detail=detail[:500], proof=proof)
    url = f"/login?error={quote(code, safe='')}"
    if detail:
        url += f"&detail={quote(detail[:500], safe='')}"
    return RedirectResponse(url, status_code=302)


@router.get("/auth/login", include_in_schema=False)
def sso_start(
    request: Request,
    next: str = "/",
    moved: bool = False,
    handoff: bool = False,
    proof: str = "",
    cfg: SystemConfig = Depends(get_cfg),
):
    """Start single sign-on. ``handoff``: this is the pop-up window of QuickIMS inside Nextcloud, ``proof`` the
    SHA-256 of the secret its frame keeps (auth/handoff.py)."""
    if handoff and not valid_proof(proof):
        # opened by a QuickIMS page from before the update (it would not have the secret for the code)
        return _login_error(
            "handoff_outdated", "This sign-in window was opened by an older QuickIMS page. Reload QuickIMS in "
            "Nextcloud and sign in again.", True,
        )
    if handoff:
        handoff_windows.note(proof, "opened")
    if not cfg.sso_enabled:
        return _login_error("sso_disabled", "Single sign-on is not configured yet.", handoff, proof)
    elsewhere = cfg["public_url"] and not addressed_to_public_url(request, cfg)
    if not moved and (elsewhere or (cfg.is_https and request.url.scheme != "https")):
        # The identity provider sends the browser back to the QuickIMS address, where a login cookie set
        # for another address would be missing (and one set over http:// for an https:// address is
        # Secure, which the browser refuses over http): start the sign-in there instead.
        return RedirectResponse(
            f"{cfg['public_url'].rstrip('/')}/auth/login?next={quote(safe_next(next), safe='')}&moved=1"
            + (f"&handoff=1&proof={proof}" if handoff else ""),
            status_code=302,
        )
    if elsewhere:
        # Already sent here by the redirect above: the proxy in front of QuickIMS passes another Host
        # header than the browser's (nginx needs "proxy_set_header Host $host"). Go on rather than loop.
        log.warning(
            "Single sign-on started at the QuickIMS address %s, but the request names the host %r. If a "
            "reverse proxy is in front of QuickIMS, let it pass the Host header on.",
            cfg["public_url"], request.headers.get("host", ""),
        )
    state, nonce, verifier = secrets.token_urlsafe(24), secrets.token_urlsafe(24), secrets.token_urlsafe(48)
    if handoff:
        state = HANDOFF_STATE + state
    redirect_uri = callback_url(cfg, request)
    try:
        url = authorize_url(cfg, redirect_uri, state, nonce, verifier)
    except SSOError as exc:
        log.warning("SSO start failed: %s", exc)
        return _login_error("sso_unavailable", str(exc), handoff, proof)
    payload = {"s": state, "n": nonce, "v": verifier, "next": safe_next(next), "r": redirect_uri}
    if handoff:
        payload["h"] = proof
    resp = RedirectResponse(url, status_code=302)
    set_cookie(resp, LOGIN_COOKIE, _serializer(request).dumps(payload), cfg, request, _LOGIN_MAX_AGE)
    return resp


@router.get("/auth/callback", include_in_schema=False)
def sso_callback(
    request: Request,
    code: str | None = None,
    state: str | None = None,
    error: str | None = None,
    error_description: str | None = None,
    db: Session = Depends(get_db),
    cfg: SystemConfig = Depends(get_cfg),
):
    # the sign-in window of QuickIMS inside Nextcloud: errors are shown there and passed on to the frame
    in_window = bool(state) and state.startswith(HANDOFF_STATE)
    if error:
        return _login_error("sso_denied", error_description or error, in_window)
    raws = cookie_values(request, LOGIN_COOKIE)
    if not raws:
        start = f"Start the sign-in at {cfg['public_url']}." if cfg["public_url"] else "Please try again."
        return _login_error(
            "login_cookie_missing",
            f"The browser did not keep the sign-in cookie. {start} If QuickIMS is shown inside Nextcloud on "
            "another domain, open QuickIMS in its own tab, or check Administration → System → Addresses & "
            "embedding in Nextcloud → Cookie SameSite and Partitioned cookie (CHIPS).",
            in_window,
        )
    payload, valid, expired = None, False, False
    for raw in reversed(raws):  # newest first; a second copy can be left from other cookie settings
        try:
            p = _serializer(request).loads(raw, max_age=_LOGIN_MAX_AGE)
        except SignatureExpired:
            expired = True
            continue
        except BadData:
            continue
        valid = True
        if isinstance(p, dict) and state and hmac.compare_digest(state.encode(), str(p.get("s", "")).encode()):
            payload = p
            break
    if not valid and expired:
        return _login_error("login_expired", "The login took too long. Please try again.", in_window)
    if not code or payload is None:
        return _login_error("state_mismatch", "Login state mismatch. Please try again.", in_window)
    proof = payload.get("h") if in_window else None
    if in_window and not valid_proof(proof):
        # a login cookie from before the update (it marked the window with 1)
        return _login_error(
            "handoff_outdated", "This sign-in window was opened by an older QuickIMS page. Reload QuickIMS in "
            "Nextcloud and sign in again.", True,
        )
    try:
        identity = complete_login(cfg, code, payload["r"], payload["v"], payload["n"])
        user = upsert_sso_user(db, cfg, identity)
    except SSOError as exc:
        log.warning("SSO callback failed: %s", exc)
        return _login_error("sso_failed", str(exc), in_window, proof or "")
    except AccessDenied as exc:
        return _login_error("access_denied", str(exc), in_window, proof or "")
    if proof:
        # The pop-up window of QuickIMS inside Nextcloud: no session for this top-level window (it would
        # outlive a Sign out in the frame); a one-time code for the frame instead, handed over by the page
        # and only good together with the frame's secret.
        resp = handoff_page(code=handoff_codes.issue(user.id, proof), proof=proof, next_path=safe_next(payload["next"]))
        handoff_windows.note(proof, "done")
        clear_cookie(resp, LOGIN_COOKIE, cfg, request)
        log.info("User %s signed in via %s in the sign-in window of the Nextcloud frame", user.username, cfg["sso_provider"])
        return resp
    replace_sessions(db, request)
    token = create_session(db, user, request.headers.get("user-agent", ""), cfg["session_days"])
    resp = RedirectResponse(encoded_next(safe_next(payload["next"])), status_code=302)
    clear_cookie(resp, LOGIN_COOKIE, cfg, request)
    set_cookie(resp, SESSION_COOKIE, token, cfg, request, cfg["session_days"] * 86400)
    log.info("User %s signed in via %s", user.username, cfg["sso_provider"])
    return resp


def replace_sessions(db: Session, request: Request) -> None:
    """A new sign-in replaces the sessions of every session cookie this browser still sends."""
    delete_sessions(db, cookie_values(request, SESSION_COOKIE))


class Handoff(BaseModel):
    code: str = Field(min_length=1, max_length=256)
    secret: str = Field(default="", max_length=256)  # missing in a frame page from before the update


@router.post("/api/auth/handoff")
def sso_handoff(body: Handoff, request: Request, db: Session = Depends(get_db), cfg: SystemConfig = Depends(get_cfg)):
    """QuickIMS inside Nextcloud: the frame exchanges the code from its sign-in window for a session.

    The request comes from the frame, so the session cookie lands in the frame's own cookie jar (partitioned
    under the Nextcloud site). The code works once, for 60 seconds, and only with the secret of the frame
    that opened the window (auth/handoff.py)."""
    user_id = handoff_codes.redeem(body.code, body.secret)
    user = db.get(User, user_id) if user_id is not None else None
    if user is None or not user.is_active or not cfg.sso_enabled:
        raise HTTPException(400, "This sign-in has expired or was already used. Sign in again.")
    replace_sessions(db, request)
    token = create_session(db, user, request.headers.get("user-agent", ""), cfg["session_days"])
    resp = JSONResponse({"ok": True})
    set_cookie(resp, SESSION_COOKIE, token, cfg, request, cfg["session_days"] * 86400)
    log.info("User %s signed in inside the Nextcloud frame (code from the sign-in window)", user.username)
    return resp


@router.get("/api/auth/handoff/status")
def sso_handoff_status(proof: str = ""):
    """How far the sign-in window of this proof got - "unknown", "opened", "done" or "failed" (with the error) -
    for a frame whose window cannot report back (blocked, or cut off from the frame)."""
    return JSONResponse(handoff_windows.get(proof), headers={"Cache-Control": "no-store"})


# ---- local accounts ------------------------------------------------------------------

class _Throttle:
    """Tiny in-memory brute-force protection: at most ``limit`` failures per key within ``window`` seconds."""

    MAX_KEYS = 10_000  # rotating (forged) addresses make a key each: memory stays bounded

    def __init__(self, limit: int, window: float):
        self.limit, self.window = limit, window
        self._hits: dict[str, list[float]] = {}
        self._lock = threading.Lock()

    def _recent(self, key: str, now: float) -> list[float]:
        return [t for t in self._hits.get(key, ()) if now - t < self.window]

    def blocked(self, key: str) -> bool:
        with self._lock:
            return len(self._recent(key, time.monotonic())) >= self.limit

    def fail(self, key: str) -> int:
        """Record a failure. Returns the failures within the window, this one included."""
        now = time.monotonic()
        with self._lock:
            hits = self._recent(key, now)
            hits.append(now)
            self._hits[key] = hits
            if len(self._hits) > self.MAX_KEYS:
                for k in [k for k, v in self._hits.items() if now - v[-1] >= self.window]:
                    del self._hits[k]
                if len(self._hits) > self.MAX_KEYS:  # keep the keys with the most (and latest) failures
                    by_use = sorted(self._hits, key=lambda k: (len(self._hits[k]), self._hits[k][-1]))
                    for k in by_use[: len(self._hits) - self.MAX_KEYS // 2]:
                        del self._hits[k]
            return len(hits)

    def reset(self, key: str) -> None:
        with self._lock:
            self._hits.pop(key, None)


# Per address and username: a person who mistypes. Its address comes from X-Forwarded-For, which a
# client can forge when FORWARDED_ALLOW_IPS trusts more than the proxy hop.
_throttle = _Throttle(limit=10, window=600.0)
# Per address, any usernames: one address cannot try name after name (each try costs a password hash).
_addr_throttle = _Throttle(limit=50, window=600.0)
# Per username, from any address: limits guessing however many (or forged) addresses are used.
# Browsers that signed in as that user before are let through (the known-browser cookie), so an attack
# cannot lock the administrator out of the local account that still works when single sign-on breaks.
# Every name is counted, existing or not, and a name without an account costs a password hash too: neither
# the answer nor the time tells which usernames exist. The table keeps the names with the most failures
# when it is full, so made-up names cannot crowd a real one out (_Throttle.fail).
_user_throttle = _Throttle(limit=30, window=900.0)
_user_warned: dict[str, float] = {}
# what a username without a local account is checked against: a password nobody knows
_NO_ACCOUNT_HASH = hash_password(secrets.token_urlsafe(24))

KNOWN_COOKIE = "qims_known"
_KNOWN_PATH = "/api/auth/login"  # sent with sign-in requests only
_KNOWN_MAX_AGE = 400 * 86400  # the longest browsers keep a cookie; renewed at every local sign-in
_KNOWN_NAMES = 5


def _known_serializer(request: Request) -> URLSafeTimedSerializer:
    return URLSafeTimedSerializer(request.app.state.boot.secret_key, salt="qims-known-browser")


def known_usernames(request: Request) -> list[str]:
    """Usernames (lower case) this browser signed in with locally - from the signed, HttpOnly cookie."""
    names: list[str] = []
    for raw in cookie_values(request, KNOWN_COOKIE):
        try:
            data = _known_serializer(request).loads(raw, max_age=_KNOWN_MAX_AGE)
        except BadData:
            continue
        if isinstance(data, list):
            names += [n for n in data if isinstance(n, str) and n not in names]
    return names


def remember_browser(response: Response, request: Request, cfg: SystemConfig, username: str) -> None:
    name = username.strip().lower()
    names = [name] + [n for n in known_usernames(request) if n != name]
    value = _known_serializer(request).dumps(names[:_KNOWN_NAMES])
    set_cookie(response, KNOWN_COOKIE, value, cfg, request, _KNOWN_MAX_AGE, path=_KNOWN_PATH)


class LocalLogin(BaseModel):
    username: str = Field(min_length=1, max_length=255)
    password: str = Field(min_length=1, max_length=1024)


def _client_ip(request: Request) -> str:
    return request.client.host if request.client else "?"


@router.post("/api/auth/login")
def local_login(body: LocalLogin, request: Request, db: Session = Depends(get_db), cfg: SystemConfig = Depends(get_cfg)):
    if not cfg["local_login"]:
        raise HTTPException(403, "Local sign-in is disabled. Use single sign-on.")
    name = body.username.strip().lower()  # one key per account, however the name is spelled
    ip = _client_ip(request)
    ip_key = f"{ip}|{name}"
    known = name in known_usernames(request)
    if _throttle.blocked(ip_key):
        raise HTTPException(429, "Too many failed attempts. Wait a few minutes.")
    if _addr_throttle.blocked(ip) and not known:
        raise HTTPException(429, "Too many failed attempts from this address. Wait a few minutes.")
    if _user_throttle.blocked(name) and not known:
        raise HTTPException(
            429, "Too many failed attempts for this username. Wait a few minutes, or sign in from a browser "
                 "that signed in with it before."
        )
    user = db.scalar(select(User).where(User.subject == f"local:{body.username.strip()}"))
    stored = user.password_hash if user is not None and user.password_hash else _NO_ACCOUNT_HASH
    password_ok = verify_password(body.password, stored) and user is not None
    if user is None or not user.is_active or not password_ok:
        _throttle.fail(ip_key)
        _addr_throttle.fail(ip)
        if _user_throttle.fail(name) >= _user_throttle.limit and user is not None:
            now = time.monotonic()
            if now - _user_warned.get(name, -_user_throttle.window) >= _user_throttle.window:
                if len(_user_warned) > 1000:
                    _user_warned.clear()
                _user_warned[name] = now
                log.warning(
                    "Local sign-in as %r is paused for browsers that never signed in with it: %d failed attempts "
                    "within %d minutes, the last one from %s. Someone may be guessing the password.",
                    name, _user_throttle.limit, int(_user_throttle.window // 60), _client_ip(request),
                )
        raise HTTPException(401, "Wrong username or password")
    _throttle.reset(ip_key)
    replace_sessions(db, request)
    token = create_session(db, user, request.headers.get("user-agent", ""), cfg["session_days"])
    resp = JSONResponse({"ok": True})
    set_cookie(resp, SESSION_COOKIE, token, cfg, request, cfg["session_days"] * 86400)
    remember_browser(resp, request, cfg, body.username)
    return resp


@router.post("/api/auth/logout")
def logout(request: Request, db: Session = Depends(get_db), cfg: SystemConfig = Depends(get_cfg)):
    replace_sessions(db, request)  # every session cookie the browser sent, not only the last one
    resp = JSONResponse({"ok": True})
    clear_cookie(resp, SESSION_COOKIE, cfg, request)
    return resp


@router.get("/api/auth/config")
def auth_config(cfg: SystemConfig = Depends(get_cfg)):
    return {
        "org_name": cfg["org_name"],
        "local_login": cfg["local_login"],
        "sso": {
            "enabled": cfg.sso_enabled,
            "provider": cfg["sso_provider"],
            "label": cfg["sso_button_label"],
            "auto_login": cfg["sso_auto_login"] and cfg.sso_enabled,
        },
        "setup_completed": cfg["setup_completed"],
        # the sites allowed to show QuickIMS in a frame (the same list as in the CSP frame-ancestors header): the
        # sign-in page inside a frame uses it when the browser does not name the parent page
        "embedders": [o for o in cfg.frame_ancestors if o != "'self'"],
    }


@router.get("/api/me")
def me(auth: AuthContext = Depends(get_auth)):
    if auth.user is None:
        raise HTTPException(401, "Not signed in")
    return {**user_dict(auth.user), "csrf_token": auth.session.csrf_token}


class PasswordChange(BaseModel):
    current_password: str
    new_password: str


@router.post("/api/me/password")
def change_password(body: PasswordChange, db: Session = Depends(get_db), user: User = Depends(current_user)):
    if not user.subject.startswith("local:"):
        raise HTTPException(400, "This account signs in through single sign-on.")
    if not verify_password(body.current_password, user.password_hash):
        raise HTTPException(400, "Current password is wrong")
    problem = validate_new_password(body.new_password)
    if problem:
        raise HTTPException(400, problem)
    user.password_hash = hash_password(body.new_password)
    db.commit()
    return {"ok": True}
