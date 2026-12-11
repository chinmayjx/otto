# Design decisions

Each choice below was made against an easier alternative. The reasoning matters more than the choice, so it is written down here.

## 1. Not another agent

**The easier alternative:** ship your own agent, with your own model, your own subscription and your own idea of what the user meant. Most phone-AI products do this.

**What Otto does:** it has no agent. It never holds a provider's credentials, never calls a provider's API, and never sits between you and the agent. You talk to Claude in Claude's own app.

**Why:**

- The agents that matter are the coding agents people already use and pay for.
- They get better faster than any wrapper around them could. A wrapper is always one release behind.
- What those agents lack on a phone is not intelligence. It is hands, eyes and a second screen. That is the part worth building.

## 2. One command as the interface

**The easier alternative:** a tool protocol, or an SDK per agent.

**What Otto does:** agents, people and scripts all use the same CLI: `otto browser open`, `otto phone screenshot`, `otto exec --device mac`.

**Why:**

- Any agent with a shell can run a command, so Otto works with agents that don't exist yet.
- The command's help text is its documentation. There is nothing else to keep in sync.
- A person can run exactly what the agent ran, which makes every failure reproducible.

Otto has one small MCP server, for the one thing a CLI does badly: handing a screenshot back to the model inline.

## 3. An agent-neutral core, with adapters at the edge

**The easier alternative:** build for one agent and read its files directly.

**What Otto does:** nothing in the core reads `~/.claude` or an agent's session variables. Everything specific to Claude Code or Codex lives in `adapters/`: where the instructions go, how a session is named, what is allowed without asking.

**Why:** if a provider changes its format, only its adapter changes. Adding an agent means writing an adapter, not touching the core.

The Chats screen follows the same rule. Claude Code, Codex and Antigravity are built in. Any other agent brings its chats with a *chat provider*: a small command named in a machine's config, which answers `list`, `open`, `send` and `start` with JSON. OpenCode's chats show up this way. Otto runs the command and nothing else, so adding an agent needs no change to Otto.

## 4. Machines dial out; nothing listens

**The easier alternative:** open a port on each machine, or put everything on a VPN and trust the network.

**What Otto does:** every machine, and the phone, opens a connection to the hub. The hub never dials them.

**Why:** these all work the same way, with nothing exposed on any of them:

- a laptop on hotel Wi-Fi;
- a cloud box with no public port;
- a phone on mobile data.

This holds even for `otto expose`, which gives a port on a machine its own web address. The hub passes that traffic down the machine's own link, and the machine connects it only to a port it chose to expose.

**The cost:** one hub that is always on.

## 5. A small hub that's always on; the machines may sleep

**The easier alternative:** make one big machine do everything, and keep it running.

**What Otto does:** artifacts, schedules, the list of machines and the voice assistant's dispatch live on the hub, which never sleeps. The real work (builds, agents, code) stays on the machines, which may sleep and are woken when work arrives.

**Why:** the part that must be always on is tiny (the author's relay uses about 77 MB of memory), so it is cheap to run. The expensive machines only cost money while they work.

## 6. Standard protocols through dumb pipes

**The easier alternative:** design one custom protocol that carries everything.

**What Otto does:** setting up the tunnel between the phone, the machines and the hub takes a few lines of text. After that it carries raw byte pipes, and inside them travel protocols that already exist:

- Chrome DevTools for the phone's browser;
- plain HTTP for the device API;
- VNC for desktops.

**Why:** existing clients and servers work unchanged, and the tunnel can change without touching them. This was tested for real: when the tunnel moved from a private network to the internet, it became WebSockets, one WebSocket per connection, and not one line of the protocols inside had to change.

## 7. Native where the phone matters, the web where it doesn't

**The easier alternative:** one web view for everything, or everything native.

**What Otto does:** the second screen, the artifact viewer, the file browser and the Chats list are native Android. The terminal and the desktop are web views.

**Why:** the native parts must open instantly, over any app. Good web versions of a terminal and a VNC client already exist, so rewriting them would add nothing.

## 8. Links work without the app

**The easier alternative:** a custom link scheme that only the app understands.

**What Otto does:** anything an agent writes into a chat is an https URL that opens in any browser. The app only opens it better, in the second screen over your chat.

Links into the app itself follow the same rule. A file on one of your machines, a terminal window, a desktop or a chat each has an https link on your hub, such as `https://door.example.com/go/files?machine=laptop&path=…`. The app claims these on the phone. A link only takes you somewhere: it never runs anything.

**Why:** a chat transcript stays useful on a laptop, in an email, or to someone who doesn't have Otto.
