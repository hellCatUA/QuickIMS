"""Server-side sessions. The cookie only carries a random token; the DB holds the rest."""

from __future__ import annotations

import hashlib
import secrets
from collections.abc import Iterable
from datetime import datetime, timedelta, timezone
from urllib.parse import urlsplit

from fastapi import Request, Response
from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from ..models import AuthSession, User
from ..services.sysconfig import SystemConfig

SESSION_COOKIE = "qims_session"
LOGIN_COOKIE = "qims_login"
_RENEW_AFTER = timedelta(hours=1)


def _hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def _host_port(netloc: str) -> tuple[str, int | None]:
    """(host in lower case, port or None) of a Host header or URL netloc; ("", None) if it is not one."""
    try:
        parts = urlsplit("//" + netloc.strip())
        return (parts.hostname or "").rstrip("."), parts.port
    except ValueError:
        return "", None


def addressed_to_public_url(request: Request, cfg: SystemConfig) -> bool:
    """Whether the request names the host of the saved QuickIMS address (Administration -> System).

    Compares the Host header only, not the scheme: behind a proxy hop that FORWARDED_ALLOW_IPS does not
    trust, QuickIMS sees http although the browser uses https. A Host without a port matches whatever
    port the address has, because older Nginx Proxy Manager versions (2.12, for example) send Host
    without the port (proxy_set_header Host $host). A Host with another port is another way in, such
    as a direct http://<name>:8000.
    """
    if not cfg["public_url"]:
        return False
    public = urlsplit(cfg["public_url"])
    host, port = _host_port(request.headers.get("host", ""))
    public_host, public_port = _host_port(public.netloc)
    if not host or host != public_host:
        return False
    return port is None or port == (public_port or (443 if public.scheme.lower() == "https" else 80))


def request_is_https(request: Request, cfg: SystemConfig | None = None) -> bool:
    """Whether cookies for this request get Secure (and may be SameSite=None and Partitioned).

    True when the request arrived over HTTPS (behind the proxy: X-Forwarded-Proto from a trusted
    hop), and for requests addressed to the public https:// address that look like plain HTTP:
    Nginx Proxy Manager passes a client-sent X-Forwarded-Proto through unchanged, and an untrusted
    proxy hop hides the https. A page that really is on http:// says so in the Origin header of its
    fetch() POSTs; it keeps cookies without Secure, which its browser can store.
    """
    if request.url.scheme == "https":
        return True
    if cfg is None or not cfg.is_https or not addressed_to_public_url(request, cfg):
        return False
    return not (request.headers.get("origin") or "").strip().lower().startswith("http://")


def cookie_values(request: Request, name: str) -> list[str]:
    """Every value the browser sent for cookie ``name``, oldest first.

    A browser can hold two cookies with one name for QuickIMS - a partitioned one (CHIPS) and an
    unpartitioned one, e.g. after a change of the cookie settings - and sends both; ``request.cookies``
    keeps only the last of them.
    """
    out: list[str] = []
    for header in request.headers.getlist("cookie"):
        for part in header.split(";"):
            key, sep, value = part.partition("=")
            if sep and key.strip() == name:
                value = value.strip()
                if len(value) >= 2 and value[0] == value[-1] == '"':
                    value = value[1:-1]
                if value:
                    out.append(value)
    return out


def create_session(db: Session, user: User, user_agent: str, days: int, commit: bool = True) -> str:
    token = secrets.token_urlsafe(32)
    now = datetime.now(timezone.utc)
    db.add(
        AuthSession(
            token_hash=_hash(token),
            user_id=user.id,
            csrf_token=secrets.token_urlsafe(24),
            created_at=now,
            last_seen_at=now,
            expires_at=now + timedelta(days=max(1, days)),
            user_agent=(user_agent or "")[:255],
        )
    )
    user.last_login_at = now
    # Opportunistic cleanup of expired sessions.
    db.execute(delete(AuthSession).where(AuthSession.expires_at < now))
    if commit:
        db.commit()
    return token


