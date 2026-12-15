# POC plan: Otto across devices

The plan the implementation session builds from, made from [the brief](poc-machines-brief.md) and the code at the
brief's commit. For each of the four steps it says what changes in which files, the protocol and the API, the configs,
and the tests, with what correct looks like. Build the steps in order: each one ends working, tested and pushed, and the
next builds on it. Read [Decisions](#decisions) and [Before you start](#before-you-start) first.

**Words.** The **hub** is the machine that runs the relay: in the POC, the devbox. A **device** is a machine with chats
of its own, linked to the hub: the devbox itself, otto-poc, later the owner's Lenovo. A **chat** is an agent session on
a device (Claude Code only, in the POC). A device's **link** is its connection to the relay, kept by **otto-device**,
the device's own Otto service (new, `box/device`). Not to be confused with `box/relay/src/device.ts`, which is the
phone's device API and stays as it is.

## The shape

```
 phone: Otto Dev on the emulator (the handle, the second screen, the grid)
   │ the tunnel, dialled by the app (unchanged)
   ▼
 devbox: the hub in the POC
   dev relay      the phone's tunnel, the devices' links, the list of devices; local API on 127.0.0.1:9434
   otto-device    "devbox": its chats, linked to the relay above over the tailnet, like any other device
   dev otto-bots  steps 1-3: the assistant, the schedules, the waker (step 4 moves it to the deploy box)
   ▲ link, dialled by the device                      ▲ link (step 4)
   │                                                  │
 otto-poc                                          deploy-box
   otto-device "otto-poc"                            container otto-assistant: otto-device "hub" + otto-bots
   Claude Code chats (claude --bg)                     (the assistant, the schedules, the waker)
   otto CLI → its own link → the hub                 artifact hub and panel: unchanged
```

## Decisions

1. **The relay stays on the devbox for the whole POC.** Devices reach it through links they dial themselves, so moving
   it to the deploy box later changes one address in each device's config. Nothing in steps 1-3 needs it there, and
   moving it now would change the deploy box before step 4 and the phone's pairing with it. Accepted for the POC: from
   step 4 the voice goes phone → devbox → deploy box, and the hub stops whenever the devbox does.
2. **A device's link is the phone's tunnel, with a second kind of client.** One control connection to the relay's
   tunnel port and pipes on its pipe port, all dialled by the device. The relay reaches a device's chats over pipes it
   asks for (`open <pipe> sessions`) with plain HTTP inside, as it reaches the phone's device API. Nothing listens on a
   device. A different first line (`device …` instead of the app's `hello …`) leaves the app's side as it is.
3. **One token per device**, made on the hub (`otto devices add`), kept there only as a hash, revoked on its own.
4. **The CLI is the same everywhere.** On the hub it calls the relay's local API, as now. On any other machine it calls
   its own otto-device on 127.0.0.1, which passes each request on to the relay over a pipe it dials (`dial <req> box`,
   as the app does for clips). So `otto devices`, `otto sessions --device`, `otto send`, and `otto phone` and
   `otto browser` work on every device, the assistant's container included.
5. **A device answers for its chats with the CLI's own code**: otto-device imports `cli/src/sessions.ts` (list, send),
   and the Claude adapter gets `start`. **A new chat is Claude Code's own background session** (`claude --bg`) on the
   device: never Remote Control, never claude.ai.
6. **Schedules stay in otto-bots, and otto-bots moves with the assistant into the container in step 4**: from then on
   the schedules run on the hub. A schedule that names a device dispatches to it (starts a chat there, or messages one)
   instead of running a headless session where otto-bots runs.
7. **Waking runs in otto-bots too.** In step 4 that's the deploy box, whose instance role already holds the narrow
   permission to start and stop the devbox; otto-poc's instance is added to it (the owner's change). The relay keeps
   each device's wake setting and forwards wake requests to otto-bots. Before step 4 only the test waker (a command)
   works; an EC2 wake from the devbox fails (it has no AWS access) and the owner is told instead, which is the flow's
   other branch.
8. **The dropdown that becomes the grid is the second screen's section menu**: a tap on the handle brings up the
   second screen, and the menu that drops down under its title (`Screen.sectionMenu`, opened from the top bar by
   `onPress(title)`) lists what the brief's grid regroups by device: Files, Terminal, Desktop, Schedules, and the rest.
   The handle's own tray (a swipe in: Lens, Assistant, Turn off) and the second screen's other menus (the viewer's,
   the terminal's, the tabs', the options) stay as they are. If the owner meant something else, only where the grid
   opens changes.

## Before you start

### The dev instance

Everything in the POC runs as Otto Dev's dev instance on the devbox, beside production, never instead of it.

| | Production: don't touch | Dev: the POC |
|---|---|---|
| Relay | `otto-relay` service from `~/code/personal/otto`; tunnel 9401/9402, local API 9334 | `box/relay/dist/main.js` from `otto-dev`; tunnel 9501/9502, local API 9434 |
| otto-bots | `otto-bots` service; port 9336; `~/.config/otto/bots` | `box/bots/dist/main.js`; port 9436; `~/.config/otto-dev/bots` (the bot `assistant`) |
| Config | `~/.config/otto/config.toml` | `~/.config/otto/dev.toml` |
| State | `~/.local/state/otto/` | `~/.local/state/otto-dev/` |
| CLI | `otto` on PATH | `node ~/code/personal/otto-dev/cli/dist/main.js`, with the dev environment |
| App | Otto on the owner's phone | Otto Dev (`io.github.otto.dev`, the debug build) on the emulator |

Keep the dev environment in a file outside the repo, `~/.config/otto-dev/env.sh`, and source it in every shell that
runs a dev command:

```sh
export OTTO_CONFIG=~/.config/otto/dev.toml
export OTTO_BOTS_CONFIG=~/.config/otto-dev/bots
export OTTO_BOTS_STATE=~/.local/state/otto-dev/bots
dotto() { node ~/code/personal/otto-dev/cli/dist/main.js "$@"; }
```

Without `OTTO_BOTS_CONFIG`, a dev otto-bots loads production's bots and polls production's Telegram bot beside the
`otto-bots` service, which breaks it (Telegram allows one poller per bot). Without `OTTO_CONFIG`, the dev CLI talks to
the production relay.

Start the dev services by hand, with full paths (so they can be told apart from production's):

```sh
. ~/.config/otto-dev/env.sh; D=~/code/personal/otto-dev
cd $D && npm run build
nohup node $D/box/relay/dist/main.js  >> ~/.local/state/otto-dev/relay.log  2>&1 &
nohup node $D/box/bots/dist/main.js   >> ~/.local/state/otto-dev/bots.log   2>&1 &
nohup node $D/box/device/dist/main.js >> ~/.local/state/otto-dev/device.log 2>&1 &   # from step 1 on
```

Stop them with `pkill -f 'otto-dev/box/relay/dist/main.js'` (and so on): the pattern must hold `otto-dev/`, which
production's paths don't.

### Rules

The brief's, and what this plan adds:

- Never touch production: the `otto-relay` and `otto-bots` services, `~/code/personal/otto` (main), its config and
  state (`~/.config/otto/config.toml`, `~/.config/otto/bots`, `~/.local/state/otto`), the stable app. Test on the
  emulator, never the owner's phone.
- Run every dev command with the dev environment. Kill dev processes only by their full path, never by `node` or
  `main.js`.
- **Never message, start or stop anything in the owner's own chats.** On the devbox, otto-device lists the owner's real
  Claude Code sessions. Send and start only in chats the session makes for testing, named `poc-test-…`, started in a
  scratch folder (`~/scratch/otto-poc-test`); stop and remove them when done (`claude stop <id>`, `claude rm <id>`).
- **On the devbox, `otto` on PATH is production's**, with production's config. A chat the dev otto-device starts there
  runs under Claude Code's background service, which may not pass the dev environment on to it (step 1's first check
  finds out). Until that check shows a started chat's `otto` reaching the dev relay, chats started on the devbox (the
  fake device's, in steps 2 and 3) get prompts that run no `otto` at all, and are checked with `claude agents --json`
  and `claude logs <id>`; notifications are tested only through chats on otto-poc, whose `otto` is the dev build.
- No Remote Control and no claude.ai sessions: chats start with `claude --bg` only, and a started chat must list as not
  remote.
- The repo is public: no secrets, tokens, personal names, emails or IPs in code, docs, tests or commits. Device tokens
  live in files outside the repo (0600); tests make fake ones. In docs, write `<tailnet>` for the tailnet's name.
- Commit in small steps on `poc-machines` and push as you go; end commit messages with
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Never merge into `dev` or `main`.
- Don't change Tailscale settings, AWS resources, or anything on the deploy box without the owner's word: step 4
  starts by asking. otto-poc is the POC's own machine: installing and configuring there is fine; stopping it is for
  the wake test only, once the wake is known to work.
- While working, run the tests for what changed (`npm test -w box/relay`, `-w box/device`, `-w box/bots`, `-w cli`);
  run the full suite once before pushing, in the background (`npm test > ~/.local/state/otto-dev/test.log 2>&1 &`).
- Hand emulator checks to the device-user agent, on a cheaper model, with a written test plan and the screenshots it
  should save; start the emulator for it (`sudo docker start emulator-ts emulator`) and stop it after
  (`sudo docker stop emulator emulator-ts`).
- Keep the docs current as each step lands: `docs/architecture.md` (the tunnel's lines, the box API, the CLI table),
  `docs/bots.md` (schedules on devices, the assistant on the hub), `install/config.example.toml`, `cli/README.md`, and
  a new `docs/devices.md` (setting up a device, from [Setting up otto-poc](#setting-up-otto-poc)).

### What only the owner can do

| # | What | Needed for | Until then |
|---|---|---|---|
| 1 | Log Claude Code in on otto-poc: `ssh -t ubuntu@otto-poc ~/.local/bin/claude`, then `/login` | chats on otto-poc (step 1) | otto-poc lists no chats, and `start` there fails with Claude's own "not logged in" |
| 2 | Confirm that the grid replaces the section menu (decision 8) | step 2 | build it there |
| 3 | Add otto-poc's instance to the deploy box role's `ec2:StartInstances` ([policy](#aws-the-wake-permission)), and OK stopping otto-poc for the test | the real wake (step 4) | wakes are tested with the command waker only |
| 4 | OK the deploy box changes of step 4: a folder, an image, a container on the host's network, ports 9434 and 9436 on its loopback | step 4 | stop after step 3 |
| 5 | Log Claude Code in inside the container | step 4 | the assistant can't answer |
| 6 | Optional: a dev Telegram bot for the assistant (@BotFather, `/newbot`), paired from their Telegram | Telegram in step 4 | the assistant has the voice and notifications; the tell goes to `notify` |
| 7 | Optional: an OpenAI API key for the assistant in the container, typed at `docker exec -it otto-assistant otto bot voice assistant --provider openai-realtime --key` | OpenAI's voice in step 4 | the assistant's voice is the phone's own speech (`provider: android`) |

Ask for 1 and 2 when step 1 starts, and for 3 to 7 before step 4.

## Step 1: devices and their chats, across the tailnet

Done when `dotto devices` on the devbox lists devbox and otto-poc with which are online, `dotto sessions
list|send|start --device otto-poc` work from the devbox, and `otto sessions … --device devbox` works from otto-poc.

### 1.1 The link

A device dials the relay's tunnel ports on the hub's tailnet address (`relay.tunnel_port` and `relay.pipe_port`: 9501
and 9502 for the dev relay), as the app does.

Control connection, lines of UTF-8 text ending in `\n`:

| Direction | Line | Means |
|---|---|---|
| device → relay | `device <name> <token> 1` | the first line (the app's is `hello …`); `1` is the link's version |
| | `info <json>` | what the device is (below); after `ok`, and again whenever it changes |
| | `dial <req> box` | a pipe of its own to the relay's box API, as the app's |
| | `ping` | every 30 s |
| relay → device | `ok` | accepted |
| | `no <reason>` | refused (`unknown device`, `wrong token`); then closed |
| | `open <pipe> sessions` | open a pipe to the device's chats API |
| | `open <pipe> bots` | open a pipe to otto-bots on the device (only a device with `serve_bots`: the assistant's container, step 4) |
| | `dialed <req> <pipe>`, `dialed <req> -` | the pipe it asked for, or none |
| | `bye <reason>` | the relay drops this link (`replaced` by a newer link with the same name, `removed`); then closed |
| | `ping` | every 30 s |

**Pipes** are the tunnel's: the relay sends `open <pipe> <service>`, the device connects to the pipe port and sends
`<pipe>\n` (24 hex digits, good once), and the connection is then the service's stream: HTTP/1.1 for `sessions`,
otto-bots' own bytes for `bots`. A pipe the device dials (`dial <req> box`) is the relay's box API, HTTP with the device
as the client.

**Online** means the control connection is up. Both ends ping every 30 s. The relay drops a link it hasn't heard from in
90 s, and the device drops and redials one it hasn't heard from in 90 s: a stopped EC2 or a sleeping laptop leaves a
half-open connection that TCP alone takes many minutes to notice. A clean stop closes the connection, and the device
shows offline at once. (Test knobs: `OTTO_DEVICE_SILENCE_MS` on the relay, `OTTO_DEVICE_PING_MS` on the device.)

**Redialling**: after 1 s, then 2, 4, 8, 15, and 30 s at most; back to 1 s after an `ok`. After `no …`,
`bye replaced` or `bye removed`, wait 60 s and log it loudly: a wrong or revoked token, or two machines with one name,
which would otherwise take the link from each other in a loop.

**`info`**:

```json
{"host": "otto-poc", "os": "linux", "arch": "arm64", "version": "abc1234", "agents": ["claude"], "cwd": "~/code",
 "bots": [], "services": [], "hubUrl": null, "serves": ["sessions"]}
```

`version` is the checkout's short commit (`git rev-parse --short HEAD` in the checkout, else `OTTO_VERSION` from the
environment, which the assistant's image sets, else `unknown`); `bots` the bots configured on the device
(`{name, running}`, read as `otto bot list` reads them); `services` and `hubUrl` what the device's config says it has
(the devbox: `files`, `terminal`, `desktop` and `status`, at its hub URL, so the app knows they're the ones it already
opens); `serves` the pipes it answers: `sessions` (unless `[device] chats = false`), and `bots` (with
`[device] serve_bots`). otto-device builds `info` again every 30 s, with its ping, and sends it when it differs from the
last one sent (a bot started or stopped).

### 1.2 How a device proves itself

- `otto devices add <name>`, on the hub, calls the relay's local API, which makes a token (32 random bytes, 64 hex
  digits), keeps only `sha256:<hex>` of it in the registry, and gives the token back this once. With `--token-out FILE`
  the CLI writes it to that file (0600) instead of printing it. It goes to the device's `[device] token_file` (0600)
  by `scp` over the tailnet.
- A device's name is 1 to 32 lowercase letters, digits and `-`, starting with a letter or digit, and not `all`
  (`--device all`): it goes into URLs, session ids (`<device>:<id>`) and the registry. The relay refuses others with
  `400`.
- On `device <name> <token> 1`, the relay hashes the token and compares it with the registry's with `timingSafeEqual`.
  An unknown name or a wrong token gets `no …`, a log line with the remote address, and the connection closed.
- The phone's token is never a device's, nor a device's the phone's: they come on different first lines and are
  checked against different stores.
- Only the hub adds, changes and removes devices: those routes are on the relay's local API (127.0.0.1) and never on
  the box API, so neither the phone nor a device can make devices or rotate tokens.
- `otto devices token <name>` makes a new token: the old one stops working and its link is dropped. `otto devices rm
  <name>` removes the device and drops its link (`bye removed`).
- Tailscale carries and encrypts it all, as for the phone; the tunnel ports listen on the hub's tailnet address only.

### 1.3 How the hub and the phone see devices

The relay keeps two files:

- **The registry**, `[devices] registry` (default `~/.config/otto/devices.json`; the dev relay's
  `~/.config/otto-dev/devices.json`), 0600, written through a temporary file and a rename:

  ```json
  {"devices": {
    "devbox":   {"token": "sha256:…", "added": "2026-12-09T10:00:00Z"},
    "otto-poc": {"token": "sha256:…", "added": "…", "wake": {"ec2": {"instance": "<instance-id>", "region": "<region>"}}},
    "hub":      {"token": "sha256:…", "added": "…", "hub": true}}}
  ```

  `wake` is `{"ec2": {instance, region}}` or `{"command": "…"}` (a shell command, for tests and later for
  Wake-on-LAN). `hub: true` marks the assistant's container: a device with no chats (the relay never asks it for a
  `sessions` pipe, and answers `409 hub is Otto's hub: it has no chats` on its sessions routes), left out of
  `--device all`, and with no column in the grid.
- **The state**, `[devices] state_file` (default `~/.local/state/otto/devices.json`; dev
  `~/.local/state/otto-dev/devices.json`): each device's `lastSeen`, `lastAddress` and last `info`, so an offline
  device still shows what it is. Written at connect and disconnect, on a new `info`, and at most once a minute for
  `lastSeen`.

A device, as the API gives it:

```json
{"name": "otto-poc", "state": "online", "since": "2026-12-09T10:02:11Z", "lastSeen": "2026-12-09T10:40:00Z",
 "hub": false, "wake": "ec2", "info": {"host": "otto-poc", "…": "…"}}
```

`state` is `online`, `offline`, or `waking` (a wake went out in the last 5 minutes and it hasn't connected yet); `since`
is when it entered that state. `wake` is the waker's kind (`ec2`, `command`) or `null`; only the local API gives the
whole setting.

Everyone reads the same list: the CLI on the hub from the local API, the phone and the devices from the box API. The
phone polls while the grid is open (step 2); nothing is pushed.

### 1.4 The relay's API

Added to the **local API** (127.0.0.1:`[relay] local_port`, on the hub only):

| Route | Does |
|---|---|
| `GET /devices` | `{devices: [device]}` |
| `GET /devices/<name>` | one device; `404` for an unknown name |
| `POST /devices` | body `{name, hub?, wake?}`: a new device; `{name, token}` (the token only here, once); `409` if it exists |
| `POST /devices/<name>/token` | a new token: `{name, token}`; the old one stops working and its link is dropped |
| `PATCH /devices/<name>` | body `{hub?, wake?}` (`wake: null` removes it): the device |
| `DELETE /devices/<name>` | removes it and drops its link |
| `POST /devices/<name>/wake[?dry=1]` | `200 {state: "online"}` when it's up; `202 {state: "waking", detail}`; `409` no wake set; `502` the waker failed (its reason); `503` otto-bots unreachable. Built in step 2 |
| `GET /devices/<name>/sessions[?all=1][&limit=N]` | its chats: `{sessions: [chat]}`, newest first; the relay asks the device with `since` = 3 days ago (`0` with `all`), as `otto sessions list` does here; `503` while it's offline; `409` for the hub |
| `POST /devices/<name>/sessions` | body `{text, cwd?, name?, model?, agent?}`: starts a chat: `{id, name, cwd, how: "started", detail}` |
| `POST /devices/<name>/sessions/send` | body `{chat, text}`: `{id, name, title, how: "live" \| "resumed", detail}` |
| `POST /send`, `GET /channels/…`, `/schedules…` | passed on to otto-bots, wherever it runs (step 4: on a device) |

A chat is `cli/src/sessions.ts`'s `AgentSession` as it is, `lastActive` in ms. The relay passes the device's status and
message through: `404 no session matches "x"`, `502` for what the device's adapter refuses. Time limits: 15 s for a
list, 70 s for a send or a start (resuming a stopped chat takes a few seconds). An offline device:
`503 otto-poc is offline (last seen 2h ago)`, and the same with `; otto devices wake otto-poc` when it can be woken.

Added to the **box API** (pipes the app and the devices dial):

- For the **phone**: `GET /devices`, `GET /devices/<name>`, `POST /devices/<name>/wake`, and the three
  `/devices/<name>/sessions…` routes. Everything it had stays as it is.
- For a **device**: the same, plus the local API's own routes (`/status`, `/show`, `/close`, `/phone/<cmd>`,
  `/browser/<id>/<cmd>`, `/sessions/<id>?title=` for tab groups, `GET` and `DELETE` on `/clips`) and otto-bots' routes
  (`/send`, `/channels/…`, `/schedules…`, `/voice/…`). Never: the admin routes above, the DevTools endpoints
  (`/s/<id>/json…` and its WebSocket), or `POST /clips` (the phone's). A browser session id from a device is
  `<device>:<id>` inside the relay (in `/browser/<id>/<cmd>`, `/sessions/<id>?title=`, and `session=` on `/close`
  and `/show`), so two machines' `default` sessions don't share a tab group.

The relay knows who dialled a box pipe: `serveBox` tags the socket with the peer from the `dial` event, and the request
handler reads it from `req.socket`.

### 1.5 The relay, file by file

- `box/relay/src/tunnel.ts`
  - `accept()`: a first line `device <name> <token> <version>` goes to a device check (a callback from `devices.ts`,
    given to the constructor) instead of the phone's token. Accepted: a `DevicePeer {kind: "device", name, sock,
    version, info, since, lastSeen}` in a new `devices: Map<name, DevicePeer>` (never in `phones`), `ok` written, a
    `device` event. A link already up under that name gets `bye replaced` and is closed.
  - A device's lines: `ping`, `info <json>` (a `device-info` event), and `dial` (the same code as the phone's,
    generalized to any peer). Nothing of a device's goes to the `line` event, which belongs to the browser.
  - On close: out of `devices` (if it's still that name's link), its waiting pipes rejected, a `device-gone` event.
  - `openPipe(peer, service)` takes either kind of peer. `phone()` is unchanged: it only ever looks at `phones`.
  - The ping timer pings devices too; a sweep every `min(15 s, silence / 3)` closes device links
    silent for `OTTO_DEVICE_SILENCE_MS` (90 000 by default), so a test's short setting is honoured too.
- `box/relay/src/devices.ts` (new): the registry and the state (load, save, `verify(name, token)`), the live links
  (from the tunnel's events), `list()` and `get()` as above, `add`, `token`, `set`, `remove`, `waking` (step 2), and
  HTTP to a device: one `PipeAgent` per linked device on its `sessions` pipes (one spare), and
  `request(name, method, path, body, timeoutMs)`. `serve(req, res, caller)` answers the `/devices…` routes; the admin
  ones only for `caller.kind === "local"`. `pipe(name, service)` and `agent(name, service)` for `bots` pipes (step 4).
- `box/relay/src/device.ts`: `PipeAgent` takes the peer, the pipe's service (`device` today) and how many spares, and is
  exported. The phone's `Device` builds it as before.
- `box/relay/src/api.ts`
  - The local API's request handler becomes `local(req, res, caller)`, used by the local server (`caller` local) and
    by box pipes a device dialled (`caller` that device): the `<device>:` prefix on browser session ids, and no
    DevTools routes for a device.
  - The local server: `/devices…` (devices.ts), then otto-bots' routes, then `local()`.
  - `serveBox`: the phone as today, plus its `/devices…` routes; a device: `/devices…`, otto-bots' routes, `GET` and
    `DELETE` `/clips`, then `local()`. WebSocket upgrades on `/voice/` for both.
  - Passing on to otto-bots (`voice()` and `voiceSocket()` today) goes through one helper that opens the connection:
    127.0.0.1:`[voice] port`, or a `bots` pipe to the device `[voice] device` names (step 4). `/send` and `/channels/`
    join `/voice/` and `/schedules`.
- `box/relay/src/config.ts`: `devicesFile` (`[devices] registry`), `devicesState` (`[devices] state_file`),
  `voiceDevice` (`[voice] device`, step 4).
- `box/relay/src/main.ts`: builds `Devices` and passes it to the tunnel, `serve` and `serveBox`.
- `box/relay/src/test/fake-device.ts` and `devices.test.ts` (new): a fake device that speaks the control lines and
  serves HTTP on the pipes it's asked for, with a handler the test gives.

### 1.6 otto-device (`box/device`, new)

A new workspace, `@otto/device`, bin `otto-device` (`dist/main.js`), added to the root `package.json`'s workspaces
after `cli` (`npm run build` builds them in that order, and it needs cli's types, which cli emits), and to
`install/link.sh` (its `chmod +x` and a link `otto-device`). Dependencies: `smol-toml`, and `@otto/cli` (`"*"`, as
`mcp` has it) for its sessions module.

- `src/config.ts`: the `[device]` section of `OTTO_CONFIG` (default `~/.config/otto/config.toml`):

  | Key | Default | Means |
  |---|---|---|
  | `name` | the host name | the device's name in the registry |
  | `relay` | (required) | the hub's tailnet name (or address) |
  | `port`, `pipe_port` | 9401, 9402 | the relay's tunnel ports |
  | `token_file` | `~/.config/otto/device-token` | this device's token |
  | `local_port` | none | where the CLI on this machine reaches the hub; leave it out on the hub itself |
  | `cwd` | `~/code`, or `~` without it | where new chats start |
  | `permission_mode` | `auto` | new chats' permission mode |
  | `hub_url`, `services` | none, `[]` | the files, terminal and desktop this machine serves, if any (the devbox's) |
  | `serve_bots` | `false` | otto-bots runs on this machine (at `[voice] port`) and is served to the relay over `bots` pipes: the assistant's container only (step 4) |
  | `chats` | `true` | `false`: no `sessions` pipes and no chats here (the assistant's container) |

- `src/link.ts`: the control connection: dial, `device …`, `ok` or `no`, `info`, pings, the silence check, redialling;
  `open` lines handed to `chats.ts` (and `bots.ts`); `dial("box")`, which asks the relay and returns the connected pipe;
  the link's state for `GET /link`.
- `src/chats.ts`: the chats API, an `http.Server` that never listens: each `sessions` pipe is handed to it
  (`server.emit("connection", socket)`, as `serveBox` does).

  | Route | Does |
  |---|---|
  | `GET /sessions?since=MS&limit=N` | `{sessions}`: `listSessions(since)`, newest first; the result kept 5 s, so polling phones don't each rescan the transcripts |
  | `POST /sessions` | body `{text, cwd?, name?, model?, agent?}`: `startSession(…)` |
  | `POST /sessions/send` | body `{chat, text}`: `deliver(chat, text)` |

  Errors: `404` when no chat matches, `409` with the candidates when several do (`resolve()`'s message), `502` with
  the adapter's reason for the rest.
- `src/proxy.ts`: when `local_port` is set, an HTTP server on 127.0.0.1 that answers `GET /link` itself
  (`{name, relay, state, since}`) and passes every other request to the relay over `box` pipes: an `http.Agent` whose
  `createConnection` is `link.dial("box")`, kept alive, bodies streamed both ways (long polls and APKs included). With
  the link down: `502 not linked to the hub (<relay>): <why>`.
- `src/bots.ts` (step 4): with `serve_bots`, a `bots` pipe joined to otto-bots at 127.0.0.1:`[voice] port` (default
  9336), bytes both ways.
- `src/main.ts`: config, link, proxy; `info` from the config, the version, the agents found (`claude` where the
  adapter looks for it: `CLAUDE_BIN`, else `~/.local/bin/claude`), and the bots (a new `botsSummary()` exported from
  `cli/src/bots.ts`: each bot's name, and whether it's running, from the same config folder and status files
  `otto bot list` reads); SIGTERM closes the link cleanly, so the relay marks it offline at once.

**How it answers list, send and start.** `cli/src/sessions.ts` stays the one implementation:

- `listSessions(since)` and `resolve(list, query)`: unchanged.
- `deliver(query, text)` (new): what `sendToSession` does after its header: resolve the chat, then the adapter's
  `send(id, text)` with the text as given. A live chat gets it through its peer inbox; a stopped one is continued with
  `claude --bg --resume <id> <text>`; a claude.ai chat with no process on the device is refused, as today.
- `header(from)` (new): `[From <from> via Otto. Reply to the user with: otto send otto_voice "…"]`.
  `sendToSession(config, query, text)` becomes `deliver(query, header(sender(config)) + "\n\n" + text)`: the same
  behaviour as now. Whoever sends or starts composes the header: the CLI from its `sender()`, for `otto sessions send`
  and `otto sessions start` alike; the app the same way; the scheduler writes its own preamble instead. So the chat
  sees who it's really from, and the device adds nothing to either.
- `startSession({text, cwd, name, model, agent, permissionMode})` (new): the adapter's `start`, with the text as
  given. `otto sessions start` sends `header(sender(config)) + "\n\n" + text`, to this machine's or the device's API.
- `cli/package.json` exports `"./sessions": "./dist/sessions.js"` beside `"."`.

`adapters/claude/sessions.mjs` gets `start({text, cwd, name, model, permissionMode})`: a new UUID, then
`claude --bg --session-id <uuid> --permission-mode <mode> [-n <name>] [--model <model>] <text>` in `cwd` (`~` expanded,
created if missing), with `CLAUDECODE` and `CLAUDE_CODE_*` removed from the environment (as `schedules/agents.ts`
does) and the caller's `OTTO_CONFIG`, `OTTO_BOTS_CONFIG` and `OTTO_BOTS_STATE` kept, a 60 s limit, and
`{id: <uuid>, how: "started", detail: <what claude printed>}` back. Never `--remote-control`.

Check this first, as the step's first task, with one chat named `poc-test-check` in `~/scratch/otto-poc-test` on the
devbox:

1. That `--bg` and `--session-id` work together, that `claude agents --json` then shows the session, and that
   `~/.claude/sessions/<pid>.json` carries that id. If `--session-id` isn't taken with `--bg`, start without it and
   find the new session in `claude agents --json` by its name and folder (so `start` always passes `-n`, defaulting
   to `poc <time>`).
2. Which environment the chat's commands get: start it with a marker
   (`OTTO_POC_MARK=1 OTTO_CONFIG=~/.config/otto/dev.toml claude --bg … 'Run env | grep -E "^(OTTO_|PATH=)" and end.'`)
   and read `claude logs <id>`. If the marker isn't there, Claude Code's background service gives chats its own
   environment, not the caller's: a devbox chat's `otto` is then production's (see Rules), and `start` can't change
   it.

Then stop and remove the chat, and note both answers in the adapter's comment.

### 1.7 The CLI, the voice's tools, the instructions

- `cli/src/lib.ts` `loadConfig()`: where the relay and otto-bots are.
  - `relay`: `http://127.0.0.1:` `[device] local_port` when set (a device: its link), else `[relay] local_port`.
  - `bots`: otto-bots on this machine when it runs here, else the relay, which passes its routes on. It runs here on
    the hub unless `[voice] device` is set, and on a device only when `[device] serve_bots` is true; either way at
    `[voice] port`.
  - On a device, "the relay isn't running" becomes "otto-device isn't running (expected at …); start it with: sudo
    systemctl start otto-device".
- `cli/src/devices.ts` (new) and `cli/src/main.ts`:

  ```
  otto devices [--json]                     the devices: online or not and since when, host, agents, version, wake
  otto devices add <name> [--hub] [--wake-ec2 <instance-id> --region <region> | --wake-command <cmd>] [--token-out F]
  otto devices set <name> [--hub | --no-hub] [--wake-ec2 <id> --region <r> | --wake-command <cmd> | --no-wake]
  otto devices token <name> [--token-out F]  a new token; the old one stops working
  otto devices rm <name>
  otto devices wake <name> [--dry-run]       start a device that's down, if it can be woken (step 2)
  otto sessions list [--device <name>|all] [--all] [--limit N] [--json]
  otto sessions send [--device <name>] <chat> [text]
  otto sessions start [--device <name>] [--cwd DIR] [--name N] [--model M] [text]   a new chat, in the background
  ```

  `add`, `set`, `token` and `rm` work on the hub only; elsewhere they say so. Without `--device`, `sessions` is this
  machine's chats, as now; when that list is empty and there are devices, it says `otto sessions list --device all`.
  `--device all` asks every online device that isn't the hub, in parallel, and adds a DEVICE column (offline ones get
  a line at the end: `otto-poc: offline, last seen 2h ago`). With `--device`, `--cwd` is passed as it is (a path on
  that device), never resolved here. `parseArgs`' booleans gain `hub`, `no-hub`, `no-wake`, `dry-run`. `otto status`
  on a device adds a line for its link (`GET /link`). The help text gets all of it.
- `cli/src/sessions.ts` `botSessions()` also reads the bots in the default folder (`~/.config/otto/bots`) when
  `OTTO_BOTS_CONFIG` points elsewhere. A dev instance on a machine that has production's bots (the devbox) then never
  lists their conversations, so nothing can message or resume them.
- `box/bots/src/channels/voice/sessions.ts`, the voice's chat tools, take a device:
  `list_chats({device?, all?})` runs `otto sessions list --device <device or all> --limit 20 [--all]`, and
  `message_chat({device, chat, text})` runs `otto sessions send --device <device> <chat>` (the text on stdin). Their
  descriptions, and the chats line of `PROMPT` in `channels/voice/openai.ts`, say the chats are on the user's computers
  ("devices", like devbox), that list_chats names each one's device, and that message_chat needs it.
  `src/test/voice.test.ts` follows.
- `adapters/instructions.md` gains a bullet: the user's other machines are devices (`otto devices`); their chats are
  `otto sessions list|send|start --device <name>`; for heavy work on another machine, start a chat there.

### 1.8 Configs

The dev relay's and the devbox's device, added to `~/.config/otto/dev.toml` (outside the repo):

```toml
[devices]
registry = "~/.config/otto-dev/devices.json"
state_file = "~/.local/state/otto-dev/devices.json"

[device]
name = "devbox"
relay = "claude-devbox.<tailnet>.ts.net"     # the dev relay listens on this machine's tailnet address
port = 9501
pipe_port = 9502
token_file = "~/.config/otto-dev/device-token"
cwd = "~/code"
hub_url = "https://claude-devbox.<tailnet>.ts.net:8446"   # the same as [phone] hub_url
services = ["files", "terminal", "desktop", "status"]
# no local_port: the CLI here talks to the relay itself
```

otto-poc's is in [Setting up otto-poc](#setting-up-otto-poc). `install/config.example.toml` gets `[devices]`,
`[device]` and `[voice] device`, commented, with these meanings.

`install/otto-device.service` (new):

```ini
# A device's link to the Otto hub (box/device). Copy to /etc/systemd/system/, set User and the path, then
# systemctl enable --now otto-device. Its config is [device] in ~/.config/otto/config.toml.
[Unit]
Description=Otto device: this machine's chats, for the phone and the assistant, through the Otto hub
After=network-online.target tailscaled.service
Wants=network-online.target

[Service]
User=ubuntu
# claude and otto are found on this PATH.
Environment=PATH=/home/ubuntu/.local/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=/usr/bin/node /home/ubuntu/otto/box/device/dist/main.js
Restart=always
RestartSec=3
# Chats it starts (claude --bg) belong to Claude Code's own background service: a restart of this one leaves them be.
KillMode=process

[Install]
WantedBy=multi-user.target
```

### 1.9 Tests

Automated (run with `npm test -w box/relay` and `-w box/device`; the device's tests need the relay built):

| Test | Correct |
|---|---|
| relay: `POST /devices {name: "alpha"}` | `{name, token}`; the registry is 0600 and holds `sha256:` and no token |
| relay: a wrong token, an unknown name | `no wrong token` / `no unknown device`, closed; alpha offline in `GET /devices` |
| relay: the right token | `ok`; alpha online, with its `info` |
| relay: `GET /devices/alpha/sessions`, `POST …/sessions/send` | the fake device's answer and status pass through; the body reaches it as sent |
| relay: the fake closes; a fake that stops pinging (`OTTO_DEVICE_SILENCE_MS=1500`) | offline at once; offline within 2 s (the sweep runs every 500 ms at that setting) |
| relay: a second link with alpha's token | the first gets `bye replaced` and is closed |
| relay: `DELETE /devices/alpha`; `POST /devices/alpha/token` | `bye removed`; the old token is refused afterwards |
| relay: `POST /devices` with the names `all`, `Alpha`, `a/b` | `400` each |
| relay: box API from a fake phone and from the fake device | the phone reads `GET /devices` and gets `404` on `POST /devices`; the device gets `/status`, `503` on `POST /phone/info` (no phone), `404` on `POST /devices` and `/s/x/json/version` |
| relay: a device linked, no phone | `POST /show` still `503` (a device is never taken for the phone); the existing tests all pass |
| device e2e: a fake `~/.claude` (`HOME` set to a temp folder: a running session record with the test's own pid and `procStart`, transcripts) | `GET /devices/t1/sessions` lists them: the running one `idle`, the other `not running` |
| device e2e: send to the running one | the test's fake inbox (a unix socket, with the key file the adapter looks for) gets the auth line and a user message with the text |
| device e2e: send to a stopped one; start (`CLAUDE_BIN` a fake that records its arguments and folder) | `--bg --resume <id> <text>` in the transcript's folder; `--bg --session-id <uuid> --permission-mode auto -n <name> <text>` in the given folder, and that uuid back |
| device e2e: the proxy (a device with `local_port`) | `otto devices` through it lists t1 online; `otto send notify hi` reaches a fake otto-bots on the relay's `[voice] port` |
| device e2e: stop otto-device; restart the relay | `503 t1 is offline …`; linked again within 3 s |
| device e2e: a bot's session in the default bots folder (under the test's `HOME`), `OTTO_BOTS_CONFIG` elsewhere | that session isn't in t1's list |

By hand, on the devbox (dev relay, dev otto-bots and the devbox's otto-device running) and otto-poc (set up as below):

| # | Do | Correct |
|---|---|---|
| 1 | `dotto devices` | devbox and otto-poc online, with host, `claude`, and each one's commit |
| 2 | `dotto sessions list --device devbox` and `dotto sessions list` | the same rows |
| 3 | `dotto sessions start --device otto-poc --cwd '~/scratch/otto-poc-test' --name poc-test-1 'Run hostname and uptime, then tell me with: otto send notify "<what you found>"'` | an id at once; `ssh ubuntu@otto-poc claude agents --json` lists it; a notification on the emulator from otto-poc within a minute |
| 4 | `dotto sessions list --device otto-poc` | poc-test-1, busy then idle, not remote |
| 5 | `dotto sessions send --device otto-poc poc-test-1 'Now run df -h / and tell me the same way'` | `sent …, live`; the next notification |
| 6 | on otto-poc: `otto devices`, `otto sessions list --device devbox --limit 3` | the same list as on the devbox; the devbox's newest three chats |
| 7 | on otto-poc: `otto phone info` and `otto status` | the emulator's info; the phone's links, and the link's own line |
| 8 | `ssh ubuntu@otto-poc sudo systemctl stop otto-device`, then `dotto devices` and `dotto sessions list --device otto-poc` | offline within 2 s; `otto-poc is offline (last seen …)`. Start it again: online within 5 s |
| 9 | a wrong token on otto-poc | the relay's log says refused; otto-device's log says the relay refused its token, and retries after 60 s; offline in `dotto devices` |
| 10 | `systemctl status otto-relay otto-bots`; production `otto sessions list` | unchanged and running; works as before |

Clean up after: `claude stop` and `claude rm` the `poc-test-…` chats on both machines.

### 1.10 Commits

1. `relay: devices on the tunnel: their links, the registry, /devices on the local API` (tunnel.ts, devices.ts,
   device.ts, config.ts, main.ts, tests).
2. `cli: otto devices; sessions list|send|start --device; a chat's start in the Claude adapter`.
3. `device: otto-device, a device's link to the hub: its chats, and the hub for the CLI here` (box/device, tests, and
   `package-lock.json` as `npm install` rewrites it: `npm ci`, here and in step 4's image, needs it to match).
4. `relay: the box API for devices (the local API's routes, otto-bots' routes)`.
5. `voice: the chat tools take a device; instructions: devices`.
6. `install: otto-device.service, link.sh, config.example.toml; docs: devices`.

## Step 2: the grid on the phone

Done when the section menu has become the grid on Otto Dev, on the emulator, with a column per device, live chats,
offline devices dimmed, new chats and messages sent from it, and a device that's down woken from it. The waker
([3.3](#33-the-waker)) is built in this step, as the Wake button needs it; step 3's schedules use it.

### 2.1 Layout

The menu that drops down from the top bar's section icon becomes a wider panel: the screen's width less 8 dp each side,
at most 80% of its height, under the bar as now. On top, one row of chips for what belongs to the phone and the hub;
under it, one column per device.

```
┌──────────────────────────────────────────────────┐
│ ▣ Artifacts   ◎ Browser 3   ⧉ Clipboard   ◷ Schedules │
├────────────────────────┬─────────────────────────┤
│ ● devbox               │ ● otto-poc              │
│   online · 1 busy      │   online                │
│ CHATS                  │ CHATS                   │
│ ◉ otto-site      busy  │ ○ poc-test-1       3m   │
│ ○ notes           12m  │ + New chat              │
│ ○ cc-mobile        1d  │                         │
│ + New chat             │ BOTS                    │
│ BOTS                   │ none                    │
│ ● portfolio            │ SCHEDULES               │
│ SCHEDULES              │ poc-start   18:30       │
│ morning         08:00  │                         │
│ ▤ Files    ▸ Terminal  │                         │
│ ▢ Desktop  ◔ Status    │                         │
└────────────────────────┴─────────────────────────┘
```

- **Columns**: 160 dp wide, 8 dp apart; two fit a 360 dp phone. More scroll sideways, the next one peeking in. The
  whole grid scrolls up and down as one. Online devices first, then offline, each in the registry's order. Hub
  devices (`hub: true`) get no column.
- **Header**: a dot (online: filled; offline: hollow; waking: a small spinner) and the name; under it
  `online`, `online · 2 busy`, `offline · 2h`, `waking…`.
- **Chats**: up to 6, running ones first, then by last activity; a state mark (busy: filled, in the theme's accent;
  idle: filled grey; not running: hollow), the name or title on one line, and its age, or `busy`. `More…` when there are
  more (all of them in a list in the same panel). `+ New chat` when the device is online. Empty: `No chats in the last 3
  days`.
- **Bots**: from `info.bots`, a dot for running. `none` when there are none.
- **Schedules**: those aimed at this device (step 3), name and next time. Tapping one opens the Schedules section
  showing that device's.
- **Tools**: Files, Terminal, Desktop, Status (the Devbox section), only in the column of the device whose `hubUrl`
  is the pairing's hub URL: those sections are bound to it today. When no device matches (the devbox isn't linked), the
  four go back into the top row, so nothing becomes unreachable.

### 2.2 States

| State | Shows |
|---|---|
| Opening | the last grid at once (from `Store`, key `grid`), refreshed behind it, with a thin progress line under the chips |
| Online | full strength; chats can be tapped |
| Offline | the column at 40% opacity; `offline · <since>`; the chats as last seen, not tappable (a tap says `otto-poc is offline`); a **Wake** button when `wake` is set, else `can't be woken from here` in small type |
| Waking | the header's spinner and `waking…`, from the tap (or the relay's `waking` state) until it's online; when the relay's `waking` ends without it (5 minutes, the same as the schedules' wait): `didn't come up`, and the button again |
| Chats can't be listed | the column as online, with the error in the chats' place (`couldn't list chats: …`) |
| No link to the box | the cache, dimmed, under a line: `Not connected to the box` |
| No devices | one line: `No devices yet. On the box: otto devices add <name>` |

While the panel is open it refreshes every 10 s: `GET /devices` and `/schedules`, then each online device's chats in
parallel (15 s limit each, so a slow device doesn't hold the others).

### 2.3 What a tap does

- A chip, or a tool: that section, as the menu does now (the viewer parked or closed the same way).
- A chat: the panel shows the chat instead of the grid: its name, title, device, folder, state, age, `remote` if it
  is; a text field (first, so the keyboard never covers it) and **Send**, which sends `[From the user, in the Otto app,
  via Otto. Reply to the user with: otto send otto_voice "…"]` and the text. Then `Sent (live)` or `Sent (resumed in
  the background)` and back to the grid; on an error, the device's words in the sheet (a claude.ai chat with no
  process is refused, as from the CLI).
- **+ New chat**: the first message (several lines, required), the folder (the device's `info.cwd` filled in), a name
  (optional); **Start** sends the same header and the text. Then `Started on otto-poc` and the grid, with the new chat
  in it.
- **Wake**: `POST /devices/<name>/wake`, then Waking.
- A long press on a chat: `otto sessions send --device <device> <id> ""` on the clipboard, for a chat elsewhere.

The grid's items are tapped. Dragging from the section icon onto an item and letting go, which the menu allows now
(`menuItemAt`), isn't carried over.

### 2.4 Files

- `android/app/src/main/java/io/github/otto/ui/Devices.kt` (new):
  - `DeviceItem` (name, state, since, lastSeen, hub, wake, and from `info`: host, agents, cwd, bots, services,
    hubUrl), `ChatItem` (device, id, name, title, cwd, lastActive, state, remote; `label` = name, else title, else
    `(untitled)`).
  - `DevicesApi`, blocking calls off the main thread on `Clips.client()` (`http://otto-relay`, the box API through the
    tunnel), as `SchedulesApi` does: `list()`, `chats(device, limit)`, `start(device, text, cwd, name)`,
    `send(device, chat, text)`, `wake(device)`. `start` and `send` can take the relay's 70 s, more than the client's
    60 s read limit: those two use `Clips.client().newBuilder().readTimeout(90, TimeUnit.SECONDS).build()`.
  - `DevicesModel`: the devices, chats by device, errors by device, schedules by device; `shown(on)` starts and stops
    the 10 s refresh; the `Store` cache.
  - `DeviceGrid(model, …)` and its chat and new-chat views, in Compose with `OttoTheme`'s colours.
- `android/app/src/main/java/io/github/otto/Screen.kt`: `onPress(title) { sectionMenu() }` becomes `deviceGrid()`: the
  grid as a `compose.view(ctx, ops) { … }` in `showMenu(view, width, typing = true)`, with the model shown while the
  dialog is. The section click logic in `sectionMenu()` moves into `openSection(i)`, used by the chips and tools.
- `android/app/src/main/java/io/github/otto/ui/Schedules.kt`: `ScheduleItem` gets `device` and `chat`, `RunItem`
  `device`, `woke` and `told`; a row shows `on otto-poc` (or `on devbox → notes`); the `offline` status has its
  colour; `SchedulesModel` gets a device filter, shown as a chip with × at the top. (The fields arrive in step 3;
  until then they're empty.)
- The waker, all of [3.3](#33-the-waker): `box/bots/src/wake.ts`, `POST /wake` in `box/bots/src/local.ts`, the relay's
  wake route and `waking` state, `otto devices wake`, and `@aws-sdk/client-ec2` in `box/bots/package.json` (with
  `package-lock.json`).

No change to the tunnel or the app's other parts: everything goes through the box API's pipes.

### 2.5 Tests

Build `cd android && ./gradlew :app:assembleDebug`, install `app/build/outputs/apk/debug/app-debug.apk` on the emulator
(`adb -s 127.0.0.1:5556 install -r …`), paired with the dev relay as now. The device-user agent runs these and saves a
screenshot of each:

| # | Do | Correct |
|---|---|---|
| 1 | tap the handle, then the section icon | the chips row, and the devbox and otto-poc columns with their chats; devbox's column has the four tools |
| 2 | each chip and each tool | its section opens, as from the old menu |
| 3 | `ssh ubuntu@otto-poc sudo systemctl stop otto-device`, wait 15 s with the grid open | otto-poc's column dims: `offline · just now`, `can't be woken from here` |
| 4 | the fake device (below), down; tap Wake in its column | `waking…`, then online within seconds; `pkill -f 'box/device/dist/main.js fakepoc'` and it dims again |
| 5 | + New chat on otto-poc: `Say hi with otto send notify "hi from the grid"` | `Started on otto-poc`; the notification on the emulator; the chat in the column |
| 6 | tap that chat, send `Now say bye the same way` | `Sent (live)`; the second notification |
| 7 | with the grid open, stop the dev relay (`pkill -f 'otto-dev/box/relay/dist/main.js'`); close the grid and open it again; start the relay again | the grid dims under `Not connected to the box`; it opens again from the cache, dimmed; live again within about 30 s of the relay's return |
| 8 | the grid at 360 dp wide (the emulator's width setting) | two columns, no text cut but the ellipsized titles |

**The fake device**, here and in step 3: a second otto-device on the devbox, named `fakepoc`, with a config of its own
outside the repo, `~/.config/otto-dev/fakepoc.toml` (`[device]`: `name = "fakepoc"`, the dev relay's address and ports,
`token_file = "~/.config/otto-dev/fakepoc-token"`, `cwd = "~/scratch/otto-poc-test"`, no `local_port`). Register it
with its waker:

```sh
dotto devices add fakepoc --token-out ~/.config/otto-dev/fakepoc-token --wake-command 'setsid env OTTO_CONFIG=$HOME/.config/otto-dev/fakepoc.toml node $HOME/code/personal/otto-dev/box/device/dist/main.js fakepoc >> $HOME/.local/state/otto-dev/fakepoc.log 2>&1 < /dev/null &'
```

It's down until the waker (the dev otto-bots, on the devbox) runs that command. The `fakepoc` argument is ignored by
otto-device and only marks the process: `pkill -f 'box/device/dist/main.js fakepoc'` takes it down again without
touching the devbox's own otto-device. Its chats run on the devbox, so their prompts run no `otto` (see Rules).

## Step 3: schedules on the hub, aimed at a device

Done when a schedule aimed at otto-poc starts a chat there at its time, messages a chat when it names one, and, when
otto-poc is down, wakes it (with a waker that works) or tells the owner.

### 3.1 The format

A schedule stays a file, `~/.config/otto/schedules/<name>.json` (the dev one's in `~/.config/otto-dev/schedules`), with
these new fields:

| Field | Means |
|---|---|
| `device` | where it runs. Without it, a headless session where otto-bots runs, as now |
| `chat` | with `device`: the chat (its id or name on that device) to message. Without it, a new chat is started |
| `chatName` | a new chat's name (`claude -n`); default `<schedule> <date>`. Not `name`: a schedule's view (`ScheduleView`) already has `name`, the schedule's own |
| `wake` | `false`: never wake the device, tell the owner instead; default true |

`prompt` is the new chat's first message, or the message; `cwd`, `agent` and `model` are a new chat's (`cwd` is a path
on the device, left as written); `timeout` is only for headless runs. Timing (`at`, `every`, `cron`, `once`) is as now.

```json
{"at": "08:00", "every": "weekday", "device": "otto-poc", "chatName": "morning tests", "cwd": "~/code/app",
 "prompt": "Pull, run the tests, and tell me on Telegram only if something fails.", "since": 1765184400000}
{"cron": "0 23 * * *", "device": "devbox", "chat": "notes", "prompt": "Time for tonight's summary.", "since": 1765184400000}
```

Since 2026-12-16 a device schedule with neither `chat` nor `chatName` is not a chat at all: the scheduler posts it to
the device's `/runs` (`box/device/src/runs.ts`), the device runs the agent headless (`cli/src/headless.ts`, the same
`claude -p` the scheduler uses beside itself) and the scheduler asks `GET /runs/<id>` every 10 s until it ends or the
schedule's timeout passes (then `POST /runs/<id>/stop`). The run's record is the agent's own outcome and last words,
with the transcript as `<device>:<path>`. A run left going when the scheduler stops is picked up when it starts again.
A device whose Otto answers 404 to `/runs` (older) gets a new chat named `schedule <name>`, as before. `/runs` is
for machines the relay names (the scheduler's own box, or the assistant's container as device `hub`), never the app.

On the CLI (`cli/src/schedules.ts`):
`otto schedule add|edit <name> … [--device D] [--chat C] [--chat-name N] [--no-wake]`; with `--device`, `--cwd`
isn't resolved here. `list` says `on otto-poc` (run there with no chat), `on otto-poc (new chat)` or
`on devbox → notes`; `show`
adds `device:` and `wake:` lines; `runs` adds `on otto-poc`, `woke otto-poc`, `told on notify`. Adding or editing one
whose device the relay doesn't know fails: `no device "x" (otto devices)`.

A run's record (`runs.jsonl`) gets `device`, `chat`, `woke` (true when it had to be woken) and `told` (the channel the
owner was told on), and one more status, `offline`: it didn't run because the device was down, and the owner was told.
`session` is the chat's id on the device; there's no `transcript` (it's on the device). `offline` runs don't count
towards the three-failures notification: the owner has been told each time.

### 3.2 The run: dispatch, wake or tell

When a device schedule comes due (the guards are as now: one run at a time, missed after 5 minutes):

```
 scheduler ── GET /devices/otto-poc ──────────────▶ relay           online → dispatch
                                                                    unknown → failed: no device
 offline, wake set, schedule's wake not false:
 scheduler ── POST /devices/otto-poc/wake ─────────▶ relay ── POST /wake {device, wake} ──▶ otto-bots' waker
                                                     relay: otto-poc waking            ec2: StartInstances
            ◀─ 202 waking ──────────────────────────                                    command: sh -c, 60 s
 every 5 s, up to [schedules] wake_wait_minutes (5):  GET /devices/otto-poc
            online → dispatch (the run's woke: true)
            not by then → tell: "was woken at 08:00 but didn't come online within 5 min"    → offline
 offline, and no wake (or wake false, or the wake failed):
            tell: "otto-poc is offline (last seen …) and can't be woken from here"            → offline
 dispatch:
   no chat → POST /devices/otto-poc/sessions       {text: preamble + prompt, cwd, name: chatName, model, agent}
   chat    → POST /devices/otto-poc/sessions/send  {chat, text: preamble + prompt}
            → ok (session: the chat's id), or failed with the device's reason
```

A schedule without `cwd` leaves it out of the start, and the device uses its own `[device] cwd`. A device already
`waking` (a Wake from the grid, or another schedule's run) is waited for the same way, without a second wake, and the
run's `woke` stays unset.

The preamble, for a new chat: `[Scheduled run of "<name>" (run <id>), <when> (<time zone>), started on <device> by
Otto's hub. Nobody is watching this chat. To reach the user, use otto send (otto send telegram|otto_voice|notify "…",
see otto help), on whichever channel the task calls for. If nothing is worth telling them, say nothing and end.]`. For a
message: `[From the schedule "<name>" (run <id>) via Otto, <when>. To reach the user, use otto send …]`. The Claude
adapter's title reading strips `[Scheduled run of …]` as it strips `[From … via Otto.…]`, so the chat's title is the
prompt's.

**Telling** goes out on `[schedules] tell` (`telegram` by default; add `tell = "notify"` under `[schedules]` in
`dev.toml`, as the dev assistant has no Telegram), through otto-bots' own `send()`, as `schedule <name> (run <id>)`,
so it's in that channel's log:

- `Schedule "morning" didn't run: otto-poc is offline (last seen 23:14 yesterday) and can't be woken from here. Next:
  tomorrow 08:00.`
- `Schedule "morning" didn't run: otto-poc was woken at 08:00 but didn't come online within 5 min. Next: …`
- `Schedule "morning" didn't run: otto-poc is offline and waking it failed: <reason>. Next: …`

(`Next:` is left out for a one-time schedule.) When no running bot has Telegram, the tell falls back to `notify`.

### 3.3 The waker

Built in step 2, for the grid's Wake button; the schedules use it in this step.

- `box/bots/src/wake.ts` (new): `wake(device, setting, dryRun)`.
  - `command`: `/bin/sh -c` with a 60 s limit; exit 0 is woken; otherwise the reason is its last stderr line.
  - `ec2`: `StartInstances` for the instance in its region, with `@aws-sdk/client-ec2` (a new dependency of box/bots,
    imported only when an EC2 wake happens) and the SDK's default credentials (on the deploy box: its instance role,
    through the instance metadata). `dryRun` asks with `DryRun: true`: `DryRunOperation` means allowed. Returns
    `stopped → pending`, or `already running`.
- `box/bots/src/local.ts`: `POST /wake`, body `{device, wake, dryRun?}`: `{ok, detail}`, or `502` with the reason. It's
  on 127.0.0.1 only, and the relay is its only caller.
- The relay (`devices.ts`): `POST /devices/<name>/wake` as in 1.4: forwards the device's setting to otto-bots'
  `/wake`, and marks it `waking` for 5 minutes, or until it links.
- On the devbox (steps 1-3) nothing has AWS access: an `ec2` wake fails with the SDK's credentials error, and the run
  tells the owner. That's expected, and the real wake is step 4's.

### 3.4 Files

- `box/bots/src/schedules/store.ts`: the new fields; `RunStatus` gets `offline`.
- `box/bots/src/schedules/agents.ts`: `Outcome.status` gets `offline`, and `Outcome` the optional `device`, `chat`,
  `woke` and `told`.
- `box/bots/src/schedules/dispatch.ts` (new): the device run above, shaped like a launcher: it returns a `Running`
  (`done`, a promise of the `Outcome`; `stop()`, which ends a wake's wait at once as `failed`, `stopped`).
- `box/bots/src/schedules/runner.ts`: `fire()` calls `dispatch` instead of a launcher when the schedule has a
  `device`, so it's still one run at a time through `going`, and `done` copies the new fields into the run's record;
  `SchedulerDeps` gets `hub` (below), `tell(text, by)` and `wakeWaitMs`; `preamble()` gets the device variants;
  `warn()` leaves `offline` runs out, as it does `skipped` and `missed`.
- `box/bots/src/hub.ts` (new): the relay's API for otto-bots, on `http://127.0.0.1:<relay port>`: `device(name)`,
  `wake(name)`, `start(name, body)`, `send(name, body)`.
- `box/bots/src/local.ts`: the new fields in `shaped()` (`chat` and `chatName` only with `device`; `wake` a
  boolean), the device checked with the relay on add and edit (`/wake` is step 2's).
- `box/bots/src/main.ts`: the relay's port is `[device] local_port`, else `[relay] local_port` (the same rule as the
  CLI's, for the container); `[schedules] tell` and `wake_wait_minutes`; the scheduler's new deps.
- `cli/src/schedules.ts`: `fields()` takes `--device`, `--chat`, `--chat-name` (as `chatName`) and `--no-wake` (as
  `wake: false`), and leaves `--cwd` as written when there's a `--device`; the lines above; `BOOLEAN` gets `no-wake`.
- `adapters/claude/sessions.mjs`: the title strip.
- The waker: step 2's (3.3).
- The app's Schedules section: from step 2.

### 3.5 Tests

Automated, in `box/bots/src/test/schedules.test.ts`, with a fake relay (an HTTP server whose devices go online,
offline and waking as the test says, and which records starts, sends and wakes) and the fake clock:

| Test | Correct |
|---|---|
| due, device online, no chat | one start: the preamble and prompt, the folder, the name; the run `ok` with the chat's id |
| due, with a chat | one send, `{chat, text}` |
| offline, no wake | one tell, with the last-seen time and the next run; the run `offline`, `told` |
| offline, wake set; the fake links after two polls | a wake, then the start; the run `ok`, `woke` |
| offline, wake set, never links (a short wake wait) | the tell `didn't come online`; `offline`, `woke`, `told` |
| the wake answers `502` | the tell with its reason |
| the schedule's `wake: false`, wake set | no wake; the tell |
| unknown device | `failed`, `no device` |
| due again while waiting on a wake | `skipped` |
| three `offline` runs | no failures notification |
| `POST /schedules` with an unknown device; `--device` with `--cwd ~/x` | `400 no device`; the folder kept as `~/x` |
| `POST /wake` with a command that touches a file; one that fails | `{ok}` and the file; `502` and its stderr |
| a headless schedule (no device) | runs as before (the existing tests pass) |

By hand on the devbox (dev relay, dev otto-bots with `tell = "notify"`, the devbox's otto-device, otto-poc linked;
the emulator on for notifications):

| # | Do | Correct |
|---|---|---|
| 1 | `dotto schedule add poc-start --device otto-poc --once "<in 2 min>" --chat-name poc-test-sched --prompt 'Run hostname, then otto send notify "scheduled hello from <hostname>"'` | at the time: a new chat on otto-poc; the notification; `dotto schedule runs poc-start`: `ok`, the chat's id, `on otto-poc` |
| 2 | the same with `--chat poc-test-1` | the message reaches poc-test-1; `ok` |
| 3 | stop otto-device on otto-poc; schedule one in 2 minutes | the notification `Schedule "…" didn't run: otto-poc is offline …`; the run `offline`, `told on notify` |
| 4 | step 2's fake device, down: `dotto schedule add poc-wake --device fakepoc --once "<in 2 min>" --chat-name poc-test-wake --prompt 'Run hostname and end.'` | the waker runs its command; fakepoc links; `claude agents --json` on the devbox shows poc-test-wake in `~/scratch/otto-poc-test`; the run `ok`, `woke` |
| 5 | `dotto devices set otto-poc --wake-ec2 <instance-id> --region <region>`; `dotto devices wake otto-poc --dry-run` | refused with the SDK's credentials error (the devbox has no AWS access): the tell path is what runs here |
| 6 | the app's Schedules section | each schedule's device; the `offline` and woken runs |

Clean up the test chats, and the fake device once step 3 is done (`pkill -f 'box/device/dist/main.js fakepoc'`,
`dotto devices rm fakepoc`).

## Step 4: the assistant in its container on the deploy box

Done when the dev assistant runs in a container on the deploy box, answers the phone's voice and (if the owner made a
dev bot) Telegram, lists and messages chats and starts new ones on devbox and otto-poc, runs the schedules, and wakes
otto-poc when it's down.

Ask the owner first (owner actions 3 to 7). Nothing on the deploy box changes before their word.

### 4.1 What moves

The dev otto-bots (the bot `assistant`, its voice, the schedules, the waker) moves from the devbox into a container on
the deploy box. The relay stays on the devbox. The container links to the relay as the device `hub` (made with
`--hub`: no chats, no column in the grid), and both directions go through that link:

- **Out**, from the container: the assistant's `otto …` commands, the scheduler's calls (`hub.ts`) and otto-bots'
  notifications reach the relay through the container's otto-device (`[device] local_port`), which passes them on
  over `box` pipes. So the assistant still drives the phone and its browser (`otto phone`, `otto browser`, `otto
  show`), lists the devices and dispatches to them.
- **In**, to the container: the relay's otto-bots routes (the phone's `/voice/…` and `/schedules…`, `/send`,
  `/channels/…`, the wakes) go over `bots` pipes to the device `[voice] device` names, whose otto-device joins each to
  otto-bots on 127.0.0.1:9436 (its `[voice] port`; `[device] serve_bots` turns this on), HTTP and WebSockets alike.

Changes in code (beyond steps 1-3):

- `box/relay/src/api.ts` and `config.ts`: with `[voice] device = "hub"`, the otto-bots helper opens `bots` pipes to
  that device (`devices.agent(name, "bots")` for requests, kept alive; `devices.pipe(name, "bots")` for each
  WebSocket); while it's offline, `503 the assistant's hub (hub) is offline`.
- `box/device/src/bots.ts`; `serves` gains `bots` with `serve_bots`, and loses `sessions` with `chats = false`.
- `install/assistant/Dockerfile`, `install/assistant/start.sh`, `install/assistant/hub.md` (new), and a `.dockerignore`
  at the repo's root (`.git`, `.github`, `android`, `site`, `web`, `**/node_modules`, `**/dist`: no build reads them).
- `box/bots/src/core.ts`: no change; what's particular to the hub goes in `hub.md`, which Claude Code reads as the
  assistant's folder's `CLAUDE.md`.

### 4.2 The image

```dockerfile
# The assistant's container: otto-bots (the assistant, its channels, the schedules, the waker) and otto-device (its
# link to the relay), with Claude Code. From a checkout of this repo:
#   docker build --build-arg OTTO_VERSION=$(git rev-parse --short HEAD) -t otto-assistant:poc -f install/assistant/Dockerfile .
FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl git procps jq less \
 && rm -rf /var/lib/apt/lists/*
COPY . /opt/otto
RUN cd /opt/otto && npm ci && npm run build && npm prune --omit=dev && sh install/link.sh /usr/local/bin
# The image has no .git: otto-device reports this as its version.
ARG OTTO_VERSION=unknown
ENV OTTO_VERSION=$OTTO_VERSION
USER node
ENV HOME=/home/node PATH=/home/node/.local/bin:/usr/local/bin:/usr/bin:/bin
WORKDIR /home/node
ENTRYPOINT ["/bin/bash", "/opt/otto/install/assistant/start.sh"]
```

(`link.sh` runs as root here, so it needs no sudo, which the image doesn't have.)

`start.sh` (bash):

```bash
#!/bin/bash
# Claude Code goes into the home volume the first time (so its own updates last); Otto's instructions for it; then
# otto-device and otto-bots. When either ends, the container ends, and Docker starts it again.
set -euo pipefail
[ -x ~/.local/bin/claude ] || curl -fsSL https://claude.ai/install.sh | bash
node /opt/otto/adapters/claude/setup.mjs
mkdir -p ~/code && cp /opt/otto/install/assistant/hub.md ~/code/CLAUDE.md
node /opt/otto/box/device/dist/main.js & device=$!
node /opt/otto/box/bots/dist/main.js & bots=$!
# docker stop sends TERM to this script (tini, from --init, passes it on): pass it to both, so otto-device closes its
# link cleanly (the hub shows offline at once) and otto-bots ends a call properly.
trap 'kill -TERM "$device" "$bots" 2>/dev/null; wait; exit 0' TERM INT
wait -n "$device" "$bots" || true
kill -TERM "$device" "$bots" 2>/dev/null || true
wait || true
exit 1
```

`hub.md` tells the assistant where it is: on Otto's hub, not on the user's computers, which are devices
(`otto devices`); heavy work (code, builds, long research) goes to a chat on a device (`otto sessions start --device
…`), and messages to their chats with `otto sessions send --device …`; schedules should name a device (`otto schedule
add … --device …`); a device that's down: `otto devices wake <name>` if it can be, else say so. Its own folder holds
nothing of the user's.

### 4.3 Running it: disk, network, resources

```sh
docker network create --subnet 172.30.0.0/24 otto-private   # once
docker run -d --name otto-assistant --init --restart unless-stopped --memory 1g \
  --network otto-private --dns 100.100.100.100 --dns-search <tailnet>.ts.net \
  -v ~/otto-assistant/home:/home/node otto-assistant
```

- **Its own disk**: `~/otto-assistant/home` on the deploy box is the container's whole home: Claude Code and its login
  (`~/.claude`), Otto's config (`~/.config/otto`: `config.toml`, `device-token`, `bots/`, `schedules/`), Otto's state
  (`~/.local/state/otto`), and the assistant's folder (`~/code`). Nothing else of the host is mounted: no Docker socket,
  no host home. Owned by uid 1000 (the image's `node` user; check that it's `ubuntu`'s uid on the deploy box).
- **Network**: its own (`otto-private`), not the host's. On the host's network its two servers (otto-device's proxy
  on 9434, otto-bots on 9436) sat on the host's loopback, where the deploy box's public web apps could reach them; now
  they're inside the container only. It still has full access out and the tailnet (through the host's tailscaled, with
  MagicDNS at 100.100.100.100), and the instance metadata for the AWS wake: the box's metadata hop limit lets a bridged
  container through, and the host's `imds-guard` lets only this network (172.30.0.0/24) among containers reach it.
- **Resources**: the deploy box has 2 GB and about 1 GB free; the container is capped at 1 GB. One long-running Claude
  Code plus Node fits; watch `docker stats otto-assistant` during the tests.
- **Restarts**: Docker's restart policy brings it back after a crash and at boot (docker.service is enabled there). No
  systemd unit of its own.

### 4.4 The otto CLI and its token

The CLI is in the image (`/opt/otto`, linked as `/usr/local/bin/otto`), as are `otto-device` and otto-bots. Its config,
`~/otto-assistant/home/.config/otto/config.toml` on the deploy box:

```toml
[device]
name = "hub"
relay = "claude-devbox.<tailnet>.ts.net"
port = 9501
pipe_port = 9502
token_file = "~/.config/otto/device-token"
local_port = 9434      # the CLI, the scheduler and otto-bots' notifications reach the relay here
serve_bots = true      # otto-bots here (at [voice] port), served to the relay: voice, schedules, send, wake
chats = false          # the hub has no chats of its own

[voice]
port = 9436

[schedules]
timezone = "Asia/Kolkata"
tell = "notify"        # "telegram" once the assistant has a dev Telegram bot
```

The token: `dotto devices add hub --hub --token-out ~/hub.token` on the devbox; `scp` it to
`~/otto-assistant/home/.config/otto/device-token` on the deploy box (0600, uid 1000); delete the local copy.

### 4.5 How the voice and Telegram reach it

- **Voice**: Otto Dev on the emulator → its tunnel → the dev relay on the devbox → the box API's `/voice/…` → a `bots`
  pipe to `hub` → the container's otto-device → otto-bots' voice server on 127.0.0.1:9436. With OpenAI's voice, the
  call's own audio goes between the phone and OpenAI as now, and the container only sets the call up. The container's
  assistant is a new bot with a new config (4.6), and nothing is copied from the devbox's: the dev assistant's voice
  signs in with Codex there, and a copy of that sign-in in the container would share its refresh token, so one side
  would log the other out. So in the POC the voice is the phone's own speech (`provider: android`), unless the owner
  gives the container an OpenAI key (owner action 7: `docker exec -it otto-assistant otto bot voice assistant
  --provider openai-realtime --key`, the key typed at its prompt). A Codex sign-in in the container would need the
  codex CLI in the image: left out. Dictation (the collector's mic) needs OpenAI too, so it's left out.
- **Telegram**: the bot in the container polls Telegram directly over the host's network. One poller per bot token:
  the dev otto-bots on the devbox is stopped before the container starts, and not started again. The dev assistant
  has no Telegram channel today; with a dev bot from the owner (owner action 6), add it inside the container:
  `docker exec -it otto-assistant otto bot add assistant-tg --channel telegram --cwd /home/node/code` (the owner
  pastes the token at its prompt and pairs from their Telegram), then make it the assistant:
  `docker exec otto-assistant otto bot voice assistant-tg --provider android`.
- **The app's Schedules section, notifications**: `/schedules…` takes the voice's path; the assistant's `otto send
  notify` and otto_voice messages go out through `[device] local_port` to the relay's `/phone/notify`.

### 4.6 Setting it up on the deploy box

After the owner's word:

1. On the devbox: `pkill -f 'otto-dev/box/bots/dist/main.js'` (the dev otto-bots stops for good; its bot configs
   stay, unused); `dotto devices add hub --hub --token-out ~/hub.token`; add `device = "hub"` under `[voice]` in
   `dev.toml`; restart the dev relay.
2. On the deploy box: check that the ports are free (`ss -ltn | grep -E ':(9434|9436) '` prints nothing) and that the
   dev relay can be reached (`nc -vz claude-devbox 9501` and `9502`; if not, ask the owner: no Tailscale changes).
   Then `git clone -b poc-machines https://github.com/<owner>/otto.git ~/otto-assistant/src` (the public repo over
   https; its URL is `git remote get-url origin` in otto-dev, in https form), and
   `cd ~/otto-assistant/src && docker build --build-arg OTTO_VERSION=$(git rev-parse --short HEAD) -t otto-assistant:poc -f install/assistant/Dockerfile .`.
3. The home: `mkdir -p ~/otto-assistant/home/.config/otto/bots ~/otto-assistant/home/code`; write `config.toml` (4.4);
   `scp` the token in (from the devbox: `scp ~/hub.token deploy-box:otto-assistant/home/.config/otto/device-token`,
   then `rm ~/hub.token`). The assistant, a voice-only bot with nothing secret in it yet:
   `echo '{"channels": {"otto_voice": {"provider": "android"}}}' > ~/otto-assistant/home/.config/otto/bots/assistant.json`
   (its folder is `~/code`, the default). Then `chmod 600` the token and the bot's file, and
   `sudo chown -R 1000:1000 ~/otto-assistant/home`.
4. `docker run …` (4.3). `docker logs otto-assistant` shows otto-device linked as `hub` and the voice server on
   127.0.0.1:9436.
5. The owner: `docker exec -it otto-assistant claude`, `/login`, then exit; `docker restart otto-assistant`.
6. On the devbox, `dotto devices` lists `hub` online, and `dotto schedule list` answers (through the relay, from the
   container).

Updating: `cd ~/otto-assistant/src && git pull`, the `docker build …` above, `docker rm -f otto-assistant`,
`docker run …` (the home stays).

### AWS: the wake permission

The owner adds otto-poc's instance to the deploy box's instance role (the one its start/stop panel uses for the
devbox), as one more resource of its `ec2:StartInstances` statement, or as a statement of its own:

```json
{"Effect": "Allow", "Action": "ec2:StartInstances",
 "Resource": "arn:aws:ec2:<region>:<account-id>:instance/<otto-poc's instance id>"}
```

Then `dotto devices set otto-poc --wake-ec2 <instance-id> --region <region>`, and
`dotto devices wake otto-poc --dry-run` says it's allowed (the container's waker asks with `DryRun`).

### 4.7 Tests

| # | Do | Correct |
|---|---|---|
| 1 | `dotto devices` | devbox, otto-poc and hub online (hub marked as the hub) |
| 2 | Otto Dev's main screen | the assistant is `assistant` (`GET /voice/assistant`, answered by the container) |
| 3 | start a call on the emulator (android mode); its id is in `docker logs otto-assistant` (lines `voice [<id>] …`); `docker exec otto-assistant curl -s -X POST 127.0.0.1:9436/voice/sessions/<id>/heard -d '{"text":"which of my computers are on?"}'` | the assistant runs `otto devices` and answers; its reply in the call's events (read out on the emulator) |
| 4 | heard: `start a chat on otto-poc in the scratch folder, named poc-test-hub, that tells me its uptime on a notification` | a new chat on otto-poc; the notification from it |
| 5 | heard: `tell poc-test-hub on otto-poc: now tell me the disk space` | `message_chat` with the device; the chat gets it; the next notification |
| 6 | Telegram, if set up: the same two from the owner's Telegram | the same, and the replies on Telegram |
| 7 | the app's Schedules section | the container's schedules (none yet), no error |
| 8 | `docker exec otto-assistant otto schedule add poc-hub --device otto-poc --once "<in 3 min>" --chat-name poc-test-hubsched --prompt 'otto send notify "scheduled from the hub"'` | at the time: the chat on otto-poc and the notification |
| 9 | the real wake (owner action 3 done, dry run allowed): schedule a start on otto-poc in 6 minutes; `ssh ubuntu@otto-poc sudo shutdown -h now` | otto-poc stops; at the time the waker starts it; within about 2 minutes it links; the chat starts; the notification; the run `ok`, `woke` |
| 10 | otto-poc stopped again; in the grid, tap Wake | `waking…`, then online |
| 11 | `docker restart otto-assistant` | hub links again within seconds; the voice and the schedules work again |
| 12 | `systemctl status otto-relay otto-bots` on the devbox; the production bot on Telegram | unchanged, answering |

If test 9's wake fails, start otto-poc from the AWS console (the owner) before going on.

## Setting up otto-poc

otto-poc is on the tailnet already, with Ubuntu 24.04 arm64, Node 22, npm, git and tmux. Its home is empty; Claude Code
isn't installed. These steps make it a device; they become `docs/devices.md`.

1. **The code**, as `ubuntu` on otto-poc: `git clone -b poc-machines https://github.com/<owner>/otto.git ~/otto` (the
   public repo over https: no keys on otto-poc), then `cd ~/otto && npm ci && npm run build` (every workspace; the
   relay's Playwright is the library only, no browsers).
2. **On PATH**: `~/otto/install/link.sh` (otto, otto-eyes, otto-relay, otto-device into /usr/local/bin; it asks for
   sudo itself).
3. **Claude Code**: `curl -fsSL https://claude.ai/install.sh | bash` (into `~/.local/bin`). Owner action 1: the owner
   logs it in (`ssh -t ubuntu@otto-poc ~/.local/bin/claude`, `/login`). Then `node ~/otto/adapters/claude/setup.mjs`:
   otto allowed without a prompt, Otto's instructions in `~/.claude/CLAUDE.md`, the session command, the eyes MCP
   server.
4. **Folders**: `mkdir -p ~/code ~/scratch/otto-poc-test`.
5. **Its token**, from the devbox: `dotto devices add otto-poc --token-out ~/otto-poc.token`, then `ssh ubuntu@otto-poc
   'mkdir -p -m 700 ~/.config/otto'`, `scp ~/otto-poc.token ubuntu@otto-poc:.config/otto/device-token`, `ssh
   ubuntu@otto-poc chmod 600 .config/otto/device-token`, `rm ~/otto-poc.token`.
6. **Its config**, `~/.config/otto/config.toml`:

   ```toml
   [device]
   name = "otto-poc"
   relay = "claude-devbox.<tailnet>.ts.net"
   port = 9501               # the dev relay's tunnel
   pipe_port = 9502
   token_file = "~/.config/otto/device-token"
   local_port = 9434         # the CLI here reaches the hub through this
   cwd = "~/code"

   [schedules]
   timezone = "Asia/Kolkata"
   ```

7. **Reachable**: `nc -vz claude-devbox 9501` and `nc -vz claude-devbox 9502` from otto-poc succeed (when the dev
   relay runs). If they don't, the tailnet's rules block it: ask the owner (no Tailscale changes).
8. **The service**: `sudo cp ~/otto/install/otto-device.service /etc/systemd/system/` (its user and paths are already
   `ubuntu` and `/home/ubuntu/otto`), `sudo systemctl daemon-reload && sudo systemctl enable --now otto-device`.
9. **Check**: `journalctl -u otto-device -f` says it's linked to the relay as otto-poc; `dotto devices` on the devbox
   lists it online; `otto devices` on otto-poc lists both.
10. **Boot**: `sudo reboot`; within a minute or two of it coming back, `dotto devices` lists it online again (the
    service is enabled; tailscaled starts first).

Updating it: `cd ~/otto && git pull && npm run build && sudo systemctl restart otto-device`. The Lenovo, later, is the
same with its own user and paths, and Pop!_OS; not part of the POC.

## Open questions

Each has the default the plan uses if there's no answer.

1. **Is the grid's dropdown the section menu?** Default: yes (decision 8).
2. **Telegram for the dev assistant**: a dev bot from the owner, or none in the POC? Default: none; the tell goes to
   `notify` on the emulator.
3. **The voice in the container**: an OpenAI key there (owner action 7), a Codex sign-in there (needs the codex CLI
   in the image), or the phone's own speech? Default: the phone's own speech (`provider: android`).
4. **Where the scheduler lives on the hub**: inside the assistant's container with otto-bots, or as a service of its
   own beside it? Default: inside (one otto-bots), as in decision 6.
5. **Headless schedules on the hub**: once otto-bots runs on the hub, a schedule without a device runs Claude Code in
   the container: allowed, or must every schedule name a device? Default: allowed for compatibility, and the
   assistant's instructions steer it to name one. The dev instance has none.
6. **The devbox's device name**: `devbox` (default) or its host name, `claude-devbox`?
7. **A device token tied to the machine**: the token alone in the POC; later, also check the tailnet identity of the
   connecting node (Tailscale's whois)?
8. **The wake budget**: 5 minutes before telling the owner; enough for a stopped t4g.small, probably long for a
   laptop on Wake-on-LAN.

## Risks

- **The tunnel is shared with the phone.** A mistake in `tunnel.ts` could break Otto Dev's link. Devices come in on a
  different first line, live in a separate map and emit separate events; the relay's existing tests must pass at every
  commit; production runs from `main` and isn't touched.
- **`claude --bg` details**: whether `--session-id` combines with it, how its background service behaves when the
  first one is started by a systemd service, and that `KillMode=process` keeps chats alive through a restart of
  otto-device. Checked first in step 1, and by hand (`claude agents --json` after `systemctl restart otto-device`).
- **Half-open links**: a stopped EC2 or a sleeping laptop shows offline only after the 90 s silence. The grid and the
  scheduler can see a dead device as online for up to that long; a dispatch then fails and is recorded as failed.
- **Two machines under one name** would take the link from each other: `bye replaced` and a 60 s wait make it slow
  and loud rather than a tight loop.
- **The hub depends on the devbox** from step 4 on (decision 1): if the devbox stops, the voice and the schedules stop
  too, even with the assistant up on the deploy box.
- **Memory on the deploy box**: about 1 GB free for the container. An out-of-memory kill restarts it (and drops a
  call); watch `docker stats`.
- **Telegram's one poller per bot**: a dev otto-bots left running on the devbox while the container polls the same
  token gets `409 Conflict` on both. Stop the devbox's for good before the container starts.
- **Shared sign-ins**: copying the devbox's Codex sign-in (or Claude's credentials) into the container would share a
  refresh token; each machine signs in on its own.
- **A device can drive the phone**: a device's link carries the local API's powers (by design: the assistant drives
  the phone from the hub). A leaked device token is as strong as the phone's. Tokens are per device, revocable, 0600 on
  the device and only hashed on the hub.
- **The owner's real chats on the devbox**: its otto-device lists them and can message them. Tests message only
  `poc-test-…` chats.
- **The emulator can't hear**: voice tests post what was "heard" to the voice server directly; the microphone path
  itself isn't tested in the POC.
- **Session ids from devices are prefixed** (`<device>:<id>`) for tab groups: a group made from otto-poc isn't the same
  session as one made on the devbox with the same id, by design.

## Left out on purpose

- **Moving the relay to the deploy box** (decision 1), and with it a hub that runs without the devbox.
- **Files, terminal and desktop for devices other than the paired box**: the app's sections stay bound to the
  pairing's hub URL, so the grid shows them in the devbox's column only. otto-poc runs no files, terminal or desktop
  service.
- **Codex chats**: the sessions adapter is Claude's only (list, send, start), as now.
- **Opening a chat's own frontend from the grid** (its claude.ai link, `claude attach` in a terminal), and following a
  chat's replies there: chats reach the owner with `otto send`, as now.
- **Bots on devices beyond listing them**: no start, stop or logs from the grid.
- **Artifacts from chats on otto-poc**: the `artifact` command isn't part of the repo yet, so it isn't on otto-poc.
- **DevTools (Playwright's `connectOverCDP`) from devices**: `otto browser` works through the link; raw CDP doesn't.
- **Dictation through the container**, and OpenAI's voice there unless the owner gives it a key (owner action 7).
- **Waking anything but an EC2**: the `command` waker leaves room for Wake-on-LAN (the Lenovo) later.
- **Pushing device changes to the phone**: the grid polls while open.
- **`otto pair` changes**: the phone still pairs with the relay alone.
- **Tokens tied to Tailscale identity, and per-service tokens.**
- **Production**: `otto-relay`, `otto-bots`, the stable app, `main` and `dev` stay as they are; merging is the owner's
  call after the POC.
