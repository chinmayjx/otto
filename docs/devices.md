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

It makes the machine a key (Ed25519, `~/.config/otto/device-key`, 0600; only its public half leaves the machine) and
asks the hub's relay to let it join (the machine's name is its tailnet name, else its host name; `--name` to change
it). You approve it on the phone: Otto shows "<name> wants to join your hub" with six digits, and the machine prints
the same six; if they match, tap Approve. Or on the hub: `otto devices joins`, then `otto devices approve <id>`. An
ask nobody answers lapses in 10 minutes. For a machine you set up without the phone at hand, `otto devices invite` on
the hub gives a one-use code (30 minutes): `otto setup --hub <hub> --code <code>` joins at once.

Then it writes `[device]` into `~/.config/otto/config.toml` and installs and starts the `otto-device` service (`sudo`
without a password; otherwise it prints the commands to run). Run it again to join again (approved again): the hub
forgets the old key and drops the old link. On the hub, `otto devices rm <name>` forgets a machine.

Options: `--port` and `--pipe-port`, the relay's tunnel ports (9401 and 9402; the dev relay's are 9501 and 9502);
`--local-port`, where the CLI on this machine reaches the hub (9334); `--no-service` to start `otto-device` yourself.

## Using it

```sh
otto devices                                   # each machine: online or not, since when, host, agents
otto sessions list --device lenovo             # that machine's chats
otto sessions list --device all                # every online machine's
otto sessions send --device lenovo <chat> "…"   # a message into one, live (or continued in the background)
otto sessions stop --device lenovo <chat>      # stops its running turn, keeps the chat
otto sessions start --device lenovo [--agent codex] --cwd ~/code/app "…"   # a new chat there, in the agent's app
                                               # (--trust: a folder Claude Code doesn't trust yet, on the user's say-so)
otto exec --device lenovo -- 'ls ~/code'        # a command there: its output here, its exit code otto's
otto desktop ui --device clpt2401 --app Slack   # its desktop's windows, read and used (docs/device-components.md)
otto desktop screenshot --device clpt2401      # a picture of a machine's desktop
```

`otto sessions stop` interrupts a chat's running turn the way its own app's stop does, and keeps the chat and its
context: Claude Code through claude.ai's interrupt (a Remote Control chat; a chat only in a terminal gets Esc in its
tmux pane, else it's refused), Codex with its app-server's `turn/interrupt`, Antigravity with its language server's
`CancelCascadeInvocation`, a provider with its `stop` verb. A chat that wasn't working says "nothing was running".
The user (the app, the Kindle pages, a terminal) and chats alike may stop a chat's turn; a chat can't stop its own.
A request the stopped chat owes (`--require-response`) stays open; its reminders wait until the chat
works again, so a stop isn't undone by a reminder.

`otto exec` runs `bash -lc '<command>'` on that machine (in its home, or `--cwd`), for 60 s unless `--timeout` says
otherwise (up to 600), and gives back its output (512 KB of each at most) and exit code (124 when it ran out of time).
Quote the command as one string: `~` and `$…` then mean that machine's, not yours. Each machine logs every run, with
who asked (a device's name, or `hub` for the relay's own machine), in `~/.local/state/otto/exec.log`.

Any of your machines can run commands on any other; the relay tells the machine who is asking, and only a machine
it names gets in. There is no per-machine list: the assistant on the hub needs every machine anyway, and it can
already start a chat on any of them. A machine is cut off by revoking its key, and `[device] exec = false` turns exec
off on one machine altogether. The app can't run commands: only machines can. Claude's own checks apply
to `otto exec` like to any command (the Claude adapter allows only `otto send` without them).

New chats start with `claude --bg`, on that machine only: never Remote Control. On a device, the rest of the CLI
works as on the hub too (`otto phone`, `otto browser`, `otto send`), through its link.

## How it works

- `otto-device` (`box/device`) dials the relay's tunnel and keeps the link up: `device <name> - 2 <public key>`, then
  the relay's `challenge <nonce>` signed with the machine's key (`sig …`; `cli/src/key.ts`), pings every
  30 s, and a new dial after a drop (1 s, 2, 4, 8, 15, then every 30 s). The relay drops a link it hasn't heard from in
  90 s, so a machine that sleeps shows offline within that.
- The relay opens pipes on the link to the device's chats API (`GET /sessions`, `POST /sessions`, `POST
  /sessions/send`), served by the otto CLI's own sessions code. The CLI on a device sends every request to the relay's
  box API over pipes it dials on the same link.
- The registry (`[devices] registry`, default `~/.config/otto/devices.json`) keeps each name with its public key. A
  machine that joined before keys has a token (its hash) instead: at its next link, with this version, it gives the
  token once more along with its new key, the hub keeps the key in the token's place, and the machine deletes its
  token file. From then on only the key works.
