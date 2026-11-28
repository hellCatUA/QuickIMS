"""docker/entrypoint.sh: privilege drop with optional EXTRA_GIDS, the USB printer device, the reverse
proxy addresses to trust and the owner of the data folder (no Docker needed: fake setpriv, mknod,
chgrp, chown)."""

from __future__ import annotations

import os
import shutil
import subprocess
from pathlib import Path

import pytest

ENTRYPOINT = Path(__file__).resolve().parents[2] / "docker" / "entrypoint.sh"
BACKEND = Path(__file__).resolve().parents[1]  # the image's /app: python3 -m app.services.proxytrust
pytestmark = pytest.mark.skipif(shutil.which("sh") is None or not ENTRYPOINT.exists(), reason="needs sh and the repo's docker/")


def run(tmp_path: Path, mknod_ok: bool = True, python_ok: bool = True, **env_extra: str) -> subprocess.CompletedProcess:
    bindir = tmp_path / "bin"
    bindir.mkdir(exist_ok=True)
    real_mkdir = shutil.which("mkdir")
    fakes = {
        "id": "#!/bin/sh\necho 0\n",  # pretend to be root
        # show how we would drop privileges (and, with ENV_LOG, the environment uvicorn would get)
        "setpriv": '#!/bin/sh\n[ -z "$ENV_LOG" ] || env > "$ENV_LOG"\necho "setpriv $*"\n',
        "chown": '#!/bin/sh\n[ -z "$CHOWN_LOG" ] || echo "chown $*" >> "$CHOWN_LOG"\n',
        # never touch the real /dev: show what would be created there
        "mkdir": f'#!/bin/sh\ncase "$*" in *" /dev/"*) echo "mkdir $*" ;; *) exec {real_mkdir} "$@" ;; esac\n',
        "mknod": '#!/bin/sh\necho "mknod $*"\n' + ("" if mknod_ok else "exit 1\n"),
        "chgrp": '#!/bin/sh\necho "chgrp $*"\n',
    }
    if not python_ok:
        fakes["python3"] = "#!/bin/sh\nexit 1\n"
    for name, body in fakes.items():
        f = bindir / name
        f.write_text(body)
        f.chmod(0o755)
    env = {"PATH": f"{bindir}:{os.environ.get('PATH', '/usr/bin:/bin')}", "DATA_DIR": str(tmp_path / "data"),
           "PUID": "1000", "PGID": "1001", **env_extra}
    return subprocess.run(["sh", str(ENTRYPOINT), "uvicorn", "app.main:get_app"], env=env, capture_output=True,
                          text=True, timeout=20, cwd=BACKEND)


def uvicorn_env(tmp_path: Path, **env_extra: str) -> dict[str, str]:
    """The environment the entrypoint hands to uvicorn."""
    log = tmp_path / "env.log"
    r = run(tmp_path, ENV_LOG=str(log), **env_extra)
    assert r.returncode == 0, r.stderr
    return dict(line.split("=", 1) for line in log.read_text().splitlines() if "=" in line)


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


@pytest.mark.parametrize("unset", [None, "", " ", ","])
def test_forwarded_allow_ips_default_is_the_proxy_hop(tmp_path, unset):
    # unset or empty (compose passes "" when .env has no value): never "trust nothing", never "*"
    from app.services.proxytrust import default_trusted

    env = uvicorn_env(tmp_path, **({} if unset is None else {"FORWARDED_ALLOW_IPS": unset}))
    assert env["FORWARDED_ALLOW_IPS"] == default_trusted()
    assert env["FORWARDED_ALLOW_IPS"].startswith("127.0.0.1") and "*" not in env["FORWARDED_ALLOW_IPS"]
    assert env["QUICKIMS_PROXY_TRUST"] == "detected"


@pytest.mark.parametrize("value", ["10.0.0.2", "127.0.0.1,192.168.80.0/20", "*"])
def test_forwarded_allow_ips_from_env_is_kept(tmp_path, value):
    env = uvicorn_env(tmp_path, FORWARDED_ALLOW_IPS=value)
    assert env["FORWARDED_ALLOW_IPS"] == value and "QUICKIMS_PROXY_TRUST" not in env


def test_forwarded_allow_ips_falls_back_to_dockers_address_pools(tmp_path):
    log = tmp_path / "env.log"
    r = run(tmp_path, python_ok=False, ENV_LOG=str(log), FORWARDED_ALLOW_IPS="")
    assert r.returncode == 0, r.stderr
    env = dict(line.split("=", 1) for line in log.read_text().splitlines() if "=" in line)
    assert env["FORWARDED_ALLOW_IPS"] == "127.0.0.1,172.16.0.0/12,192.168.0.0/16"
    assert env["QUICKIMS_PROXY_TRUST"] == "fallback"
    assert "Could not read this container's networks" in r.stderr



def chown_calls(tmp_path: Path, **env_extra: str) -> tuple[subprocess.CompletedProcess, set[str], set[str]]:
    """(result, owners passed to chown, paths passed to chown)."""
    log = tmp_path / "chown.log"
    r = run(tmp_path, CHOWN_LOG=str(log), **env_extra)
    assert r.returncode == 0, r.stderr
    owners, paths = set(), set()
    for line in log.read_text().splitlines() if log.exists() else []:
        words = line.split(" ")
        assert words[:2] == ["chown", "-h"], line  # -h: a symbolic link itself, never its target
        owners.add(words[2])
        paths.update(words[3:])
    return r, owners, paths


def data_folder(tmp_path: Path) -> Path:
    data = tmp_path / "data"
    (data / "attachments" / "ab").mkdir(parents=True)
    for name in ("quickims.db", "quickims.db-wal", "secret_key", "attachments/ab/photo.jpg"):
        (data / name).write_bytes(b"x")
    return data


def test_owner_already_right_means_no_chown(tmp_path):
    data_folder(tmp_path)
    r, owners, paths = chown_calls(tmp_path, PUID=str(os.getuid()), PGID=str(os.getgid()))
    assert not paths and "Setting owner" not in r.stdout


def test_changed_pgid_fixes_every_file(tmp_path):
    data = data_folder(tmp_path)
    r, owners, paths = chown_calls(tmp_path, PUID=str(os.getuid()), PGID=str(os.getgid() + 1))
    assert owners == {f"{os.getuid()}:{os.getgid() + 1}"}
    assert paths == {str(p) for p in [data, *data.rglob("*")]}
    assert "Setting owner of" in r.stdout


@pytest.mark.skipif(os.geteuid() != 0, reason="needs root to give files to another user")
def test_root_owned_files_inside_a_puid_owned_data_folder_are_fixed(tmp_path):
    # e.g. a backup restored with sudo: the folder belongs to PUID, the database inside to root - SQLite
    # then answers "attempt to write a readonly database" on every write
    data = data_folder(tmp_path)
    for p in (data, data / "attachments", data / "attachments" / "ab", data / "secret_key"):
        os.chown(p, 1000, 1001)
    r, owners, paths = chown_calls(tmp_path)
    assert owners == {"1000:1001"}
    assert paths == {str(data / "quickims.db"), str(data / "quickims.db-wal"), str(data / "attachments/ab/photo.jpg")}
    assert r.stdout.splitlines()[-1] == "setpriv --reuid=1000 --regid=1001 --clear-groups -- uvicorn app.main:get_app"
