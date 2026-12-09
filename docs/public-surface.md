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
| Previews of dev servers | not built | opening a server running on a machine from the phone or a laptop |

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

### 5. Previews

A dev server on a machine (port 5173, say), opened from the phone or a laptop. The machine dials out with it on its
link (a component like `desktop`, per port, opened on request), so nothing new listens.

To decide:
- **The address.** A wildcard under its own name (`<port>-<machine>.preview.<domain>`), so a preview's cookies and
  scripts can't touch the artifact hub's or each other's. One hostname with paths breaks most dev servers.
- **Who gets in.** In a browser: the owner's login, as for artifacts. In the app: the pipes, no login. Sharing a
  preview with someone else: a time-limited link, or not at all.
- **What a machine may expose.** Only ports the user opened (`otto preview 5173`), or any port it listens on.

### 6. Then: the phone's key

The phone's token is a bearer secret: whoever copies it is the phone. A key in the Android Keystore, which can't
be copied off the phone, signs the relay's challenge as machines' keys do. Not about Tailscale, but the door is
the only way in after steps 1 to 3, so it matters more.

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

## Order

1, 2 and 3 together (the app off the tailnet). Then the decisions for 4 and 5, then 6. Shares on their own hostname
can go with 1 or later.