def resolve_session(db: Session, token: str | None, days: int) -> tuple[AuthSession, User] | None:
    if not token:
        return None
    sess = db.scalar(select(AuthSession).where(AuthSession.token_hash == _hash(token)))
    if sess is None:
        return None
    now = datetime.now(timezone.utc)
    if sess.expires_at <= now:
        db.delete(sess)
        db.commit()
        return None
    user = db.get(User, sess.user_id)
    if user is None or not user.is_active:
        return None
    if now - sess.last_seen_at > _RENEW_AFTER:  # sliding expiration
        sess.last_seen_at = now
        sess.expires_at = now + timedelta(days=max(1, days))
        db.commit()
    return sess, user


def delete_session(db: Session, token: str | None) -> None:
    delete_sessions(db, [token] if token else [])


def delete_sessions(db: Session, tokens: Iterable[str]) -> None:
    hashes = [_hash(t) for t in tokens if t]
    if hashes:
        db.execute(delete(AuthSession).where(AuthSession.token_hash.in_(hashes)))
        db.commit()


def delete_user_sessions(db: Session, user_id: int) -> None:
    db.execute(delete(AuthSession).where(AuthSession.user_id == user_id))
    db.commit()


def _mark_partitioned(response: Response, name: str) -> None:
    """Add the ``Partitioned`` attribute to the Set-Cookie header just written for ``name``.

    Starlette's ``partitioned=True`` needs Python 3.14 (``http.cookies`` learned the attribute
    there) and raises ValueError on older versions - the Docker image runs Python 3.13, so every
    sign-in over HTTPS failed with a 500. Browsers read it as a plain attribute, so we append it
    ourselves and get the same header on every Python version.
    """
    prefix = f"{name}=".encode("latin-1")
    for i in range(len(response.raw_headers) - 1, -1, -1):
        key, value = response.raw_headers[i]
        if key == b"set-cookie" and value.startswith(prefix):
            if b"; partitioned" not in value.lower():
                response.raw_headers[i] = (key, value + b"; Partitioned")
            return
    raise RuntimeError(f"Set-Cookie header for {name} not found")  # pragma: no cover - set just above


def expire_cookie(
    response: Response, name: str, cfg: SystemConfig, request: Request, *, path: str = "/", keep_partitioned: bool | None = None
) -> None:
    """Expire both copies of cookie ``name`` this browser may hold: the partitioned one and the plain one.

    They are separate cookies (a partitioned cookie is only removed by a partitioned Set-Cookie), and
    after a change of the cookie settings both can exist: the browser then sends both, the server
    reads only the last, and signing out could leave the other user signed in. ``keep_partitioned``
    names the copy this response sets again, which is then not expired here.
    """
    https = request_is_https(request, cfg)
    for partitioned in (False, True) if https else (False,):  # Partitioned needs Secure
        if keep_partitioned is not None and partitioned == bool(keep_partitioned):
            continue
        response.delete_cookie(name, path=path, httponly=True, secure=https, samesite="none" if https else "lax")
        if partitioned:
            _mark_partitioned(response, name)


def set_cookie(
    response: Response, name: str, value: str, cfg: SystemConfig, request: Request, max_age: int, *, path: str = "/"
) -> None:
    attrs = cfg.cookie_attrs(request_is_https(request, cfg))
    # Replace rather than add: a copy in the other variant would stay and could be sent last.
    expire_cookie(response, name, cfg, request, path=path, keep_partitioned=attrs["partitioned"])
    response.set_cookie(
        name,
        value,
        max_age=max_age,
        path=path,
        httponly=True,
        secure=attrs["secure"],
        samesite=attrs["samesite"],
    )
    if attrs["partitioned"]:
        _mark_partitioned(response, name)


def clear_cookie(response: Response, name: str, cfg: SystemConfig, request: Request, *, path: str = "/") -> None:
    expire_cookie(response, name, cfg, request, path=path)
