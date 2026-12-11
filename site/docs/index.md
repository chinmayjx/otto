# Otto documentation

Otto is the control centre for the AI coding agents running on your machines, on your phone. It is open source (MIT), has no agent of its own, and runs entirely on machines you own.

## Otto in one minute

- **The problem.** Coding agents are good enough to hand real work to, but they assume you are at a desk. At a desk an agent has your browser, your screen, your files and a second monitor. On a phone it has a text box, and the work stops at the edge of the chat.
- **The bet.** The agents that matter are the ones people already use and pay for (Claude Code, Codex, Antigravity, OpenCode), and they improve faster than any wrapper around them. So Otto is not another agent. It is the place you steer all of yours from, and it gives them the hands and eyes they lack on a phone.
- **The shape.** Your machines (a laptop, a Mac, a cloud box) and your phone each open one connection out to a small hub you run. Nothing on any of them listens on the internet, and nobody needs a VPN.
- **The interface.** Agents, people and scripts all use one command, `otto`. Any agent with a shell can use it, so Otto works with agents it has never heard of.
- **The trust model.** Each machine has its own Ed25519 key. A new machine joins only when you approve it on your phone, after matching six digits. Otto never holds, proxies or reads a provider's credentials.

## What it gives you

| | |
|---|---|
| **Every chat, from every agent** | One list of the chats on all your machines: Claude Code, Codex and Antigravity built in, and any other agent through a small command it ships (OpenCode works this way). Opening a sleeping chat wakes it. |
| **A second screen** | What an agent makes (a report, a deck, a page, a PDF) opens over your chat with one tap, the way it would on a second monitor. Agents publish it to your hub, which keeps every version. |
| **Your machines, in your pocket** | Each machine's files, terminal, desktop and status. Linux and macOS, even with the Mac's lid shut. The desktop connects directly when it can. |
| **Links into the app** | An agent hands you a link that opens the app at a file, a terminal window, a desktop or a chat. For a command that needs your password, it types it into a terminal and leaves the Enter to you. |
| **Machines that work together** | An agent on one machine can run a command on another, or start a chat there. |
| **Your own apps, on your hub** | `otto expose` gives a port on any machine its own https address on your domain, behind your hub's login. |
| **A browser the agent drives** | It runs on your phone, signed in as you. You watch, and take over for a login or a payment. |
| **The phone itself** | An agent can see the screen, tap and type. It can install the app it just built, tap through it, and read its logs. |
| **A voice** | You call Otto and talk a task through. It sends the task to the right chat on the right machine, and answers by voice. |
| **Bots and schedules** | A long-running agent you text on Telegram, and prompts that run at a set time on a machine you choose. |

## Read next

- [Design decisions](design/): the eight choices that shape Otto, each made against an easier alternative, with the reasoning.
- [Architecture](architecture/): the hub, the machines, the phone, the tunnel between them, and what happens when an agent runs a command.
- [Security model](security/): what it protects against, how machines and the phone prove who they are, who may do what, and what isn't solved yet.
- [Set it up](setup/): the hub, each machine, the phone.
- [The `otto` command](cli/): every command an agent or a person can run.

## Status

Early, and used every day: it runs the author's own phone, laptops and cloud boxes. Some setup is still done by hand, and the app is Android only, because letting agents use the phone relies on Android's accessibility service. The source is at [github.com/chinmayjx/otto](https://github.com/chinmayjx/otto).

Otto is built by [Chinmay Jain](https://chinmayjain.me), to do real work from a phone.
