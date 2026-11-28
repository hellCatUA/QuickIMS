"""Reverse proxy headers: only the proxy hop is trusted, so a client cannot choose its own address
(the sign-in throttle key) by sending X-Forwarded-For, and an untrusted proxy is reported."""

from __future__ import annotations

import logging

import pytest
from fastapi.testclient import TestClient
from uvicorn.middleware.proxy_headers import ProxyHeadersMiddleware

from app.services import proxytrust
from app.services.proxytrust import ProxyMonitor, TrustedHosts, container_networks, default_trusted

from .conftest import PASSWORD, login_admin

HEADER = "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n"


def route_file(tmp_path, *rows: tuple[str, str, str, str, str]):
    """rows: (iface, destination, gateway, flags, mask) in /proc/net/route's little-endian hex."""
    path = tmp_path / "route"
    path.write_text(HEADER + "".join(f"{i}\t{d}\t{g}\t{f}\t0\t0\t0\t{m}\t0\t0\t0\n" for i, d, g, f, m in rows))
    return str(path)


def net_dir(tmp_path, *names: str, own_link: tuple[str, ...] = ()):
    """/sys/class/net: container interfaces are veth ends (iflink is the peer), those in own_link are
    physical cards or bridges (iflink == ifindex)."""
    path = tmp_path / "net"
    path.mkdir()
    for n, name in enumerate(names, start=2):
        (path / name).mkdir()
        (path / name / "ifindex").write_text(f"{n}\n")
        (path / name / "iflink").write_text(f"{n if name in own_link or name == 'lo' else n + 100}\n")
    return str(path)


# A container on a Docker bridge network 172.18.0.0/16 (default route via its gateway 172.18.0.1)
BRIDGE = [("eth0", "00000000", "010012AC", "0003", "00000000"), ("eth0", "000012AC", "00000000", "0001", "0000FFFF")]


def test_networks_of_a_bridge_container(tmp_path):
    assert container_networks(route_file(tmp_path, *BRIDGE), net_dir(tmp_path, "lo", "eth0")) == ["172.18.0.0/16"]


def test_networks_of_a_container_on_two_networks(tmp_path):
    # its compose network and NPM's network from a custom address pool (10.20.30.0/24, 192.168.48.0/20)
    rows = [*BRIDGE, ("eth1", "001E140A", "00000000", "0001", "00FFFFFF"), ("eth2", "0030A8C0", "00000000", "0001", "00F0FFFF")]
    nets = container_networks(route_file(tmp_path, *rows), net_dir(tmp_path, "lo", "eth0", "eth1", "eth2"))
    assert nets == ["172.18.0.0/16", "10.20.30.0/24", "192.168.48.0/20"]


def test_host_network_mode_trusts_loopback_only(tmp_path):
    # network_mode: host sees the host's interfaces: its LAN must not be trusted
    rows = [*BRIDGE, ("enp3s0", "0001A8C0", "00000000", "0001", "00FFFFFF")]
    routes = route_file(tmp_path, *rows)
    assert container_networks(routes, net_dir(tmp_path, "lo", "enp3s0", "docker0", "br-0123abcd")) == []
    assert default_trusted(routes, str(tmp_path / "net")) == "127.0.0.1"


def test_host_network_without_docker0_still_ignores_physical_cards(tmp_path):
    # a host whose Docker daemon has no default bridge: the LAN card is its own link, not a veth end
    rows = [("eth0", "0001A8C0", "00000000", "0001", "00FFFFFF")]
    assert container_networks(route_file(tmp_path, *rows), net_dir(tmp_path, "lo", "eth0", own_link=("eth0",))) == []


def test_down_and_link_local_routes_are_ignored(tmp_path):
    rows = [("eth0", "000012AC", "00000000", "0000", "0000FFFF"), ("eth0", "0000FEA9", "00000000", "0001", "0000FFFF")]
    assert container_networks(route_file(tmp_path, *rows), net_dir(tmp_path, "lo", "eth0")) == []


def test_default_list_on_this_machine():
    value = default_trusted()
    assert value.split(",")[0] == "127.0.0.1" and "*" not in value


@pytest.mark.parametrize("env,expected", [
    ({}, ("127.0.0.1,::1", "uvicorn default")),
    ({"FORWARDED_ALLOW_IPS": "10.0.0.2"}, ("10.0.0.2", "env")),
    ({"FORWARDED_ALLOW_IPS": "127.0.0.1,172.18.0.0/16", "QUICKIMS_PROXY_TRUST": "detected"},
     ("127.0.0.1,172.18.0.0/16", "detected")),
    ({"FORWARDED_ALLOW_IPS": "127.0.0.1,172.16.0.0/12", "QUICKIMS_PROXY_TRUST": "fallback"},
     ("127.0.0.1,172.16.0.0/12", "fallback")),
])
def test_where_the_list_comes_from(monkeypatch, env, expected):
    monkeypatch.delenv("FORWARDED_ALLOW_IPS", raising=False)
    monkeypatch.delenv("QUICKIMS_PROXY_TRUST", raising=False)
    for k, v in env.items():
        monkeypatch.setenv(k, v)
    assert proxytrust.configured() == expected


