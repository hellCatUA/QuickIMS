"""First Setup wizard endpoints.

Step 1 needs the one-time setup token printed in the container log (and stored in
``<DATA_DIR>/setup_token``) to create the first administrator. After that the wizard uses the
regular admin APIs as a signed-in admin.
"""

from __future__ import annotations

import hmac

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..auth.passwords import hash_password, validate_new_password
from ..auth.sessions import SESSION_COOKIE, create_session, set_cookie
from ..db import get_db
from ..deps import AuthContext, get_auth, get_cfg, require_admin
from ..models import User
from ..services.sysconfig import SystemConfig
from ..services.users import active_admin_count
from .auth import remember_browser

router = APIRouter(prefix="/api/setup")


def _check_token(request: Request, token: str) -> None:
    expected = request.app.state.boot.setup_token
    if not token or not hmac.compare_digest(token.strip().encode(), expected.encode()):
        raise HTTPException(403, "Wrong setup token. Find it in the container log or in DATA_DIR/setup_token.")


@router.get("/status")
def status(request: Request, db: Session = Depends(get_db), cfg: SystemConfig = Depends(get_cfg), auth: AuthContext = Depends(get_auth)):
    return {
        "setup_completed": cfg["setup_completed"],
        "has_admin": active_admin_count(db) > 0,
        "signed_in_admin": bool(auth.user and auth.user.role == "admin"),
        "detected_url": str(request.base_url).rstrip("/"),
    }


class TokenBody(BaseModel):
    token: str


@router.post("/verify")
def verify(body: TokenBody, request: Request):
    _check_token(request, body.token)
    return {"ok": True}


class AdminBody(BaseModel):
    token: str
    username: str = Field(min_length=2, max_length=64, pattern=r"^[A-Za-z0-9_.@-]+$")
    password: str
    display_name: str = ""


@router.post("/admin")
def create_admin(body: AdminBody, request: Request, db: Session = Depends(get_db), cfg: SystemConfig = Depends(get_cfg)):
    _check_token(request, body.token)
    if active_admin_count(db) > 0:
        # "code" lets the wizard tell this apart from a taken username and send the browser to sign-in
        raise HTTPException(409, {"code": "admin_exists", "message": "An administrator already exists. Sign in instead."})
    problem = validate_new_password(body.password)
    if problem:
        raise HTTPException(400, problem)
    subject = f"local:{body.username}"
    if db.scalar(select(User).where(User.subject == subject)):
        raise HTTPException(409, {"code": "username_taken", "message": "That username is taken"})
    user = User(
        subject=subject,
        username=body.username,
        display_name=body.display_name or body.username,
        password_hash=hash_password(body.password),
        role="admin",
        role_locked=True,
    )
    # One transaction: the administrator is only stored together with the session this response hands
    # out. A failure on the way (like the 500 of the Partitioned cookie on Python 3.13) then leaves no
    # administrator behind, and the wizard can simply be tried again.
    db.add(user)
    db.flush()
    token = create_session(db, user, request.headers.get("user-agent", ""), cfg["session_days"], commit=False)
    resp = JSONResponse({"ok": True})
    set_cookie(resp, SESSION_COOKIE, token, cfg, request, cfg["session_days"] * 86400)
    remember_browser(resp, request, cfg, body.username)
    db.commit()
    return resp


@router.post("/complete")
def complete(request: Request, db: Session = Depends(get_db), _admin: User = Depends(require_admin)):
    request.app.state.config.update(db, {"setup_completed": True})
    return {"ok": True}
