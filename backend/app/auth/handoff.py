"""Single sign-on for QuickIMS inside a frame on another site (Nextcloud's External sites app).

The frame cannot sign in through Nextcloud in place: browsers send Nextcloud's SameSite=Lax session cookie
only with top-level navigations, so Nextcloud would show its own login page inside the frame although the
user is signed in to Nextcloud in the same tab. The frame therefore opens the sign-in in a pop-up window, a
top-level page where the cookie is sent. At the end the callback answers that window with a small page that
holds a one-time code; the page posts the code to the window that opened it, but only when that window is a
QuickIMS page (same origin), and closes. The frame exchanges the code at POST /api/auth/handoff for a session
cookie, which so lands in the frame's own (partitioned) cookie jar.

The code never appears in a URL, and nothing can claim a sign-in with a value of its own choosing: a link to
the pop-up's address sent to someone else gives the sender nothing, because the code only ever goes to a
QuickIMS window in the browser that signed in.

A code is 32 random bytes. Only its SHA-256 is kept, with the user id; it is valid for 60 seconds and works
once. Codes live in this process's memory: the image runs a single uvicorn process (SQLite and the other
in-process state, such as the sign-in throttle, need that), and a code lost to a restart only means signing
in once more.
"""

from __future__ import annotations

import hashlib
import json
import secrets
import threading
import time
from html import escape
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from fastapi.responses import HTMLResponse

TTL_SECONDS = 60.0
MESSAGE_TYPE = "qims-sso-handoff"
# The OAuth "state" of a sign-in in the pop-up window starts with this, so that the callback shows its
# errors in the window (and tells the frame) even when the login cookie with the signed details is missing.
STATE_PREFIX = "h."
_MAX_CODES = 1000


def _digest(code: str) -> str:
    return hashlib.sha256(code.encode()).hexdigest()


class HandoffCodes:
    """One-time codes: SHA-256 of the code -> (user id, expiry)."""

    def __init__(self, ttl: float = TTL_SECONDS):
        self.ttl = ttl
        self.clock = time.monotonic
        self._codes: dict[str, tuple[int, float]] = {}
        self._lock = threading.Lock()

    def issue(self, user_id: int) -> str:
        code = secrets.token_urlsafe(32)
        now = self.clock()
        with self._lock:
            for key in [k for k, (_, expires) in self._codes.items() if expires <= now]:
                del self._codes[key]
            while len(self._codes) >= _MAX_CODES:  # bounded memory; the oldest go first
                del self._codes[next(iter(self._codes))]
            self._codes[_digest(code)] = (user_id, now + self.ttl)
        return code

    def redeem(self, code: str) -> int | None:
        """The user id for a valid code, which is used up by this; None for an unknown, used or expired code."""
        if not isinstance(code, str) or not code or len(code) > 256:
            return None
        with self._lock:
            entry = self._codes.pop(_digest(code), None)
        if entry is None or entry[1] <= self.clock():
            return None
        return entry[0]

    def clear(self) -> None:
        with self._lock:
            self._codes.clear()


codes = HandoffCodes()


def _script_json(value: object) -> str:
    """JSON that is safe inside a <script> element."""
    return json.dumps(value).replace("<", "\\u003c").replace(">", "\\u003e").replace("&", "\\u0026")


def standalone_target(next_path: str) -> str:
    """``next_path`` for QuickIMS in a tab of its own: without the "embedded" parameter, query encoded."""
    parts = urlsplit(next_path)
    query = urlencode([(k, v) for k, v in parse_qsl(parts.query, keep_blank_values=True) if k != "embedded"])
    return urlunsplit(("", "", parts.path or "/", query, ""))


_SCRIPT = """(function () {
  var message = %(message)s;
  var opener = null;
  try {
    // a QuickIMS window (the frame inside Nextcloud) opened this one; reading another site's location throws
    if (window.opener && window.opener !== window && window.opener.location.origin === location.origin) opener = window.opener;
  } catch (e) {
    opener = null;
  }
  var show = function (id) { document.getElementById(id).hidden = false; };
  document.getElementById('busy').hidden = true;
  if (opener) opener.postMessage(message, location.origin);
  if (message.error) {
    show('failed');
    document.getElementById('close').addEventListener('click', function () { window.close(); });
  } else if (opener) {
    show('handed-over');
    window.close();
  } else {
    show('no-opener');
  }
})();"""

_PAGE = """<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>QuickIMS sign-in</title>
<style nonce="%(nonce)s">
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:1rem;box-sizing:border-box;font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:26rem}h1{display:flex;align-items:center;gap:.5rem;font-size:1.25rem;margin:0 0 .75rem}p{margin:.5rem 0}
.error{color:#c0392b}button{font:inherit;padding:.4rem 1rem}
</style>
</head>
<body>
<main data-testid="sso-window">
<h1><img src="/icon.svg" alt="" width="28" height="28">QuickIMS</h1>
<p id="busy">Signing in…</p>
<div id="handed-over" hidden><p>Signed in. You can close this window.</p></div>
<div id="no-opener" hidden data-testid="sso-window-no-opener">
<p>Signed in. Go back to Nextcloud and choose Sign in again, or open QuickIMS in its own tab.</p>
<p><a href="%(next)s">Open QuickIMS in its own tab</a></p>
</div>
<div id="failed" hidden data-testid="sso-window-failed">
<p><strong>Sign-in failed.</strong></p>
<p class="error">%(detail)s</p>
<p>Close this window and try again.</p>
<p><button id="close" type="button">Close</button></p>
</div>
</main>
<script nonce="%(nonce)s">%(script)s</script>
</body>
</html>
"""


def handoff_page(*, code: str | None = None, error: str = "", detail: str = "", next_path: str = "/") -> HTMLResponse:
    """The page that ends a sign-in in the pop-up window: posts the code (or the error) to the QuickIMS frame."""
    nonce = secrets.token_urlsafe(18)
    message: dict[str, str] = {"type": MESSAGE_TYPE}
    if code:
        message["code"] = code
    else:
        message.update(error=error or "sso_failed", detail=detail or "Sign-in failed.")
    body = _PAGE % {
        "nonce": nonce,
        "next": escape(standalone_target(next_path), quote=True),
        "detail": escape(message.get("detail", "")),
        "script": _SCRIPT % {"message": _script_json(message)},
    }
    headers = {
        # its own policy (the app-wide one has no nonce); no Cross-Origin-Opener-Policy, which would cut the
        # window off from the frame that opened it
        "Content-Security-Policy": (
            f"default-src 'none'; script-src 'nonce-{nonce}'; style-src 'nonce-{nonce}'; img-src 'self'; "
            "base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
        ),
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
    }
    return HTMLResponse(body, status_code=200, headers=headers)
