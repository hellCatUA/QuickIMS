# Nextcloud integration

Two independent parts: **sign-in with Nextcloud** (SSO) and **showing QuickIMS inside
Nextcloud** (the External sites app). Both are configured in QuickIMS → Administration → System
(or the First Setup wizard).

Facts below were checked on 2026-11-27 against the projects' source code and documentation (links
at the end). Nextcloud apps change - re-check if something behaves differently.

## Sign-in (SSO)

### Recommended: "OpenID Connect Provider" app

1. In Nextcloud install **OpenID Connect Provider** (app id `oidc`).
2. Administration settings → Security → **OpenID Connect clients** → add:
   - Name: `QuickIMS`
   - Redirect URI: `https://inventory.example.com/auth/callback` (shown in QuickIMS; must match
     exactly)
   - Type: *confidential*, signing algorithm: *RS256*
3. Copy client ID and secret into QuickIMS. Discovery URL:
   `https://cloud.example.com/index.php/.well-known/openid-configuration`
4. Scopes: `openid profile email groups`. The `groups` scope makes Nextcloud return group IDs
   (from the UserInfo endpoint, which QuickIMS reads). Map them to roles:
   *Admin groups*, *Editor groups*, *everyone else* (viewer / editor / no access).

Notes
- The app shows a consent screen on a user's first sign-in to QuickIMS (and after new scopes or
  90 days). Its README documents an admin setting to grant automatically.
- PKCE (S256) is used. The app's `sub` is the Nextcloud user id, so the same person signs in as the
  same QuickIMS user whichever Nextcloud method is used.
- The QuickIMS server must reach Nextcloud's public URL (see `extra_hosts` in
  [deployment.md](deployment.md#tailscale)).

### Alternative: Nextcloud's built-in OAuth 2.0

Administration settings → Security → OAuth 2.0 clients → add `QuickIMS` with the same redirect
URI. No extra app is needed, but Nextcloud shows a **"Grant access"** page at every sign-in and
issues no ID token (QuickIMS reads the user and groups from `/ocs/v2.php/cloud/user`). With
QuickIMS sessions lasting 30 days this is usually acceptable.

### Any other OpenID Connect provider

Authentik, Keycloak, Zitadel… choose *OpenID Connect*, set issuer, client ID/secret and the groups
claim name.

## Showing QuickIMS inside Nextcloud ("External sites")

1. Install the Nextcloud app **External sites**.
2. Administration settings → External sites → add `https://inventory.example.com/?embedded=1`,
   choose an icon, groups and where it appears.
3. In QuickIMS → Administration → System, set the **Nextcloud address**. QuickIMS then sends
   `Content-Security-Policy: frame-ancestors 'self' https://cloud.example.com`, which allows
   exactly your Nextcloud to embed it.

With *Sign in automatically* enabled, opening QuickIMS inside Nextcloud signs the user in without a
login page (the Nextcloud login/consent pages load inside the frame because their parent is
Nextcloud itself).

### Camera and serial scanners do not work inside the frame

- The External sites app renders `<iframe … allowfullscreen>` with **no `allow` attribute**, and
  Nextcloud sends a `Feature-Policy` header with `camera 'none'`. Browsers therefore refuse the
  camera inside the frame (Web Serial likewise needs `allow="serial"`).
- QuickIMS detects this and offers **Open in new tab**. On phones, open QuickIMS directly (add it
  to the home screen) or enable **Redirect** for the site in External sites so the menu entry opens
  QuickIMS outside the frame.
- Keyboard-mode scanners (Honeywell in HID mode) work inside the frame - the QuickIMS frame must
  have focus (the green dot in the top bar).
- Vibration feedback is not available in cross-origin frames on Android Chrome and not at all in
  Safari on iPhone; QuickIMS uses sounds instead.

### Cookies and domains

Signed-in state inside the frame needs QuickIMS's cookie in a third-party context.

- **Best:** a sub-domain of the same registrable domain as Nextcloud
  (`inventory.example.com` next to `cloud.example.com`). These are the same "site", so cookies
  work in Chrome, Firefox and Safari.
- Careful with domains on the Public Suffix List: two names under `duckdns.org` are *different*
  sites; under `<tailnet>.ts.net` they are the same site.
- On a truly different domain, QuickIMS (cookie mode *Auto*, HTTPS) sets
  `SameSite=None; Secure; Partitioned`. Partitioned cookies (CHIPS) work in Chrome, Firefox and
  Safari 26.2+; users who block third-party cookies may still have to open QuickIMS in its own tab.

## Possible later additions

- External sites can pass `{jwt}` (an ES256-signed token with the Nextcloud user id, display name
  and e-mail) in the URL. QuickIMS could accept it for instant sign-in inside the frame, but the
  token carries no groups and the public key has to be copied with `occ`; OIDC covers this better.
- Notifications (low stock, overdue hand-overs) to Nextcloud.

## Sources

- External sites: https://github.com/nextcloud/external (`templates/frame.php`,
  `lib/Controller/SiteController.php`, `lib/SitesManager.php`, `lib/JWTManager.php`)
- Nextcloud feature policy: https://github.com/nextcloud/server (`lib/public/AppFramework/Http/FeaturePolicy.php`)
- OpenID Connect Provider app: https://github.com/H2CK/oidc (README, `lib/Util/DiscoveryGenerator.php`)
- Permissions policy / camera in iframes: https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getUserMedia
- Partitioned cookies: https://privacysandbox.google.com/cookies/chips, https://webkit.org/blog/17640/
- Public Suffix List: https://publicsuffix.org/list/public_suffix_list.dat
