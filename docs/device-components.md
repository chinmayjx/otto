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

A device says which it offers in its info (`serves`: `sessions`, `exec`, `files`, `terminal`, `desktop`, `status`,
and `rtc` when it can stream its desktop over WebRTC, below), and the app shows exactly those. With `sessions`, its
info also has `starts`: the agents that can start a new chat there, `[{agent, label}]` (Claude Code where it's
installed, with tmux; Codex where it's paired with the ChatGPT app; Antigravity where `agy` is; each
`[providers.<name>]` unless it says `start = false`). The app's new chat posts `{agent, cwd, text}` to
`/devices/<name>/sessions/start` and gets `{agent, id, cwd, url?, how}` back, `url` opening the chat in that agent's
own app (`box/device/src/chats.ts`).

## Where the app reaches them

On the pipes the app dials on its link to the hub (`dial <req> box`), the same way as its clips and voice: the link
is what authenticates it, so none of this is on a web address anyone else can reach.

- The relay serves a machine's components on the box API, to the app only (a machine's own box pipes don't reach
  them): `GET /devices/<name>/files/<list|info|raw>?path=…` and `/devices/<name>/status`, passed to the device as they
  are and their answers streamed back (Range requests included, for video); and WebSockets on
  `/devices/<name>/terminal|desktop`, each riding a pipe of its own to the device, its bytes passed through untouched.
  An offline machine gets a 503 at once.
- In the app, the hub's own address is `http://otto-relay`, which only the app's pipes' client reaches. Its general
  HTTP client hands requests for it to that client, so the file list, pictures, downloads, video (ExoPlayer over
  OkHttp) and "open with" all ride the pipes. An HTML file is fetched by the app and framed as `srcdoc`, sandboxed.
- The terminal and desktop pages are the app's own (web/, in its assets). A page can't dial the app's pipes, so the
  app carries their WebSockets (`PageSockets.kt`): the page asks through a message listener only the app's own origin
  gets (`ottoPipe`, web/ui.js `deviceSocket`), the app opens the WebSocket on a pipe and passes the messages both ways
  (binary ones as array buffers). The page sees a WebSocket all the same; noVNC and xterm don't know the difference.
- The app knows a hub serves them this way from `GET /devices` (`pipes: true`).
- The desktop goes direct when it can (next section).
- The relay's old tailnet-only web address (`[relay] web_port`), for apps before 61, is gone.

## The hub's services: artifacts and panel

The artifact hub and the devbox panel run beside the hub, not on a user's machine. The app reaches them the same
way, through a machine that serves them:

- A device can pass services on its own machine through to the app: `[device.forward.<name>] url = "…"` (and
  `headers`, added to each request). It lists them in `serves`. The relay serves `/devices/<machine>/fwd/<name>/…`,
  any method, to the app only; the device sends it on to the url as it is, minus cookies and authorization, and
  rewrites a redirect back to its own path (`box/device/src/forward.ts`). The hub's host runs such a device
  (`otto setup --no-agents`, then chats, exec, files, terminal and status off) forwarding `artifacts` (the artifact
  hub's owner listener, which marks requests as the owner's) and `panel`.
- The app learns which machine serves which from `GET /devices` and gives each service a page origin of its own,
  `http://<service>.otto-relay` (`HubServices` in `ui/Api.kt`); its HTTP client maps that onto the relay's fwd path on
  the pipes and follows redirects itself. A machine that serves none of sessions, files, terminal, desktop or status
  isn't listed in the app's machine menu.
- A WebView can intercept a page's requests but not see their bodies, nor answer with a redirect. So the app frames
  a service's pages itself (`AppWeb.kt`): GETs through `shouldInterceptRequest`, and a small script in each page
  that sends its other requests (fetch, with a body) through a message listener only these origins get
  (`ottoHttp`), the answer coming back the same way.
