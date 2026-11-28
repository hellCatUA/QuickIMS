"""Request dependencies: DB session, config, authentication, roles, CSRF."""

from __future__ import annotations

import hmac
from dataclasses import dataclass

from fastapi import Depends, HTTPException, Request
from sqlalchemy.orm import Session

from .auth.roles import has_role
from .auth.sessions import SESSION_COOKIE, resolve_session
from .db import get_db
from .models import AuthSession, User
from .services.sysconfig import SystemConfig

UNSAFE_METHODS = {"POST", "PUT", "PATCH", "DELETE"}
SIGN_IN_PATH = "/api/auth/login"
HANDOFF_PATH = "/api/auth/handoff"  # QuickIMS inside Nextcloud: the code from the sign-in window
SIGN_IN_PATHS = {SIGN_IN_PATH, HANDOFF_PATH}


def get_cfg(request: Request) -> SystemConfig:
    return request.app.state.config.get()


@dataclass
class AuthContext:
    user: User | None
    session: AuthSession | None


def get_auth(request: Request, db: Session = Depends(get_db), cfg: SystemConfig = Depends(get_cfg)) -> AuthContext:
    cached = getattr(request.state, "auth", None)
    if cached is not None:
        return cached
    resolved = resolve_session(db, request.cookies.get(SESSION_COOKIE), cfg["session_days"])
    ctx = AuthContext(user=resolved[1], session=resolved[0]) if resolved else AuthContext(None, None)
    request.state.auth = ctx
    return ctx


def arrived_over_https(request: Request) -> bool:
    """Whether the browser reached QuickIMS over HTTPS: the scheme uvicorn settled on (X-Forwarded-Proto from
    a trusted proxy), or X-Forwarded-Proto: https from a proxy hop that FORWARDED_ALLOW_IPS does not trust.
    A web page cannot add that header to a request for another origin, so a made-up one only fails the
    request of whoever made it up."""
    if request.url.scheme == "https":
        return True
    return request.headers.get("x-forwarded-proto", "").split(",")[0].strip().lower() == "https"


def csrf_protect(request: Request, auth: AuthContext = Depends(get_auth), cfg: SystemConfig = Depends(get_cfg)) -> None:
    """Every state-changing API call must carry the session's CSRF token in a header.

    A cross-site page cannot read the token (it is only returned by /api/me to our own
    origin), and cannot set custom headers on cross-origin requests without CORS.
    """
    if request.method not in UNSAFE_METHODS:
        return
    origin = (request.headers.get("origin") or "").lower()
    if origin:
        host = request.headers.get("host", "").lower()
        same_host = origin.split("://", 1)[-1] == host  # scheme may differ behind a TLS proxy
        if not same_host and origin != cfg.public_origin:
            raise HTTPException(403, "Cross-origin request blocked")
    if request.url.path in SIGN_IN_PATHS:
        # A sign-in needs no CSRF token (there is none yet, or it belongs to the session the sign-in replaces),
        # so what the browser says about the page that sent it is all that guards these two. The host name alone
        # is not enough: a page on http:// at QuickIMS's name - someone in the network before the proxy's
        # redirect to https - must not sign this browser in to an account of that page's choosing.
        if origin.startswith("http://") and arrived_over_https(request):
            raise HTTPException(403, "Cross-origin request blocked")
        if request.headers.get("sec-fetch-site", "same-origin") != "same-origin":
            raise HTTPException(403, "Sign-in requests must come from the QuickIMS sign-in page.")
    from_quickims = bool(origin) or request.headers.get("sec-fetch-site") == "same-origin"
    if request.url.path == HANDOFF_PATH and not from_quickims:
        # only QuickIMS's own page exchanges a code (browsers send Origin with every fetch() POST): no other
        # page can sign this browser in to an account of its choosing
        raise HTTPException(403, "Sign-in requests must come from the QuickIMS sign-in page.")
    if auth.session is None:
        return  # unauthenticated: the endpoint's own auth check will reject it
    if request.url.path in SIGN_IN_PATHS:
        # Signing in while a session cookie exists (an old tab, a bookmarked /login, an SSO error page):
        # the new sign-in replaces that session, so its CSRF token is not needed - but the request must
        # come from a QuickIMS page. Browsers send Origin (checked above) with every fetch() POST.
        if from_quickims:
            return
        raise HTTPException(403, "Sign-in requests must come from the QuickIMS sign-in page.")
    sent = request.headers.get("x-csrf-token", "")
    if not sent or not hmac.compare_digest(sent.encode(), auth.session.csrf_token.encode()):
        raise HTTPException(403, "Missing or invalid CSRF token. Reload the page.")


def current_user(auth: AuthContext = Depends(get_auth)) -> User:
    if auth.user is None:
        raise HTTPException(401, "Not signed in")
    return auth.user


def require_role(role: str):
    def checker(user: User = Depends(current_user)) -> User:
        if not has_role(user.role, role):
            raise HTTPException(403, f"This action needs the '{role}' role")
        return user

    return checker


require_viewer = require_role("viewer")
require_editor = require_role("editor")
require_admin = require_role("admin")
