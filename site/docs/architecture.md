# Architecture

The phone and each machine open a control connection to a hub you run. They open additional connections on demand. For example, a file transfer gets its own stream so it can run alongside a terminal session.

*Diagram: A laptop, a cloud box and a Mac, each running the otto CLI and its agents, connect to the Otto Hub in the centre. The always-on hub runs the relay, keeps keys and routes traffic. Bots, schedules and artifacts require additional services. The hub connects to the phone, where the Otto app provides the second screen, a browser for agents and device control.*

## The parts

| Part | Where it runs | What it does |
|---|---|---|
| **The relay** | the hub | Holds one connection from each machine and one from the phone. Keeps the machines' and the phone's public keys. Answers the hub's API: the machines and their chats, the phone's browser and device API, clips, schedules, and the names of exposed ports. |
| **The door** | the hub | The tunnel carried over WebSockets, so the hub can sit behind an ordinary HTTPS edge such as a Cloudflare Tunnel, optionally with Cloudflare Access in front. The same tunnel also runs as plain TCP on a private network. It also answers the app's `/go/` links. |
| **`otto-device`** | each machine | The installed service runs `otto daemon` under systemd on Linux or launchd on macOS. It holds the machine's link to the hub, and serves the machine's chats, files, terminal, status, desktop, `otto exec` and exposed ports over it. |
| **The `otto` CLI** | each machine | What agents, people and scripts run. It reaches the hub through the machine's own link. |
| **Adapters** | each machine | Per-agent setup for Claude Code and Codex: where the instructions go, how a session is named, what is allowed without asking. |
| **Chat providers** | each machine | A command another agent ships, named in the machine's config, that lists, opens, starts and messages that agent's chats, answering in JSON. OpenCode is one example. |
| **The Otto app** | the phone | Holds the phone's link. Shows chats from supported machines, shows the second screen over any app, runs the browser that agents drive, opens Otto links, and serves the device API (screen, taps, typing, installs, logs). |
| **The artifact hub** | the hub | A separate service, outside this checkout, stores versions and renders previews. Machines publish to it and fetch from it through their own link. |
| **Bots and schedules** | a machine you choose | A long-running agent on Telegram, the voice assistant, and prompts that run at a set time. The relay reaches them over that machine's link. |

## Sessions and memory

The phone asks the relay for a machine’s sessions. The device queries the installed agents and any configured providers. For a new chat it advertises which agents can start one. The app can also request the project folders for that agent.