- Machines reach a forwarded service too, for what its `machines` lists ("METHOD /path", `*` one segment): the
  relay tells the device who asks (`x-otto-from`: `phone`, a machine's name, or `hub`), and the device refuses a
  machine anything else. On the hub's host, artifacts lists the artifact CLI's calls (list, publish, share or unshare,
  delete), so `otto artifact` works from any machine with nothing but its link (cli/src/artifacts.ts).
- Pairing carries the door and the token only; `hub`, `artifacts` and `panel` URLs are needed only without a door.
  `public_artifacts` stays: it's what shared links point at.

## The desktop over WebRTC

The hub is far from most people (a desktop stream through it pays two trips to wherever it runs), so the desktop
tries a direct path between the phone and the machine first and goes through the hub only when there's none:

- The page makes a WebRTC offer with one data channel and sends it through the hub: `POST /devices/<name>/rtc`
  (`{sdp, what: "desktop"}`; in the app over its pipe, `PageSockets.kt`'s `post`). The device answers with its
  candidates already gathered, no trickle (`box/device/src/rtc.ts`, node-datachannel). STUN only (Cloudflare's and
  Google's), no TURN: no relay of Otto's own.
- If the channel opens within 5 s, noVNC runs over it (the device bridges it like the WebSocket; DTLS encrypts it end
  to end). If not, the page opens the WebSocket through the hub, as before.
- node-datachannel is an optional dependency: a device without it (no prebuilt binary for its platform) doesn't list
  `rtc` and its desktop goes through the hub.
- The page's info button (bottom row) shows the path (on this network, over the internet, through the hub), the round
  trip and frames per second. Through the hub it turns amber, says why and what to try, and can try again.

Why it can fail: both sides behind NATs that map each destination to a new port (symmetric, as on many mobile
networks), a firewall that drops UDP, or a VPN that carries all the machine's traffic. On a Mac, macOS's Local
Network privacy blocks the device from the machine's own network until "node" is allowed in System Settings,
Privacy & Security, Local Network: without it a phone on the same Wi-Fi gets no direct path.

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
  (`install/desktop/desktop-refit`), as systemd units (`otto-desktop-xvnc`, `-xfce`, `-refit`). It installs the packages
  that are missing with sudo, and writes `[device.desktop] vnc`. It runs beside whatever desktop the machine's own screen has.
- `macos-screen-sharing`: macOS's own VNC server (System Settings, General, Sharing, Screen Sharing); nothing to
  install. The device logs in as a Mac user with Apple's own authentication, as the Screen Sharing app does, straight
  into that user's session (`[device.desktop] user` and `password_file`, 0600); the app's side needs no login, and the
  password stays on the Mac. Screen Sharing listens on every network the Mac is on, not loopback only.
  With it, `otto-display` (`install/desktop/macos/otto-display.m`): a virtual display for the phone, which macOS draws
  with the lid closed too (started before the lid closes, the Mac stays awake on it, as with an external screen).
  `[device.desktop] display = "1080x2160"` makes the device pass on only one display (`box/device/src/vnc-crop.ts`):
  Screen Sharing streams every display as one framebuffer, so the device asks it for raw pixels of that display,
  cuts them and compresses them itself (ZRLE), and moves the pointer onto it. Which display follows the lid: open, the
  Mac's own screen (what someone at the Mac sees), shrunk on the Mac by a whole factor to about 1600 px on its long
  side (a 3024x1964 panel: halved, each pixel the average of its 2x2 block) with the pointer scaled back up; shut,
  Otto's display, as it is. The device asks macOS where the displays are (`osascript`: NSScreen and CoreGraphics; Otto's
  is the one with vendor id 0x4f54) when the session starts and whenever Screen Sharing's framebuffer changes, and
  believes the answer only if it fills that framebuffer; otherwise Otto's display is taken to be the rightmost one.
  The app's Mobile/Desktop button sets Otto's display's resolution: Screen Sharing can't resize, so the device writes
  the size to `~/.local/state/otto/display-size` and signals otto-display (SIGUSR1). While the Mac's own screen is
  shown the button is turned down (that screen can't be reshaped, and resizing the unseen one would move windows on the
  Mac for nothing). macOS also scrolls about a pixel per VNC wheel click, so the device sends 40 for each of the app's,
  and a pointer within 6 px of an edge goes to the edge (the Dock, a full-screen app's menu bar).

  The session with Screen Sharing is kept warm for 10 minutes after the app leaves the desktop
  (`OTTO_DESKTOP_WARM_MS`), so coming back skips the login and Screen Sharing's black first frames; with no one
  watching, nothing is asked of the Mac, so it sends nothing. One viewer to a session: a second one at the same time
  gets a session of its own.

  The Mac's lock screen unlocks from the desktop page's Unlock button on the phone (`box/device/src/unlock.ts`); no
  fingerprint is asked for, the phone's own lock being the proof it's in its owner's hand. The desktop page asks
  `GET /devices/<name>/desktop/lock` (the phone's only: the relay tells the device `x-otto-from: phone`); when the Mac
  is locked the answer carries a one-time nonce, which the app (`Unlock.kt`) signs with a Keystore key that never leaves the
  phone, and sends to `POST .../desktop/unlock`. The device keeps the first such
  key it's shown (`~/.config/otto/unlock-key`, beside the config: `dev-unlock-key` for `dev.toml`) and takes only that
  one, then types the password it already has at the lock screen, through the warm session (the screen woken and the
  field emptied first; a try that leaves the Mac locked is made once more). The password never leaves
  the Mac. A new phone or a reinstalled app makes a new key: delete the file on the Mac, then unlock once.

  ```toml
  [device.desktop]
  vnc = "127.0.0.1:5900"
  user = "<login>"
  password_file = "~/.config/otto/desktop-password"
  display = "1080x2160"
  ```
- `none`.

## A desktop's windows, for agents

`otto desktop` is to a machine's desktop what `otto phone` is to the phone: its windows as text, an element a line with a
ref, and acts on a ref. One set of commands, requests and output for every OS (`POST /desktop/control`,
`box/device/src/control.ts`), each OS a backend. It's for machines, through the relay's `/devices/<name>/desktop/control`
as `otto exec` goes (the app is refused); `[device.desktop] control = false` turns it off, and so does `exec = false`.
A machine's CLI asks its own otto-device, which answers without the hub. `control` is in what a device serves.

- **Refs** are never used twice, a restart included (`~/.local/state/otto/control-ref`): an old one is refused, not taken
  for something else.
- Each act is in `~/.local/state/otto/control.log`: when, who asked, on what; never what was typed.

### On a Mac

`box/device/src/control-mac.ts`, over a helper, `install/macos/otto-mac.swift`, that uses the Accessibility API.

- **Behind the user's windows.** Elements are pressed, set and typed into where they are: no window is raised, the
  pointer doesn't move. Typing in a web page is keys sent to that app alone (`CGEvent.postToPid`), since a value set on a
  rich text editor isn't noticed by its page; they go to the app's focused element, so that's checked first. They can
  carry no emoji, and no menu shortcuts while the app is behind (`ui --menu` lists the menus' items, and those can be
  clicked).
- **Permissions are Otto.app's**: Accessibility, and Screen & System Audio Recording for pictures (System Settings,
  Privacy & Security). macOS asks who is responsible for a process, which is the app that started it, so otto-device's
  child has them and the same helper run from a terminal doesn't. The helper stays outside Otto.app: the app is signed
  ad hoc, and anything changed in it would make it a new program to macOS, its permissions gone.
- **Electron apps and Chrome** build their tree only when asked (`AXManualAccessibility`, `AXEnhancedUserInterface`),
  which the helper does on first use. Chromium builds none for a window that's covered or hidden, so an app first asked
  then shows its frame and no page, and the dump says so. Once built, some apps keep it when they're covered (Slack,
  Obsidian) and some drop it (T3 Code 0.1.16). Chromium started with `--disable-features=MacWebContentsOcclusion
  --disable-backgrounding-occluded-windows` always has it.
- **For an app whose elements say nothing**: `otto desktop screenshot` (a window's even when it's covered, in the same
  points as the bounds), `otto desktop focus <window>`, then `click <x> <y>`, the wheel, and `type -` and `key` without
  `--app`. Those go through the desktop's session with Screen Sharing, so they're the user's own pointer and keyboard:
  refused while the Mac is locked, and with `--app`, unless that app is what's there.
  A locked Mac doesn't give what's in its windows either: `ui` says it's locked.
- The helper is built with box/device (`install/macos/otto-mac.sh`; needs swiftc) and ships built in the Mac's package.

### On Linux

`box/device/src/control-linux.ts`, over a helper, `install/desktop/desktop-control` (Python), on the VNC desktop
(`[device.desktop] vnc`: display `:N` for port 590N).

- **Reading** is AT-SPI, the accessibility bus. The desktop has a D-Bus session of its own, which otto-device isn't in;
  the bus's address is on the display's root window (`xprop -root AT_SPI_BUS`), and the helper connects to it there. An
  app started from another session onto this display is on the same bus if it's Chrome; a GTK 4 app takes its own
  session's, and can't be read, unless `AT_SPI_BUS_ADDRESS` is set to the display's (otto-device does, for apps it starts).
- **Apps that say nothing until asked**: Electron (VS Code) and Qt do when started with `QT_ACCESSIBILITY=1`, Chrome
  with that and `--force-renderer-accessibility` (with the variable alone it names its window and nothing in it; with the
  flag alone it isn't there at all), Firefox with `GNOME_ACCESSIBILITY=1`, and GTK apps
  always do. `linux-virtual.sh` sets both variables for the desktop's session, and otto-device for apps it starts, a
  Chromium browser with the flag too. Chrome started from the desktop's own menu hasn't got the flag, and one that's
  already running keeps what it was started with. An app started
  without them can't be turned on later: the dump says so, and it has to be started again. A desktop set up before this
  gets them by running `linux-virtual.sh` again and restarting `otto-desktop-xfce`, which closes what's open there. VS
  Code, seeing it, turns on its screen reader mode (`"editor.accessibilitySupport": "off"` undoes that).
- **What a dump leaves out**: containers with no name, text that repeats its control's name, hidden things and what's out
  of view (`--all` has everything). Of a long list, only the rows in view. A password shows as •••. A terminal's text is
  its last 80 lines, under it.
- **Acting** is the element's own action where it has one that means a click, which needs neither the pointer nor the
  window in front. Otherwise (a row, a right or double click, typing, keys, the wheel) it's the display's one mouse and
  keyboard, with xdotool, its window brought to the front first: someone using the desktop on the phone at that moment
  sees it, and can get in its way. An element out of view is scrolled into it.
- **Typing** is keys, so a newline is Enter. A character the keyboard hasn't got (é, ✓) is given a key first, and keeps
  it. What the field then reads comes back in the answer.
- **Can't be read**: Thunar's icon view and the XFCE desktop's icons (no accessibility in them; Thunar's list view has
  it), and places in GTK 4 apps are a few pixels off, as GTK reports them. `screenshot` and `click <x> <y>` work on
  anything, a window's picture even when it's covered.
- It needs `python3-gi gir1.2-atspi-2.0 at-spi2-core xdotool wmctrl x11-utils x11-xserver-utils imagemagick`, which
  `linux-virtual.sh` installs. Its test (`box/device/src/test/desktop-control.test.ts`) runs on a display of its own.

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

## The phone's key

The app makes a P-256 key pair in the Android Keystore (`PhoneKey.kt`; in StrongBox where the phone has one), whose
private half never leaves it. Its tunnel's first line carries the public half: `hello <package> <token> 3 <key>`. The
hub keeps a key it doesn't know if the pairing token is right (`[phone] keys_file`, box/relay/src/phone-keys.ts), then
sends a fresh `challenge <nonce>`; the app signs `otto-phone <package> <nonce>` and is let in on `ok`. With
`[phone] require_key = true` an app with the token alone is turned away: once every phone in use has enrolled, the
token only lets a new phone in, and can be changed. A hub from before keys doesn't challenge; the app goes on after a
few seconds, its token having let it in.