def test_trusted_hosts_match_uvicorn():
    t = TrustedHosts("127.0.0.1, 172.18.0.0/16,proxy-name")
    assert "172.18.0.1" in t and "127.0.0.1" in t and "proxy-name" in t
    assert "172.19.0.1" not in t and "203.0.113.5" not in t and None not in t and "" not in t
    assert TrustedHosts("*").everyone and TrustedHosts("").empty


@pytest.mark.parametrize("value,everyone,literals", [
    ("*", True, set()),
    ("127.0.0.1,*", False, {"*"}),  # inside a list '*' is plain text to uvicorn
    (" *", False, {"*"}),
])
def test_star_is_everyone_only_as_the_whole_value(value, everyone, literals):
    t = TrustedHosts(value)
    assert (t.everyone, t.literals) == (everyone, literals)
    # what uvicorn does with the same value: the left-most (made-up) address, or the proxy's own address
    app = ProxyHeadersMiddleware(_echo_client, trusted_hosts=value)
    seen = TestClient(app, client=("172.18.0.1", 41234)).get("/", headers={"X-Forwarded-For": "203.0.113.66"}).text
    assert seen == ("203.0.113.66 http" if everyone else "172.18.0.1 http")
    assert ("172.18.0.1" in t) == everyone


@pytest.mark.parametrize("value,expected", [
    ("*", ["FORWARDED_ALLOW_IPS='*': every client may set X-Forwarded-For"]),
    ("127.0.0.1,proxy-name,*", ["Reverse proxy headers are trusted from: 127.0.0.1,proxy-name,*",
                                "FORWARDED_ALLOW_IPS: *, proxy-name is not an IP address or network (written like "
                                "172.18.0.1 or 172.18.0.0/16); uvicorn compares it as plain text ('*' means every "
                                "address only as the whole value)"]),
    ("127.0.0.1,172.18.0.0/16", ["Reverse proxy headers are trusted from: 127.0.0.1,172.18.0.0/16 (detected)"]),
])
def test_start_up_log(caplog, value, expected):
    """FORWARDED_ALLOW_IPS='*' gets its own warning only - not also "* is not an IP address"."""
    caplog.set_level(logging.INFO, logger="quickims.proxy")
    ProxyMonitor(value, "detected" if "/" in value else "env").startup_log()
    messages = [r.getMessage() for r in caplog.records if r.name == "quickims.proxy"]
    assert len(messages) == len(expected) and all(m.startswith(e) for m, e in zip(messages, expected)), messages


async def _echo_client(scope, receive, send):
    """Answers with the client address and scheme QuickIMS would see (no lifespan: not a context manager)."""
    body = f"{scope['client'][0]} {scope['scheme']}".encode()
    await send({"type": "http.response.start", "status": 200, "headers": [(b"content-type", b"text/plain")]})
    await send({"type": "http.response.body", "body": body})


@pytest.mark.parametrize("trusted,seen", [
    # Nginx Proxy Manager in host network mode reaches the container through the published port from the
    # network's gateway; it appends the real client address to whatever X-Forwarded-For the client sent.
    ("127.0.0.1,172.18.0.0/16", "198.51.100.7 https"),
    ("*", "203.0.113.66 https"),  # the old image setting: the address the client made up
])
def test_uvicorn_uses_the_address_the_proxy_appended(trusted, seen):
    app = ProxyHeadersMiddleware(_echo_client, trusted_hosts=trusted)
    c = TestClient(app, client=("172.18.0.1", 41234))
    r = c.get("/", headers={"X-Forwarded-For": "203.0.113.66, 198.51.100.7", "X-Forwarded-Proto": "https"})
    assert r.text == seen


def test_a_client_on_the_lan_cannot_pick_its_address():
    # the LAN is not in the default list: its address is used even when it is the last entry
    app = ProxyHeadersMiddleware(_echo_client, trusted_hosts="127.0.0.1,172.18.0.0/16")
    c = TestClient(app, client=("172.18.0.1", 41234))
    r = c.get("/", headers={"X-Forwarded-For": "10.9.8.7, 192.168.1.50"})
    assert r.text == "192.168.1.50 http"


