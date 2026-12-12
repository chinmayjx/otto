# Security model

Treat the hub, paired phone, connected machines and software running under your Otto user as one trusted environment. A connected machine can use signed-in browser sessions, interact with the phone and run commands on other machines.

## In short

- Enroll only machines you control. **Remote execution is on by default.** Set `exec = false` under `[device]` on a target machine to disable the direct execution endpoint. Restart the device service after changing its configuration.
- Protect the hub and its HTTPS proxy. The hub can read traffic it relays, including file contents and terminal sessions.
- Keep pairing links, QR codes and invites private. Check the machine name and six digits before approving a request.
- Limit Android permissions to the features you use. Turn off the handle to disconnect the phone when you’re done.

## What it protects against

| Situation | Protection and limits |
|---|---|
| A stranger reaches the door | The relay authenticates connections. A new machine can request enrollment. The owner can reject it or let it expire. Rate limiting belongs at the edge. |
| Another user on a computer connects to the local API | Otto checks the connecting process’s user on supported systems. The service user and root are trusted. |
| An approved machine is lost | Run `otto devices rm <name>` on the hub to remove its key and drop its link. Review any other credentials that machine could access. |
| Someone controls an enrolled machine or the phone | Device authentication cannot distinguish them from you. An interactive terminal, a desktop, or an agent that can run commands can change a machine. |

## Machines: keys, not passwords

*Diagram: A new machine displays six digits during setup. The hub receives its public key and asks the owner to check the same digits on the phone before approving.*

Each machine makes an Ed25519 key at `otto setup`. The private key stays on the machine. The hub checks the signature on a fresh challenge each time the machine links.

- **Approval.** Compare the six digits derived from the public key on both screens. Approve on the phone or use `otto devices joins` and `otto devices approve <id>` on the hub. Requests expire after ten minutes.
- **Invitation.** A single-use code from `otto devices invite` allows a machine to join without the phone prompt. It expires after 30 minutes.
- **Replacement.** Approving a replacement for an existing machine name invalidates the previous key and disconnects the old machine.

## The phone

The pairing link contains an enrollment token and can also contain credentials for your HTTPS edge. The Android app generates a P-256 key in the Android Keystore and proves possession by signing a challenge. The relay accepts an unknown public key with a valid enrollment token.

Set `require_key = true` under `[phone]` to reject clients that only present a token. **A valid token can still enroll a new key.** After enrollment, rotate the token and restart the relay to invalidate old links. Rotation leaves enrolled keys intact. Review the hub’s phone key registry if a link has been exposed.

## The wire

Use WebSockets over TLS for an internet-facing door. The machine and phone initiate outbound connections. The relay also supports plain TCP on a private network that provides its own encryption.

An optional access proxy can check service tokens before passing WebSockets to the relay. For apps published with [otto expose](https://getotto.sh/docs/cli/#exposed-ports), the proxy must authenticate the user, discard any incoming identity header and supply the verified identity itself. Keep the upstream listener private.

## Who may do what

These are direct routes. A shell or a chat with an agent may provide additional access.

| Operation | Phone | Machine CLI | Hub CLI |
|---|---|---|---|
| List machines and chats, start or message a session | Yes | Yes | Yes |
| Browse files, terminal, desktop and status in the app | Yes | — | — |
| Call the remote `exec` endpoint | No | Yes | Yes |
| Use the phone browser and screen via CLI | — | Yes | Yes |
| Approve or deny a join | Yes | No | Yes |
| Issue an invite or remove a machine | No | No | Yes |

## On each machine

- The device’s local API checks connection ownership with `/proc/net/tcp` on Linux or `lsof` on macOS. Programs running as the same user share that user’s access.
- The Files view is read-only and rooted in the user’s home folder. Files, terminal, status, chats and remote execution have separate settings. Desktop sharing needs a configured VNC server. See [device components](https://github.com/chinmayjx/otto/blob/main/docs/device-components.md).
- Any enrolled machine may use `otto exec` on another machine that allows it. The target logs the caller, command, folder and exit code. Keep secrets out of command arguments.
- The desktop password stays on its machine. A direct WebRTC desktop stream is encrypted end to end. A desktop that falls back to a relay pipe shares the relay’s trust boundary.
- A terminal link opens a window. `otto terminal fill` types text before the link is created and leaves Enter to the user. Other commands can still run through the remote execution endpoint if enabled.

## The agents

Otto works with agents signed in on your machines. Agent permissions and the operating system determine what those processes can do. The Claude Code setup allows `otto send` without a prompt and installs the screenshot MCP server. The separate Codex setup enables network access in its workspace-write sandbox. Review [the adapters](https://github.com/chinmayjx/otto/tree/main/adapters) before using them.

Treat [memory reads](https://getotto.sh/docs/cli/#agent-memory) like access to private notes. Memories, instruction files and change logs can contain sensitive information. An agent can send what it reads to its provider.

Optional integrations have their own credentials. For example, the Telegram bot stores its token locally. OpenAI realtime voice can use a configured API key or the machine’s Codex sign-in. See [bots and voice](https://github.com/chinmayjx/otto/blob/main/docs/bots.md).

## What isn't solved yet

There’s no per-peer allow list for remote commands, and the hub can read relayed data. Android permissions apply to the app as a whole. The browser’s tab groups help identify sessions but do not isolate them. Use a separate environment for workloads you wouldn’t trust with these capabilities.
