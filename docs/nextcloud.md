# Nextcloud integration

Two independent parts: **sign-in with Nextcloud** (SSO) and **showing QuickIMS inside
Nextcloud** (the External sites app). Both are configured in QuickIMS → Administration → System
(or the First Setup wizard).

Facts below were checked on 2026-11-27 against the projects' source code and documentation (links
at the end). Nextcloud apps change - re-check if something behaves differently.

**Short version:** put QuickIMS on a sub-domain of the Nextcloud domain (`inventory.example.com`
next to `cloud.example.com`). Then QuickIMS inside Nextcloud behaves like QuickIMS in its own tab:
automatic sign-in, one session, no cookie problems. On another domain it works too, with the
differences described under [QuickIMS and Nextcloud on different sites](#quickims-and-nextcloud-on-different-sites).

## Sign-in (SSO)

### Recommended: "OpenID Connect Provider" app

1. In Nextcloud install **OpenID Connect Provider** (app id `oidc`).
2. Administration settings → Security → **OpenID Connect clients** → add:
   - Name: `QuickIMS`
   - Redirect URI: `https://inventory.example.com/auth/callback` (shown in QuickIMS; must match
     exactly - it is made from the QuickIMS address, so set that to the `https://` name first)
   - Type: *confidential*, signing algorithm: *RS256*
3. Copy client ID and secret into QuickIMS. Discovery URL:
   `https://cloud.example.com/index.php/.well-known/openid-configuration`
4. Scopes: `openid profile email groups` (the default). The `groups` scope makes Nextcloud return
   group IDs (from the UserInfo endpoint, which QuickIMS reads). Map them to roles:
   *Admin groups*, *Editor groups*, *everyone else* (viewer / editor / no access).

Notes
- **Without `groups` in Scopes, roles from groups do nothing:** Nextcloud then sends no groups, and
  everyone - Nextcloud admins included - gets the role under *Everyone else*. The wizard and
  Administration → System warn about this, and **Save and test** says whether `groups` is
  requested. QuickIMS leaves `groups` out by itself only while Scopes is still the default and the
  provider's discovery document does not list it. Installations whose wizard had saved
  `openid profile email` (the old default) are switched to the new default once.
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

### Sign in automatically, Sign out and the local account

- **Sign in automatically** (the wizard's default): opening QuickIMS signs in with the Nextcloud
  session, without a sign-in page. When local accounts are allowed, the page first shows *Signing
  in automatically…* for a moment, with a **Sign in with a local account** button.
- **Sign out** stays signed out: the sign-in page then shows *You have been signed out*, the
  single sign-on button and the local account form, and does not sign in again by itself.
  Nextcloud keeps its own session - on a shared device, sign out of Nextcloud as well.
- The local account form is always at **`/login?manual=1`**. Inside Nextcloud, where no address
  can be typed, the sign-in page on another site shows the form under the single sign-on button;
  on the same site the *Sign in with a local account* button leads to it. To turn automatic sign-in off,
  untick *Sign in automatically* in Administration → System, or set `SSO_AUTO_LOGIN=false` (see
  [deployment.md](deployment.md#locked-out), *Locked out?*).
- **Start the sign-in at the QuickIMS address.** Started at another address (`http://<server-ip>:8000`,
  another name), QuickIMS first moves to the QuickIMS address, because Nextcloud sends the browser
  back there.

## Showing QuickIMS inside Nextcloud ("External sites")

1. Install the Nextcloud app **External sites**.
2. Administration settings → External sites → add `https://inventory.example.com/?embedded=1`,
   choose an icon, groups and where it appears.
3. In QuickIMS → Administration → System, set the **Nextcloud address**. QuickIMS then sends
   `Content-Security-Policy: frame-ancestors 'self' https://cloud.example.com`, which allows
   exactly your Nextcloud to embed it.

What signing in looks like inside Nextcloud depends on whether QuickIMS and Nextcloud are on the
same **site** (the same registrable domain, see [Cookies and domains](#cookies-and-domains)).

### QuickIMS on a sub-domain of the Nextcloud domain (same site)

Sign-in inside the frame works like in QuickIMS's own tab: with *Sign in automatically*, opening
QuickIMS inside Nextcloud signs in without a sign-in page (the Nextcloud consent page, if any,
appears inside the frame). QuickIMS inside Nextcloud and QuickIMS in its own tab share one
session.

### QuickIMS and Nextcloud on different sites

Browsers send Nextcloud's session cookie (`SameSite=Lax`) only with top-level navigations. A
sign-in that went to Nextcloud *inside* the frame would therefore show Nextcloud's login page in
the frame although the user is signed in to Nextcloud. QuickIMS avoids that:

- **Sign-in takes one click.** The sign-in page in the frame shows **Sign in with Nextcloud** -
  *Opens a small sign-in window* - instead of signing in automatically (browsers open a window
  only on a click). The window goes through Nextcloud at top level, where the Nextcloud session is
  known, so no Nextcloud login page appears; it hands the sign-in over to the frame and closes
  itself. The window itself is not signed in to QuickIMS.
- **Pop-ups blocked?** The frame says so: allow pop-ups for the QuickIMS address, then sign in
  again - or open QuickIMS in its own tab.
- **The window cannot reach the frame?** Then it says *"Signed in, but this window cannot pass the
  sign-in to QuickIMS in Nextcloud"* and offers **Use QuickIMS in this window** (an ordinary sign-in
  of that window), and the frame says *"The sign-in window cannot pass the sign-in to this page"*.
  It happens when the Nextcloud page was closed or reloaded meanwhile, when the window was opened
  some other way (a copied link), or when a `Cross-Origin-Opener-Policy` header cuts the window off
  from the frame. Nextcloud (its code and `.htaccess`) and the OpenID Connect Provider app send no
  such header (checked in their sources, see below), but a security-headers snippet in a reverse
  proxy in front of Nextcloud may add one: with `same-origin` the browser cuts the window off as it
  opens, with `same-origin-allow-popups` as soon as it reaches a Nextcloud page. Sign-in inside the
  frame needs Nextcloud's pages without that header (or with `unsafe-none`); until then use QuickIMS
  in its own tab. A window cut off on its way looks closed to the frame, just like a window you
  closed: the frame says *"The sign-in window was closed before the sign-in finished"* until that
  window has signed in, and only then names the header.
- The hand-off is safe to expose: the window passes a one-time code (60 seconds, single use) only
  to a QuickIMS page in the same browser, never in an address, and the code works only together with
  a secret that stays in the frame that opened the window (the window's address carries just its
  SHA-256). A link to the window's address sent to someone else gives the sender nothing, and a copy
  of the code is useless without the frame's secret. For the same reason a window that was cut off
  cannot sign the frame in by another route.
- **Two separate sessions.** QuickIMS inside Nextcloud and QuickIMS in its own tab have separate
  sessions (the browser keeps the frame's cookies apart, keyed by the Nextcloud site). Signing in
  or out in one does not change the other; *Open in new tab* asks for a sign-in in the new tab
  too (automatic there with *Sign in automatically*).
- The **local account** form is shown under the single sign-on button in the frame.

### Camera and serial scanners do not work inside the frame

- The External sites app renders `<iframe … allowfullscreen>` with **no `allow` attribute**, and
  Nextcloud sends a `Feature-Policy` header with `camera 'none'`. Browsers therefore refuse the
  camera inside the frame (Web Serial likewise needs `allow="serial"`).
- QuickIMS detects this and offers **Open in new tab**. That tab is a normal QuickIMS tab (it
  drops `?embedded=1` from the address). On phones, open QuickIMS directly (add it to the home
  screen) or enable **Redirect** for the site in External sites so the menu entry opens QuickIMS
  outside the frame - QuickIMS then behaves as in its own tab, `?embedded=1` or not.
- Keyboard-mode scanners (Honeywell in HID mode) work inside the frame - the QuickIMS frame must
  have focus (the green dot in the top bar).
- Copy buttons work inside the frame (the clipboard API is not allowed there; QuickIMS falls back
  to the older copy command). A label PDF opens in a new tab.
- Vibration feedback is not available in cross-origin frames on Android Chrome and not at all in
  Safari on iPhone; QuickIMS uses sounds instead.

### Cookies and domains

A **site** is the scheme plus the registrable domain: `https://inventory.example.com` and
`https://cloud.example.com` are the same site (`https://example.com`).

- **Best:** a sub-domain of the same registrable domain as Nextcloud
  (`inventory.example.com` next to `cloud.example.com`). Cookies inside the frame are then
  same-site cookies: they work in Chrome, Firefox and Safari, whatever their third-party cookie
  setting, and all the differences above disappear.
- Careful with domains on the Public Suffix List: two names under `duckdns.org` are *different*
  sites; under `<tailnet>.ts.net` they are the same site. The wizard and Administration → System
  say when QuickIMS and Nextcloud are different sites.
- On a different site, QuickIMS's cookies inside the frame are third-party cookies. With the
  defaults (HTTPS, both settings below on *Auto*) QuickIMS sets them
  `SameSite=None; Secure; Partitioned`. Partitioned cookies (CHIPS) work in Chrome, Firefox and
  Safari 26.2+, in Chrome also with "Block third-party cookies" on.

The settings (Administration → System → Addresses & embedding in Nextcloud):

| Setting | Values | What happens inside Nextcloud on another site |
| --- | --- | --- |
| Cookie SameSite | *Auto* (default): `None` over HTTPS, `Lax` over plain http | works (needs HTTPS) |
| | *Lax* | the browser never sends the cookie inside the frame: every sign-in there ends with *"Signed in, but the browser does not keep QuickIMS's cookies inside Nextcloud"* |
| | *None* | like *Auto* over HTTPS; over plain http browsers reject it, QuickIMS falls back to `Lax` |
| Partitioned cookie (CHIPS) | *Auto* (default): on whenever SameSite is `None` | works in browsers with partitioned cookies |
| | *Off* | a plain third-party cookie: browsers that block third-party cookies (Chrome with "Block third-party cookies", Safari) drop it - the same message as above |
| | *On* | as *Auto* |

When the browser drops the session cookie inside the frame anyway (a browser without partitioned
cookies, or one of the settings above), the sign-in page says so and offers **Open QuickIMS in its
own tab**, which always works. A browser that denies QuickIMS all cookies and site data inside the
frame (a per-site exception, Firefox's "All third-party cookies", all cookies blocked) still shows
the sign-in page and the same advice. If the single sign-on callback finds no sign-in cookie, the
message names the QuickIMS address to start from and this settings path.

## Possible later additions

- External sites can pass `{jwt}` (an ES256-signed token with the Nextcloud user id, display name
  and e-mail) in the URL. QuickIMS could accept it for instant sign-in inside the frame, but the
  token carries no groups and the public key has to be copied with `occ`; OIDC covers this better.
- Notifications (low stock, overdue hand-overs) to Nextcloud.

## Sources

- External sites: https://github.com/nextcloud/external (`templates/frame.php`,
  `lib/Controller/SiteController.php`, `lib/SitesManager.php`, `lib/JWTManager.php`)
- Nextcloud feature policy: https://github.com/nextcloud/server (`lib/public/AppFramework/Http/FeaturePolicy.php`)
- Nextcloud session cookies (`SameSite=Lax`): https://github.com/nextcloud/server
  (`lib/private/Session/Internal.php`, `lib/private/User/Session.php`); default response headers,
  no `Cross-Origin-Opener-Policy`: `lib/public/AppFramework/Http/Response.php`, `.htaccess`
- OpenID Connect Provider app: https://github.com/H2CK/oidc (README, `lib/Util/DiscoveryGenerator.php`;
  no `Cross-Origin-Opener-Policy` in its controllers, checked 2026-11-22)
- Permissions policy / camera in iframes: https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getUserMedia
- Partitioned cookies: https://privacysandbox.google.com/cookies/chips, https://webkit.org/blog/17640/
- Public Suffix List: https://publicsuffix.org/list/public_suffix_list.dat
