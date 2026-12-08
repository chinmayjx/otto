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
| terminal | a WebSocket at `terminal`: a terminal attached to a tmux session (`[device] terminal_session`, "phone") | one, in Node (`box/device/src/terminal.ts`): tmux on a pty from Python's `pty` module, so nothing native is built; needs tmux and python3 |
| desktop | a WebSocket at `desktop` carrying VNC (what noVNC speaks), bridged by the device to its VNC server (`box/device/src/desktop.ts`) | where the VNC server comes from is the platform's: a desktop provider (below) |
| status | HTTP: `status`, one JSON shape (uptime, load, CPU and its last 30 minutes, memory, disks, memory by program, temperatures, battery) | `box/device/src/status.ts`: CPU from `os.cpus()` everywhere; `/proc` and `/sys` on Linux, `vm_stat`, `sysctl`, `pmset` on macOS |

A device says which it offers in its info (`serves`: `sessions`, `exec`, `files`, `terminal`, `desktop`, `status`), and
the app shows exactly those.

## Where the app reaches them

The app's tunnel carries its own calls, but some things need a plain address on the tailnet: downloads (Android's
download manager), video (the media player), "open with" (another app), and the web views of the terminal and the
desktop with their WebSockets. So the hub has one tailnet-only HTTPS address for the device components:

- The relay serves the `/devices/<name>/…` component routes, and nothing else, on `[relay] web_port` (loopback;
  9335, the dev relay 9435), and `tailscale serve` gives it HTTPS on the tailnet. Its URL is `[relay] web_url`.
  HTTP requests go to the device as they are, their answers streamed back; each WebSocket (terminal, desktop) rides a
  pipe of its own to the device, its bytes passed through untouched. An offline machine gets a 503 at once.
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

- `linux-virtual` (`install/desktop/linux-virtual.sh [--display N]`): a desktop of its own, independent of the
  machine's screen: TigerVNC's virtual display, an XFCE session with its own D-Bus session, and the window-fit helper
  (`install/desktop/desktop-refit`), as systemd units (`otto-desktop-xvnc`, `-xfce`, `-refit`). It installs packages
  with sudo, and writes `[device.desktop] vnc`. It runs beside whatever desktop the machine's own screen has.
- `macos-screen-sharing`: macOS's own VNC server (System Settings, General, Sharing, Screen Sharing); nothing to
  install. The device logs in as a Mac user with Apple's own authentication, as the Screen Sharing app does, straight
  into that user's session (`[device.desktop] user` and `password_file`, 0600); the app's side needs no login, and the
  password stays on the Mac. Screen Sharing listens on every network the Mac is on, not loopback only.
  With it, `otto-display` (`install/desktop/macos/otto-display.m`): a virtual display for the phone, which macOS draws
  with the lid closed too (started before the lid closes, the Mac stays awake on it, as with an external screen).
  `[device.desktop] display = "1080x2160"` makes the device pass on only that display (`box/device/src/vnc-crop.ts`):
  Screen Sharing streams every display as one framebuffer, so the device asks it for raw pixels of that display,
  cuts them and compresses them itself (ZRLE), and moves the pointer onto it. The app's Mobile/Desktop button sets the
  display's resolution: Screen Sharing can't resize, so the device writes the size to
  `~/.local/state/otto/display-size` and signals otto-display (SIGUSR1). macOS also scrolls about a pixel per VNC wheel
  click, so the device sends 40 for each of the app's, and a pointer within 6 px of an edge goes to the edge (the Dock,
  a full-screen app's menu bar).

  ```toml
  [device.desktop]
  vnc = "127.0.0.1:5900"
  user = "<login>"
  password_file = "~/.config/otto/desktop-password"
  display = "1080x2160"
  ```
- `none`.

## In the app

The section menu's sheet shows, for each machine, the components it serves. Files, Terminal, Desktop and Status each
remember the machine last picked for them. The devbox's Status also has its control panel's start and stop (the
panel's, since it answers while the devbox is off); every other machine's comes from its own `status`.

## Order

1. The interfaces, and files. Done.
2. Status, with the Linux and macOS collectors. Done.
3. Terminal. Done.
4. Desktop, `linux-virtual` first. Done; `macos-screen-sharing` with `otto-display`, as above (starting otto-display at login is still by hand).
5. The devbox on all of it: the app reaches its files, terminal and desktop through otto-device. Its desktop is still
   devbox-hub's units (the same as `linux-virtual`'s), and devbox-hub's own terminal and websockify keep serving its
   browser pages (:8446/desktop, /terminal) until those move too.
