"""docker-compose.yml: what reaches the container from .env (`docker compose config`, no daemon needed)."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest

from .test_entrypoint import uvicorn_env

ROOT = Path(__file__).resolve().parents[2]


def _compose_available() -> bool:
    if shutil.which("docker") is None:
        return False
    return subprocess.run(["docker", "compose", "version"], capture_output=True).returncode == 0


pytestmark = pytest.mark.skipif(not _compose_available(), reason="needs the docker compose CLI")


def rendered_env(tmp_path: Path, dotenv: str | None) -> dict[str, str]:
    project = tmp_path / "quickims"
    project.mkdir()
    shutil.copy(ROOT / "docker-compose.yml", project / "docker-compose.yml")
    if dotenv is not None:
        (project / ".env").write_text(dotenv)
    # only what a shell normally has: no FORWARDED_ALLOW_IPS etc. from the test run
    env = {k: os.environ[k] for k in ("PATH", "HOME") if k in os.environ}
    r = subprocess.run(["docker", "compose", "config", "--format", "json"], cwd=project, env=env,
                       capture_output=True, text=True, timeout=60)
    assert r.returncode == 0, r.stderr
    return json.loads(r.stdout)["services"]["quickims"]["environment"]


@pytest.mark.parametrize("dotenv", [None, "", "FORWARDED_ALLOW_IPS=\n", "FORWARDED_ALLOW_IPS=''\n"])
def test_unset_or_empty_forwarded_allow_ips_becomes_the_proxy_hop(tmp_path, dotenv):
    rendered = rendered_env(tmp_path, dotenv)
    assert rendered["FORWARDED_ALLOW_IPS"] == ""
    effective = uvicorn_env(tmp_path, FORWARDED_ALLOW_IPS=rendered["FORWARDED_ALLOW_IPS"])["FORWARDED_ALLOW_IPS"]
    assert effective.startswith("127.0.0.1") and "*" not in effective


def test_forwarded_allow_ips_from_dotenv(tmp_path):
    rendered = rendered_env(tmp_path, "FORWARDED_ALLOW_IPS=127.0.0.1,10.10.0.0/16\n")
    assert rendered["FORWARDED_ALLOW_IPS"] == "127.0.0.1,10.10.0.0/16"
    assert uvicorn_env(tmp_path, FORWARDED_ALLOW_IPS=rendered["FORWARDED_ALLOW_IPS"])["FORWARDED_ALLOW_IPS"] == \
        "127.0.0.1,10.10.0.0/16"


def test_documented_settings_in_dotenv_reach_the_container(tmp_path):
    rendered = rendered_env(tmp_path, "\n".join([
        "LOG_LEVEL=DEBUG",
        "SSO_CA_BUNDLE=/data/nextcloud-ca.pem",
        "SSO_TLS_VERIFY=true",
        "OIDC_SCOPES=openid profile email groups",
        "SSO_AUTO_LOGIN=false",
        "COOKIE_SAMESITE=auto",
        "API_DOCS=true",
        "PUBLIC_URL=https://inv.test",
        "DATA_DIR=./data",  # a host path: must not move the database away from the mounted /data
        "STATIC_DIR=/somewhere",
    ]) + "\n")
    for key, value in {"LOG_LEVEL": "DEBUG", "SSO_CA_BUNDLE": "/data/nextcloud-ca.pem", "SSO_TLS_VERIFY": "true",
                       "OIDC_SCOPES": "openid profile email groups", "SSO_AUTO_LOGIN": "false",
                       "COOKIE_SAMESITE": "auto", "API_DOCS": "true", "PUBLIC_URL": "https://inv.test",
                       "DATA_DIR": "/data", "STATIC_DIR": "/app/static"}.items():
        assert rendered.get(key) == value, key


def test_without_dotenv_the_defaults_apply(tmp_path):
    rendered = rendered_env(tmp_path, None)
    assert rendered["PUID"] == "1000" and rendered["PGID"] == "1000" and rendered["TZ"] == "UTC"
    assert rendered["PUBLIC_URL"] == "" and rendered["DATA_DIR"] == "/data"
