"""docker/entrypoint.sh: privilege drop with optional EXTRA_GIDS (no Docker needed: fake setpriv)."""

from __future__ import annotations

import os
import shutil
import subprocess
from pathlib import Path

import pytest

ENTRYPOINT = Path(__file__).resolve().parents[2] / "docker" / "entrypoint.sh"
pytestmark = pytest.mark.skipif(shutil.which("sh") is None or not ENTRYPOINT.exists(), reason="needs sh and the repo's docker/")


def run(tmp_path: Path, **env_extra: str) -> subprocess.CompletedProcess:
    bindir = tmp_path / "bin"
    bindir.mkdir(exist_ok=True)
    fakes = {
        "id": "#!/bin/sh\necho 0\n",  # pretend to be root
        "setpriv": '#!/bin/sh\necho "setpriv $*"\n',  # show how we would drop privileges
        "chown": "#!/bin/sh\nexit 0\n",
    }
    for name, body in fakes.items():
        f = bindir / name
        f.write_text(body)
        f.chmod(0o755)
    env = {"PATH": f"{bindir}:{os.environ.get('PATH', '/usr/bin:/bin')}", "DATA_DIR": str(tmp_path / "data"),
           "PUID": "1000", "PGID": "1001", **env_extra}
    return subprocess.run(["sh", str(ENTRYPOINT), "uvicorn", "app.main:get_app"], env=env, capture_output=True,
                          text=True, timeout=20)


def test_syntax():
    assert subprocess.run(["sh", "-n", str(ENTRYPOINT)], capture_output=True).returncode == 0


def test_without_extra_gids_clears_groups(tmp_path):
    r = run(tmp_path)
    assert r.returncode == 0, r.stderr
    assert r.stdout.splitlines()[-1] == "setpriv --reuid=1000 --regid=1001 --clear-groups -- uvicorn app.main:get_app"


@pytest.mark.parametrize("gids", ["7", "7,20", "985,7,20"])
def test_extra_gids_kept(tmp_path, gids):
    r = run(tmp_path, EXTRA_GIDS=gids)
    assert r.returncode == 0, r.stderr
    assert r.stdout.splitlines()[-1] == f"setpriv --reuid=1000 --regid=1001 --groups={gids} -- uvicorn app.main:get_app"


@pytest.mark.parametrize("gids", ["lp", "7,lp", "7,,20", ",7", "7,", "7 20", "7;id"])
def test_bad_extra_gids_stop_the_container(tmp_path, gids):
    r = run(tmp_path, EXTRA_GIDS=gids)
    assert r.returncode == 1
    assert "EXTRA_GIDS must be numeric group IDs separated by commas" in r.stderr
    assert "setpriv" not in r.stdout
