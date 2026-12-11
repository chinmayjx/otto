# The `otto` command

One command is Otto's whole interface for agents, people and scripts. An agent learns it from `otto help`. This page groups the commands by what they reach.

## The phone's browser

A real browser on your phone, signed in as you. Each agent session works in its own named tab group.

| Command | What it does |
|---|---|
| `otto browser open <url> [--new] [--name N]` | Open a page, and print the tab's link. `--name` names the session's tab group, so you can find it. |
| `otto browser name <2-3 words>` | Rename the group as the task moves on. |
| `otto browser snapshot` | The page as an accessibility tree, with a reference such as `e12` for each element. |
| `otto browser click <ref>` · `type <ref> <text>` · `press <key>` | Act on an element. |
| `otto browser wait` · `back` · `eval <js>` | Wait for text, go back, run JavaScript. |
| `otto browser screenshot [--full]` | Save a PNG and print its path. |
| `otto browser tabs [select N \| close N \| new]` | Every tab, by group. An agent can work in any tab, including one of yours. |

## The phone itself

| Command | What it does |
|---|---|
| `otto phone screenshot` · `ui` | The screen as an image, or as one line per element with its bounds. |
| `otto phone tap` · `longpress` · `swipe` · `type` · `paste` · `key` | Touch and type. Targets can be coordinates, text, an id or a description. |
| `otto phone launch <package>` · `current` · `packages` · `appinfo` · `info` | Open and inspect apps, and the phone. |
| `otto phone install <file.apk>` · `uninstall` · `forcestop` | Install the app the agent just built. |
| `otto phone logcat [--package P]` | Read its logs. |
| `otto phone wait --text T` | Wait for something to appear or go. |
| `otto phone termux <command>` | Run a command in Termux on the phone, and get its output and exit code. |

`otto phone key back` is refused on a web page unless asked for explicitly, because it would leave the page and can end a session such as a checkout.

## The second screen and artifacts

| Command | What it does |
|---|---|
| `otto show <url>` | Open a page in the second screen, over whatever app you're in. |
| `otto artifact publish <file> --title "…"` | Publish a report, a deck, a PDF or a page to your hub, and print its link. `--artifact <id>` adds the next version; every version is kept. |
| `otto artifact get <id\|link> [--version N] [--out PATH]` | Fetch an artifact's file back, saved under its own name. |
| `otto artifact list [query]` · `rm <id>` | Find or remove artifacts. |
| `otto clip <id>` | Read a clip: parts of the screen or of an artifact that you collected on the phone, with your notes. |

## Links into the app

Each prints an https link on your hub that opens the Otto app at that place. A link only takes you somewhere; it never runs anything.

| Command | What it does |
|---|---|
| `otto link file <path>` | A folder opens in Files, a file in the viewer. |
| `otto link terminal [session:@id]` | The Terminal, at that tmux window. |
| `otto link desktop` | The Desktop. |
| `otto link chat <id> [--agent A]` | A chat, woken first if it's asleep. |
| `otto link tab <tab id>` | A tab of the phone's browser. |
| `otto link … --device <name>` | The same, on another machine. |
| `otto terminal fill "<command>"` | Type a command at a prompt in this machine's terminal, without pressing Enter, and print that window's link. You check it and press Enter: good for `sudo` and passwords. |

The links look like `https://door.example.com/go/files?machine=laptop&path=%2Fhome%2Fme%2Fnotes.md`. Every value is URL-encoded whole, so they are easy to write by hand too.

## Your machines

| Command | What it does |
|---|---|
| `otto devices` | Each machine: online or offline, since when, its agents. |
| `otto sessions list --device <name\|all>` | That machine's chats, from every agent. |
| `otto sessions send --device <name> <chat> "…"` | A message into a chat: live if it's running, otherwise the chat is continued or woken first. |
| `otto sessions start --device <name> [--agent A] --cwd <dir> "…"` | A new chat there, in the background. |
| `otto sessions open --device <name> [--agent A] <chat>` | Make a chat ready to answer (its server started), and print its link. |
| `otto servers [--device <name>]` · `start <folder>` · `stop <folder>` | Claude's Remote Control servers on a machine: list, start or stop one. |
| `otto exec --device <name> -- '<command>'` | Run a command on another machine. Its output comes back, and its exit code becomes `otto`'s. Any machine on your hub may do this; `[device] exec = false` turns it off on one. |
| `otto setup --hub <hub> [--code C]` | Make this machine a device on the hub. |
| `otto devices invite` · `joins` · `approve` · `deny` · `rm` | On the hub: let machines in, or remove them. |

## Exposed ports

A port on a machine, at a web address of its own, through the hub and behind its login.

| Command | What it does |
|---|---|
| `otto expose <port> [--name N]` | `https://N.<your domain>` serves that port on this machine. Without `--name`, the name is `<machine>-<port>`. Asking again moves the name to the new port. |
| `otto expose --list` | Every exposed name: its address, machine and port. |
| `otto unexpose <name>` | Take the name back. |

Only ports that a machine exposed itself are reachable. HTTP, event streams and WebSockets all pass through.

## Chat providers

Claude Code, Codex and Antigravity are built in. Any other agent's chats come in through a command named in a machine's config:

```toml
[providers.opencode]
label = "OpenCode"
command = "node /path/to/otto-provider.mjs"
```

Otto runs `<command> <verb> …`, gives a message's text on stdin, and reads one JSON object from stdout. A failure is a non-zero exit, with the reason on stderr.

| Verb | Answers |
|---|---|
| `list [--since MS]` | `{sessions: [{id, title?, name?, cwd?, lastActive, state, url?, wake?}]}`. `state` is `busy`, `idle` or `not running`; `wake` means opening it first needs `open`. |
| `send <id>` | `{how?, detail?}` |
| `start --cwd DIR [--name N]` | `{id, name?, cwd?, detail?}` |
| `open <id>` | `{url}`: whatever it takes for the chat to answer, then its link. |

The provider keeps its own server running. Otto never starts or stops anything but the command.

## Messages and schedules

| Command | What it does |
|---|---|
| `otto send telegram "…"` | Message you on Telegram. `--file` sends a file. |
| `otto send otto_voice "…"` | Spoken if you're on a call, otherwise a notification. |
| `otto send notify "…"` | A notification on the phone. |
| `otto channel log <channel>` | What was sent and received there, and by whom. |
| `otto schedule add <name> --at HH:MM --prompt "…"` | Run a prompt at a time, as a fresh chat. Also `--cron` and `--once`. |
| `otto schedule add … --device <name>` | Run it on that machine. A machine that's asleep is woken if it can be. |
| `otto schedule list` · `runs` · `pause` · `rm` | Manage schedules and read what each run did. |
| `otto bot add <name> --channel telegram` | A long-running agent you text on Telegram. |

## Why a CLI

Any agent with a shell can run a command, the help text is the documentation, and a person can run exactly what the agent ran. See [design decisions](../design/).
