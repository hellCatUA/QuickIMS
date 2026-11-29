"""System configuration editable in the app (First Setup / Settings -> System).

Values are stored in the ``settings`` table under ``sys.<key>``. An environment variable
listed in ``config.ENV_OVERRIDES`` pins a key: the env value wins and the UI shows it as
read-only. Secrets are never returned by the API, only whether they are set.
"""

from __future__ import annotations

import logging
import threading
import time
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlsplit

from sqlalchemy import select
from sqlalchemy.orm import Session

from ..models import Setting

log = logging.getLogger("quickims")

ROLES = ("viewer", "editor", "admin")


@dataclass(frozen=True)
class Key:
    type: str  # str|bool|int|enum
    default: Any
    secret: bool = False
    choices: tuple[str, ...] = ()


KEYS: dict[str, Key] = {
    "org_name": Key("str", "QuickIMS"),
    "public_url": Key("str", ""),
    "nextcloud_url": Key("str", ""),
    "embed_origins": Key("str", ""),
    "cookie_samesite": Key("enum", "auto", choices=("auto", "lax", "none")),
    "cookie_partitioned": Key("enum", "auto", choices=("auto", "true", "false")),
    "session_days": Key("int", 30),
    "sso_provider": Key("enum", "none", choices=("none", "oidc", "nextcloud")),
    "sso_button_label": Key("str", "Sign in with Nextcloud"),
    "sso_auto_login": Key("bool", False),
    "oidc_issuer": Key("str", ""),
    "oidc_discovery_url": Key("str", ""),
    "oidc_client_id": Key("str", ""),
    "oidc_client_secret": Key("str", "", secret=True),
    # "groups": the Nextcloud OIDC app sends group IDs (roles from groups) only for this scope. With
    # this default QuickIMS leaves it out for a provider whose discovery does not list it (auth/oidc.py).
    "oidc_scopes": Key("str", "openid profile email groups"),
    "oidc_username_claim": Key("str", "preferred_username"),
    "oidc_groups_claim": Key("str", "groups"),
    "nc_client_id": Key("str", ""),
    "nc_client_secret": Key("str", "", secret=True),
    "local_login": Key("bool", True),
    "role_admin_groups": Key("str", ""),
    "role_editor_groups": Key("str", ""),
    "role_viewer_groups": Key("str", ""),
    "allowed_groups": Key("str", ""),
    "default_role": Key("enum", "viewer", choices=("none", *ROLES)),
    "max_upload_mb": Key("int", 25),
    # Scanning / tracking
    "scan_dedupe_ms": Key("int", 1500),
    "tracking_url_ups": Key("str", "https://www.ups.com/track?tracknum={n}"),
    "tracking_url_usps": Key("str", "https://tools.usps.com/go/TrackConfirmAction?tLabels={n}"),
    "tracking_url_fedex": Key("str", "https://www.fedex.com/fedextrack/?trknbr={n}"),
    "tracking_url_dhl": Key("str", "https://www.dhl.com/global-en/home/tracking.html?tracking-id={n}&submit=1"),
    "setup_completed": Key("bool", False),
}

# One-time upgrades of values saved by earlier versions: marker row -> (key, old values). The First
# Setup wizard of earlier versions saved the old OIDC default "openid profile email" (no "groups", so
# Nextcloud groups never reached the roles) without the admin typing it. A saved value that is exactly
# such an old default is removed once, so the current default applies; the marker row (outside "sys.",
# which earlier versions ignore) makes sure a value saved later is kept as it is.
UPGRADES: dict[str, tuple[str, tuple[str, ...]]] = {
    "upgrade.oidc_scopes_groups": ("oidc_scopes", ("openid profile email",)),
}

PUBLIC_KEYS = (
    "org_name",
    "sso_provider",
    "sso_button_label",
    "sso_auto_login",
    "local_login",
    "scan_dedupe_ms",
    "max_upload_mb",
    "tracking_url_ups",
    "tracking_url_usps",
    "tracking_url_fedex",
    "tracking_url_dhl",
    "setup_completed",
    "nextcloud_url",
)


def coerce(key: str, value: Any) -> Any:
    spec = KEYS[key]
    if value is None:
        return spec.default
    if spec.type == "bool":
        if isinstance(value, bool):
            return value
        return str(value).strip().lower() in ("1", "true", "yes", "on")
    if spec.type == "int":
        try:
            return int(value)
        except (TypeError, ValueError):
            raise ValueError(f"{key}: expected a whole number")
    if spec.type == "enum":
        v = str(value).strip().lower()
        if v not in spec.choices:
            raise ValueError(f"{key}: expected one of {', '.join(spec.choices)}")
        return v
    return str(value).strip()


def origin_of(url: str) -> str:
    parts = urlsplit(url.strip())
    if not parts.scheme or not parts.netloc:
        return ""
    return f"{parts.scheme.lower()}://{parts.netloc.lower()}"


def split_list(value: str) -> list[str]:
    return [p.strip() for p in str(value or "").replace(";", ",").split(",") if p.strip()]


