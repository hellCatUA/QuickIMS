"""docker/entrypoint.sh: privilege drop with optional EXTRA_GIDS and the USB printer device (no Docker
needed: fake setpriv, mknod, chgrp)."""

from __future__ import annotations

import os
import shutil
import subprocess
from pathlib import Path

import pytest

ENTRYPOINT = Path(__file__).resolve().parents[2] / "docker" / "entrypoint.sh"
pytestmark = pytest.mark.skipif(shutil.which("sh") is None or not ENTRYPOINT.exists(), reason="needs sh and the repo's docker/")


def run(tmp_path: Path, mknod_ok: bool = True, **env_extra: str) -> subprocess.CompletedProcess:
    bindir = tmp_path / "bin"
    bindir.mkdir(exist_ok=True)
    real_mkdir = shutil.which("mkdir")
    fakes = {
        "id": "#!/bin/sh\necho 0\n",  # pretend to be root
        "setpriv": '#!/bin/sh\necho "setpriv $*"\n',  # show how we would drop privileges
        "chown": "#!/bin/sh\nexit 0\n",
        # never touch the real /dev: show what would be created there
        "mkdir": f'#!/bin/sh\ncase "$*" in *" /dev/"*) echo "mkdir $*" ;; *) exec {real_mkdir} "$@" ;; esac\n',
        "mknod": '#!/bin/sh\necho "mknod $*"\n' + ("" if mknod_ok else "exit 1\n"),
        "chgrp": '#!/bin/sh\necho "chgrp $*"\n',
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


def test_usb_printer_device_is_created_so_quickims_starts_without_the_printer(tmp_path):
    # Docker refuses to start a container whose `devices:` entry is missing on the host (printer off);
    # USB_PRINTER creates the device node inside the container instead (usblp: char 180, minor N).
    if Path("/dev/usb/lp0").exists():
        pytest.skip("this machine has a real /dev/usb/lp0")
    r = run(tmp_path, USB_PRINTER="/dev/usb/lp0")
    assert r.returncode == 0, r.stderr
    lines = [x for x in r.stdout.splitlines() if not x.startswith("Setting owner")]
    assert lines[:3] == ["mkdir -p /dev/usb", "mknod -m 0660 /dev/usb/lp0 c 180 0", "chgrp 1001 /dev/usb/lp0"]
    assert "USB printer: /dev/usb/lp0 is ready" in r.stdout
    assert lines[-1] == "setpriv --reuid=1000 --regid=1001 --clear-groups -- uvicorn app.main:get_app"
    r = run(tmp_path, USB_PRINTER="/dev/usb/lp12", EXTRA_GIDS="7")
    assert "mknod -m 0660 /dev/usb/lp12 c 180 12" in r.stdout.splitlines()
    assert r.stdout.splitlines()[-1] == "setpriv --reuid=1000 --regid=1001 --groups=7 -- uvicorn app.main:get_app"


def test_usb_printer_problems_never_stop_the_container(tmp_path):
    r = run(tmp_path, mknod_ok=False, USB_PRINTER="/dev/usb/lp0")
    assert r.returncode == 0 and "could not create /dev/usb/lp0 - starting without it" in r.stderr
    assert "chgrp" not in r.stdout and r.stdout.splitlines()[-1].startswith("setpriv ")
    for bad in ("/dev/sda", "/dev/usb/lp16", "/dev/usb/lp0;id", "/dev/usb/../sda", "lp0", "/dev/lp0"):
        r = run(tmp_path, USB_PRINTER=bad)
        assert r.returncode == 0, bad
        assert f"USB_PRINTER must be /dev/usb/lp0 ... /dev/usb/lp15, not '{bad}'" in r.stderr
        assert "mknod" not in r.stdout and r.stdout.splitlines()[-1].startswith("setpriv ")
