# Deployment

QuickIMS is one container. It listens on port 8000 (plain HTTP) and expects a reverse proxy
in front of it for HTTPS. **HTTPS is required for the phone camera and the offline app.**

## Docker Compose

```bash
cp .env.example .env
```

```bash
docker compose up -d --build
```

```bash
docker compose logs quickims | grep -A1 "setup token"
```

- `./data` holds the SQLite database, attachments, `secret_key` and `setup_token`.
  `PUID`/`PGID` (default 1000) decide who owns it on the host; the container drops root
  privileges at start.
- By default the port is published on `127.0.0.1:8000` only, so nothing on the LAN can bypass
  the proxy. Set `BIND_ADDRESS=0.0.0.0` to reach it directly.
- Use **one** container/worker (SQLite and in-process caches).
- Update: `git pull` then `docker compose up -d --build`. Database migrations run automatically.

## Nginx Proxy Manager (host network mode)

Because NPM runs with `network_mode: host`, it reaches QuickIMS at `127.0.0.1:8000`.

1. **Hosts → Proxy Hosts → Add Proxy Host**
   - Domain: `inventory.example.com` (ideally a sub-domain of your Nextcloud domain - see
     [nextcloud.md](nextcloud.md#cookies-and-domains))
   - Scheme `http`, Forward Hostname/IP `127.0.0.1`, Forward Port `8000`
   - Block Common Exploits: on. Websockets: not needed.
2. **SSL**: request a certificate, enable *Force SSL* and *HTTP/2*.
3. **Advanced** (optional, for large photo/PDF uploads):
   `client_max_body_size 50m;`
4. Do **not** add `X-Frame-Options` headers in NPM - QuickIMS sends its own
   `Content-Security-Policy: frame-ancestors …` so Nextcloud may embed it.

QuickIMS trusts `X-Forwarded-Proto`/`X-Forwarded-For` from the proxy (`FORWARDED_ALLOW_IPS="*"` in
the image - safe while the port is bound to 127.0.0.1).

## Tailscale

- To use QuickIMS over Tailscale, keep using the HTTPS name served by NPM: make the name resolve
  to the server's Tailscale IP for tailnet clients (split DNS), or expose it with
  `tailscale serve`.
- `ts.net` is on the Public Suffix List: `nextcloud.<tailnet>.ts.net` and
  `inventory.<tailnet>.ts.net` count as the **same site** (cookies inside the Nextcloud frame work),
  but names in different tailnets do not.
- If the QuickIMS container cannot resolve or reach the Nextcloud name (MagicDNS only exists on
  the host, hairpin NAT), add to `docker-compose.yml`:

  ```yaml
  extra_hosts:
    - "cloud.example.com:host-gateway"
  ```

  The container then talks to NPM on the host, which serves the real certificate. Test it in
  Administration → System → *Test connection*.

## Settings: in the app or in the environment

Everything a user would change (addresses, single sign-on, roles, cookies, tracking links) is
stored in the database and edited in the First Setup wizard / Administration → System.
Any of these can be pinned with an environment variable (see `.env.example` and
`backend/app/config.py`); pinned values are shown read-only in the app.

Infrastructure-only variables: `DATA_DIR`, `SECRET_KEY` (default: generated into `data/`),
`DATABASE_URL`, `SETUP_TOKEN`, `SEED_PRESET` (`lifecycle` / `generic` / `none`), `LOG_LEVEL`,
`SSO_TLS_VERIFY`, `SSO_CA_BUNDLE`.

### Locked out?

Set `ADMIN_USERNAME` and `ADMIN_PASSWORD` (and `LOCAL_LOGIN=true` if you had disabled local
sign-in), restart, sign in, fix the problem, remove the variables again.

## Backup and restore

Administration → Backup downloads a `.tar.gz` with a consistent database snapshot and all
attachments. To restore: stop the container, put `quickims.db` and `attachments/` into `./data`,
start again. Keep `data/secret_key` (otherwise everyone signs in again).
