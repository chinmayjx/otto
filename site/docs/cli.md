# The `otto` command

One command is Otto's whole interface for agents, people and scripts. An agent learns it from `otto help`. This page groups the commands by what they reach.

## The phone's browser

A real browser on your phone, signed in as you. Each agent session works in its own named tab group.

| Command | What it does |
|---|---|
| `otto browser open <url> [--new] [--name N]` | Open a page. `--name` names the session's tab group, so you can find it. |
| `otto browser snapshot` | The page as an accessibility tree, with a reference such as `e12` for each element. |
| `otto browser click <ref>` · `type <ref> <text>` · `press <key>` | Act on an element. |
| `otto browser wait` · `back` · `eval <js>` | Wait for text, go back, run JavaScript. |
| `otto browser screenshot [--full]` | Save a PNG and print its path. |
| `otto browser tabs [select N]` | Every tab, by group. An agent can work in any tab, including one of yours. |

## The phone itself

| Command | What it does |
|---|---|
| `otto phone screenshot` · `ui` | The screen as an image, or as one line per element with its bounds. |
| `otto phone tap` · `longpress` · `swipe` · `type` · `paste` · `key` | Touch and type. Targets can be coordinates, text, an id or a description. |
| `otto phone launch <package>` · `current` · `packages` · `appinfo` | Open and inspect apps. |
| `otto phone install <file.apk>` · `uninstall` · `forcestop` | Install the app the agent just built. |
| `otto phone logcat [--package P]` | Read its logs. |
| `otto phone wait --text T` | Wait for something to appear or go. |

`otto phone key back` is refused on a web page unless asked for explicitly, because it would leave the page and can end a session such as a checkout.

## The second screen and artifacts

| Command | What it does |
|---|---|
| `otto show <url>` | Open a page in the second screen, over whatever app you're in. |
| `otto artifact publish <file> --title "…"` | Publish a report, a deck, a PDF or a page, and print its link. Every version is kept. |
| `otto clip <id>` | Read a clip: parts of the screen or of an artifact that you collected on the phone, with your notes. |

## Your machines

| Command | What it does |
|---|---|
| `otto devices` | Each machine: online or offline, since when, its agents. |
| `otto sessions list --device <name\|all>` | That machine's chats. |
| `otto sessions send --device <name> <chat> "…"` | A message into a chat, live. |
| `otto sessions start --device <name> --cwd <dir> "…"` | A new chat there, in the background. |
| `otto exec --device <name> -- '<command>'` | Run a command there. Its output comes back, and its exit code becomes `otto`'s. |
| `otto setup --hub <hub> [--code C]` | Make this machine a device on the hub. |
| `otto devices invite` · `joins` · `approve` · `deny` · `rm` | On the hub: let machines in, or remove them. |

## Messages and schedules

| Command | What it does |
|---|---|
| `otto send telegram "…"` | Message you on Telegram. `--file` sends a file. |
| `otto send otto_voice "…"` | Spoken if you're on a call, otherwise a notification. |
| `otto schedule add <name> --at HH:MM --prompt "…"` | Run a prompt at a time, as a fresh chat. Also `--cron` and `--once`. |
| `otto schedule add … --device <name>` | Run it on that machine. A machine that's asleep is woken if it can be. |
| `otto schedule list` · `runs` · `pause` · `rm` | Manage schedules and read what each run did. |
| `otto bot add <name> --channel telegram` | A long-running agent you text on Telegram. |

## Why a CLI

Any agent with a shell can run a command, the help text is the documentation, and a person can run exactly what the agent ran. See [design decisions](../design/).
