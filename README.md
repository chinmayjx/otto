# Otto

**All your agents. All your machines. One phone.** · [chinmayjain.me/otto](https://chinmayjain.me/otto/)

Coding agents are now good enough to hand real work to, but they still assume you're at a desk. At a desk an agent
has your browser, your screen, your files and a second monitor for what it makes. On a phone it has a text box, and
the work stops at the edge of the chat.

Otto gives an agent what it needs to be useful while you're on your phone, and gives you what you need to steer it
from there. It has no agent of its own:
- You keep the agents you already pay for (Claude Code, Codex, anything that can run a command), in the apps you
  already use.
- They keep running on machines you own: a laptop, a Mac, a cloud box.
- Otto connects those machines and your phone through a small hub you run, and gives the agents one command,
  `otto`, to reach you.

What that gives you:
- **A second screen.** What an agent makes (a report, a deck, a page, a PDF) opens over your chat with one tap, the
  way it would on a second monitor at a desk. An artifact hub keeps every version.
- **Your machines, in your pocket.** Each machine's chats, files, terminal, desktop and status are on the phone, in
  one grid. A Mac can offer a virtual display sized for the phone, so you don't squint at a desktop made for a
  monitor.
- **A browser the agent drives.** It runs on your phone, signed in as you. You watch, and take over for a login or a
  payment.
- **The phone itself.** An agent can see the screen, tap and type. It can install the app it just built, tap
  through it to test it, and read its logs.
- **A voice.** You call Otto and talk a task through. It sends the task to the right chat on the right machine, and
  the answer comes back by voice.
- **Bots and schedules.**
  - A long-running agent you text on Telegram.
  - Prompts that run at a set time on a machine you choose, then report back.

> **Status: early, and used every day.**
> - It runs the author's own phone, laptops and cloud boxes.
> - Some setup is still done by hand.
> - Some parts still live in separate repositories and are moving in (see [Layout](#layout)).
> - The app is Android only: letting agents use the phone relies on Android's accessibility service.

## Contents

- [Design decisions](#design-decisions)
- [How it fits together](#how-it-fits-together)
- [Security model](#security-model)
- [Setting it up](#setting-it-up)
- [Layout](#layout)

## Design decisions

Each choice below was made against an easier alternative. The reasoning matters more than the choice, so it's
written down here.

**Not another agent.** Most phone-AI products want to be the agent, with their own model, their own subscription and
their own idea of what you meant. Otto bets the other way:
- The agents that matter are the coding agents people already use and pay for.
- They get better faster than any wrapper around them could.

So Otto never holds a provider's credentials, never calls a provider's API, and never sits between you and the agent.
You talk to Claude in Claude's own app. Otto is where you steer all your agents from, and it gives them the hands and
eyes they lack on a phone.

**One command as the interface.** Agents, people and scripts all use the same CLI: `otto browser open`,
`otto phone screenshot`, `otto exec --device mac`. Any agent with a shell can run a command, and the command's help
text is its documentation. A tool protocol, by contrast, only works with the agents that speak it. Otto has one small
MCP server, for the one thing a CLI does badly: handing a screenshot back to the model inline.

**An agent-neutral core, with adapters at the edge.** Nothing in the core reads `~/.claude` or an agent's session
variables. Everything specific to Claude Code or Codex lives in `adapters/`: where the instructions go, how a session
is named, what's allowed without asking. If a provider changes, only its adapter changes.

**Machines dial out; nothing listens.** Every machine, and the phone, opens a connection to the hub; the hub never
dials them. So these all work the same way, with nothing exposed on any of them:
- a laptop on hotel Wi-Fi;
- a cloud box with no public port;
- a phone on mobile data.

The cost is one hub that's always on.

**A small hub that's always on; the machines may sleep.** Artifacts, schedules, the list of machines and the
voice assistant's dispatch belong on something that never sleeps. The real work (builds, agents, code) belongs on the
machines. So the hub stays small and cheap.

**Standard protocols through dumb pipes.** Setting up the tunnel between the phone, the machines and the hub takes a
few lines of text; after that it carries raw byte pipes. Inside them travel protocols that already exist:
- Chrome DevTools for the phone's browser;
- plain HTTP for the device API;
- VNC for desktops.

When the tunnel moved from a private network to the internet, it became WebSockets, one WebSocket per connection,
and not one line of the protocols inside had to change.

**Native where the phone matters, the web where it doesn't.** The second screen, the artifact viewer, the file
browser and the machine grid are native Android, because they must open instantly, over any app. The terminal and the
desktop are web views, because good web versions of them already exist.

**Links work without the app.** Anything an agent writes into a chat is an https URL that opens in any browser. The
app only opens it better.

## How it fits together

```
  Phone                     Hub (small, always on)            Your machines (may sleep)
 ┌─────────────────┐       ┌──────────────────────┐          ┌───────────────────────────┐
 │ Otto app        │ dials │ relay (the tunnel)   │  dial    │ otto-device               │
 │  second screen  │──────▶│ machines, their keys │◀─────────│  chats, files, terminal   │
 │  browser, voice │  out  │ schedules, assistant │  out     │  desktop, status, exec    │
 │  device control │       │ artifact hub         │          │ otto CLI ◀── your agents  │
 └─────────────────┘       └──────────────────────┘          └───────────────────────────┘
        ▲                            ▲
        │                            └─ the door: wss:// behind any HTTPS edge (or plain TCP on a private network)
        └─ your agent's own app (Claude, ChatGPT for Codex, a terminal): its links open in the second screen
```

- **The relay** (`box/relay`) runs on the hub. It holds one connection from each machine and one from the phone. It
  answers the hub's API: the machines and their chats, the phone's browser and device API, clips, schedules.
- **`otto-device`** (`box/device`) is the one service a machine keeps running: a systemd unit on Linux, a launchd
  agent on macOS. It holds the machine's link to the hub, and serves the machine's chats, files, terminal, status,
  desktop and `otto exec` over it. The `otto` CLI on that machine reaches the hub through the same link.
- **The Otto app** (`android/`) holds the phone's link. It does three things:
  - shows the second screen over any app;
  - runs the browser that agents drive;
  - serves the device API (screen, taps, typing, installs, logs), which agents reach through the hub.
- **The door** is the tunnel carried over WebSockets (`/link`, `/pipe`). With it, the hub can sit behind an ordinary
  HTTPS edge such as a Cloudflare Tunnel, and nobody needs a VPN. The same tunnel also runs as plain TCP on a private
  network such as a tailnet.
- **Bots and schedules** (`box/bots`) run on whichever machine you choose. The relay reaches them over that machine's
  link.

## Security model

Otto lets software on your machines tap your phone's screen, use your logged-in browser and run commands on your
other machines. That is as dangerous as it sounds, so security is the core of the design.

### What it protects against

- **Someone on the internet who reaches the hub.** Without a machine's private key or the phone's token, they can't
  link or use anything. All they can do is ask to join, which puts a prompt on your phone that you deny.
- **Another user on the same machine, or a compromised web app running there.** Otto's local ports refuse every
  user but Otto's own.
- **A machine you didn't add.** Being on the same network doesn't get a machine onto your hub. You approve every new
  machine, on your phone or on the hub.
- **The app turned against your machines.** From the phone you can open a machine's files, terminal or desktop,
  where you see what's happening. The app can't run commands on a machine, remove machines or let new ones in.

What it doesn't try to stop: someone who already controls your hub or your phone. Those are the keys; whoever holds
them holds everything.

### Machines: keys, not passwords

- **Each machine makes its own Ed25519 key** at `otto setup`.
  - The private half never leaves the machine; it sits in a file only the machine's user can read.
  - The hub keeps only the public half.
- **Every link starts with a challenge.**
  - The hub sends a fresh random nonce, and the machine signs it.
  - The hub checks the signature against the key it kept.
  - No secret crosses the wire, so a recorded session is useless to anyone who replays it.
- **Joining needs you.**
  - A new machine sends its public key and asks to join.
  - Your phone shows "_laptop_ wants to join your hub", with six digits derived from that key.
  - The machine prints the same six digits, so you can tell it's the machine in front of you and not someone else
    who asked at the same moment.
  - You approve or deny on the phone, or with `otto devices approve` on the hub.
  - An unanswered ask lapses after 10 minutes, and at most five can wait at once, so nobody can flood your phone.
- **A machine you set up without your phone at hand** can join with an invite code.
  - `otto devices invite` on the hub gives a one-use code that expires in 30 minutes.
  - `otto setup --code` joins with it at once.
  - The hub keeps only the code's hash.
- **Taking over a name needs approval too.**
  - A machine can ask to join under a name that's already taken.
  - The phone's prompt then says it replaces an existing machine.
  - Once you approve, the old key stops working and its link is dropped at once.
- **Removing a machine** (`otto devices rm`, on the hub only) forgets its key and drops its link.
- **Machines from before keys moved to keys on their own, safely.**
  - Such a machine sent its old token one last time, along with its new key.
  - The hub kept the key and forgot the token.
  - The machine deleted its token only after the hub confirmed it had kept the key. Otherwise an older hub, which
    accepted the token without keeping the key, would have locked the machine out.

### The phone

- The phone pairs with a link the hub prints (`otto pair`, or a QR code). The link carries a random token, which the
  phone presents on its link to the hub.
- Everything the app asks of the hub goes through pipes opened on that authenticated link. The hub's API isn't
  reachable any other way.
- Agents reach the phone's browser and screen only through the hub. The phone listens on nothing.

### The wire

- **The door uses TLS**, as WebSockets behind the hub's HTTPS edge.
  - It has no login page in front of it, on purpose: phones and machines aren't browsers, and each proves who it is
    with its key or the phone's token.
  - The hub sees each peer's real address, so its log says who connected from where.
- **On a private network such as a tailnet,** the same tunnel runs as plain TCP inside that network's encryption.
- **The hub opens no connections.** Everything dials in, so the hub's own outbound traffic can be blocked outright.
  The reference deployment does block it.

### Who may do what

| | the phone (app) | a machine (its CLI) | the hub itself |
|---|---|---|---|
| see machines and their chats; start or message a chat | yes | yes | yes |
| a machine's files, terminal, desktop and status | yes | | |
| `otto exec` on a machine | **no** | yes | yes |
| the phone's browser and screen | | yes | yes |
| approve or deny a joining machine | yes | | yes |
| invite codes; remove a machine | | | yes |

### On each machine

- **Local ports answer only Otto's own user.**
  - This covers the relay's API, the device's local port and the voice server.
  - For each connection, they ask the kernel which user opened it: `/proc/net/tcp` on Linux, `lsof` on macOS.
  - Anyone else gets a 403, including a web app running as another user on the same box.
  - There's no token to leak, because the kernel itself is the check.
- **Each component can be turned off** per machine: `exec`, `files`, `terminal`, `status`, and the desktop. The app
  shows only what a machine offers.
- **Files are read-only**, and limited to the user's home folder.
- **`otto exec` is logged on the machine that runs it**: who asked, the command, the folder and the exit code. It
  has a time limit, and its output is capped.
- **A desktop's password never leaves its machine.** The device logs in to its own VNC server and hands the app a
  session that needs no password. On a Mac it logs in as a user, the way Screen Sharing does.

### The agents

- Otto never holds, proxies or reads a provider's credentials. Each agent runs on its own subscription, signed in its
  own way.
- Adapters allow as little as possible without a prompt.
  - For Claude Code that's `otto send` alone, so a chat nobody is watching can still reply.
  - Every other `otto` command goes through the agent's own permission checks.

### The hub, as the author runs it

The hub is a small cloud machine that also hosts a few public web apps. Each piece runs in its own gVisor sandbox:
- **The relay** has a read-only root, no Linux capabilities, a memory cap, its own network, and no outbound
  connections at all.
- **The HTTPS edge** (Caddy and a Cloudflare Tunnel) can reach only the services it fronts.
- **Each public app** gets its own network, and reaches the internet only if it needs to.

No sandbox can reach the host or the cloud's instance-metadata endpoint. Secrets are passed in as environment
variables, never written into an app's folder.

The scripts for this live in the author's private setup for now. All the code here needs from a deployment is a relay
behind an HTTPS edge.

### What isn't solved yet

A security model is only as good as its list of gaps, so here they are:

- **The machines' files, terminal and desktop pages** still reach the app over the tailnet, with no login of their
  own, so anyone on your tailnet counts as you there. Next: serve them through the door, authorized by the phone's
  link.
- **The phone's token is a bearer secret.** Anyone who copies it can pose as your phone. Next: a key in the Android
  Keystore, which can't be copied off the phone, signing a challenge the way the machines' keys do.
- **The door does no rate limiting of its own**, beyond what the edge in front of it does.
- **There's no end-to-end encryption past the hub.** Traffic is encrypted on the wire, but the hub can read it. It's
  your hub, but it is one more place to protect.
- **The app's access to the phone is all or nothing.** Android permission levels are planned, for example to give
  Otto the phone's browser without its screen, or its screen without installs.

## Setting it up

**On the hub** (any small machine that stays on), with Node 22+:
1. Build a checkout: `npm ci && npm run build`.
2. Set `[relay] door_port` in `~/.config/otto/config.toml` (see `install/config.example.toml`).
3. Run the relay (`install/otto-relay.service`) behind your HTTPS edge.

**On each machine:**

```sh
otto setup --hub wss://door.example.com                       # then approve it on your phone
otto setup --hub wss://door.example.com --code ABCDE-FGHJK    # or join with an invite code from the hub
```

**On the phone:** install the Otto app, then open the link that `otto pair` (or `otto pair --qr`) prints on the hub.

More:
- [docs/devices.md](docs/devices.md): machines on the hub.
- [docs/device-components.md](docs/device-components.md): files, terminal, desktop, status.
- [docs/bots.md](docs/bots.md): bots, schedules, the voice.
- [docs/architecture.md](docs/architecture.md): the design and its history.

## Layout

| Directory | What |
|---|---|
| `box/relay` | the hub: the tunnel and its door, the machines and their keys, the phone's browser and device API |
| `box/device` | `otto-device`: a machine's link, and its chats, files, terminal, desktop, status and `otto exec` |
| `box/bots` | bots (Telegram), schedules and the voice assistant: [docs/bots.md](docs/bots.md) |
| `cli` | the `otto` command, and shared code (keys, the local-port check) |
| `mcp` | the eyes MCP server (screenshots, inline) |
| `android` | the Otto app: second screen, browser, device API, machine grid, voice |
| `web` | the web pages the app shows (terminal, desktop), and the UI for desktop browsers |
| `adapters` | per-agent setup: Claude Code, Codex |
| `install` | service units, desktop providers (Linux and macOS), an example config |
| `hub/artifacts`, `hub/box-control`, `box/services` | the artifact hub, waking a sleeping machine, and a box's own services: placeholders, moving in from separate repositories |

Built by [Chinmay Jain](https://chinmayjain.me), to do real work from a phone.

## License

MIT
