"""Which reverse proxy QuickIMS trusts, and a warning when the real one is not trusted.

uvicorn (``--proxy-headers``) only honors X-Forwarded-For / X-Forwarded-Proto from the addresses
in FORWARDED_ALLOW_IPS. Never "*": Nginx Proxy Manager keeps the X-Forwarded-For value a client
sends and appends the real address, and with "*" uvicorn takes the left-most entry, which the client
chose. With a list, uvicorn walks the header from the right and takes the first untrusted entry: the
address the proxy appended.

The Docker image fills an unset or empty FORWARDED_ALLOW_IPS at start (docker/entrypoint.sh runs
``python3 -m app.services.proxytrust``) with the proxy hop: 127.0.0.1 and the networks the container
is attached to. Nginx Proxy Manager in host network mode reaches the published port through Docker,
which connects from the network's gateway (172.18.0.1, ...); a proxy container on a shared network
connects from its own address in that network. Both are inside the container's networks, whatever
address pool Docker took them from, while clients on the LAN or the internet are not.

If the proxy connects from an address that is not trusted, uvicorn silently keeps such a request as
plain HTTP from the proxy's address: every user shares the proxy's address (and so the sign-in limit per
address and user name), and cookies stay Secure / SameSite=None only for requests to the saved https://
QuickIMS address (auth/sessions.py request_is_https). ProxyMonitor notices that case - a request that
says ``X-Forwarded-Proto: https`` but stayed ``http`` - logs it and reports it on Administration ->
System, with the address to add.
"""

from __future__ import annotations

import ipaddress
import logging
import os
import sys
import threading
import time
from datetime import datetime, timezone
from urllib.parse import urlsplit

log = logging.getLogger("quickims.proxy")

# What uvicorn 0.54 trusts when FORWARDED_ALLOW_IPS is not set at all (uvicorn/config.py).
UVICORN_DEFAULT = "127.0.0.1,::1"
# Set by docker/entrypoint.sh when it filled FORWARDED_ALLOW_IPS itself.
SOURCE_ENV = "QUICKIMS_PROXY_TRUST"
_MAX_PEERS = 16
_LOG_AGAIN_AFTER = 3600.0
_RTF_UP, _RTF_GATEWAY = 0x1, 0x2
# Interfaces that only exist in the host's own network namespace (network_mode: host).
_HOST_ONLY_INTERFACES = ("docker0", "br-", "veth", "virbr", "podman", "cni-", "lxcbr")


def _is_link_to_another_namespace(net_dir: str, iface: str) -> bool:
    """True for the container's end of a veth pair (Docker's bridge networks): its peer, the "link",
    is another interface (iflink != ifindex). A physical network card, or a bridge seen with
    network_mode: host, is its own link. Unknown (no sysfs): True."""
    try:
        with open(os.path.join(net_dir, iface, "ifindex")) as a, open(os.path.join(net_dir, iface, "iflink")) as b:
            return a.read().strip() != b.read().strip()
    except OSError:
        return True


def container_networks(route_file: str = "/proc/net/route", net_dir: str = "/sys/class/net") -> list[str]:
    """The IPv4 networks this container is attached to (directly connected routes), e.g. ['172.18.0.0/16'].

    Empty with network_mode: host - the host's LAN must not be trusted; a proxy on the same host then
    connects from 127.0.0.1.
    """
    try:
        names = os.listdir(net_dir)
    except OSError:
        names = []
    if any(n.startswith(_HOST_ONLY_INTERFACES) for n in names):
        return []
    nets: list[str] = []
    with open(route_file, encoding="ascii") as f:
        next(f, None)  # header
        for line in f:
            fields = line.split()
            if len(fields) < 8 or fields[0] == "lo" or not _is_link_to_another_namespace(net_dir, fields[0]):
                continue
            flags = int(fields[3], 16)
            if not flags & _RTF_UP or flags & _RTF_GATEWAY:
                continue  # down, or reached through a gateway (the default route): not this container's network
            dest = ipaddress.IPv4Address(int.from_bytes(bytes.fromhex(fields[1]), "little"))
            mask = ipaddress.IPv4Address(int.from_bytes(bytes.fromhex(fields[7]), "little"))
            net = ipaddress.IPv4Network(f"{dest}/{mask}", strict=False)
            if net.prefixlen == 0 or net.is_loopback or net.is_link_local or net.is_multicast:
                continue
            if str(net) not in nets:
                nets.append(str(net))
    return nets


