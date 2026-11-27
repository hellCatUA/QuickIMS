from __future__ import annotations

import hmac
import logging
import secrets
import threading
import time
from urllib.parse import quote

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse, RedirectResponse
from itsdangerous import BadSignature, URLSafeTimedSerializer
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..auth.oidc import SSOError, authorize_url, complete_login
from ..auth.passwords import hash_password, validate_new_password, verify_password
from ..auth.sessions import (
    LOGIN_COOKIE,
    SESSION_COOKIE,
    clear_cookie,
    create_session,
    delete_session,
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
    if not target or not target.startswith("/") or target.startswith("//") or target.startswith("/\\"):
        return "/"
    return target


def callback_url(cfg: SystemConfig, request: Request) -> str:
    base = cfg["public_url"].rstrip("/") if cfg["public_url"] else str(request.base_url).rstrip("/")
    return f"{base}/auth/callback"


def _login_error(code: str, detail: str = "") -> RedirectResponse:
    url = f"/login?error={quote(code)}"
    if detail:
        url += f"&detail={quote(detail[:300])}"
    return RedirectResponse(url, status_code=302)


@router.get("/auth/login", include_in_schema=False)
def sso_start(request: Request, next: str = "/", cfg: SystemConfig = Depends(get_cfg)):
    if not cfg.sso_enabled:
        return _login_error("sso_disabled", "Single sign-on is not configured yet.")
    state, nonce, verifier = secrets.token_urlsafe(24), secrets.token_urlsafe(24), secrets.token_urlsafe(48)
    redirect_uri = callback_url(cfg, request)
    try:
        url = authorize_url(cfg, redirect_uri, state, nonce, verifier)
    except SSOError as exc:
        log.warning("SSO start failed: %s", exc)
        return _login_error("sso_unavailable", str(exc))
    payload = {"s": state, "n": nonce, "v": verifier, "next": safe_next(next), "r": redirect_uri}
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
    if error:
        return _login_error("sso_denied", error_description or error)
    raw = request.cookies.get(LOGIN_COOKIE)
    if not raw:
        return _login_error(
            "login_cookie_missing",
            "The browser did not keep the login cookie. If QuickIMS is embedded in Nextcloud on a "
            "different domain, check Settings -> System -> Cookies, or open QuickIMS in its own tab.",
        )
    try:
        payload = _serializer(request).loads(raw, max_age=_LOGIN_MAX_AGE)
    except BadSignature:
        return _login_error("login_expired", "The login took too long. Please try again.")
    if not code or not state or not hmac.compare_digest(state, payload["s"]):
        return _login_error("state_mismatch", "Login state mismatch. Please try again.")
    try:
        identity = complete_login(cfg, code, payload["r"], payload["v"], payload["n"])
        user = upsert_sso_user(db, cfg, identity)
    except SSOError as exc:
        log.warning("SSO callback failed: %s", exc)
        return _login_error("sso_failed", str(exc))
    except AccessDenied as exc:
        return _login_error("access_denied", str(exc))
    token = create_session(db, user, request.headers.get("user-agent", ""), cfg["session_days"])
    resp = RedirectResponse(payload["next"], status_code=302)
    clear_cookie(resp, LOGIN_COOKIE, cfg, request)
    set_cookie(resp, SESSION_COOKIE, token, cfg, request, cfg["session_days"] * 86400)
    log.info("User %s signed in via %s", user.username, cfg["sso_provider"])
    return resp


# ---- local accounts ------------------------------------------------------------------

class _Throttle:
    """Tiny in-memory brute-force protection for local logins."""

    def __init__(self, limit: int = 10, window: float = 600.0):
        self.limit, self.window = limit, window
        self._hits: dict[str, list[float]] = {}
        self._lock = threading.Lock()

    def blocked(self, key: str) -> bool:
        now = time.monotonic()
        with self._lock:
            hits = [t for t in self._hits.get(key, []) if now - t < self.window]
            self._hits[key] = hits
            return len(hits) >= self.limit

    def fail(self, key: str) -> None:
        with self._lock:
            self._hits.setdefault(key, []).append(time.monotonic())

    def reset(self, key: str) -> None:
        with self._lock:
            self._hits.pop(key, None)


_throttle = _Throttle()


class LocalLogin(BaseModel):
    username: str = Field(min_length=1, max_length=255)
    password: str = Field(min_length=1, max_length=1024)


def _client_ip(request: Request) -> str:
    return request.client.host if request.client else "?"


@router.post("/api/auth/login")
def local_login(body: LocalLogin, request: Request, db: Session = Depends(get_db), cfg: SystemConfig = Depends(get_cfg)):
    if not cfg["local_login"]:
        raise HTTPException(403, "Local sign-in is disabled. Use single sign-on.")
    key = f"{_client_ip(request)}|{body.username.lower()}"
    if _throttle.blocked(key):
        raise HTTPException(429, "Too many failed attempts. Wait a few minutes.")
    user = db.scalar(select(User).where(User.subject == f"local:{body.username.strip()}"))
    if user is None or not user.is_active or not verify_password(body.password, user.password_hash):
        _throttle.fail(key)
        raise HTTPException(401, "Wrong username or password")
    _throttle.reset(key)
    token = create_session(db, user, request.headers.get("user-agent", ""), cfg["session_days"])
    resp = JSONResponse({"ok": True})
    set_cookie(resp, SESSION_COOKIE, token, cfg, request, cfg["session_days"] * 86400)
    return resp


@router.post("/api/auth/logout")
def logout(request: Request, db: Session = Depends(get_db), cfg: SystemConfig = Depends(get_cfg)):
    delete_session(db, request.cookies.get(SESSION_COOKIE))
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
