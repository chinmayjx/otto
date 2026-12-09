# Security model

Otto lets software on your machines tap your phone's screen, use your logged-in browser and run commands on your other machines. That is as dangerous as it sounds, so security is the core of the design, not a layer on top.

## In short

- **Nothing listens.** Machines and the phone dial out to the hub. The hub itself opens no connections.
- **Keys, not passwords.** Each machine has its own Ed25519 key. The private half never leaves the machine.
- **You approve every machine**, on your phone, after matching six digits.
- **The phone can look, but not run.** The app can open a machine's files, terminal and desktop. It can't run commands on a machine, remove machines or mint invites.
- **No provider credentials, ever.** Otto never holds, proxies or reads them.
- **The gaps are listed**, at the end of this page.

## What it protects against

| Threat | What stops it |
|---|---|
| **Someone on the internet who reaches the hub** | Without a machine's private key or the phone's token they can't link or use anything. All they can do is ask to join, which puts a prompt on your phone that you deny. |
| **Another user on the same machine, or a compromised web app running there** | Otto's local ports refuse every user but Otto's own. |
| **A machine you didn't add** | Being on the same network doesn't get a machine onto your hub. You approve every new machine. |
| **The app turned against your machines** | From the phone you can open a machine's files, terminal or desktop, where you see what's happening. The app can't run commands on a machine, remove machines or let new ones in silently. |

**What it doesn't try to stop:** someone who already controls your hub or your phone. Those are the keys; whoever holds them holds everything.

## Machines: keys, not passwords

![A new machine runs otto setup and shows six digits, 482 913. It sends only its public key to the hub. The hub asks the owner's phone, which shows "laptop wants to join your hub" with the same six digits and Approve and Deny buttons.](diagram:join)

- **Each machine makes its own Ed25519 key** at `otto setup`. The private half sits in a file only the machine's user can read. The hub keeps only the public half.
- **Every link starts with a challenge.** The hub sends a fresh random nonce, the machine signs it, and the hub checks the signature against the key it kept. No secret crosses the wire, so a recorded session is useless to anyone who replays it.
- **Joining needs you.**
    - A new machine sends its public key and asks to join.
    - Your phone shows "*laptop* wants to join your hub", with six digits derived from that key.
    - The machine prints the same six digits, so you can tell it's the machine in front of you and not someone else who asked at the same moment.
    - You approve or deny on the phone, or with `otto devices approve` on the hub.
    - An unanswered ask lapses after 10 minutes, and at most five can wait at once, so nobody can flood your phone.
- **Without your phone at hand,** a machine can join with an invite code. `otto devices invite` on the hub gives a one-use code that expires in 30 minutes. The hub keeps only the code's hash.
- **Taking over a name needs approval too.** The phone's prompt says the machine replaces an existing one. Once you approve, the old key stops working and its link is dropped at once.
- **Removing a machine** (`otto devices rm`, on the hub only) forgets its key and drops its link.

## The phone

- The phone pairs with a link the hub prints (`otto pair`, or a QR code). The link carries a random token, which the phone presents on its link to the hub.
- Everything the app asks of the hub goes through pipes opened on that authenticated link. The hub's API isn't reachable any other way.
- Agents reach the phone's browser and screen only through the hub. The phone listens on nothing.

## The wire

- **The door uses TLS**, as WebSockets behind the hub's HTTPS edge.
- **It has no login page in front of it, on purpose.** Phones and machines aren't browsers, and each proves who it is with its key or the phone's token.
- **The hub sees each peer's real address**, so its log says who connected from where.
- **The hub opens no connections.** Everything dials in, so the hub's own outbound traffic can be blocked outright. The reference deployment does block it.

## Who may do what

| | the phone (app) | a machine (its CLI) | the hub itself |
|---|---|---|---|
| see machines and their chats; start or message a chat | yes | yes | yes |
| a machine's files, terminal, desktop and status | yes | | |
| `otto exec` on a machine | **no** | yes | yes |
| the phone's browser and screen | | yes | yes |
| approve or deny a joining machine | yes | | yes |
| invite codes; remove a machine | | | yes |

## On each machine

- **Local ports answer only Otto's own user.** For each connection, Otto asks the kernel which user opened it (`/proc/net/tcp` on Linux, `lsof` on macOS). Anyone else gets a 403, including a web app running as another user on the same box. There is no token to leak, because the kernel itself is the check.
- **Each component can be turned off** per machine: `exec`, `files`, `terminal`, `status` and the desktop.
- **Files are read-only**, and limited to the user's home folder.
- **`otto exec` is logged on the machine that runs it**: who asked, the command, the folder and the exit code. It has a time limit, and its output is capped.
- **A desktop's password never leaves its machine.** The device logs in to its own VNC server and hands the app a session that needs no password.

## The agents

- Otto never holds, proxies or reads a provider's credentials. Each agent runs on its own subscription, signed in its own way.
- Adapters allow as little as possible without a prompt. For Claude Code that is `otto send` alone, so a chat nobody is watching can still reply. Every other `otto` command goes through the agent's own permission checks.

## The hub, as the author runs it

The hub is a small cloud machine. Each piece on it runs in its own gVisor sandbox:

- **The relay** has a read-only root, no Linux capabilities, a memory cap, its own network, and no outbound connections at all.
- **The HTTPS edge** (Caddy and a Cloudflare Tunnel) can reach only the services it fronts.
- **No sandbox** can reach the host or the cloud's instance-metadata endpoint.
- **Secrets** are passed in as environment variables, never written into an app's folder.

## What isn't solved yet

A security model is only as good as its list of gaps, so here they are.

| Gap | Next step |
|---|---|
| **The machines' files, terminal and desktop pages** still reach the app over a private network, with no login of their own. | Serve them through the door, authorized by the phone's link. |
| **The phone's token is a bearer secret.** Anyone who copies it can pose as your phone. | A key in the Android Keystore, which can't be copied off the phone, signing a challenge the way the machines' keys do. |
| **The door does no rate limiting of its own**, beyond what the edge in front of it does. | Limits in the relay. |
| **No end-to-end encryption past the hub.** Traffic is encrypted on the wire, but the hub can read it. | It's your hub, but it is one more place to protect. |
| **The app's access to the phone is all or nothing.** | Permission levels: the phone's browser without its screen, or its screen without installs. |