def default_trusted(route_file: str = "/proc/net/route", net_dir: str = "/sys/class/net") -> str:
    """FORWARDED_ALLOW_IPS for the Docker image when none is set: the proxy hop only."""
    return ",".join(["127.0.0.1", *container_networks(route_file, net_dir)])


class TrustedHosts:
    """The same rules as uvicorn's ProxyHeadersMiddleware: '*', IP addresses, networks, literals.

    As in uvicorn, '*' means every address only when it is the whole value; inside a list it is plain
    text like any other literal.
    """

    def __init__(self, value: str):
        self.value = value
        self.everyone = value == "*"
        self.addresses: set = set()
        self.networks: list = []
        self.literals: set[str] = set()
        for item in () if self.everyone else (x.strip() for x in value.split(",")):
            if not item:
                continue
            try:
                if "/" in item:
                    self.networks.append(ipaddress.ip_network(item))
                else:
                    self.addresses.add(ipaddress.ip_address(item))
            except ValueError:
                self.literals.add(item)

    @property
    def empty(self) -> bool:
        return not (self.everyone or self.addresses or self.networks or self.literals)

    def __contains__(self, host: str | None) -> bool:
        if self.everyone:
            return True
        if not host:
            return False
        try:
            ip = ipaddress.ip_address(host)
        except ValueError:
            return host in self.literals
        return ip in self.addresses or any(ip in net for net in self.networks)


def configured() -> tuple[str, str]:
    """(the value uvicorn uses, where it comes from).

    detected: the entrypoint found the container's networks; fallback: it could not, and used Docker's
    default address pools; env: FORWARDED_ALLOW_IPS was set; uvicorn default: not set (no entrypoint).
    """
    value = os.environ.get("FORWARDED_ALLOW_IPS")
    if value is None:
        return UVICORN_DEFAULT, "uvicorn default"
    source = os.environ.get(SOURCE_ENV, "")
    return value, source if source in ("detected", "fallback") else "env"


def _header(scope: dict, name: bytes) -> str | None:
    for key, value in scope.get("headers") or ():
        if key == name:
            return value.decode("latin1").strip()
    return None


