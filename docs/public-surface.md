# Otto's public surface (draft, for discussion)

Status: a plan under discussion, not built. It lists everything of Otto's that can be reached from the internet,
who may reach it and how each request is checked, and what still needs Tailscale. The aim: Otto working with no
Tailscale anywhere, on the phone, on the machines and on the hub, with a clear line between what is public and what
is private.

## Principles

These hold today and every step below keeps them:

- **One way in per kind of client.** Phones and machines come in through the door (the relay's WebSocket). People
  in a browser come in through their own hostnames behind a login. Nothing else listens on the internet.
- **Clients dial out.** Machines and the phone open their connection to the hub; nothing on the internet connects
  in to them. A machine's files, terminal, desktop and status ride pipes on that connection.
- **The hub host's sandboxes don't reach back.** Traffic goes from the host into a sandbox (the relay, the artifact
  hub, other apps), never from a sandbox to the host or to another sandbox. A bug in the relay must not become a way
  to the host's own services.
- **Every public hostname has its own check.** Either the service checks each request itself (the door: device
  keys and the phone's token) or a login sits in front of it (Cloudflare Access). A path that skips the login is
  public by design, and is listed here.

## Today

### Public hostnames

| Hostname | Serves | Who | Checked by |
|---|---|---|---|
| `door.<domain>` | the relay's tunnel over WebSockets | the phone, machines | the relay: a machine's Ed25519 key (challenge), the phone's token |
| `artifacts.<domain>` | the artifact hub: owner pages and API | the owner, in a browser | Cloudflare Access (the owner's login) |
| `artifacts.<domain>/p/*` | share links: a public artifact, read-only | anyone with the link | none: public while the artifact is shared; ids are random |
| `artifacts.<domain>/mcp`, OAuth | the artifact hub's MCP server | Claude (a connector) | OAuth, the hub's own |

Other apps can live on the same host (each in its own sandbox, with its own hostname and Access policy); they are
not Otto and not covered here.

### Still on the tailnet

| What | Used by | For |
|---|---|---|
| The artifact hub's owner listener | the Otto app; the `artifact` CLI on machines | the Artifacts section (list, viewer, thumbnails, share on/off, delete); publishing from a machine. Requests on it are trusted as the owner with no login (a header the tailnet listener adds) |
| The devbox panel | the Otto app | a stopped devbox's Status: start and stop, metrics |
| The relay's old web address (`[relay] web_port`) | apps older than 61 | machines' files, terminal, desktop before they moved to pipes. Nothing current uses it |
| The IDE hub (devbox-hub) | the Claude Code app (a separate app) | its chats tray and Connect button (the sessions API) |
| Pairing | `otto pair`, the app | the pairing link still requires the tailnet hub and artifact addresses, though the tunnel uses the door |
| Exposed ports (previews) | built on dev, not live (`otto expose`, step 5) | opening a server running on a machine from the phone or a laptop |

## The plan

Steps 1 to 3 take the Otto app off the tailnet. 4 and 5 need decisions first.

### 1. The artifacts and the panel on the app's pipes

A small Otto device on the hub host itself, serving two components only, `artifacts` and `panel`, with no `exec`
and no sessions. Like any machine it dials the relay, so traffic still goes host → sandbox, and the relay gets no
route to the panel (which can start and stop machines). It passes requests on to the artifact hub's owner listener
and to the panel, unchanged.

In the app: the Artifacts section and the devbox's Status call `/devices/<hub>/artifacts/…` and
`/devices/<hub>/panel/…` through the pipe client, as the file list does now. HTML artifacts in the viewer load the
way machines' files do: the WebView's requests for the hub's address go through the pipes.

The browser side doesn't change: `artifacts.<domain>` with the owner's login, share links public.

To decide:
- The owner listener trusts a header the tailnet listener adds. Once the app comes through the hub's device, what
  marks a request as the owner's: the device's own listener (loopback only, on the host), or a token the device
  adds?
- The `artifact` CLI on machines publishes over the tailnet. Move it onto the hub too (`otto artifact publish`
  through the relay, as `otto clip` works), so a machine needs nothing but its link.

### 2. Pairing without the tailnet

The pairing link carries the door, the phone's token and nothing else. The app drops the hub, artifact and panel
addresses it keeps now; everything it reaches goes through the door. Older pairings keep working until re-paired.

### 3. Remove the old web address

All apps in use are on 61 or later. The relay stops serving `web_port`, and `GET /devices` stops naming it.

### 4. The Claude Code app's tray

The Claude Code app (a separate app) lists and reconnects chats through the IDE hub's sessions API, over the
tailnet. Options:
- The Otto app does that job: it already lists every machine's chats (`/devices/<name>/sessions`). The Claude Code
  app keeps only claude.ai.
- The sessions API moves onto the pipes as a component, and the Claude Code app gets a way into the door (its own
  token, or through the Otto app).

### 5. Exposed ports (previews and more): `otto expose`

Built (on dev, not yet live). Any port on a machine, at an address of its own: a dev server's preview, the Kindle
panel, OpenCode's web UI. Nothing is deployed on the hub; it only passes the traffic to the machine, over the
machine's own link (it dials out, so nothing new listens on the machine).

- **Names.** `otto expose 8787 --name ink`, run on the machine, asks the hub for `ink`; the hub keeps name →
  machine and port (box/relay/src/expose.ts, `exposed.json` beside the devices' registry). The first machine to ask
  gets a name; another is refused, told which machine holds it; the same machine asking again moves it to the new
  port. Without `--name`: `<machine>-<port>` (`devbox-5173`). The hub's own hostnames (artifacts, door, …) and
  `[expose] reserved` are refused. `otto unexpose <name>`, `otto expose --list`.
- **One level under the domain:** `<name>.<domain>`, since the free edge certificate covers `*.<domain>` only. Each
  name is its own origin: one app can't read another's cookies, and apps work as at the root (paths, WebSockets).
- **Only what the machine opened.** The hub asks the machine for a `port:<n>` pipe; otto-device connects it to
  localhost:<n> only if this machine exposed that port (its own list beside its config, `exposed.json`; written by
  `otto expose` there, never by the hub). The hub can reach nothing else on the machine.
- **The way in.** `*.<domain>` → the edge → the gateway's Access check (X-Otto-User) → the relay's `[expose] port` →
  the machine's link. HTTP streamed both ways (event streams, uploads) and WebSockets. On the way the relay sets
  Host to `localhost:<port>` (dev servers refuse other hosts; X-Forwarded-Host keeps the real one), drops Access's
  own token and cookie (a credential for the hub, not the app), and passes X-Otto-User. Without X-Otto-User it
  serves nothing (`require_user`, on unless a dev hub turns it off). An app that wants to know who is signed in
  reads X-Otto-User, trusting it only from otto-device's connections (the Kindle panel: `KINDLE_AUTH=otto`).
- **Sharing** with someone else: not built (Access lets only the owner in).

To go live (each one a change outside the code):
1. The relay's config: `[expose] domain = "<domain>"`, `port = 9406`, `host = "0.0.0.0"`; the relay updated. A hub that moves to a
   new domain lists the old one in `[expose] aliases = ["<old domain>"]`, so names answer under both.
2. The edge: a Caddy site for the gateway's port (8108): `import access-check exposed`, then
   `reverse_proxy <relay>:9406` with `flush_interval -1`; access-check's apps.json gets `exposed` (the Access
   application's AUD, the owner's email).
3. Cloudflare: the tunnel's ingress `*.<domain>` → the gateway's port (after the named hostnames, before the 404);
   a wildcard DNS record `*` (CNAME to the tunnel); an Access application for `*.<domain>` (Google, owner only).
   Named hostnames keep their own records and Access applications. A hostname that has its own DNS record (an old
   `ink`) must have it removed to be served this way.
4. Each machine: otto-device updated; then `otto expose`.

### 6. Then: the phone's key

The phone's token is a bearer secret: whoever copies it is the phone. A key in the Android Keystore, which can't
be copied off the phone, signs the relay's challenge as machines' keys do. Not about Tailscale, but the door is
the only way in after steps 1 to 3, so it matters more.

## The gateway: sign in with Otto

Decided: one gate in front of everything a browser reaches, owner only, no user management yet.

**For now: Cloudflare Access does the sign-in** (with Google, the owner's account only). The login happens at the
edge, so a request that hasn't signed in never reaches the host, and there is no sign-in code of Otto's to get
wrong. The gateway dials out to the edge (no inbound port on the host). No hostname is left outside Access:

- **Pages for a browser** (artifacts, previews, deployed projects): Access's Google sign-in.
- **The door** (the app's and the machines' tunnel, a WebSocket): Access's service tokens, a client ID and secret
  each client sends as headers, no login page. One per machine and one for the phone; they expire (a year at most)
  and are renewed. Past Access, the relay checks the device key as now: a leaked token alone gets no one in. The
  Otto app's own screens ride this tunnel, so the app never meets a login page.

- The gateway still verifies Access's signed token (JWT) on every request, rather than trusting that a request came
  through the tunnel, so a wrong bypass rule can't let anything through. It passes the owner's email on as
  `X-Otto-User`.
- The weak spot: native apps built with Otto calling their own API. Access is made for browsers; until Otto has its
  own sign-in, such an app uses an Access service token (a copyable secret) or calls through the Otto app's link.

**Later: Otto's own sign-in**, when it needs accounts (sharing apps with people, a managed Otto) or native apps need
a proper sign-in. Only the gateway changes; what's behind it keeps reading `X-Otto-User`. What follows is that
design.

- **One public face.** One gateway container is the only thing with a public address: a reverse proxy (Caddy), the
  sign-in service and the tunnel to the edge. Everything behind it (the relay, the artifact hub, previews, deployed
  projects) takes traffic only from the gateway, which tells each one who is calling (`X-Otto-User`). Nothing
  behind it carries auth code of its own.
- **Sign in once, the same for everyone.** Google sign-in, scopes `openid email profile` only (no Google review
  needed); the session's length is the gateway's, not Google's. A browser keeps a session cookie, one per app's
  hostname, set by a redirect from the sign-in page and stripped by the gateway before the request goes on (never
  a cookie on the parent domain, which every app would receive).
- **Devices stay signed in with a key.** The Otto app signs in the same way on first open (a browser tab, OAuth
  with PKCE), then registers a key it keeps in the Android Keystore; from then on it signs the relay's challenge
  with that key. This replaces the pairing link and the phone's token. A machine joins the same way: `otto setup`
  shows a code, the owner signs in anywhere and approves it (as `gh auth login` does), and the machine keeps its
  Ed25519 key.
- **Apps built with Otto sign in with Otto.** An Android app does the same browser sign-in and gets a token for
  that app only; with the Otto app installed, the Otto app can hand it one. The gateway checks the token on every
  call.
- **What stays public is declared.** Webhooks, share links, a landing page: each app lists its public paths, as the
  artifact hub's `/p/*` is now, and this doc lists them. Everything else needs a signed-in caller.
- **WebSockets go through it; WebRTC doesn't.** A WebSocket starts as an HTTP request, so the gateway passes it on
  like any other. The desktop's WebRTC stream goes straight between the phone and the machine: only its setup (the
  `/rtc` offer) passes through the gateway, authenticated, and it carries the keys of the stream's end-to-end
  encryption, so no one else can join. A TURN relay, if added, needs a UDP port of its own (or a hosted TURN):
  an HTTP edge tunnel doesn't carry UDP.
- **The edge is a hosting choice.** Self-hosting documents a Cloudflare Tunnel in front of the gateway; Otto doesn't
  depend on it. A managed Otto would give you the public address itself.

To set it up: a Google Cloud OAuth client (web) with the gateway's callback as its redirect URI; its ID and secret
as the gateway's secrets; the owner's email as the only account allowed.

Later, when an app is shared with family or friends: accounts, and an allow-list per app (people added by email).

## Projects on the hub: `otto deploy`

The user's own projects are a separate concern from Otto's services, but Otto can host them at personal scale, the
way the artifact hub hosts artifacts: an assistant that builds an Android app will build its backend too.

- **Two tiers.** Installable artifacts (front end only, with the artifact hub's SQLite) cover small tools. A
  deployment is for what needs server code: a backend, webhooks, scheduled jobs, calls to outside APIs with secret
  keys (an artifact can't keep a secret).
- **The package: a Dockerfile and an `otto.toml`.** The port; what it needs (`database = "sqlite"` or
  `"postgres"`, files, cache); its secrets' names; scheduled jobs; its public paths. Strict is fine: an agent writes
  it. It is also the way out: a container and environment variables, as other hosts take them.
- **Small first, the same shape at scale.** The database comes as `DATABASE_URL`: an SQLite file in the project's
  folder by default, Postgres when it asks (one shared server, a database and a login per project). Files a folder,
  later S3-compatible storage; cache in memory or a file, later Redis. With an ORM the switch is a connection
  string; raw SQL differs in places (types, dates, JSON).
- **Each project in its own sandbox** (gVisor, memory and CPU limits), on a network only the gateway reaches. A
  badly written project can hurt itself, not the others or the hub.
- **Built on the machine, run on the hub.** `otto deploy` builds the image where the code is (the hub is small) and
  sends it over the machine's link; the hub runs it with a restart policy, keeps the last few images for rollback.
  `otto deployments`, `otto deploy logs <app>`.
- **Secrets** with `otto deploy secrets set <app> KEY=…`: kept on the hub, given to the container at start as
  environment variables (or files under /run/secrets), never in the image, not readable back. Otto sets
  `DATABASE_URL` itself.
- **Previews** are the same route to a machine instead of a container: the gateway, then the relay, then the
  machine's link (it dials out), not a forwarder on the hub host.

## Order of work

1. The gateway behind Cloudflare Access (Google, owner only), verifying its token and passing `X-Otto-User`; the
   artifact hub behind it. The door behind Access too, with service tokens (the app and `otto-device` send them).
2. The phone's key in the Android Keystore (replaces the phone's token); Otto's own sign-in later, with accounts.
3. The app off the tailnet (steps 1 to 3 above).
4. Previews through the gateway.
5. `otto deploy`.
6. Sharing apps with other people: accounts and allow-lists.

## Public and private: what to settle

- **Shares on their own hostname?** Today share links (`/p/*`), MCP and OAuth skip the login on the owner's
  hostname. A separate `share.<domain>` (public, read-only) would leave `artifacts.<domain>` behind the login
  with no exceptions, so a bug in an owner route can't be reached without it. Where does MCP go?
- **The panel is never public.** It is reached only through the app's pipes, and from no hostname.
- **One login for browsers.** Artifacts and previews (and any later browser page of Otto's) behind the same
  login. Cloudflare Access (one person, by email) is enough for one owner; a hosted Otto with many people needs
  its own: passkeys, or the phone approving a browser's sign-in.
- **The door's limits.** It does no rate limiting of its own beyond the edge's. Joins (codes, approvals) are
  where guessing would happen.
- **What the hub can read.** Traffic is encrypted to the hub, not past it. The desktop over WebRTC is end to end
  already; files and the terminal could be too, later.
- **Machines' own exposure.** With Tailscale gone, a machine listens on nothing for Otto. What it still listens on
  for itself (SSH, Screen Sharing on a Mac, which listens on every network the Mac is on) is the user's to close.

## Implementation

Built phase by phase on the dev setup; each phase ships to production on its own.

1. **The app off the tailnet.** The relay passes plain HTTP to a machine's other components (`artifacts`, `panel`)
   as it does for files and status. A device on the hub host serves only those two (no exec, no sessions), passing
   requests to the artifact hub's owner listener and the panel. The app's Artifacts section and the devbox's Status
   use them through its pipes (the tailnet addresses as a fallback while a hub doesn't offer them). Pairing carries
   the door and the token only. The relay drops `web_port`.
2. **`otto exec` between machines, allowed per machine.** The relay tells the target who is asking (the phone, or
   which machine); any of the owner's machines may (the per-machine `exec_from` list was dropped: the assistant
   needs every machine, and can start a chat on any of them anyway). Asking on the phone comes later.
3. **Service tokens at the door.** `otto-device` and the app send Access's service-token headers when they have
   them. Then: tokens to every client, then Access on the door, then every machine checked.
4. **The gateway verifies Access.** A checker behind the edge's Caddy (forward_auth) verifies Access's JWT and
   passes `X-Otto-User`; artifacts first.
5. **The phone's key in the Keystore.** The app makes the key, enrolls it once with its token, and the relay then
   requires the key; the token goes.
6. **`otto artifact` through the hub,** so machines need nothing but their link to publish.

Then, designed first: previews, `otto deploy`, Otto's own sign-in.

### Where it stands (10 Dec 2026)

In production, with Tailscale still on (stable 66): phases 1, 2, 3, 4, 5 and 6. The door is behind Cloudflare Access
(the app "Otto door": Service Auth, one token per machine and one for the phone); garden and investing are behind the
gateway check (investing's MCP connector paths excepted; its tailnet listener, which its Android app uses, unchanged);
the artifact hub checks Access itself. The relay requires the phone's key (`require_key`), and the pairing token was
changed (it only lets a new phone enroll). Left: the Claude Code app, and the garden and investing Android apps, stay
on Tailscale for now (their apps load from tailnet listeners the gateway doesn't check); previews later.

What each phase needed, as built:

| Phase | Built | Tested | For production |
|---|---|---|---|
| 1. App off the tailnet | relay `fwd`, device forwards, the app's `*.otto-relay` origins and fetch shim, pairing without URLs | emulator: artifacts list, viewer, PDF and image, share on and off, devbox Status, the machine menu | the hub-host device on the deploy box (`otto-hubhost.service`, joined once with an invite); then the relay without `web_port` and the tailnet's :8465 serve gone |
| 2. `exec_from` (since dropped) | device check, refusal names the setting | unit tests; the dev hub | `exec_from = ["devbox"]` on lenovo and the Mac **before** their otto-device updates, or agents lose `otto exec` there. The Mac ran commands on the devbox twice: add `clpt2401` to the devbox's if wanted |
| 3. Service tokens | devices, `otto setup`, the app (pairing `access_id`/`access_secret`) | headers checked against a local server | tokens made in Cloudflare (devbox, lenovo, clpt2401, phone; a year) and kept in `~/.secrets/cloudflare/door-access/`. Then: each machine's `~/.config/otto/door-access`, the phone re-paired with `[phone] door_access_file`, all updated; only then an Access application on `door.<domain>` (Service Auth, these tokens) |
| 4. Gateway check | `access-check` (Node, no dependencies) in its own gVisor container; the edge snippet | unit tests; Access's real keys and a real login | artifacts checks Access itself already; garden and investing trust it. Install, then `import access-check <app>` on each public listener (investing's MCP paths and its tailnet listener stay outside) |
| 5. The phone's key | Keystore P-256 key, challenge, enrollment, `require_key` | relay tests; emulator enrolled and signed in, also under `require_key` | the relay and app updated; once the phone has enrolled, `require_key = true`, then a new token |
| 6. `otto artifact` | through the machine serving artifacts (`machines` allow list); `otto clip` images fetched to the machine | publish, next version, share, unshare, list, rm on the dev hub; a refused path | with phase 1's hub-host device; until then it falls back to the old tailnet CLI |