def test_forged_x_forwarded_for_no_longer_escapes_the_sign_in_throttle(make_app):
    app = make_app()
    behind_npm = ProxyHeadersMiddleware(app, trusted_hosts="127.0.0.1,172.18.0.0/16")
    with TestClient(app) as setup:
        login_admin(setup, app)
    with TestClient(behind_npm, base_url="https://inv.test", client=("172.18.0.1", 50000)) as c:
        codes = []
        for n in range(11):
            # the client rotates a made-up first entry; NPM appends the real address 198.51.100.1
            r = c.post("/api/auth/login", json={"username": "admin", "password": "wrong-password"},
                       headers={"X-Forwarded-For": f"203.0.113.{n}, 198.51.100.1", "X-Forwarded-Proto": "https"})
            codes.append(r.status_code)
        assert codes == [401] * 10 + [429]
        # another real client (another appended address) is not locked out
        r = c.post("/api/auth/login", json={"username": "admin", "password": PASSWORD},
                   headers={"X-Forwarded-For": "198.51.100.2", "X-Forwarded-Proto": "https"})
        assert r.status_code == 200


def test_an_untrusted_proxy_is_reported(make_app, caplog):
    app = make_app()
    # what uvicorn passes on when the proxy's address is not in FORWARDED_ALLOW_IPS: nothing rewritten
    app.state.proxy_monitor = ProxyMonitor("127.0.0.1")
    with TestClient(app, client=("192.168.32.1", 40000)) as c:
        login_admin(c, app)
        caplog.set_level(logging.WARNING, logger="quickims.proxy")
        forwarded = {"X-Forwarded-Proto": "https", "X-Forwarded-For": "198.51.100.7"}
        for _ in range(3):
            c.get("/api/me", headers=forwarded)
        data = c.get("/api/admin/system", headers=forwarded).json()["derived"]
    assert data["request_scheme"] == "http"
    warning = next(w for w in data["warnings"] if w["code"] == "proxy_not_trusted")
    assert warning["address"] == "192.168.32.1" and "FORWARDED_ALLOW_IPS" in warning["message"]
    assert data["proxy"]["ignored_proxies"][0]["requests"] == 4
    assert data["proxy"]["forwarded_allow_ips"] == "127.0.0.1" and data["proxy"]["request"]["client"] == "192.168.32.1"
    logged = [r for r in caplog.records if "192.168.32.1" in r.getMessage()]
    assert len(logged) == 1  # once, not for every request


def test_a_trusted_proxy_gives_no_warning(make_app):
    app = make_app()
    app.state.proxy_monitor = ProxyMonitor("127.0.0.1,172.18.0.0/16", "detected")
    behind_npm = ProxyHeadersMiddleware(app, trusted_hosts="127.0.0.1,172.18.0.0/16")
    with TestClient(behind_npm, base_url="https://inv.test", client=("172.18.0.1", 40000)) as c:
        c.headers.update({"X-Forwarded-Proto": "https", "X-Forwarded-For": "198.51.100.7"})
        login_admin(c, app)
        data = c.get("/api/admin/system").json()["derived"]
    assert data["request_scheme"] == "https" and data["warnings"] == []
    assert data["proxy"]["source"] == "detected" and data["proxy"]["request"]["client"] == "198.51.100.7"


def test_trusting_everyone_is_reported(make_app):
    app = make_app()
    app.state.proxy_monitor = ProxyMonitor("*")
    with TestClient(app) as c:
        login_admin(c, app)
        codes = [w["code"] for w in c.get("/api/admin/system").json()["derived"]["warnings"]]
    assert codes == ["proxy_trusts_everyone"]


def _as_plain_http(app):
    """What uvicorn passes on from a TLS proxy that sends no X-Forwarded-Proto: the browser uses https,
    QuickIMS sees http."""

    async def proxied(scope, receive, send):
        await app(dict(scope, scheme="http") if scope["type"] == "http" else scope, receive, send)

    return proxied


def test_public_https_address_reached_as_plain_http_is_reported(make_app):
    # a proxy that sends no X-Forwarded-Proto at all
    app = make_app({"PUBLIC_URL": "https://testserver"})
    with TestClient(_as_plain_http(app), base_url="https://testserver") as c:
        login_admin(c, app)  # the cookies stay Secure for the saved https:// address (auth/sessions.py)
        derived = c.get("/api/admin/system").json()["derived"]
        assert derived["request_scheme"] == "http"
        assert "request_not_https" in [w["code"] for w in derived["warnings"]]
        # "In effect" on Administration -> System: what this browser got, not what the scheme suggests
        assert derived["cookie"] == {"samesite": "none", "secure": True, "partitioned": True}
        # a client that sends X-Forwarded-Proto: http itself (NPM passes it on) only affects itself
        r = c.get("/api/admin/system", headers={"X-Forwarded-Proto": "http"}).json()["derived"]
        assert "request_not_https" not in [w["code"] for w in r["warnings"]]