class ProxyMonitor:
    """Remembers proxies whose forwarded headers were ignored (in memory, newest first)."""

    def __init__(self, value: str | None = None, source: str = "env"):
        if value is None:
            value, source = configured()
        self.source = source
        self.trusted = TrustedHosts(value)
        self._peers: dict[str, dict] = {}
        self._logged: dict[str, float] = {}
        self._lock = threading.Lock()

    def startup_log(self) -> None:
        t = self.trusted
        if t.everyone:
            log.warning(
                "FORWARDED_ALLOW_IPS='*': every client may set X-Forwarded-For / X-Forwarded-Proto. Behind Nginx "
                "Proxy Manager anyone can then choose the address QuickIMS sees for them (sign-in throttle, logs). "
                "Remove it to use the default, or list only your proxy (docs/deployment.md, Reverse proxy headers)."
            )
        elif t.empty:
            log.warning("FORWARDED_ALLOW_IPS is empty: QuickIMS trusts no reverse proxy, so HTTPS requests count as HTTP")
        else:
            log.info("Reverse proxy headers are trusted from: %s (%s)", t.value, self.source)
        if t.literals:
            log.warning("FORWARDED_ALLOW_IPS: %s is not an IP address or network (written like 172.18.0.1 or "
                        "172.18.0.0/16); uvicorn compares it as plain text%s", ", ".join(sorted(t.literals)),
                        " ('*' means every address only as the whole value)" if "*" in t.literals else "")

    def observe(self, scope: dict) -> None:
        """Called for every HTTP request, after uvicorn's ProxyHeadersMiddleware has run."""
        if scope.get("scheme") != "http":
            return
        proto = _header(scope, b"x-forwarded-proto")
        if proto is None or proto.lower() != "https":
            return
        client = scope.get("client")
        peer = client[0] if client else ""
        if not peer:
            return
        now = time.monotonic()
        stamp = datetime.now(timezone.utc).isoformat(timespec="seconds")
        with self._lock:
            entry = self._peers.pop(peer, None) or {"address": peer, "first_seen": stamp, "requests": 0}
            entry["last_seen"] = stamp
            entry["requests"] += 1
            entry["kind"] = "headers_ignored" if peer in self.trusted else "not_trusted"
            self._peers[peer] = entry  # most recent last
            while len(self._peers) > _MAX_PEERS:
                self._peers.pop(next(iter(self._peers)))
            if now - self._logged.get(peer, -_LOG_AGAIN_AFTER) < _LOG_AGAIN_AFTER:
                return
            self._logged[peer] = now
            if len(self._logged) > 4 * _MAX_PEERS:
                self._logged = {peer: now}
            message = self.message(entry)
        log.warning("%s", message)

    def message(self, entry: dict) -> str:
        peer = entry["address"]
        if entry["kind"] == "headers_ignored":
            return (
                f"Requests from {peer} say X-Forwarded-Proto: https, and {peer} is trusted, but uvicorn ignores "
                "proxy headers: start it with --proxy-headers (the Docker image does)."
            )
        return (
            f"Requests forwarded by {peer} say X-Forwarded-Proto: https, but {peer} is not in FORWARDED_ALLOW_IPS "
            f"({self.trusted.value or 'empty'}), so QuickIMS ignores their forwarded headers: every user appears with "
            "the proxy's address (10 failed sign-ins for one user name, or 50 for any names, by anyone, then pause "
            "local sign-in for everyone), and requests count as plain HTTP (cookies stay Secure only at the saved "
            "https:// QuickIMS address). If "
            f"{peer} is your reverse proxy, add it to FORWARDED_ALLOW_IPS in .env and run docker compose up -d "
            "(docs/deployment.md, Reverse proxy headers)."
        )

    def report(self, scope: dict | None = None, public_url: str = "") -> dict:
        """For Administration -> System: what is trusted, what was ignored, warnings to show."""
        with self._lock:
            peers = [dict(p) for p in reversed(self._peers.values())]
        warnings = []
        if self.trusted.everyone:
            warnings.append({
                "code": "proxy_trusts_everyone",
                "message": "FORWARDED_ALLOW_IPS is '*': every client can choose the address and scheme QuickIMS sees "
                           "(X-Forwarded-For / X-Forwarded-Proto) and get around the limit on failed sign-ins per "
                           "address (only the limit per account is left). Remove it to use the default, or list only "
                           "your reverse proxy (docs/deployment.md, Reverse proxy headers).",
            })
        for p in peers:
            warnings.append({"code": "proxy_not_trusted" if p["kind"] == "not_trusted" else "proxy_headers_ignored",
                             "address": p["address"], "message": self.message(p)})
        current = None
        if scope is not None:
            client = scope.get("client")
            scheme = scope.get("scheme", "")
            host = (_header(scope, b"host") or "").lower()
            current = {"client": client[0] if client else "", "scheme": scheme,
                       "forwarded_proto": _header(scope, b"x-forwarded-proto") or ""}
            public = urlsplit(public_url) if public_url else None
            if (public and public.scheme == "https" and scheme == "http" and host == public.netloc.lower()
                    and not current["forwarded_proto"]):
                # opened at the public https address, yet the request arrived as plain HTTP without any
                # X-Forwarded-Proto (with one, observe() above names the proxy): the proxy does not send it
                warnings.append({
                    "code": "request_not_https",
                    "message": f"This page was opened at {public_url}, but QuickIMS received the request as plain HTTP, "
                               "without X-Forwarded-Proto. Let the reverse proxy send X-Forwarded-Proto: https (Nginx "
                               "Proxy Manager does) from an address in FORWARDED_ALLOW_IPS "
                               f"({self.trusted.value or 'empty'}). Until then QuickIMS keeps cookies Secure only for "
                               "requests to this address.",
                })
        return {
            "forwarded_allow_ips": self.trusted.value,
            "source": self.source,
            "trusts_everyone": self.trusted.everyone,
            "ignored_proxies": peers,
            "request": current,
            "warnings": warnings,
        }


def main() -> int:
    """Print the default FORWARDED_ALLOW_IPS (docker/entrypoint.sh)."""
    try:
        print(default_trusted())
    except Exception as exc:  # the entrypoint falls back to Docker's default address pools
        print(f"Could not read this container's networks: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
