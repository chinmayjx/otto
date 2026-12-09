# Architecture

Otto has three kinds of thing: one **hub**, your **machines**, and your **phone**. The machines and the phone each open one connection out to the hub. Everything else travels inside those connections.

![A laptop, a cloud box and a Mac, each running the otto CLI and its agents, connect to the Otto Hub in the centre. The hub holds artifacts, the relay, the list of sessions and schedules, and is always on. The hub connects to the phone, where the Otto app provides the second screen, a browser for agents and device control.](diagram:arch)

## The parts

| Part | Where it runs | What it does |
|---|---|---|
| **The relay** | the hub | Holds one connection from each machine and one from the phone. Keeps the machines' public keys. Answers the hub's API: the machines and their chats, the phone's browser and device API, clips, schedules. |
| **The door** | the hub | The tunnel carried over WebSockets, so the hub can sit behind an ordinary HTTPS edge such as a Cloudflare Tunnel. The same tunnel also runs as plain TCP on a private network. |
| **`otto-device`** | each machine | The one service a machine keeps running: a systemd unit on Linux, a launchd agent on macOS. It holds the machine's link to the hub, and serves the machine's chats, files, terminal, status, desktop and `otto exec` over it. |
| **The `otto` CLI** | each machine | What agents, people and scripts run. It reaches the hub through the machine's own link. |
| **Adapters** | each machine | Per-agent setup for Claude Code and Codex: where the instructions go, how a session is named, what is allowed without asking. |
| **The Otto app** | the phone | Holds the phone's link. Shows the second screen over any app, runs the browser that agents drive, and serves the device API (screen, taps, typing, installs, logs). |
| **The artifact hub** | the hub | Keeps every version of what agents publish, and renders previews. |
| **Bots and schedules** | a machine you choose | A long-running agent on Telegram, the voice assistant, and prompts that run at a set time. The relay reaches them over that machine's link. |

## The tunnel

![A machine and the hub. The machine keeps one control link open to the hub, and opens separate pipes for files over HTTP, the terminal over a WebSocket and the desktop over VNC. The machine dials out; the hub never dials.](diagram:tunnel)

- **Every connection is outbound.** A machine or the phone dials the hub; the hub never dials back. Nothing listens on a machine or on the phone.
- **One control link, many pipes.** Each peer keeps one control link open. When the hub needs to reach something on a peer, it asks over the control link, and the peer opens a fresh pipe back to the hub. The pipe is a raw byte stream.
- **Standard protocols ride inside.** Chrome DevTools for the phone's browser, plain HTTP for the device API and files, WebSockets for the terminal, VNC for desktops. The tunnel doesn't parse any of them.
- **Two carriers, one tunnel.** Over the internet each connection is one WebSocket (`/link` for a control link, `/pipe` for a pipe) with TLS from the HTTPS edge. On a private network the same connections are plain TCP. Moving from one to the other changed nothing inside the pipes.
- **Every link is authenticated before it carries anything.** A machine signs a fresh challenge with its key; the phone presents its token. See the [security model](../security/).

## What happens when…

### …an agent on your laptop takes a screenshot of your phone

![On the laptop, the agent runs the otto CLI, which talks to otto-device. The laptop's link carries the request to the relay on the hub, which checks the key and passes bytes on. A pipe carries it to the Otto app on the phone. Both connections were dialled towards the hub; the phone listens on nothing.](diagram:flow)

1. The agent runs `otto phone screenshot`.
2. The CLI talks to `otto-device` on a local port, which answers only the user Otto runs as.
3. `otto-device` passes the request to the hub over the laptop's link.
4. The relay asks the phone, over the phone's link, to open a pipe.
5. The request goes down that pipe to the app's device API as plain HTTP.
6. The image comes back the same way, and the CLI prints the path of the saved file.

The agent never learns where the phone is, and the phone never accepts a connection.

### …an agent opens a page in your phone's browser

1. The agent runs `otto browser open <url> --name "Flight check"`.
2. The relay drives the browser in the Otto app with the Chrome DevTools protocol, through a pipe to the phone.
3. Each agent session gets its own named tab group, so you can tell at a glance which tabs are whose.
4. The agent works from `otto browser snapshot`, a text tree of the page with a reference for each element, and acts with `otto browser click` and `otto browser type`.
5. You can watch, and take over the same tab for a login or a payment.

### …you open a machine's terminal from the phone

1. You pick the machine's row and the Terminal column in the app's machine grid.
2. The app asks the hub for `/devices/<name>/terminal`.
3. The relay has that machine open a pipe, and the WebSocket rides it untouched.
4. On the machine, `otto-device` attaches the pipe to a tmux session, so the terminal survives a dropped connection.

Files, status and the desktop work the same way, each with its own protocol in the pipe.

### …you call Otto and ask for something

1. The app opens a voice call to the assistant, a long-running agent.
2. The assistant lists your machines and their chats with `otto devices` and `otto sessions list --device all`.
3. It sends the task into the right chat with `otto sessions send --device <name>`, or starts a new one with `otto sessions start`.
4. The chat's answer comes back to the assistant, which speaks it.

### …a schedule fires at 02:00

1. The hub is awake, so it holds the schedule.
2. If the schedule names a machine that is asleep, the hub wakes it if it can.
3. The prompt runs there as a fresh chat, or as a message into an existing one.
4. The run reports back with `otto send`, for example on Telegram.

## A machine's components

Every machine offers the same components, one interface each, with a per-platform implementation only where the platform matters. A machine says which it offers, each can be turned off, and the app shows exactly those.

| Component | Interface | How it's built |
|---|---|---|
| **chats** | list, send, start | Reads the agents' own sessions through their adapters. |
| **exec** | `otto exec --device <name> -- '<command>'` | Runs a command there; its output comes back, and its exit code becomes `otto`'s. Logged on the machine, time-limited, output capped. |
| **files** | HTTP: list, info, raw (with Range requests) | One implementation in Node, the same everywhere. The user's home folder, read-only. |
| **terminal** | a WebSocket | tmux on a pty, so nothing native has to be built. |
| **desktop** | a WebSocket carrying VNC | Linux: a virtual display with its own session, independent of the machine's screen. macOS: the system's own Screen Sharing, which works with the lid shut. |
| **status** | HTTP, one JSON shape | Uptime, load, CPU, memory, disks, temperatures, battery: `/proc` and `/sys` on Linux; `vm_stat`, `sysctl` and `pmset` on macOS. |

## The repository

| Directory | What |
|---|---|
| `box/relay` | the hub: the tunnel and its door, the machines and their keys, the phone's browser and device API |
| `box/device` | `otto-device`: a machine's link, and its chats, files, terminal, desktop, status and `otto exec` |
| `box/bots` | bots (Telegram), schedules and the voice assistant |
| `cli` | the `otto` command, and shared code (keys, the local-port check) |
| `mcp` | the eyes MCP server (screenshots, inline) |
| `android` | the Otto app: second screen, browser, device API, machine grid, voice |
| `web` | the web pages the app shows (terminal, desktop), and the UI for desktop browsers |
| `adapters` | per-agent setup: Claude Code, Codex |
| `install` | service units, desktop providers (Linux and macOS), an example config |

The relay, the device service and the CLI are TypeScript on Node 22. The app is Kotlin with Jetpack Compose.
