from __future__ import annotations

import os
import sys
import warnings
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
warnings.filterwarnings("ignore", category=DeprecationWarning)

from fastapi.testclient import TestClient  # noqa: E402

from app.config import ENV_OVERRIDES, load_boot_settings  # noqa: E402
from app.main import create_app  # noqa: E402

PASSWORD = "correct-horse-1"


@pytest.fixture(autouse=True)
def _fresh_sign_in_throttles():
    """The sign-in throttles live in the process (like in the server): start every test without failures."""
    from app.routers import auth

    for throttle in (auth._throttle, auth._addr_throttle, auth._user_throttle):
        throttle._hits.clear()
    auth._user_warned.clear()
    # so do the sign-in window's codes and states (auth/handoff.py)
    from app.auth import handoff

    handoff.codes.clear()
    handoff.windows.clear()


@pytest.fixture
def make_app(tmp_path, monkeypatch):
    for name in list(ENV_OVERRIDES) + ["DATA_DIR", "SECRET_KEY", "SETUP_TOKEN", "DATABASE_URL", "ADMIN_USERNAME",
                                       "ADMIN_PASSWORD", "STATIC_DIR", "SEED_PRESET"]:
        monkeypatch.delenv(name, raising=False)

    def factory(env: dict | None = None):
        boot = load_boot_settings(tmp_path / "data", env=env or {})
        boot.static_dir = None
        return create_app(boot)

    return factory


@pytest.fixture
def app(make_app):
    return make_app()


@pytest.fixture
def client(app):
    with TestClient(app) as c:
        yield c


def login_admin(client: TestClient, app) -> TestClient:
    r = client.post("/api/setup/admin", json={"token": app.state.boot.setup_token, "username": "admin", "password": PASSWORD})
    assert r.status_code == 200, r.text
    me = client.get("/api/me").json()
    client.headers["X-CSRF-Token"] = me["csrf_token"]
    return client


@pytest.fixture
def admin(client, app):
    return login_admin(client, app)


@pytest.fixture
def ref(admin):
    """Reference data from the seeded "lifecycle" preset, by name."""
    data = admin.get("/api/bootstrap").json()
    return {
        "status": {s["name"]: s for s in data["statuses"]},
        "type": {t["name"]: t for t in data["item_types"]},
        "ltype": {t["name"]: t for t in data["location_types"]},
        "workflow": {w["name"]: w for w in data["workflows"]},
        "data": data,
    }
