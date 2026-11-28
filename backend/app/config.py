"""Boot-time settings from the environment.

Only infrastructure lives here (data directory, secret key, database). Everything a user
would want to change - public URL, Nextcloud URL, SSO, cookies, roles - is stored in the
database and edited in the app (First Setup wizard / Settings -> System). Each of those keys
can optionally be pinned through an environment variable (see ``ENV_OVERRIDES``); a pinned
value wins and is shown as read-only in the UI.
"""

from __future__ import annotations

import logging
import os
import secrets
from dataclasses import dataclass, field
from pathlib import Path

log = logging.getLogger("quickims")

# env var -> system config key (see services/sysconfig.py for types/defaults)
ENV_OVERRIDES: dict[str, str] = {
    "PUBLIC_URL": "public_url",
    "NEXTCLOUD_URL": "nextcloud_url",
    "FRAME_ANCESTORS": "embed_origins",
    "COOKIE_SAMESITE": "cookie_samesite",
    "COOKIE_PARTITIONED": "cookie_partitioned",
    "SSO_PROVIDER": "sso_provider",
    "SSO_BUTTON_LABEL": "sso_button_label",
    "SSO_AUTO_LOGIN": "sso_auto_login",
    "OIDC_ISSUER": "oidc_issuer",
    "OIDC_DISCOVERY_URL": "oidc_discovery_url",
    "OIDC_CLIENT_ID": "oidc_client_id",
    "OIDC_CLIENT_SECRET": "oidc_client_secret",
    "OIDC_SCOPES": "oidc_scopes",
    "OIDC_USERNAME_CLAIM": "oidc_username_claim",
    "OIDC_GROUPS_CLAIM": "oidc_groups_claim",
    "NC_OAUTH2_CLIENT_ID": "nc_client_id",
    "NC_OAUTH2_CLIENT_SECRET": "nc_client_secret",
    "LOCAL_LOGIN": "local_login",
    "ROLE_ADMIN_GROUPS": "role_admin_groups",
    "ROLE_EDITOR_GROUPS": "role_editor_groups",
    "ROLE_VIEWER_GROUPS": "role_viewer_groups",
    "ALLOWED_GROUPS": "allowed_groups",
    "DEFAULT_ROLE": "default_role",
    "SESSION_DAYS": "session_days",
    "MAX_UPLOAD_MB": "max_upload_mb",
}


def _env(name: str) -> str | None:
    value = os.environ.get(name)
    if value is None or value.strip() == "":
        return None
    return value.strip()


@dataclass
class BootSettings:
    data_dir: Path
    database_url: str
    secret_key: str
    setup_token: str
    admin_username: str | None = None
    admin_password: str | None = None
    static_dir: Path | None = None
    overrides: dict[str, str] = field(default_factory=dict)

    @property
    def attachments_dir(self) -> Path:
        return self.data_dir / "attachments"

    @property
    def tmp_dir(self) -> Path:
        return self.data_dir / "tmp"


def _read_or_create(path: Path, generator) -> str:
    if path.exists():
        value = path.read_text(encoding="utf-8").strip()
        if value:
            return value
    value = generator()
    path.write_text(value + "\n", encoding="utf-8")
    try:
        path.chmod(0o600)
    except OSError:
        pass
    return value


def _warn_database_outside(url: str, root: Path) -> None:
    """A DATABASE_URL with a SQLite file outside the data folder: in the Docker image that file is lost with
    the container. Older docker-compose.yml files did not pass .env on, so such a line may have done nothing
    until an update made it count - QuickIMS would then start with an empty database."""
    if not url.startswith("sqlite") or ":///" not in url:
        return
    path = url.split(":///", 1)[1].split("?", 1)[0]
    if not path or path == ":memory:":
        return
    try:
        inside = Path(path).resolve().is_relative_to(root)
    except (OSError, ValueError):
        inside = False
    if not inside:
        log.warning(
            "DATABASE_URL points to %s, outside the data folder %s. In the Docker image only the data folder is "
            "kept when the container is re-created. Unless that is meant, remove DATABASE_URL from .env and run "
            "docker compose up -d (docs/deployment.md).", path, root,
        )


def load_boot_settings(data_dir: str | Path | None = None, env: dict[str, str] | None = None) -> BootSettings:
    """Read env (or an explicit mapping, used by tests) and prepare the data directory."""
    if env is not None:
        getenv = lambda k: (env.get(k) or "").strip() or None  # noqa: E731
    else:
        getenv = _env

    root = Path(data_dir or getenv("DATA_DIR") or "./data").resolve()
    root.mkdir(parents=True, exist_ok=True)
    (root / "attachments").mkdir(exist_ok=True)
    (root / "tmp").mkdir(exist_ok=True)

    secret = getenv("SECRET_KEY") or _read_or_create(root / "secret_key", lambda: secrets.token_urlsafe(48))
    setup_token = getenv("SETUP_TOKEN") or _read_or_create(
        root / "setup_token", lambda: secrets.token_urlsafe(12)
    )
    db_url = getenv("DATABASE_URL") or f"sqlite:///{root / 'quickims.db'}"
    if getenv("DATABASE_URL"):
        _warn_database_outside(db_url, root)

    static = getenv("STATIC_DIR")
    static_dir = Path(static).resolve() if static else None
    if static_dir is None:
        candidate = Path(__file__).resolve().parent.parent / "static"
        if candidate.exists():
            static_dir = candidate

    overrides = {key: value for name, key in ENV_OVERRIDES.items() if (value := getenv(name)) is not None}

    return BootSettings(
        data_dir=root,
        database_url=db_url,
        secret_key=secret,
        setup_token=setup_token,
        admin_username=getenv("ADMIN_USERNAME"),
        admin_password=getenv("ADMIN_PASSWORD"),
        static_dir=static_dir,
        overrides=overrides,
    )
