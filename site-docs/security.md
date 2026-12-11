# Security model

Otto lets software on your machines tap your phone's screen, use your logged-in browser and run commands on your other machines. That is as dangerous as it sounds, so security is the core of the design, not a layer on top.

## In short

- **Nothing listens.** Machines and the phone dial out to the hub. The hub itself opens no connections.
- **Keys, not passwords.** Each machine has its own Ed25519 key, and the phone has its own key in the Android Keystore. No private half ever leaves its device.
- **You approve every machine**, on your phone, after matching six digits.
- **The phone can look, but not run.** The app can open a machine's files, terminal and desktop. It can't run commands on a machine, remove machines or mint invites.
- **No provider credentials, ever.** Otto never holds, proxies or reads them.
- **The gaps are listed**, at the end of this page.

## What it protects against

| Threat | What stops it |
|---|---|
| **Someone on the internet who reaches the hub** | Without a machine's private key or the phone's key they can't link or use anything. All they can do is ask to join, which puts a prompt on your phone that you deny. With Cloudflare Access in front of the door, they don't reach the hub at all. |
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

- The phone pairs with a link the hub prints (`otto pair`, or a QR code). The link carries a random token.
- On its first link, the app makes a P-256 key pair in the Android Keystore (in StrongBox where the phone has one). The private half can't be copied off the phone. The hub keeps the public half if the token is right.
- From then on the hub sends a fresh challenge on every link, and the app signs it, the way a machine does. With `[phone] require_key = true` the token alone gets nobody in: it only lets a new phone enroll, and can be changed after.
- Everything the app asks of the hub goes through pipes opened on that authenticated link. The hub's API isn't reachable any other way.
- Agents reach the phone's browser and screen only through the hub. The phone listens on nothing.

## The wire

- **The door uses TLS**, as WebSockets behind the hub's HTTPS edge.
- **It has no login page in front of it, on purpose.** Phones and machines aren't browsers, and each proves who it is with its own key.
- **It can sit behind Cloudflare Access** with service tokens: a pair of headers for each machine and one for the phone, sent before anything else. Then only your own clients reach the relay at all. A leaked token alone still gets no one in, because the relay checks the key behind it.
- **The hub sees each peer's real address**, so its log says who connected from where.
- **The hub opens no connections.** Everything dials in, so the hub's own outbound traffic can be blocked outright. The reference deployment does block it.

## Who may do what

| | the phone (app) | a machine (its CLI) | the hub itself |
|---|---|---|---|
| see machines and their chats; start or message a chat | yes | yes | yes |
| a machine's files, terminal, desktop and status | yes | | |
| `otto exec` on a machine | **no** | yes, on any other machine | yes |
| the phone's browser and screen | | yes | yes |
| approve or deny a joining machine | yes | | yes |
| invite codes; remove a machine | | | yes |

A port that a machine exposed (`otto expose`) is reached from a browser, not from this table's clients. It sits behind the login in front of your hub.

## On each machine

- **Local ports answer only Otto's own user.** For each connection, Otto asks the kernel which user opened it (`/proc/net/tcp` on Linux, `lsof` on macOS). Anyone else gets a 403, including a web app running as another user on the same box. There is no token to leak, because the kernel itself is the check.
- **Each component can be turned off** per machine: `exec`, `files`, `terminal`, `status` and the desktop.
- **Files are read-only**, and limited to the user's home folder.
- **Any of your machines may run `otto exec` on any other.** The relay tells the target which machine is asking, and only a machine whose key you approved gets that far. There is no per-machine allow list: the assistant needs every machine anyway, and it can already start a chat on any of them. `[device] exec = false` turns exec off on one machine; removing a machine cuts it off everywhere.
- **`otto exec` is logged on the machine that runs it**: who asked, the command, the folder and the exit code. It has a time limit, and its output is capped.
- **Only ports a machine exposed are reachable.** The list lives on the machine, written by `otto expose` there, never by the hub. The hub asks for a port, and the machine refuses any port not on its list.
- **A desktop's password never leaves its machine.** The device logs in to its own VNC server and hands the app a session that needs no password.
- **A Mac's lock screen unlocks with your fingerprint.** The Mac hands out a one-time challenge; the app signs it with a Keystore key that works only right after your fingerprint or PIN; the Mac checks it against the one key it trusts, then types its own password. The password stays on the Mac.
- **A link never runs anything.** An Otto link only opens a place in the app. `otto terminal fill` types a command at a prompt, but the Enter is yours.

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
| **Every machine you approve can run commands on every other.** | Asking on the phone before a machine runs a command on another. |
| **Exposed ports rely on the login in front of the hub** (Cloudflare Access today), not on a sign-in of Otto's own. Only you can get in; sharing an app with someone else isn't built. | Otto's own sign-in, with accounts and an allow list per app. |
| **The door does no rate limiting of its own**, beyond what the edge in front of it does. | Limits in the relay. |
| **Files and the terminal aren't encrypted past the hub.** They are encrypted on the wire, but the hub can read them. The desktop over WebRTC is end to end already. | It's your hub, but it is one more place to protect. |
| **The app's access to the phone is all or nothing.** | Permission levels: the phone's browser without its screen, or its screen without installs. |