A [memory search](https://getotto.sh/docs/cli/#agent-memory) uses the same machine connection. The agent-specific readers inspect local files. Each machine maintains its own change log and the last position each local agent read from each log.

## The tunnel

*Diagram: A machine and the hub. The machine keeps one control link open to the hub, and opens separate pipes for files over HTTP, the terminal over a WebSocket and the desktop over VNC. The machine dials out; the hub never dials.*

- **Every connection is outbound.** A machine or the phone dials the hub; the hub never dials back. The phone and machines need no public listening ports.
- **One control link, many pipes.** Each peer keeps one control link open. When the hub needs to reach something on a peer, it asks over the control link, and the peer opens a fresh pipe back to the hub. The pipe is a raw byte stream.
- **Standard protocols ride inside.** Chrome DevTools for the phone's browser, plain HTTP for the device API and files, WebSockets for the terminal, VNC for desktops. The tunnel doesn't parse any of them.
- **Two carriers, one tunnel.** Over the internet each connection is one WebSocket (`/link` for a control link, `/pipe` for a pipe) with TLS from the HTTPS edge. On a private network the same connections are plain TCP. Moving from one to the other changed nothing inside the pipes.
- **Every link is authenticated before it carries anything.** A machine signs a fresh challenge with its key, and current Android clients sign with a key in the Android Keystore. Enable `require_key` to refuse older token-only connections. See the [security model](https://getotto.sh/docs/security/).
- **The desktop goes direct when it can.** The app and the machine set up a WebRTC connection through the hub, then stream the desktop straight between them, encrypted end to end. When no direct path exists (both behind strict NATs, or UDP blocked), the desktop goes through the hub's pipe as before.

## What happens when…

### …an agent on your laptop takes a screenshot of your phone

*Diagram: On the laptop, the agent runs the otto CLI, which talks to otto-device. The laptop's link carries the request to the relay on the hub, which checks the key and passes bytes on. A pipe carries it to the Otto app on the phone. Both connections were dialled towards the hub; the phone listens on nothing.*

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

1. You pick Terminal for that machine in the app's menu, or tap an Otto link to one of its windows.
2. The app asks the hub for `/devices/<name>/terminal`.
3. The relay has that machine open a pipe, and the WebSocket rides it untouched.
4. On the machine, `otto-device` attaches the pipe to a tmux session, so the terminal survives a dropped connection.

Files, status and the desktop work the same way, each with its own protocol in the pipe.

### …you call Otto and ask for something

1. The app opens a voice call to the assistant, a long-running agent.
2. The assistant lists your machines and their chats with `otto devices` and `otto sessions list --device all`.
3. It sends the task into the right chat with `otto sessions send --device <name>`, or starts a new one with `otto sessions start`.
4. A chat that is asleep is woken first, then the message goes in.
5. The chat's answer comes back to the assistant, which speaks it.

### …an agent hands you a link

1. The agent runs `otto link file ~/reports/q3.pdf`, and gets back a link such as `https://door.example.com/go/files?machine=laptop&path=%2Fhome%2Fme%2Freports%2Fq3.pdf`.
2. It writes the link into its chat.
3. You tap it on the phone. The Otto app claims links to its own hub's door, and opens the file in its viewer, with its folder behind it.

Links to a folder, a terminal window, a desktop, a chat or a tab of the phone's browser work the same way. For a command that needs you (a `sudo` password, say), the agent runs `otto terminal fill "<command>"`. That types the command at a prompt in a terminal window without pressing Enter, and prints the window's link. You open it, check the command, and press Enter yourself. A link only takes you somewhere; it never runs anything.

### …you open an app running on one of your machines

1. On the machine, `otto expose 3000 --name preview` asks the hub for the name `preview`.
2. The hub keeps which machine and port that name stands for. The first machine to ask gets a name.
3. You open `https://preview.example.com` in any browser. The login in front of your hub checks you first.
4. The relay asks the machine, over its link, for a pipe to port 3000, and passes HTTP and WebSockets through it.
5. `otto-device` connects the pipe only if that machine exposed that port itself. Other ports remain unavailable through this route.

### …a schedule fires at 02:00

1. The bots service checks the schedule in its configured timezone.
2. If the target machine is asleep, waking it requires a separate wake service.
3. The prompt runs there as a fresh chat, or as a message into an existing one.
4. The run reports back with `otto send`, for example on Telegram.

## A machine's components

Every machine offers the same components, one interface each, with a per-platform implementation only where the platform matters. A machine says which it offers, each can be turned off, and the app shows exactly those.

| Component | Interface | How it's built |
|---|---|---|
| **chats** | list, open, send, start | Reads the agents' own sessions: Claude Code, Codex and Antigravity built in, any other agent through a chat provider. |
| **exec** | `otto exec --device <name> -- '<command>'` | Runs a command there; its output comes back, and its exit code becomes `otto`'s. Any machine on the hub may ask. Logged on the machine, time-limited, output capped. |
| **files** | HTTP: list, info, raw (with Range requests) | One implementation in Node, the same everywhere. The user's home folder, read-only. |
| **terminal** | a WebSocket | tmux on a pty, so nothing native has to be built. |
| **desktop** | VNC, over a direct WebRTC channel or a WebSocket through the hub | Linux: a virtual display with its own session, independent of the machine's screen. macOS: the system's own Screen Sharing, which works with the lid shut, and whose lock screen unlocks with your fingerprint on the phone. |
| **status** | HTTP, one JSON shape | Uptime, load, CPU, memory, disks, temperatures, battery: `/proc` and `/sys` on Linux; `vm_stat`, `sysctl` and `pmset` on macOS. |
| **exposed ports** | `otto expose <port> [--name N]` | A port the machine chose, at `https://<name>.<your domain>`, through the hub. Only ports listed on the machine itself are reachable. |

## The repository

| Directory | What |
|---|---|
| `box/relay` | the hub: the tunnel and its door, the machines and their keys, the phone's browser and device API |
| `box/device` | `otto-device`: a machine's link, and its chats, files, terminal, desktop, status, `otto exec` and exposed ports |
| `box/bots` | bots (Telegram), schedules and the voice assistant |
| `cli` | the `otto` command, chat providers, and shared code (keys, the local-port check) |
| `mcp` | the eyes MCP server (screenshots, inline) |
| `android` | the Otto app: Chats, second screen, browser, device API, files, voice |
| `web` | the web pages the app shows (terminal, desktop), and the UI for desktop browsers |
| `adapters` | session and memory adapters for Claude Code, Codex and Antigravity |
| `install` | package installer, service units, desktop providers and example configuration |

The relay, the device service and the CLI are TypeScript on Node 22. The app is Kotlin with Jetpack Compose.
