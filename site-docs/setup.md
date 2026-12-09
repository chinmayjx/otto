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

## Using it

```sh
otto devices                                     # each machine: online or not, since when, its agents
otto sessions list --device all                  # every online machine's chats
otto sessions send --device lenovo <chat> "…"     # a message into one
otto sessions start --device lenovo --cwd ~/code/app "…"   # a new chat there, in the background
otto exec --device lenovo -- 'ls ~/code'          # a command there: its output here
```

Then see [the `otto` command](../cli/) for everything else.