class SystemConfig:
    """Immutable snapshot of the effective configuration."""

    def __init__(self, values: dict[str, Any], sources: dict[str, str]):
        self._values = values
        self.sources = sources

    def __getitem__(self, key: str) -> Any:
        return self._values[key]

    def get(self, key: str, default: Any = None) -> Any:
        return self._values.get(key, default)

    # ---- derived values -------------------------------------------------
    @property
    def public_origin(self) -> str:
        return origin_of(self["public_url"])

    @property
    def is_https(self) -> bool:
        return self["public_url"].lower().startswith("https://")

    def cookie_attrs(self, request_is_https: bool | None = None) -> dict[str, Any]:
        # Secure cookies only for HTTPS requests (auth/sessions.py request_is_https: the scheme from
        # the proxy, or a request addressed to the public https:// name); a direct http:// access to
        # <server-ip>:<port> still works with plain SameSite=Lax cookies.
        https = bool(request_is_https) if request_is_https is not None else self.is_https
        samesite = self["cookie_samesite"]
        if samesite == "auto":
            # SameSite=None (+Partitioned) keeps the session working when the app is embedded
            # in Nextcloud on another site; our own CSRF token protects state-changing requests.
            samesite = "none" if https else "lax"
        if samesite == "none" and not https:
            samesite = "lax"  # browsers reject SameSite=None without Secure
        partitioned = self["cookie_partitioned"]
        partitioned = (samesite == "none") if partitioned == "auto" else partitioned == "true"
        return {"samesite": samesite, "secure": https, "partitioned": bool(partitioned and https)}

    @property
    def frame_ancestors(self) -> list[str]:
        out = ["'self'"]
        nc = origin_of(self["nextcloud_url"]) if self["nextcloud_url"] else ""
        if nc:
            out.append(nc)
        for extra in split_list(self["embed_origins"].replace(" ", ",")):
            o = origin_of(extra) or extra
            if o and o not in out and all(ch not in o for ch in ";\r\n"):
                out.append(o)
        return out

    @property
    def sso_enabled(self) -> bool:
        p = self["sso_provider"]
        if p == "oidc":
            return bool((self["oidc_issuer"] or self["oidc_discovery_url"]) and self["oidc_client_id"])
        if p == "nextcloud":
            return bool(self["nextcloud_url"] and self["nc_client_id"] and self["nc_client_secret"])
        return False

    def public_dict(self) -> dict[str, Any]:
        return {k: self._values[k] for k in PUBLIC_KEYS}

    def admin_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {}
        for key, spec in KEYS.items():
            value = self._values[key]
            out[key] = {
                "value": ("" if spec.secret else value),
                "is_set": bool(value) if spec.secret else None,
                "secret": spec.secret,
                "source": self.sources.get(key, "default"),
                "type": spec.type,
                "choices": list(spec.choices),
            }
        return out


class ConfigStore:
    """Loads and caches SystemConfig. Single-process app; short TTL as a safety net."""

    TTL = 15.0

    def __init__(self, sessionmaker, env_overrides: dict[str, str]):
        self._sessionmaker = sessionmaker
        self._env = env_overrides
        self._cache: SystemConfig | None = None
        self._loaded = 0.0
        self._lock = threading.Lock()
        self._upgraded = False

    def invalidate(self) -> None:
        with self._lock:
            self._cache = None

    def get(self) -> SystemConfig:
        with self._lock:
            if self._cache is not None and time.monotonic() - self._loaded < self.TTL:
                return self._cache
        with self._sessionmaker() as db:
            cfg = self.load(db)
        with self._lock:
            self._cache = cfg
            self._loaded = time.monotonic()
        return cfg

    def _upgrade(self, db: Session) -> None:
        try:
            for marker, (key, old_values) in UPGRADES.items():
                if db.get(Setting, marker) is not None:
                    continue
                row = db.get(Setting, f"sys.{key}")
                if row is not None and isinstance(row.value, str) and row.value.strip() in old_values:
                    db.delete(row)
                    log.info("Setting %s was %r, the default of an earlier version: now the default %r applies",
                             key, row.value, KEYS[key].default)
                db.add(Setting(key=marker, value=True))
            db.commit()
        except Exception as exc:  # e.g. a read-only database: start anyway, try again at the next start
            db.rollback()
            log.warning("Could not upgrade saved settings: %s", exc)

    def load(self, db: Session) -> SystemConfig:
        if not self._upgraded:
            self._upgrade(db)
            self._upgraded = True
        rows = {
            s.key[4:]: s.value
            for s in db.scalars(select(Setting).where(Setting.key.like("sys.%")))
        }
        values: dict[str, Any] = {}
        sources: dict[str, str] = {}
        for key, spec in KEYS.items():
            if key in self._env:
                try:
                    values[key] = coerce(key, self._env[key])
                    sources[key] = "env"
                    continue
                except ValueError:
                    pass
            if key in rows:
                try:
                    values[key] = coerce(key, rows[key])
                    sources[key] = "db"
                    continue
                except ValueError:
                    pass
            values[key] = spec.default
            sources[key] = "default"
        return SystemConfig(values, sources)

    def update(self, db: Session, changes: dict[str, Any]) -> list[str]:
        """Persist changes. Returns keys that were ignored because env pins them."""
        ignored: list[str] = []
        for key, value in changes.items():
            if key not in KEYS:
                raise ValueError(f"Unknown setting: {key}")
            if key in self._env:
                ignored.append(key)
                continue
            spec = KEYS[key]
            if spec.secret and (value is None or value == ""):
                continue  # empty secret in a form = keep the current one
            coerced = coerce(key, value)
            if key in ("public_url", "nextcloud_url") and coerced:
                if not origin_of(coerced):
                    raise ValueError(f"{key}: enter a full URL like https://host.example.com")
                coerced = coerced.rstrip("/")
            row = db.get(Setting, f"sys.{key}")
            if row is None:
                db.add(Setting(key=f"sys.{key}", value=coerced))
            else:
                row.value = coerced
        db.commit()
        self.invalidate()
        return ignored

    def clear_secret(self, db: Session, key: str) -> None:
        row = db.get(Setting, f"sys.{key}")
        if row is not None:
            db.delete(row)
            db.commit()
        self.invalidate()
