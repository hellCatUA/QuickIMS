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
  privileges at start and gives everything in `./data` that belongs to someone else to
  `PUID:PGID`.
- By default the port is published on `127.0.0.1:8000` only, so nothing on the LAN can bypass
  the proxy. `BIND_ADDRESS=0.0.0.0` makes it reachable directly - but that is plain HTTP:
  passwords cross the LAN unencrypted, the camera and the offline app do not work, and a client
  talking to QuickIMS directly could send its own `X-Forwarded-*` headers.
- Every variable in `.env` reaches the container. This needs Docker Compose 2.24 or later
  (`docker compose version`); older versions stop with an error about `env_file`.
- Use **one** container/worker (SQLite and in-process caches).
- Update: back up first (see [Updating and going back](#updating-and-going-back)), then `git pull`
  and `docker compose up -d --build`. Database migrations run automatically.
  After editing `.env`, run `docker compose up -d` (it recreates the container).
- **Updating from a version whose `docker-compose.yml` has no `env_file:`**: those versions passed
  only some variables from `.env` to QuickIMS, now every one counts. Read `.env` before the update
  and remove what you do not mean: settings that can also be edited in the app (`OIDC_SCOPES`,
  `COOKIE_SAMESITE`, `SSO_AUTO_LOGIN`, …) then win over the saved values and show read-only in the
  app; `SECRET_KEY` replaces the generated key (everyone signs in again); `SSO_TLS_VERIFY=false`
  turns the certificate check for Nextcloud off; `FORWARDED_ALLOW_IPS` is best left empty (see
  Reverse proxy headers below); `SSO_CA_BUNDLE` must name a file inside the container (`/data/…`;
  one that is not there is left out, with a warning in the log); `DATABASE_URL` must point into
  `/data` (QuickIMS warns in the log otherwise).

## Nginx Proxy Manager (host network mode)

Because NPM runs with `network_mode: host`, it reaches QuickIMS at `127.0.0.1:8000`.

1. **Hosts → Proxy Hosts → Add Proxy Host**, tab *Details*:
   - Domain: `inventory.example.com` (ideally a sub-domain of your Nextcloud domain - see
     [nextcloud.md](nextcloud.md#cookies-and-domains))
   - Scheme `http`, Forward Hostname/IP `127.0.0.1`, Forward Port `8000` (`PORT` from `.env`)
   - **Cache Assets: off.** QuickIMS sends its own cache headers (the hashed files for a year,
     the app page and the service worker no-cache). NPM's asset cache replaces them: it keeps its
     own copy for 30 minutes and tells browsers to keep files until 00:30, so after an update a
     device can get old files.
   - Block Common Exploits: on. It rejects (403) a page address whose query holds a lower-case
     `http://`. QuickIMS encodes such values in its own addresses (`/scan?code=http%3A%2F%2F…`
     after scanning a QR code that holds a web address, also on reload and after sign-in), so only
     an address typed or bookmarked with a plain `=http://` in it gets NPM's 403.
   - Websockets Support: not needed (on or off both work).
2. **SSL**: request a certificate, enable *Force SSL* and *HTTP/2*.
3. **Advanced**: nothing needed.
   - Uploads: NPM accepts request bodies up to 2000 MB; QuickIMS enforces its own limit
     (Administration → System → *Max upload size*, default 25 MB; imports 30 MB). A
     `client_max_body_size` line here can only lower NPM's limit - if you have one, keep it above
     *Max upload size*, or uploads over it end with NPM's "413" page.
   - Timeouts: NPM gives up on a request after 90 s without data (`proxy_read_timeout`). QuickIMS
     sends the backup while it builds it, so that does not happen. If a download still ends with
     "504 Gateway Time-out", add `proxy_read_timeout 600s;`.
4. Do **not** add `X-Frame-Options` headers in NPM - QuickIMS sends its own
   `Content-Security-Policy: frame-ancestors …` so Nextcloud may embed it.

### Reverse proxy headers (`FORWARDED_ALLOW_IPS`)

QuickIMS learns from the proxy that the browser used HTTPS (`X-Forwarded-Proto`; cookies then get
`Secure` and, for the Nextcloud frame, `SameSite=None` - requests to the saved `https://` QuickIMS
address get them in any case) and which address the request came from (`X-Forwarded-For`; the limit
on failed sign-ins and the logs use it). It takes these headers only from the addresses in
`FORWARDED_ALLOW_IPS`.

Never set it to `*`: NPM passes on an `X-Forwarded-Proto` the client sends, and it **appends** the
real address to the `X-Forwarded-For` the client sends. With `*`, anyone could choose the address
QuickIMS sees and get around the limit on failed sign-ins per address (only the limit per local
account would be left). With a list, QuickIMS reads `X-Forwarded-For` from the right and takes the
first address that is not trusted - the one NPM appended.

Leave `FORWARDED_ALLOW_IPS` empty: QuickIMS then trusts `127.0.0.1` and the Docker networks of its
container, worked out at every start - the start-up log shows the list ("Reverse proxy headers are
trusted from: …"). That is exactly the proxy hop:

- NPM in host network mode reaches the published port through Docker, which connects from the
  gateway of QuickIMS's network (for example `172.18.0.1`).
- NPM as a container on a network shared with QuickIMS connects from its address in that network.

This holds whatever address pool Docker uses, including a custom `default-address-pools` in
`/etc/docker/daemon.json` (for example `10.20.0.0/16`). Clients on your LAN or the internet are
never in that list. (NPM itself still takes the address from an `X-Real-IP` header sent from a
private address, so a client on your LAN can choose the address QuickIMS sees; the limit per local
account applies anyway - see *Locked out?* below.)

Set it yourself only for other set-ups, as IP addresses or networks separated by commas - for
example with `network_mode: host` for QuickIMS (only `127.0.0.1` is trusted then), macvlan, or a
proxy on another machine. The gateway of QuickIMS's network (named after the folder,
`<folder>_default`):

```bash
docker network inspect quickims_default --format '{{(index .IPAM.Config 0).Gateway}}'
```

If the proxy's address is not trusted, QuickIMS ignores these headers: everyone shares the proxy's
address (10 failed sign-ins for one user name, or 50 for any names, by anyone, then pause local
sign-in for everyone), and HTTPS requests count as plain HTTP (cookies stay `Secure` only at the saved `https://` QuickIMS address).
Administration → System and the log then name the address: "Requests forwarded by 172.18.0.1 say
X-Forwarded-Proto: https, but 172.18.0.1 is not in FORWARDED_ALLOW_IPS". Add it in `.env` and run
`docker compose up -d`.

## Tailscale

- To use QuickIMS over Tailscale, keep using the HTTPS name served by NPM: make the name resolve
  to the server's Tailscale IP for tailnet clients (split DNS).
- Sign-in with Nextcloud always runs through QuickIMS's public address (Administration → System →
  *QuickIMS address*): QuickIMS opened at another address (`http://<server-ip>:8000`, a
  `tailscale serve` name) sends the sign-in to the public address first, so the device must be
  able to open it. Use `tailscale serve` only if that name is the public address.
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
Any of these can be pinned with an environment variable in `.env` (see `.env.example` and
`backend/app/config.py`); pinned values are shown read-only in the app.

Infrastructure-only variables, also set in `.env`:

- `SECRET_KEY` (default: generated into `data/`), `SETUP_TOKEN`, `DATABASE_URL`
- `SEED_PRESET` (`lifecycle` / `generic` / `none`, first start only), `LOG_LEVEL` (`DEBUG` for
  troubleshooting)
- `SSO_TLS_VERIFY`, `SSO_CA_BUNDLE` - a private CA for Nextcloud: a file inside the data folder,
  for example `SSO_CA_BUNDLE=/data/nextcloud-ca.pem` for `./data/nextcloud-ca.pem`
- `FORWARDED_ALLOW_IPS` (see above), `EXTRA_GIDS`, `USB_PRINTER` ([printing.md](printing.md))
- `API_DOCS=true`: the interactive API documentation at `/api/docs` (off by default; the page
  loads Swagger UI from cdn.jsdelivr.net)

`DATA_DIR` and `STATIC_DIR` are paths inside the image and fixed in `docker-compose.yml`.

### Locked out?

- **Sign in automatically** is on and you need the local administrator: press *Sign in with a local
  account* while the sign-in page says *Signing in automatically…*, or open
  `https://inventory.example.com/login?manual=1`. After *Sign out* the page shows the form anyway.
  Or set `SSO_AUTO_LOGIN=false` in `.env` and run `docker compose up -d`.
- **"Too many failed attempts"**: 10 failed sign-ins for one user name from one address pause that
  user name there for up to 10 minutes, and 50 from one address, whatever the user names, pause local
  sign-in from that address. 30 failed sign-ins for one user name within 15 minutes, from any
  addresses, pause that name for up to 15 minutes in every browser that never signed in with it (for
  an existing account the log says "Local sign-in as '…' is paused"); a browser that signed in with it
  before still gets in. Names without an account are counted and answered the same way (and take as
  long), so the answers do not tell which user names exist. Wait, or run
  `docker compose restart quickims` (the counts are kept in memory only).
- **What that pause costs**: anyone who can open the sign-in page and knows or guesses a local user
  name can keep it paused for new browsers with 30 wrong passwords every 15 minutes. A new device, a
  cleared browser and QuickIMS inside Nextcloud (the frame keeps cookies of its own) then cannot sign
  in with that name until the attempts stop. Use a browser that signed in with it before, or single
  sign-on; a local administrator name that is hard to guess (it is chosen in First Setup) makes this
  harder; the log line names the last address, which you can block in the proxy.
- Lost the password, or local sign-in is off: set `ADMIN_USERNAME` and `ADMIN_PASSWORD` (and
  `LOCAL_LOGIN=true` if you had disabled local sign-in), run `docker compose up -d`, sign in, fix the
  problem, remove the variables again.

## Backup and restore

Administration → Backup downloads a `.tar` with a consistent database snapshot and all
attachments. The download starts at once and runs while the archive is put together, however
large the attachments folder is.

To restore: stop the container, delete the database's two working files, unpack the archive into
`./data`, start again:

```bash
docker compose stop quickims
```

```bash
rm -f data/quickims.db-wal data/quickims.db-shm
```

```bash
tar -xf quickims-backup-20261128-120000.tar -C data
```

```bash
docker compose up -d
```

`quickims.db-wal` and `quickims.db-shm` hold the latest changes of the database you are replacing
(they stay in `./data` after QuickIMS stops). Left in place, SQLite would apply them to the restored
database: the restore would not take effect, or the database would be damaged. The archive has no such
files.

Older `.tar.gz` backups unpack with `tar -xzf`. Files unpacked with `sudo` belong to root: the
container gives everything in `./data` to `PUID:PGID` when it starts. Keep `data/secret_key`
(otherwise everyone signs in again).

### Updating and going back

Back up before every update: Administration → Backup, or stop QuickIMS and copy the whole `data`
folder (with QuickIMS running, a copy of the folder may be inconsistent):

```bash
docker compose stop quickims
```

```bash
cp -a data data-before-update
```

Note the version you run now, so you can go back to it:

```bash
git log -1 --format='%h %cd' --date=short
```

Then update as usual (`git pull`, `docker compose up -d --build`). QuickIMS upgrades the database when
it starts; there is nothing to run by hand. An older version cannot start on a database that a newer
one has upgraded: its log ends with `Can't locate revision identified by '0002'` (or another number),
and the container keeps restarting.

To go back, put the data from before the update back and start the older version. Changes made after the
update do not come along; they stay in `data-after-update`.

```bash
docker compose stop quickims
```

```bash
mv data data-after-update
```

```bash
cp -a data-before-update data
```

With a backup archive instead of a folder copy, the last step is `mkdir data`, then
`tar -xf quickims-backup-….tar -C data` and `cp data-after-update/secret_key data/`. Then:

```bash
git checkout <the version you noted>
```

```bash
docker compose up -d --build
```

`git checkout -` goes back to your branch; `git pull` and `docker compose up -d --build` update again
later.

## Troubleshooting: the domain does not open

Check from the top:

1. Is QuickIMS running? `docker compose ps` must show `Up` (`healthy` after a minute), not
   `Restarting`. `docker compose logs --tail=50 quickims` shows why it stops.
2. Does it answer on the server? `curl -sS http://127.0.0.1:8000/healthz` (your `PORT`) must print
   `{"ok":true,…}`.
3. What does the browser show?
   - **502 Bad Gateway** (NPM's page): NPM cannot reach QuickIMS. During the first
     `docker compose up -d --build` (several minutes: the web app and the Python packages are
     built) and for a few seconds on every update or restart this is normal. Otherwise check the
     proxy host: scheme `http` (not https), host `127.0.0.1`, port = `PORT` from `.env`. A container
     that keeps restarting gives a permanent 502 - see its log.
   - **504 Gateway Time-out**: QuickIMS did not answer within 90 s.
   - **403 Forbidden** (NPM's page): Block Common Exploits or an access list rejected the request.
   - **NPM's default page** ("Congratulations"): no proxy host matches the name - check the
     domain in the proxy host.
   - **The name does not resolve, or the certificate is wrong**: a new sub-domain can take from
     minutes to hours to reach every DNS server (check with `nslookup inventory.example.com`), and
     NPM can only get the Let's Encrypt certificate once the name points to your server. Devices
     may remember a failed lookup for a while, so the domain can start working later by itself.
4. NPM's own log for the proxy host is `/data/logs/proxy-host-<id>_error.log` inside the NPM
   container (`connect() failed (111: Connection refused)` = QuickIMS not running or wrong port).

`BIND_ADDRESS` does not decide whether NPM in host network mode reaches QuickIMS: `127.0.0.1` and
`0.0.0.0` both listen on the server's loopback.
