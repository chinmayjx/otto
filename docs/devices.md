# Devices: Otto across your machines

Your machines (a laptop, a cloud box, a container) are **devices** on the **Otto hub**, the machine that runs the
relay. Each keeps one connection open to the hub; that's how the hub knows it's online, and how the phone, the
assistant and the otto CLI on any other machine reach its chats. Devices never connect to each other, only to the hub.
Everything travels over your own Tailscale network.

## Adding a machine

On the machine, on your tailnet, with Node 22 and a checkout of this repo built (`npm ci && npm run build`):

```sh
node cli/dist/main.js setup --hub <hub's tailnet name>
```

It registers with the hub's relay (the machine's name is its tailnet name, else its host name; `--name` to change it), writes `[device]` into
`~/.config/otto/config.toml` and its token beside it (0600), and installs and starts the `otto-device` service
(`sudo` without a password; otherwise it prints the commands to run). Being on your tailnet is what lets a machine
register: the relay's tunnel listens on the hub's tailnet address only. Run it again to register again: a new token,
and the old link is dropped. On the hub, `otto devices rm <name>` forgets a machine.

Options: `--port` and `--pipe-port`, the relay's tunnel ports (9401 and 9402; the dev relay's are 9501 and 9502);
`--local-port`, where the CLI on this machine reaches the hub (9334); `--no-service` to start `otto-device` yourself.

## Using it

```sh
otto devices                                   # each machine: online or not, since when, host, agents
otto sessions list --device lenovo             # that machine's chats
otto sessions list --device all                # every online machine's
otto sessions send --device lenovo <chat> "…"   # a message into one, live (or continued in the background)
otto sessions start --device lenovo --cwd ~/code/app "…"   # a new chat there, in the background
otto exec --device lenovo -- 'ls ~/code'        # a command there: its output here, its exit code otto's
```

`otto exec` runs `bash -lc '<command>'` on that machine (in its home, or `--cwd`), for 60 s unless `--timeout` says
otherwise (up to 600), and gives back its output (512 KB of each at most) and exit code (124 when it ran out of time).
Quote the command as one string: `~` and `$…` then mean that machine's, not yours. Each machine logs every run, with
who asked (a device's name, or `hub` for the relay's own machine), in `~/.local/state/otto/exec.log`; `[device] exec =
false` in its config turns exec off there. The app can't run commands: only machines can. Claude's own checks apply
to `otto exec` like to any command (the Claude adapter allows only `otto send` without them).

New chats start with `claude --bg`, on that machine only: never Remote Control. On a device, the rest of the CLI
works as on the hub too (`otto phone`, `otto browser`, `otto send`), through its link.

## How it works

- `otto-device` (`box/device`) dials the relay's tunnel and keeps the link up: `device <name> <token> 1`, pings every
  30 s, and a new dial after a drop (1 s, 2, 4, 8, 15, then every 30 s). The relay drops a link it hasn't heard from in
  90 s, so a machine that sleeps shows offline within that.
- The relay opens pipes on the link to the device's chats API (`GET /sessions`, `POST /sessions`, `POST
  /sessions/send`), served by the otto CLI's own sessions code. The CLI on a device sends every request to the relay's
  box API over pipes it dials on the same link.
- The registry (`[devices] registry`, default `~/.config/otto/devices.json`) keeps each name with its token's hash
  only.
