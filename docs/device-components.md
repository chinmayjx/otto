# Device components: files, terminal, desktop, status

A device (a machine on the Otto hub, `docs/devices.md`) offers the same components wherever it runs: its **files**,
a **terminal**, its **desktop** and its **status**, besides its chats and `otto exec`. Each component is one interface,
the same for every device, with implementations per platform where the platform matters. The app shows them per
device: the section menu's sheet lists, for each machine, the components it has.

## The one persistent service

`otto-device` is the only thing a device has to keep running: a systemd unit on Linux, a launchd agent on macOS.
Files, terminal and status run inside it. The desktop is the only component that needs services of its own (a
display to show), and only where the OS doesn't have one already.

## Interfaces

Each one is reached through the hub, under `/devices/<name>/`, by the relay passing the request to the device over
its link (a pipe it dials; nothing listens on a device).

| Component | Interface | Implementation |
|---|---|---|
| files | HTTP: `files/list?path=`, `files/info?path=`, `files/raw?path=[&download=1]` (Range requests) | one, in Node, the same everywhere (`box/device/src/files.ts`): the user's home, read-only |
| terminal | a WebSocket: a terminal attached to a tmux session | one, in Node (a pty running tmux); needs tmux, which setup installs |
| desktop | a WebSocket carrying VNC (what noVNC speaks), bridged by the device to its VNC server | where the VNC server comes from is the platform's: a desktop provider (below) |
| status | HTTP: `status`, one JSON shape (uptime, load, CPU, memory, disks, temperatures, battery) | a collector per OS: `/proc` and `/sys` on Linux, `sysctl`, `vm_stat`, `pmset` on macOS |

A device says which it offers in its info (`serves`: `sessions`, `exec`, `files`, `terminal`, `desktop`, `status`), and
the app shows exactly those.

## Where the app reaches them

The app's tunnel carries its own calls, but some things need a plain address on the tailnet: downloads (Android's
download manager), video (the media player), "open with" (another app), and the web views of the terminal and the
desktop with their WebSockets. So the hub has one tailnet-only HTTPS address for the device components:

- The relay serves the `/devices/<name>/…` component routes, and nothing else, on `[relay] web_port` (loopback;
  9335, the dev relay 9435), and `tailscale serve` gives it HTTPS on the tailnet. Its URL is `[relay] web_url`.
- The app learns it from the relay (`GET /devices` says `web`), so pairing doesn't change.
- Like the hub's other web services today, it trusts the tailnet: only the user's machines and phone are on it.

## Platforms

A platform module per OS knows how to install the persistent service (systemd, launchd), how to install packages
(apt, dnf, brew), and how to collect status. A desktop provider per kind sets up the VNC server and writes where it is
into the device's config:

```toml
[device.desktop]
vnc = "127.0.0.1:5901"
```

- `linux-virtual`: a desktop of its own, independent of the machine's screen: TigerVNC's virtual display, an XFCE
  session with its own D-Bus session, and the window-fit helper, as systemd units. Opt-in at setup (it installs
  packages with sudo). It runs beside whatever desktop the machine's own screen has.
- `macos-screen-sharing`: macOS's own VNC server (System Settings, Sharing, Screen Sharing); nothing to install.
- `none`.

## Order

1. The interfaces, and files.
2. Status, with the Linux and macOS collectors.
3. Terminal.
4. Desktop, `linux-virtual` first.
5. The devbox on all of it: devbox-hub's files, terminal and desktop, and their fixed ports, retired.
