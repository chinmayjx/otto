# Set it up

Three places: the hub, each machine, the phone. Otto is early, and parts of this are still done by hand.

## 1. The hub

Any small machine that stays on. It needs Node 22 or newer.

```sh
git clone https://github.com/chinmayjx/otto && cd otto
npm ci && npm run build
```

- Set `[relay] door_port` in `~/.config/otto/config.toml` (see `install/config.example.toml`).
- Run the relay as a service (`install/otto-relay.service`) behind your HTTPS edge, for example Caddy or a Cloudflare Tunnel.
- Optionally, put Cloudflare Access in front of the door, with a service token for each machine and one for the phone. A machine keeps its token in `~/.config/otto/door-access` (`CF_ACCESS_CLIENT_ID=…` and `CF_ACCESS_CLIENT_SECRET=…`); the phone gets its own at pairing.

The hub needs no inbound port other than the door, and no outbound access at all.

## 2. Each machine

Linux or macOS, with a checkout built the same way.

```sh
otto setup --hub wss://door.example.com
```

- The machine makes its key and asks to join.
- Your phone shows "*name* wants to join your hub" with six digits. The machine prints the same six. If they match, tap Approve.
- Setup then installs `otto-device` as a service: systemd on Linux, launchd on macOS.

Without the phone at hand, make a one-use code on the hub and join with it:

```sh
otto devices invite                                          # on the hub
otto setup --hub wss://door.example.com --code ABCDE-FGHJK   # on the machine
```

## 3. The phone

Install the Otto app on Android, then open the link that `otto pair` prints on the hub. `otto pair --qr` shows it as a QR code.

On its first link the app makes its own key in the Android Keystore, and the hub keeps the public half. Once your phone has enrolled, set `[phone] require_key = true` on the hub, so the pairing token alone no longer gets anyone in.

The app opens Otto links (`https://door.example.com/go/…`) once its build lists your door's host (`otto.extraLinkHosts` in `android/local.properties`) and you turn them on under Settings → Apps → Otto → Open by default.

## Using it

```sh
otto devices                                     # each machine: online or not, since when, its agents
otto sessions list --device all                  # every online machine's chats
otto sessions send --device laptop <chat> "…"     # a message into one
otto sessions start --device laptop --cwd ~/code/app "…"   # a new chat there, in the background
otto exec --device laptop -- 'ls ~/code'          # a command there: its output here
otto link file ~/code/app/report.pdf             # a link that opens the file in the app
otto expose 3000 --name preview                  # https://preview.example.com serves port 3000 here
```

`[device] exec = false` in a machine's `~/.config/otto/config.toml` stops other machines running commands on it.

## Another agent's chats

Claude Code, Codex and Antigravity chats show up on their own. For any other agent, name a *chat provider* in the machine's config: a command that agent's maker ships, or one you write.

```toml
[providers.opencode]
label = "OpenCode"
command = "node /path/to/otto-provider.mjs"
```

Otto runs `<command> list`, `open <id>`, `send <id>` and `start --cwd <dir>`, gives a message's text on stdin, and reads one JSON object from stdout. A failure is a non-zero exit, with the reason on stderr. The [`otto` command](../cli/#chat-providers) page has the shapes.

Then see [the `otto` command](../cli/) for everything else.
